/** Child process env allowlist and startup secret stripping (SEC-23). */
export const CHILD_ENV_ALLOW: readonly string[] = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LD_LIBRARY_PATH",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SystemRoot",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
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

const SECRET_ENV = /^BOKY_(?:.*(?:TOKEN|KEY|SECRET|PASSWORD).*)$/;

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
