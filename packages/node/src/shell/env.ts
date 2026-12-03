/**
 * The environment a `shell` command runs with (N-02, INV-24).
 *
 * A child process inherits everything by default, and the node's environment holds its own
 * credential (`BOKY_NODE_TOKEN`) and whatever else the service was started with. So the child
 * gets an allowlist instead: what a shell needs to find programs, the user's home and locale,
 * and on Windows the variables the OS itself relies on. Nothing named `BOKY_*` ever passes,
 * whether inherited or asked for in the call's `env`.
 */

/** Passed through when present. Matched case-insensitively on Windows, exactly elsewhere. */
const COMMON = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  // The user's own SSH agent, so `git push` over ssh works. It is the user's credential,
  // already reachable by any command that reads ~/.ssh; the node's own never goes here.
  "SSH_AUTH_SOCK",
] as const;

const WINDOWS = [
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "PATHEXT",
  "USERPROFILE",
  "USERNAME",
  "USERDOMAIN",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
  "CommonProgramFiles",
  "CommonProgramFiles(x86)",
  "CommonProgramW6432",
  "PSModulePath",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "COMPUTERNAME",
] as const;

/** A variable name a call may set: a plain identifier that is not the node's own. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function isReservedName(name: string): boolean {
  return name.toUpperCase().startsWith("BOKY_");
}

/**
 * The child's environment: the allowlisted part of `source`, then the call's own `extra`
 * (already validated), then `TERM=dumb` so tools don't emit cursor control codes.
 */
export function childEnv(
  source: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const windows = platform === "win32";
  const allowed = new Set<string>(
    (windows ? [...COMMON, ...WINDOWS] : COMMON).map((n) =>
      windows ? n.toUpperCase() : n,
    ),
  );
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || isReservedName(name)) continue;
    const key = windows ? name.toUpperCase() : name;
    if (allowed.has(key) || (!windows && name.startsWith("LC_"))) {
      out[name] = value;
    }
  }
  for (const [name, value] of Object.entries(extra)) {
    if (!isReservedName(name)) out[name] = value;
  }
  out.TERM = "dumb";
  return out;
}
