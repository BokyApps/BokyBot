/**
 * The environment a process the Hub spawns may see (SEC-23): enough to find its binary,
 * write temp files, pick a locale and reach the network through the operator's proxy, and
 * nothing of the Hub's own. `BOKY_TOKEN`, the vault key, provider keys and whatever else
 * the Hub was started with stay in the Hub. The node keeps the same rule for its tools
 * (INV-24, `packages/node/src/shell/env.ts`).
 */

/** Names passed through when set. Everything else is dropped. */
export const CHILD_ENV_ALLOW: readonly string[] = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  // A local speech model built against a GPU runtime finds its libraries here.
  "LD_LIBRARY_PATH",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

export function hubChildEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CHILD_ENV_ALLOW) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Names that hold a secret once the config has read them: removed from `process.env` at
 * startup, so a child spawned without an explicit environment, or a dependency that dumps
 * `process.env` into an error, can't carry them (SEC-23, H-15 notes). `BOKY_SECRET_*` are
 * copied into the config first (`externalSecrets.envVars`).
 */
const SECRET_ENV = /^BOKY_(?:.*(?:TOKEN|KEY|SECRET|PASSWORD).*)$/;

/** Deletes the Hub's secret-bearing variables from `env`; returns the names removed. */
export function dropSecretEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const dropped: string[] = [];
  for (const name of Object.keys(env)) {
    if (SECRET_ENV.test(name)) {
      delete env[name];
      dropped.push(name);
    }
  }
  return dropped.sort();
}
