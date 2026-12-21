#!/usr/bin/env bun
/** Hub CLI: `bun run packages/hub/src/main.ts`. Config comes from env (`config.ts`). */
import { dropSecretEnv } from "./child-env.ts";
import { ConfigError, hubPageOrigin, loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { parseLocalBootstrapEnv } from "./pairing/local-bootstrap.ts";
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

// Read Desktop Local Hub one-time node bootstrap credentials before stripping secret env vars.
const localNodeBootstrap = parseLocalBootstrapEnv(process.env);

// Read once, then gone from the process environment (SEC-23).
dropSecretEnv(process.env);

const logger = createLogger({ level: config.logLevel });
if (localNodeBootstrap) logger.addSecret(localNodeBootstrap.secret);
const [{ assembleHub }, { startHub }, { hubNodeUrl }] = await Promise.all([
  import("./assemble.ts"),
  import("./server.ts"),
  import("./nodes/hub-device.ts"),
]);

let assembled: Awaited<ReturnType<typeof assembleHub>>;
try {
  assembled = await assembleHub(config, {
    logger,
    syncLogLevel: true,
    localNodeBootstrap,
  });
} catch (err) {
  if (err instanceof MigrationError) {
    process.stderr.write(
      `bokybot-hub: fatal schema/migration incompatibility: ${err.message}\n`,
    );
    process.exit(EXIT_MIGRATION_INCOMPATIBLE);
  }
  throw err;
}
const effectiveConfig = assembled.config;
const hub = await startHub(effectiveConfig, {
  logger,
  handler: assembled.handler,
  authenticator: assembled.authenticator,
  routes: assembled.routes,
  pairing: assembled.pairing,
  desktop: assembled.desktopSockets,
  onListening: assembled.setBoundPort,
  ...(effectiveConfig.hubNode &&
  hubNodeUrl(effectiveConfig.host, effectiveConfig.port) === null
    ? { ownDevice: () => assembled.hubNode.deviceId() }
    : {}),
});

if (assembled.storage.hubSettings.get("routines")) assembled.routines.start();
if (assembled.storage.hubSettings.get("projects")) assembled.projects.start();
assembled.proactive.start();
assembled.purelymail.start();
assembled.agentMail.start();
assembled.gateways.start();
assembled.runtimeManager.start();

// OB-28: defer usage warmup until after runtimeManager.start() and warmBrains() finish.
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

if (
  effectiveConfig.memory?.provider === "mnemosyne" &&
  !effectiveConfig.memory.bin
) {
  const host = {
    dataDir: effectiveConfig.dataDir,
    env: effectiveConfig.runtimeEnv ?? {},
  };
  void Promise.all([
    import("./memory/recall/mnemosyne-install.ts"),
    import("./memory/recall/select.ts"),
  ])
    .then(
      async ([
        { importSqliteRecall, installMnemosyne },
        { recallProvider },
      ]) => {
        const outcome = await installMnemosyne(host);
        if (!outcome.ok) {
          logger.warn(
            "mnemosyne could not be installed; memory recall is off",
            {
              reason: outcome.reason,
            },
          );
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
    )
    .catch((e) =>
      logger.warn("mnemosyne install failed", {
        error: e instanceof Error ? e.name : "unknown",
      }),
    );
}

assembled.hubUpdates.start();

if (!assembled.accounts.claimed()) {
  const url = hubPageOrigin(config, hub.port);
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

if (config.tokenSource === "generated" && !process.env.BOKY_DESKTOP_BOOT_ID) {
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
const triggerShutdown = (signal: string) => {
  if (stopping) return;
  stopping = true;
  logger.info("shutting down", { signal });
  const failsafe = setTimeout(() => process.exit(0), 4_500);
  failsafe.unref();
  assembled.projects.stop();
  assembled.proactive.stop();
  assembled.hubNode.stop();
  hub
    .stop()
    .then(() => assembled.close())
    .finally(() => process.exit(0));
};

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => triggerShutdown(signal));
}

if (process.env.BOKY_PARENT_WATCHDOG === "stdin") {
  void (async () => {
    try {
      const reader = Bun.stdin.stream().getReader();
      const decoder = new TextDecoder();
      let pending = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          triggerShutdown("parent_stdin_eof");
          return;
        }
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        if (lines.some((line) => line.trim() === "shutdown")) {
          triggerShutdown("parent_stdin_shutdown");
          return;
        }
        if (pending.length > 4096) pending = pending.slice(-1024);
      }
    } catch {
      triggerShutdown("parent_stdin_error");
    }
  })();

  if (process.platform === "darwin") {
    const ppidPoll = setInterval(() => {
      if (process.ppid === 1) triggerShutdown("parent_ppid_reaped");
    }, 2_000);
    ppidPoll.unref();
  }
}

if (config.hubNode) {
  await assembled.hubNode.start(hub.port, hub.nodePort);
}
