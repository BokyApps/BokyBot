import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  defineTool,
  ErrorCode,
  hashArgs,
  LIMITS,
  mentionsSudo,
  RpcError,
  SecretHandle,
  SecretHost,
  SshUsername,
  type UserId,
  type VaultItem,
} from "@bokybot/protocol";
import { z } from "zod";
import { isPrivilegedCall, vaultSshSummary } from "../approvals/privileged.ts";
import type { Logger } from "../log.ts";
import {
  classifyAddress,
  defaultLookup,
  type Lookup,
  resolveHost,
} from "../providers/hosts.ts";
import { scrubError, scrubValues } from "../secrets/redact.ts";
import type { AuditRepo } from "../storage/index.ts";
import {
  clipOutput,
  type HubTool,
  type HubToolResult,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import { VAULT_SSH_TOOL } from "./names.ts";
import type { VaultItems, VaultUse } from "./service.ts";

export { VAULT_SSH_TOOL };

const MAX_SSH_COMMAND_CHARS = 100_000;
const DEFAULT_SSH_TIMEOUT_MS = 60_000;
const MAX_SSH_TIMEOUT_MS = 300_000;
const BEGIN_PRIVATE_KEY = /-----BEGIN ((?:[A-Z0-9-]+ )*)PRIVATE KEY-----/;
const PUBLIC_KEY_HEADER =
  /^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-|sk-ssh-|sk-ecdsa-)\s/i;
const PEM_PUBLIC_KEY = /-----BEGIN (?:[A-Z0-9-]+ )?PUBLIC KEY-----/;

function rejectSshKey(
  logger: Logger | undefined,
  reason:
    | "putty_ppk"
    | "public_key"
    | "ssh2_rfc4716"
    | "missing_armour"
    | "invalid_base64"
    | "passphrase_required"
    | "passphrase_incorrect"
    | "unsupported_key_type"
    | "parse_failed",
  field: "values.privateKey" | "values.passphrase",
  message: string,
): never {
  logger?.warn("vault.ssh: rejected private key", { reason });
  throw new RpcError(ErrorCode.InvalidParams, `${field}: ${message}`);
}

/**
 * Clean pasted line endings, BOM/zero-width chars, stray surrounding text, and whitespace
 * inside the base64 body, re-wrapping cleanly for OpenSSH libcrypto.
 */
export function normalizeSshPrivateKey(raw: string, logger?: Logger): string {
  const trimmed = raw
    .replace(/\uFEFF|[\u200B-\u200D]/g, "")
    .replace(/\r\n?/g, "\n")
    .trim();

  if (/^PuTTY-User-Key-File-/i.test(trimmed)) {
    rejectSshKey(
      logger,
      "putty_ppk",
      "values.privateKey",
      "PuTTY .ppk format is not supported directly",
    );
  }
  if (PUBLIC_KEY_HEADER.test(trimmed) || PEM_PUBLIC_KEY.test(trimmed)) {
    rejectSshKey(
      logger,
      "public_key",
      "values.privateKey",
      "looks like a public key, not a private key",
    );
  }
  if (/----\s*BEGIN SSH2/i.test(trimmed)) {
    rejectSshKey(
      logger,
      "ssh2_rfc4716",
      "values.privateKey",
      "SSH2 RFC 4716 format is not supported directly",
    );
  }

  const mBegin = BEGIN_PRIVATE_KEY.exec(trimmed);
  if (!mBegin) {
    rejectSshKey(
      logger,
      "missing_armour",
      "values.privateKey",
      "must be a valid PEM or OpenSSH private key (missing BEGIN/END header)",
    );
  }
  const kind = mBegin[1] ?? "";
  const header = mBegin[0];
  const footer = `-----END ${kind}PRIVATE KEY-----`;
  const endIdx = trimmed.indexOf(footer, mBegin.index + header.length);
  if (endIdx === -1) {
    rejectSshKey(
      logger,
      "missing_armour",
      "values.privateKey",
      "must be a valid PEM or OpenSSH private key (missing BEGIN/END header)",
    );
  }

  const rawLines = trimmed
    .slice(mBegin.index + header.length, endIdx)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const pemHeaders: string[] = [];
  let idx = 0;
  while (
    idx < rawLines.length &&
    /^[A-Za-z0-9-]+:\s*.+$/.test(rawLines[idx] ?? "")
  ) {
    pemHeaders.push(rawLines[idx] as string);
    idx++;
  }
  const b64 = rawLines.slice(idx).join("").replace(/\s+/g, "");
  if (b64.length === 0 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
    rejectSshKey(
      logger,
      "invalid_base64",
      "values.privateKey",
      "key body contains invalid characters",
    );
  }

  const width = kind === "OPENSSH " ? 70 : 64;
  const wrapped =
    b64.match(new RegExp(`.{1,${width}}`, "g"))?.join("\n") ?? b64;
  const headerBlock =
    pemHeaders.length > 0 ? `${pemHeaders.join("\n")}\n\n` : "";
  return `${header}\n${headerBlock}${wrapped}\n${footer}\n`;
}

