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
import {
  cliProxyCommand,
  installCliProxy,
} from "./runtimes/cliproxy/install.ts";
import { startHub } from "./server.ts";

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
const assembled = await assembleHub(config, { logger, syncLogLevel: true });
// RF-14: after storage opens and migrates, use the DB-merged effective runtime config.
const effectiveConfig = assembled.config;
// OB-25/OB-26: the subscription pool. Before the Hub serves anything, refused logins leave
// the pool; with the proxy already installed it starts and the signed-in brains move into
// it here, before any session can hold a CLI login the move would take away (Sol, #406).
// A first install downloads in the background, and the move follows it.
const pool = async () => {
  const proxy = assembled.cliProxy;
  if (!proxy) return;
  await proxy.start();
  for (let i = 0; i < 300 && proxy.state() === "starting"; i++)
    await Bun.sleep(100);
  const pooled = await assembled.poolAccounts();
  if (pooled?.moved.length)
    logger.info("accounts moved into the pool", { count: pooled.moved.length });
  for (const f of pooled?.failed ?? []) logger.warn("account not pooled", f);
  // OB-69d: with the proxy up, every pooled credential gets its slot's pin prefix (the
  // first pass ran before the proxy existed, so it had no management client to set one).
  const pinned = await assembled.reconcilePool();
  if (pinned.removed)
    logger.info("pool credentials removed", { count: pinned.removed });
  // OB-28: warms the sidebar's usage cache, and the log shows the pool's usage can be read.
  const usage = await assembled.subscriptions.list().catch(() => []);
  const accounts = usage.flatMap((s) => s.accounts);
  logger.info("subscription usage read", {
    subscriptions: usage.length,
    accounts: accounts.length,
    unavailable: accounts.filter((a) => a.unavailable).length,
  });
};
const reconciled = await assembled.reconcilePool();
if (reconciled.removed)
  logger.info("pool credentials removed", { count: reconciled.removed });
if (effectiveConfig.cliProxy && assembled.cliProxy) {
  const proxyOptions = {
    dataDir: effectiveConfig.dataDir,
    ...(effectiveConfig.cliProxy.bin
      ? { bin: effectiveConfig.cliProxy.bin }
      : {}),
  };
  if (await cliProxyCommand(proxyOptions)) await pool();
  else
    void installCliProxy(proxyOptions).then(
      async (outcome) => {
        if (!outcome.ok) {
          logger.warn("cliproxy could not be installed", {
            reason: outcome.reason,
          });
          return;
        }
        logger.info("cliproxy installed");
        if (!stopping) await pool();
      },
      (e) =>
        logger.warn("cliproxy install failed", {
          error: e instanceof Error ? e.name : "unknown",
        }),
    );
}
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
// BE-01: the AgentMail listeners. They reconnect with backoff and catch up on what arrived
// while the Hub was down.
assembled.agentMail.start();
assembled.runtimeManager.start();
void assembled.warmBrains().catch(() => {});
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
// H-89: the janitor's clock (a daily clean, an hourly disk check) runs only in a Hub
// that is serving; tests drive `tick` themselves.
assembled.janitor.start();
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
