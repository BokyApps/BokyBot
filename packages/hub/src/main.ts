#!/usr/bin/env bun
/**
 * Hub CLI: `bun run packages/hub/src/main.ts`. Configuration comes from the environment
 * (see `config.ts`).
 */
import { assembleHub } from "./assemble.ts";
import { dropSecretEnv } from "./child-env.ts";
import { ConfigError, hubPageOrigin, loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import {
  importSqliteRecall,
  installMnemosyne,
} from "./memory/recall/mnemosyne-install.ts";
import { recallProvider } from "./memory/recall/select.ts";
import { hubNodeUrl } from "./nodes/hub-device.ts";
import { startHub } from "./server.ts";
import {
  MigrationError,
  StorageError,
  verifyMigrationsInDir,
} from "./storage/index.ts";

/** Exit code for non-retryable schema/migration incompatibility (`EX_CONFIG`). */
const EXIT_MIGRATION_INCOMPATIBLE = 78;

function parseCheckMigrationsArgs(argv: readonly string[]): {
  enabled: boolean;
  dataDir?: string;
} {
  let enabled = false;
  let dataDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check-migrations") {
      enabled = true;
    } else if (arg === "--data-dir") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        process.stderr.write("bokybot-hub: --data-dir requires a path\n");
        process.exit(2);
      }
      dataDir = value;
      i += 1;
    } else if (arg?.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length);
      if (!value) {
        process.stderr.write("bokybot-hub: --data-dir requires a path\n");
        process.exit(2);
      }
      dataDir = value;
    }
  }
  return { enabled, ...(dataDir !== undefined ? { dataDir } : {}) };
}

const preflight = parseCheckMigrationsArgs(process.argv.slice(2));
if (preflight.enabled) {
  try {
    const result = verifyMigrationsInDir(
      preflight.dataDir !== undefined ? { dir: preflight.dataDir } : {},
    );
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
    process.exit(0);
  } catch (err) {
    if (err instanceof MigrationError) {
      process.stderr.write(
        `bokybot-hub: migration preflight failed: ${err.message}\n`,
      );
      process.exit(EXIT_MIGRATION_INCOMPATIBLE);
    }
    if (err instanceof StorageError) {
      process.stderr.write(
        `bokybot-hub: storage preflight failed: ${err.message}\n`,
      );
      process.exit(2);
    }
    throw err;
  }
}

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    process.stderr.write(`bokybot-hub: ${err.message}\n`);
    process.exit(2);
  }
  throw err;
}

// Read once, then gone from the process environment (SEC-23).
dropSecretEnv(process.env);

const logger = createLogger({ level: config.logLevel });
let assembled: Awaited<ReturnType<typeof assembleHub>>;
try {
  assembled = await assembleHub(config, { logger, syncLogLevel: true });
} catch (err) {
  if (err instanceof MigrationError) {
    process.stderr.write(
      `bokybot-hub: fatal schema/migration incompatibility: ${err.message}\n`,
    );
    process.exit(EXIT_MIGRATION_INCOMPATIBLE);
  }
  throw err;
}
// RF-14: after storage opens and migrates, use the DB-merged effective runtime config.
const effectiveConfig = assembled.config;
const hub = await startHub(effectiveConfig, {
  logger,
  handler: assembled.handler,
  authenticator: assembled.authenticator,
  routes: assembled.routes,
  pairing: assembled.pairing,
  // RD-02: the desktop box viewer sockets (a box's own WebSocket, not a Connection).
  desktop: assembled.desktopSockets,
  // DF-19: bound to one non-loopback address (a Tailscale IP), the Hub's own node gets a
  // 127.0.0.1 listener of its own rather than plain ws:// to that address (N-01).
  ...(effectiveConfig.hubNode &&
  hubNodeUrl(effectiveConfig.host, effectiveConfig.port) === null
    ? { ownDevice: () => assembled.hubNode.deviceId() }
    : {}),
});
// H-30: routines run only in a Hub that is serving; tests drive `tick` themselves.
if (assembled.storage.hubSettings.get("routines")) assembled.routines.start();
if (assembled.storage.hubSettings.get("projects")) assembled.projects.start();
assembled.proactive.start();
// BE-01: the bot email listeners. They reconnect/poll and catch up on mail that arrived
// while the Hub was down.
assembled.purelymail.start();
assembled.agentMail.start();
assembled.runtimeManager.start();
// OB-28: defer usage warmup until after runtimeManager.start() and warmBrains() finish,
// avoiding the 3-way boot race on Antigravity verification, model probing, and usage.
void assembled
  .warmBrains()
  .catch(() => {})
  .then(() => assembled.subscriptions.list())
  .then(
    (usage) => {
      const accounts = usage.flatMap((s) => s.accounts);
      logger.info("subscription usage read", {
        subscriptions: usage.length,
        accounts: accounts.length,
        unavailable: accounts.filter((a) => a.unavailable).length,
      });
    },
    () => {},
  );