function sshKeyTypeOf(algo: string): string {
  if (algo === "ssh-ed25519") return "ed25519";
  if (algo === "ssh-rsa") return "rsa";
  if (algo.startsWith("ecdsa-sha2-")) return "ecdsa";
  if (algo === "sk-ssh-ed25519@openssh.com") return "sk-ed25519";
  if (algo.startsWith("sk-ecdsa-")) return "sk-ecdsa";
  return "other";
}

/** Derive non-secret public key, SHA-256 OpenSSH fingerprint, and algorithm badge. */
export function fingerprintOfPublicKey(line: string): {
  publicKey: string;
  fingerprint: string;
  keyType: string;
} {
  const firstLine =
    line
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  const [algo = "", b64 = ""] = firstLine.split(/\s+/);
  if (!algo || !b64) {
    throw new RpcError(
      ErrorCode.InvalidParams,
      "values.privateKey: could not extract OpenSSH public key",
    );
  }
  const decoded = Buffer.from(b64, "base64");
  if (decoded.length === 0) {
    throw new RpcError(
      ErrorCode.InvalidParams,
      "values.privateKey: public key data is invalid",
    );
  }
  const digest = createHash("sha256")
    .update(decoded)
    .digest("base64")
    .replace(/=+$/, "");
  return {
    publicKey: firstLine.slice(0, 2048),
    fingerprint: `SHA256:${digest}`,
    keyType: sshKeyTypeOf(algo),
  };
}

