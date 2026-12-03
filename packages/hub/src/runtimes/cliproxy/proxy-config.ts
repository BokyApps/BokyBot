/**
 * OB-25: the one config the bundled CLIProxyAPI runs with, written whole by the Hub on
 * every start. Nothing here is left to the proxy's defaults where a default would loosen
 * something (`docs/design/subscription-proxy.md` § Design):
 *
 * - loopback only, management local only, no control panel (it would fetch a web app
 *   from GitHub), no request logs and no log files;
 * - round-robin across the owner's accounts, with session affinity so one conversation
 *   stays on one account (prompt caches are per account);
 * - Claude cloaking off: only Claude Code ever talks to the proxy, so nothing needs to
 *   look like Claude Code.
 *
 * Every value is JSON-quoted: a JSON string is a valid YAML double-quoted scalar, so no
 * value can break out of its line.
 */

export interface CliProxyConfig {
  host: string;
  port: number;
  authDir: string;
  /** What harness children send as their bearer token. */
  accessKey: string;
  /** What the Hub sends to `/v8/management`; the proxy keeps only its bcrypt hash. */
  managementKey: string;
}

export class CliProxyConfigError extends Error {}

const LOOPBACK = new Set(["127.0.0.1", "::1"]);
const KEY = /^[0-9a-f]{64}$/;

export function cliProxyConfigYaml(config: CliProxyConfig): string {
  // Fail closed: the proxy fronts the owner's subscriptions and must never listen beyond
  // this machine, whatever a caller passes.
  if (!LOOPBACK.has(config.host))
    throw new CliProxyConfigError("the proxy listens on loopback only");
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
    throw new CliProxyConfigError("port must be a TCP port");
  if (!KEY.test(config.accessKey) || !KEY.test(config.managementKey))
    throw new CliProxyConfigError("keys must be 32 random bytes, hex");
  if (config.accessKey === config.managementKey)
    throw new CliProxyConfigError("the access and management keys must differ");
  if (!config.authDir.startsWith("/") || config.authDir.includes("\0"))
    throw new CliProxyConfigError("authDir must be an absolute path");
  const q = JSON.stringify;
  return [
    "# Written by the BokyBot Hub on every start (OB-25). Edits are overwritten.",
    "config-version: 8",
    "server:",
    `  host: ${q(config.host)}`,
    `  port: ${config.port}`,
    `auth-dir: ${q(config.authDir)}`,
    "management:",
    "  allow-remote: false",
    `  secret-key: ${q(config.managementKey)}`,
    "  disable-control-panel: true",
    "  disable-auto-update-panel: true",
    "access:",
    "  api-keys:",
    `    - ${q(config.accessKey)}`,
    "routing:",
    '  strategy: "round-robin"',
    "  session-affinity: true",
    '  session-affinity-ttl: "1h"',
    // OB-69d: a plain model name is the pool (any account); `<prefix>/<model>` reaches
    // only the account that carries that prefix. False keeps both registered, so a bot's
    // ordinary model names keep working while a pinned one routes to one credential.
    "  force-model-prefix: false",
    "upstream:",
    "  claude:",
    "    disable-claude-cloak-mode: true",
    "observability:",
    "  logs:",
    "    debug: false",
    "    logging-to-file: false",
    "    request-log: false",
    "",
  ].join("\n");
}