// OB-20: the bundled Mnemosyne installs in the background on first start (and after an
// upgrade changes its pins); until then recall says memory is unavailable.
if (
  effectiveConfig.memory?.provider === "mnemosyne" &&
  !effectiveConfig.memory.bin
) {
  const host = {
    dataDir: effectiveConfig.dataDir,
    env: effectiveConfig.runtimeEnv ?? {},
  };
  void installMnemosyne(host).then(
    async (outcome) => {
      if (!outcome.ok) {
        logger.warn("mnemosyne could not be installed; memory recall is off", {
          reason: outcome.reason,
        });
        return;
      }
      if (outcome.installed) logger.info("mnemosyne installed");
      const moved = await importSqliteRecall({
        ...host,
        db: assembled.storage.db,
        provider: recallProvider(
          effectiveConfig.memory ?? { provider: "mnemosyne" },
          assembled.storage.db,
          host,
        ),
      });
      if (moved?.moved || moved?.failed)
        logger.info("earlier memories moved into mnemosyne", moved);
    },
    (e) =>
      logger.warn("mnemosyne install failed", {
        error: e instanceof Error ? e.name : "unknown",
      }),
  );
}
// Hourly background software update check (prompt/apply handled out-of-band on host).
assembled.hubUpdates.start();
// W-01: no claim code. Say where to set the Hub up, and that whoever gets there first owns it.
if (!assembled.accounts.claimed()) {
  const url = hubPageOrigin(config, Number(new URL(hub.url).port));
  process.stdout.write(
    [
      "",
      `This Hub has no admin yet. Open ${url ?? "it"} in a browser to set it up.`,
      "The first visitor becomes its admin: keep it private (loopback, VPN or an auth proxy)",
      "until you have.",
      "",
      "",
    ].join("\n"),
  );
}

if (config.tokenSource === "generated") {
  // The only place a token is ever printed. This run made it up, so nobody has it yet; it
  // is not logged, so it appears here once and nowhere else.
  process.stdout.write(
    [
      "",
      "BOKY_TOKEN was not set, so this run generated a token for clients and nodes:",
      "",
      `  ${config.token}`,
      "",
      "It is shown once and changes on every restart. Set BOKY_TOKEN to keep one.",
      "",
      "",
    ].join("\n"),
  );
}

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    logger.info("shutting down", { signal });
    assembled.projects.stop();
    assembled.proactive.stop();
    assembled.hubNode.stop();
    hub
      .stop()
      .then(() => assembled.close())
      .finally(() => process.exit(0));
  });
}

// DF-16: the Hub's own host as the owner's built-in device, now that the port is bound.
// Last, so a signal during its start-up already finds the handlers above.
if (config.hubNode) {
  await assembled.hubNode.start(Number(new URL(hub.url).port), hub.nodePort);
}