async function withTempSshDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    await chmod(dir, 0o700);
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeAskpassFiles(
  dir: string,
  passphrase: string,
): Promise<{ askpassFile: string; passFile: string }> {
  const passFile = join(dir, "pass");
  const askpassFile = join(dir, "askpass.sh");
  await writeFile(passFile, passphrase, { mode: 0o600 });
  const escaped = passFile.replace(/'/g, "'\\''");
  await writeFile(askpassFile, `#!/bin/sh\nexec cat '${escaped}'\n`, {
    mode: 0o700,
  });
  return { askpassFile, passFile };
}

/** Run a child process asynchronously with timeout, optional abort signal, and safe pipe drain. */
async function runProcess(
  cmd: string[],
  opts: {
    stdin?: Uint8Array | "ignore";
    env?: Record<string, string | undefined>;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}> {
  const proc = Bun.spawn(cmd, {
    stdin: opts.stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...(opts.env ? { env: opts.env } : {}),
  });
  let timedOut = false;
  let aborted = false;
  const kill = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, opts.timeoutMs);
  const onAbort = () => {
    aborted = true;
    kill();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) onAbort();
  try {
    const stdoutPromise = new Response(proc.stdout).text();
    const stderrPromise = new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    const pipes = Promise.all([stdoutPromise, stderrPromise]);
    const [stdout, stderr] =
      timedOut || aborted
        ? await Promise.race([
            pipes,
            new Promise<[string, string]>((resolve) =>
              setTimeout(() => resolve(["", ""]), 100),
            ),
          ])
        : await pipes;
    return { exitCode, stdout, stderr, timedOut, aborted };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Validate an SSH private key (and optional passphrase) asynchronously via `ssh-keygen -y`
 * inside an ephemeral `0o700` directory, returning normalized private key & public metadata.
 */
export async function inspectSshPrivateKey(
  privateKey: string,
  passphrase?: string,
  sshKeygenBin = "ssh-keygen",
  logger?: Logger,
): Promise<{
  privateKey: string;
  publicKey: string;
  fingerprint: string;
  keyType: string;
}> {
  const normalized = normalizeSshPrivateKey(privateKey, logger);
  return withTempSshDir("boky-ssh-key-", async (dir) => {
    const keyFile = join(dir, "id_key");
    await writeFile(keyFile, normalized, { mode: 0o600 });

    const res =
      passphrase !== undefined
        ? await (async () => {
            const { askpassFile } = await writeAskpassFiles(dir, passphrase);
            return runProcess([sshKeygenBin, "-y", "-f", keyFile], {
              timeoutMs: 5_000,
              env: {
                ...process.env,
                DISPLAY: "none",
                SSH_ASKPASS: askpassFile,
                SSH_ASKPASS_REQUIRE: "force",
              },
            });
          })()
        : await runProcess([sshKeygenBin, "-y", "-P", "", "-f", keyFile], {
            timeoutMs: 5_000,
          });

    if (res.exitCode !== 0 || res.timedOut) {
      const errText = res.stderr.toLowerCase();
      if (errText.includes("passphrase") || errText.includes("decrypt")) {
        if (passphrase === undefined) {
          rejectSshKey(
            logger,
            "passphrase_required",
            "values.passphrase",
            "this private key requires a passphrase",
          );
        }
        rejectSshKey(
          logger,
          "passphrase_incorrect",
          "values.passphrase",
          "incorrect passphrase for this private key",
        );
      }
      if (
        normalized.startsWith("-----BEGIN DSA PRIVATE KEY-----") ||
        errText.includes("unknown key type") ||
        errText.includes("unsupported") ||
        errText.includes("ssh-dss")
      ) {
        rejectSshKey(
          logger,
          "unsupported_key_type",
          "values.privateKey",
          "unsupported SSH key type",
        );
      }
      rejectSshKey(
        logger,
        "parse_failed",
        "values.privateKey",
        "could not parse SSH private key",
      );
    }

    return { privateKey: normalized, ...fingerprintOfPublicKey(res.stdout) };
  });
}

/** Generate a fresh Ed25519 SSH keypair asynchronously inside an ephemeral `0o700` directory. */
export async function generateSshKeypair(
  comment?: string,
  sshKeygenBin = "ssh-keygen",
): Promise<{
  privateKey: string;
  publicKey: string;
  fingerprint: string;
  keyType: string;
}> {
  const safeComment =
    (comment ?? "bokybot")
      .replace(/[^a-zA-Z0-9._@:-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "bokybot";
  return withTempSshDir("boky-ssh-gen-", async (dir) => {
    const keyFile = join(dir, "id_ed25519");
    const res = await runProcess(
      [
        sshKeygenBin,
        "-t",
        "ed25519",
        "-N",
        "",
        "-C",
        safeComment,
        "-f",
        keyFile,
        "-q",
      ],
      { timeoutMs: 10_000 },
    );
    if (res.exitCode !== 0 || res.timedOut) {
      throw new RpcError(
        ErrorCode.Internal,
        "vault.ssh.generate: ssh-keygen could not create an Ed25519 keypair",
      );
    }
    const [privRaw, pubRaw] = await Promise.all([
      readFile(keyFile, "utf8"),
      readFile(`${keyFile}.pub`, "utf8"),
    ]);
    return {
      privateKey: normalizeSshPrivateKey(privRaw),
      ...fingerprintOfPublicKey(pubRaw),
    };
  });
}

function splitHostPort(host: string): { hostname: string; port?: number } {
  const colon = host.lastIndexOf(":");
  if (colon === -1) return { hostname: host.toLowerCase() };
  const port = Number(host.slice(colon + 1));
  return {
    hostname: host.slice(0, colon).toLowerCase(),
    ...(Number.isInteger(port) && port > 0 ? { port } : {}),
  };
}

/** Check whether `(hostname, port)` satisfies an item's optional `hosts` allowlist. */
export function sshHostAllowed(
  allowedHosts: readonly string[] | undefined,
  hostname: string,
  port: number,
): boolean {
  if (!allowedHosts || allowedHosts.length === 0) return true;
  const targetHost = hostname.toLowerCase();
  return allowedHosts.some((entry) => {
    const parsed = splitHostPort(entry);
    if (parsed.hostname !== targetHost) return false;
    return parsed.port === undefined || parsed.port === port;
  });
}

function sshSecretNeedles(values: {
  privateKey?: string | undefined;
  passphrase?: string | undefined;
  password?: string | undefined;
  sudoPassword?: string | undefined;
}): string[] {
  const keyLines =
    values.privateKey !== undefined
      ? [
          values.privateKey,
          values.privateKey.replace(/\n$/, ""),
          ...values.privateKey
            .replace(/\r\n?/g, "\n")
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l.length >= 12 && !l.startsWith("-----")),
        ]
      : [];
  return [
    ...keyLines,
    ...(values.passphrase !== undefined ? [values.passphrase] : []),
    ...(values.password !== undefined ? [values.password] : []),
    ...(values.sudoPassword !== undefined ? [values.sudoPassword] : []),
  ];
}

/** Scrub private key material, passphrase, password, and sudo password from text. */
export function scrubSshText(
  logger: Logger,
  text: string,
  values: {
    privateKey?: string | undefined;
    passphrase?: string | undefined;
    password?: string | undefined;
    sudoPassword?: string | undefined;
  },
): string {
  return scrubValues(logger, text, ...sshSecretNeedles(values));
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// Keep zero single-quote characters in this script body because `wrapRemoteSudoCommand` embeds it inside `'...'`.
const REMOTE_SUDO_WRAPPER_SCRIPT = [
  '_boky_d=""',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
  'for _boky_base in "${TMPDIR:-/tmp}" "${HOME:-.}"; do',
  '  _boky_cand="$(mktemp -d "$_boky_base/boky-sudo.XXXXXX" 2>/dev/null)" || continue',
  '  chmod 700 "$_boky_cand" 2>/dev/null || { rm -rf "$_boky_cand"; continue; }',
  '  printf "%s\\n" "#!/bin/sh" "exit 0" > "$_boky_cand/probe" 2>/dev/null &&',
  '    chmod 700 "$_boky_cand/probe" 2>/dev/null &&',
  '    "$_boky_cand/probe" >/dev/null 2>&1 &&',
  '    { rm -f "$_boky_cand/probe"; _boky_d="$_boky_cand"; break; }',
  '  rm -rf "$_boky_cand"',
  "done",
  '[ -n "$_boky_d" ] || exit 1',
  '_boky_cleanup() { [ -n "$_boky_d" ] && rm -rf "$_boky_d"; }',
  "trap _boky_cleanup EXIT INT TERM HUP",
  "umask 077",
  'IFS= read -r _boky_pw || { echo "bokybot: failed reading sudo password" >&2; exit 1; }',
  'printf "%s\\n" "$_boky_pw" > "$_boky_d/p"',
  "unset _boky_pw",
  'cat <<\\EOF > "$_boky_d/askpass"',
  "#!/bin/sh",
  'cat -- "$(dirname "$0")/p"',
  "EOF",
  'cat <<\\EOF > "$_boky_d/sudo"',
  "#!/bin/sh",
  '_self="$(dirname "$0")"',
  '_old_ifs="$IFS"',
  "IFS=:",
  '_real=""',
  "for _dir in $PATH; do",
  '  [ "$_dir" = "$_self" ] && continue',
  '  [ -x "$_dir/sudo" ] && [ ! -d "$_dir/sudo" ] && { _real="$_dir/sudo"; break; }',
  "done",
  'IFS="$_old_ifs"',
  '[ -n "$_real" ] || _real="/usr/bin/sudo"',
  "_has_flag=0",
  "_skip_next=0",
  'for _arg in "$@"; do',
  '  if [ "$_skip_next" -eq 1 ]; then',
  "    _skip_next=0",
  "    continue",
  "  fi",
  '  case "$_arg" in',
  "    --) break ;;",
  "    -A|-S|-n|-V|-K|--askpass|--stdin|--non-interactive|--help|--version|--remove-timestamp)",
  "      _has_flag=1",
  "      ;;",
  "    -[ughpCDRTUrtac]|--user|--group|--host|--prompt|--close-from|--chdir|--chroot|--command-timeout|--other-user|--role|--type|--auth-type|--login-class)",
  "      _skip_next=1",
  "      ;;",
  "    -[ughpCDRTUrtac]*)",
  "      ;;",
  "    -*)",
  '      case "$_arg" in',
  "        --*) ;;",
  "        *[ASn]*) _has_flag=1 ;;",
  "      esac",
  "      ;;",
  "    *) break ;;",
  "  esac",
  "done",
  'if [ "$_has_flag" -eq 1 ]; then',
  '  exec "$_real" "$@"',
  "else",
  '  exec "$_real" -A "$@"',
  "fi",
  "EOF",
  'chmod 700 "$_boky_d/askpass" "$_boky_d/sudo"',
  'export SUDO_ASKPASS="$_boky_d/askpass"',
  'export PATH="$_boky_d:$PATH"',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
  '_boky_sh="${SHELL:-/bin/sh}"',
  '[ -x "$_boky_sh" ] || _boky_sh=/bin/sh',
  '"$_boky_sh" -c "$1" </dev/null',
  "_boky_rc=$?",
  "_boky_cleanup",
  'exit "$_boky_rc"',
].join("\n");

/**
 * Wrap a remote command so `sudo` reads a single-line password from stdin via an ephemeral
 * `SUDO_ASKPASS` helper (`sudo -A`), never embedding the password in shell arguments or argv.
 */
export function wrapRemoteSudoCommand(command: string): string {
  return `sh -c ${shellSingleQuote(REMOTE_SUDO_WRAPPER_SCRIPT)} _ ${shellSingleQuote(command)}`;
}

/** Sanitize a userId into a single path segment for tenant-isolated `known_hosts` storage. */
function safeUserSegment(userId: UserId): string {
  const cleaned = userId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".."
    ? cleaned
    : "unknown";
}

export interface VaultSshOptions {
  items: Pick<VaultItems, "resolveForBot"> &
    Partial<Pick<VaultItems, "sshSudoForBot" | "peek" | "list">>;
  audit: Pick<AuditRepo, "open" | "close">;
  dataDir: string;
  knownHostsPath?: string | undefined;
  sshBin?: string | undefined;
  /** Optional DNS lookup override (defaults to `defaultLookup`). */
  lookup?: Lookup | undefined;
  /** Whether `userId` is the Hub owner (may reach private/LAN SSH targets; defaults to false). */
  isOwner?: ((userId: UserId) => boolean) | undefined;
  logger: Logger;
  now?: () => number;
}

export function createVaultSsh(options: VaultSshOptions) {
  const now = options.now ?? Date.now;
  const sshBin = options.sshBin ?? "ssh";
  const lookup = options.lookup ?? defaultLookup;
  const knownHostsFor = (userId: UserId): string =>
    options.knownHostsPath ??
    join(options.dataDir, "ssh", safeUserSegment(userId), "known_hosts");

  const params = z
    .object({
      item: SecretHandle,
      host: SecretHost,
      user: SshUsername.optional(),
      port: z.number().int().min(1).max(65_535).optional(),
      sudoItem: SecretHandle.optional(),
      command: z.string().min(1).max(MAX_SSH_COMMAND_CHARS),
      timeoutMs: z.number().int().min(1_000).max(MAX_SSH_TIMEOUT_MS).optional(),
    })
    .strict();

  const tool: HubTool = {
    def: defineTool({
      name: VAULT_SSH_TOOL,
      description: [
        "Run a remote shell command over SSH from the Hub using an `ssh_key` item or an",
        "SSH-enabled `sudo` item in the user's Secret Vault (private key or username +",
        "password), without revealing keys, passphrases, or passwords. Find handles with",
        "`vault_list`. Pass `item`, `host` (optional `:port`), optional `user` (defaults",
        "to the item's `sshUsername`), optional `port` (default 22), optional `sudoItem`",
        "(another `sudo` handle if not attached to `item` or auto-matched by host), and",
        "`command`. When `command` runs `sudo`, the Hub injects the configured remote sudo",
        "password cleanly via `SUDO_ASKPASS`; all outputs are scrubbed of secrets.",
      ].join(" "),
      params,
      targetable: false,
      risk: "exec",
      egress: true,
    }),
    source: "shell",
    summarize(args, userId) {
      const handle = typeof args.item === "string" ? args.item : undefined;
      const item =
        handle !== undefined
          ? (options.items.peek?.(userId, handle) ??
            options.items.list?.(userId).find((i) => i.id === handle) ??
            null)
          : null;
      const meta = item
        ? {
            name: stripInvisible(item.name),
            ...(item.sshUsername !== undefined
              ? { sshUsername: stripInvisible(item.sshUsername) }
              : {}),
          }
        : null;
      return vaultSshSummary(
        args,
        meta,
        isPrivilegedCall({ tool: VAULT_SSH_TOOL, args }),
      );
    },
    async run(raw, ctx): Promise<HubToolResult> {
      const parsed = params.safeParse(raw);
      if (!parsed.success) {
        return toolError(
          "invalid_args",
          `${VAULT_SSH_TOOL}: invalid arguments`,
        );
      }
      const {
        item: handle,
        host,
        user,
        port,
        sudoItem,
        command,
        timeoutMs,
      } = parsed.data;
      const target = splitHostPort(host);
      if (
        port !== undefined &&
        target.port !== undefined &&
        port !== target.port
      ) {
        return toolError(
          "invalid_args",
          `${VAULT_SSH_TOOL}: port conflicts with host:port`,
        );
      }
      const effectivePort = port ?? target.port ?? 22;

      // Egress check: block forbidden/metadata addresses for everyone and private/LAN IPs for non-owners.
      const allowPrivate = options.isOwner?.(ctx.userId) === true;
      const addresses = await resolveHost(target.hostname, lookup);
      if (addresses === null) {
        return toolError(
          "blocked_address",
          `${VAULT_SSH_TOOL}: that host could not be resolved`,
        );
      }
      for (const addr of addresses) {
        const cls = classifyAddress(addr);
        if (cls === "forbidden") {
          return toolError(
            "blocked_address",
            `${VAULT_SSH_TOOL}: that host is a forbidden or link-local address`,
          );
        }
        if ((cls === "private" || cls === "proxy") && !allowPrivate) {
          return toolError(
            "blocked_address",
            `${VAULT_SSH_TOOL}: only the Hub owner may connect to private network hosts`,
          );
        }
      }

      let resolved: VaultUse<"ssh_key"> | VaultUse<"sudo"> =
        options.items.resolveForBot(
          { userId: ctx.userId, bot: ctx.bot },
          handle,
          { type: "ssh_key", tool: VAULT_SSH_TOOL, record: false },
        );
      if (
        "error" in resolved &&
        resolved.error === "that vault item is not an ssh_key item"
      ) {
        resolved = options.items.resolveForBot(
          { userId: ctx.userId, bot: ctx.bot },
          handle,
          { type: "sudo", tool: VAULT_SSH_TOOL, record: false },
        );
      }
      if ("error" in resolved) {
        return toolError(
          "unknown_handle",
          `${VAULT_SSH_TOOL}: ${resolved.error}`,
        );
      }
      const { item, values } = resolved;

      if (values.type === "sudo") {
        if (!item.hosts || item.hosts.length === 0) {
          return toolError(
            "denied",
            `${VAULT_SSH_TOOL}: that sudo password is not enabled for SSH (configure SSH hosts in Secret Vault first)`,
          );
        }
        if (!sshHostAllowed(item.hosts, target.hostname, effectivePort)) {
          return toolError(
            "denied",
            `${VAULT_SSH_TOOL}: that SSH credential is restricted to its allowed hosts`,
          );
        }
        if (/[\r\n]/.test(values.password)) {
          return toolError(
            "ssh_failed",
            `${VAULT_SSH_TOOL}: sudo password must be a single line for SSH`,
          );
        }
      } else if (!sshHostAllowed(item.hosts, target.hostname, effectivePort)) {
        return toolError(
          "denied",
          `${VAULT_SSH_TOOL}: that SSH credential is restricted to its allowed hosts`,
        );
      }

      const effectiveUser = user ?? item.sshUsername;
      if (!effectiveUser) {
        return toolError(
          "invalid_args",
          `${VAULT_SSH_TOOL}: user is required because this SSH credential has no default username`,
        );
      }

      const loginPassword = values.password;
      const isPasswordAuth = loginPassword !== undefined;
      if (
        !isPasswordAuth &&
        values.type === "ssh_key" &&
        values.privateKey === undefined
      ) {
        return toolError(
          "ssh_failed",
          `${VAULT_SSH_TOOL}: SSH credential has no private key or password`,
        );
      }

      let explicitSudo: { item: VaultItem; password: string } | undefined;
      if (sudoItem !== undefined) {
        const sr = options.items.resolveForBot(
          { userId: ctx.userId, bot: ctx.bot },
          sudoItem,
          { type: "sudo", tool: VAULT_SSH_TOOL, record: false },
        );
        if ("error" in sr) {
          return toolError("unknown_handle", `${VAULT_SSH_TOOL}: ${sr.error}`);
        }
        const sItem = sr.item;
        const linkedAllowed =
          sItem.sshItem === handle &&
          (!sItem.hosts ||
            sItem.hosts.length === 0 ||
            sshHostAllowed(sItem.hosts, target.hostname, effectivePort));
        const hostAllowed =
          sItem.hosts !== undefined &&
          sItem.hosts.length > 0 &&
          sshHostAllowed(sItem.hosts, target.hostname, effectivePort);
        if (!linkedAllowed && !hostAllowed) {
          return toolError(
            "denied",
            `${VAULT_SSH_TOOL}: that sudo password is not allowed for this SSH target`,
          );
        }
        if (/[\r\n]/.test(sr.values.password)) {
          return toolError(
            "ssh_failed",
            `${VAULT_SSH_TOOL}: sudo password must be a single line for SSH`,
          );
        }
        explicitSudo = { item: sItem, password: sr.values.password };
      }

      const recorded = options.items.resolveForBot(
        { userId: ctx.userId, bot: ctx.bot },
        handle,
        { type: values.type, tool: VAULT_SSH_TOOL },
      );
      if ("error" in recorded) {
        return toolError(
          "unknown_handle",
          `${VAULT_SSH_TOOL}: ${recorded.error}`,
        );
      }
      if (ctx.signal.aborted) {
        return toolError("aborted", `${VAULT_SSH_TOOL}: aborted`);
      }

      let sudoPassword: string | undefined;
      let sudoHandle: string | undefined;
      if (mentionsSudo(command)) {
        if (explicitSudo !== undefined) {
          if (explicitSudo.item.id !== handle) {
            const srRec = options.items.resolveForBot(
              { userId: ctx.userId, bot: ctx.bot },
              explicitSudo.item.id,
              { type: "sudo", tool: VAULT_SSH_TOOL },
            );
            if ("error" in srRec) {
              return toolError(
                "unknown_handle",
                `${VAULT_SSH_TOOL}: ${srRec.error}`,
              );
            }
            sudoPassword = srRec.values.password;
            sudoHandle = srRec.item.id;
          } else {
            sudoPassword = explicitSudo.password;
            sudoHandle = explicitSudo.item.id;
          }
        } else if (values.type === "sudo") {
          sudoPassword = values.password;
          sudoHandle = item.id;
        } else if (values.sudoPassword !== undefined) {
          sudoPassword = values.sudoPassword;
        } else if (
          values.password !== undefined &&
          item.sudoUsesSshPassword === true
        ) {
          sudoPassword = values.password;
        } else if (options.items.sshSudoForBot) {
          const auto = options.items.sshSudoForBot(
            { userId: ctx.userId, bot: ctx.bot },
            {
              sshItemId: item.id,
              hostname: target.hostname,
              port: effectivePort,
            },
          );
          if (auto && !/[\r\n]/.test(auto.password)) {
            sudoPassword = auto.password;
            sudoHandle = auto.item.id;
          }
        }
      }

      const secretValues = {
        ...(values.type === "ssh_key" && values.privateKey !== undefined
          ? { privateKey: values.privateKey }
          : {}),
        ...(values.type === "ssh_key" && values.passphrase !== undefined
          ? { passphrase: values.passphrase }
          : {}),
        ...(loginPassword !== undefined ? { password: loginPassword } : {}),
        ...(sudoPassword !== undefined ? { sudoPassword } : {}),
      };
      const secretNeedles = sshSecretNeedles(secretValues);

      const knownHostsPath = knownHostsFor(ctx.userId);
      await mkdir(dirname(knownHostsPath), { recursive: true, mode: 0o700 });

      const argsHash = await hashArgs({
        item: handle,
        host: target.hostname,
        port: effectivePort,
        user: effectiveUser,
        ...(sudoItem !== undefined ? { sudoItem } : {}),
        command,
      });
      const auditId = options.audit.open({
        userId: ctx.userId,
        botId: ctx.bot.id,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.callId ? { callId: ctx.callId } : {}),
        tool: VAULT_SSH_TOOL,
        argsHash,
        decision: "approved",
        ts: now(),
        kind: "vault.ssh",
        detail: {
          handle,
          itemType: item.type,
          name: item.name,
          auth: isPasswordAuth ? "password" : "key",
          sudo: sudoPassword !== undefined,
          ...(sudoHandle !== undefined ? { sudoHandle } : {}),
          host: target.hostname,
          port: effectivePort,
          user: effectiveUser,
          command:
            command.length > 4_000 ? `${command.slice(0, 4_000)}…` : command,
        },
      });

      const remoteCommand =
        sudoPassword !== undefined ? wrapRemoteSudoCommand(command) : command;
      const commonArgs = [
        // Never read the Hub host's ~/.ssh/config (ProxyCommand, LocalCommand, IdentityFile).
        "-F",
        "/dev/null",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        `UserKnownHostsFile=${knownHostsPath}`,
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ServerAliveInterval=30",
        "-o",
        "ServerAliveCountMax=3",
        "-p",
        String(effectivePort),
        "--",
        `${effectiveUser}@${target.hostname}`,
        remoteCommand,
      ];

      try {
        return await withTempSshDir("boky-ssh-run-", async (tmpDir) => {
          const env: Record<string, string | undefined> = { ...process.env };
          delete env.SSH_AUTH_SOCK;
          const setAskpass = async (secret: string) => {
            const { askpassFile } = await writeAskpassFiles(tmpDir, secret);
            env.DISPLAY = "none";
            env.SSH_ASKPASS = askpassFile;
            env.SSH_ASKPASS_REQUIRE = "force";
          };

          let authArgs: string[];
          if (loginPassword !== undefined) {
            await setAskpass(loginPassword);
            authArgs = [
              "-o",
              "PubkeyAuthentication=no",
              "-o",
              "PasswordAuthentication=yes",
              "-o",
              "KbdInteractiveAuthentication=yes",
              "-o",
              "PreferredAuthentications=password,keyboard-interactive",
              "-o",
              "NumberOfPasswordPrompts=1",
              "-o",
              "BatchMode=no",
            ];
          } else {
            if (values.type !== "ssh_key" || values.privateKey === undefined) {
              options.audit.close(ctx.userId, auditId, {
                status: "error",
                closedAt: now(),
              });
              return toolError(
                "ssh_failed",
                `${VAULT_SSH_TOOL}: SSH credential has no private key or password`,
              );
            }
            const keyFile = join(tmpDir, "id_key");
            await writeFile(
              keyFile,
              normalizeSshPrivateKey(values.privateKey),
              {
                mode: 0o600,
              },
            );
            if (values.passphrase !== undefined) {
              await setAskpass(values.passphrase);
            }
            authArgs = [
              "-i",
              keyFile,
              "-o",
              "IdentitiesOnly=yes",
              "-o",
              "PreferredAuthentications=publickey",
              "-o",
              values.passphrase !== undefined
                ? "BatchMode=no"
                : "BatchMode=yes",
            ];
          }

          const timeout = timeoutMs ?? DEFAULT_SSH_TIMEOUT_MS;
          const proc = await runProcess([sshBin, ...authArgs, ...commonArgs], {
            stdin:
              sudoPassword !== undefined
                ? new TextEncoder().encode(`${sudoPassword}\n`)
                : "ignore",
            env,
            timeoutMs: timeout,
            signal: ctx.signal,
          });
          const combined =
            proc.stdout.length > 0 && proc.stderr.length > 0
              ? `${proc.stdout.replace(/\n$/, "")}\n${proc.stderr}`
              : proc.stdout || proc.stderr;
          const scrubbed = scrubSshText(options.logger, combined, secretValues);

          if (proc.timedOut) {
            options.audit.close(ctx.userId, auditId, {
              status: "timeout",
              closedAt: now(),
            });
            return {
              status: "error",
              ...clipOutput(scrubbed, LIMITS.toolOutput),
              error: scrubError(
                options.logger,
                {
                  code: "timeout",
                  message: `${VAULT_SSH_TOOL}: command timed out after ${timeout}ms`,
                },
                ...secretNeedles,
              ),
            };
          }
          if (proc.aborted) {
            options.audit.close(ctx.userId, auditId, {
              status: "aborted",
              closedAt: now(),
            });
            return toolError("aborted", `${VAULT_SSH_TOOL}: aborted`);
          }
          if (proc.exitCode !== 0) {
            options.audit.close(ctx.userId, auditId, {
              status: "error",
              closedAt: now(),
            });
            return {
              status: "error",
              ...clipOutput(scrubbed, LIMITS.toolOutput),
              error: scrubError(
                options.logger,
                {
                  code: "exit_nonzero",
                  message: `${VAULT_SSH_TOOL}: ssh exited with code ${proc.exitCode}`,
                },
                ...secretNeedles,
              ),
            };
          }
          options.audit.close(ctx.userId, auditId, {
            status: "ok",
            closedAt: now(),
          });
          return { status: "ok", ...clipOutput(scrubbed, LIMITS.toolOutput) };
        });
      } catch (e) {
        options.audit.close(ctx.userId, auditId, {
          status: "error",
          closedAt: now(),
        });
        const msg =
          e instanceof RpcError
            ? `${VAULT_SSH_TOOL}: ${e.message}`
            : `${VAULT_SSH_TOOL}: could not run ssh`;
        return toolError(
          "ssh_failed",
          scrubSshText(options.logger, msg, secretValues),
        );
      }
    },
  };

  return { tools: [tool] };
}

export type VaultSsh = ReturnType<typeof createVaultSsh>;
