import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  defineTool,
  ErrorCode,
  hashArgs,
  LIMITS,
  RpcError,
  SecretHandle,
  SecretHost,
  SshUsername,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Logger } from "../log.ts";
import { scrubError, scrubValues } from "../secrets/redact.ts";
import type { AuditRepo } from "../storage/index.ts";
import {
  clipOutput,
  type HubTool,
  type HubToolResult,
  toolError,
} from "../tools/types.ts";
import { VAULT_SSH_TOOL } from "./names.ts";
import type { VaultItems } from "./service.ts";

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
 * Clean up pasted line endings, BOM/zero-width chars, stray surrounding text, and
 * whitespace inside the base64 body, re-wrapping cleanly for OpenSSH libcrypto.
 */
export function normalizeSshPrivateKey(raw: string, logger?: Logger): string {
  const cleaned = raw
    .replace(/\uFEFF|[\u200B-\u200D]/g, "")
    .replace(/\r\n?/g, "\n");
  const trimmed = cleaned.trim();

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

  const inner = trimmed.slice(mBegin.index + header.length, endIdx);
  const rawLines = inner
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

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

/** Map OpenSSH key algorithm name to a short human-readable type badge. */
function sshKeyTypeOf(algo: string): string {
  if (algo === "ssh-ed25519") return "ed25519";
  if (algo === "ssh-rsa") return "rsa";
  if (algo.startsWith("ecdsa-sha2-")) return "ecdsa";
  if (algo === "sk-ssh-ed25519@openssh.com") return "sk-ed25519";
  if (algo.startsWith("sk-ecdsa-")) return "sk-ecdsa";
  return "other";
}

/**
 * Derive non-secret public key, SHA-256 OpenSSH fingerprint, and algorithm badge
 * from a single-line OpenSSH public key (`ssh-ed25519 AAAA... comment`).
 */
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
  const parts = firstLine.split(/\s+/);
  const algo = parts[0] ?? "";
  const b64 = parts[1] ?? "";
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

function writeAskpassFiles(
  dir: string,
  passphrase: string,
): { askpassFile: string; passFile: string } {
  const passFile = join(dir, "pass");
  const askpassFile = join(dir, "askpass.sh");
  writeFileSync(passFile, passphrase, { mode: 0o600 });
  const escapedPassPath = passFile.replace(/'/g, "'\\''");
  writeFileSync(askpassFile, `#!/bin/sh\nexec cat '${escapedPassPath}'\n`, {
    mode: 0o700,
  });
  return { askpassFile, passFile };
}

/**
 * Validate an SSH private key (and optional passphrase) using `ssh-keygen -y` inside an
 * ephemeral `0o700` directory, returning normalized private key and public metadata.
 */
export function inspectSshPrivateKey(
  privateKey: string,
  passphrase?: string,
  sshKeygenBin = "ssh-keygen",
  logger?: Logger,
): {
  privateKey: string;
  publicKey: string;
  fingerprint: string;
  keyType: string;
} {
  const normalized = normalizeSshPrivateKey(privateKey, logger);
  const dir = mkdtempSync(join(tmpdir(), "boky-ssh-key-"));
  try {
    chmodSync(dir, 0o700);
    const keyFile = join(dir, "id_key");
    writeFileSync(keyFile, normalized, { mode: 0o600 });

    const res =
      passphrase !== undefined
        ? (() => {
            const { askpassFile } = writeAskpassFiles(dir, passphrase);
            return Bun.spawnSync([sshKeygenBin, "-y", "-f", keyFile], {
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
              timeout: 5_000,
              env: {
                ...process.env,
                DISPLAY: "none",
                SSH_ASKPASS: askpassFile,
                SSH_ASKPASS_REQUIRE: "force",
              },
            });
          })()
        : Bun.spawnSync([sshKeygenBin, "-y", "-P", "", "-f", keyFile], {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            timeout: 5_000,
          });

    if (res.exitCode !== 0) {
      const errText = new TextDecoder().decode(res.stderr).toLowerCase();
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

    const pubOut = new TextDecoder().decode(res.stdout);
    const derived = fingerprintOfPublicKey(pubOut);
    return { privateKey: normalized, ...derived };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Generate a fresh Ed25519 SSH keypair on the Hub inside an ephemeral `0o700` directory.
 */
export function generateSshKeypair(
  comment?: string,
  sshKeygenBin = "ssh-keygen",
): {
  privateKey: string;
  publicKey: string;
  fingerprint: string;
  keyType: string;
} {
  const safeComment =
    (comment ?? "bokybot")
      .replace(/[^a-zA-Z0-9._@:-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "bokybot";
  const dir = mkdtempSync(join(tmpdir(), "boky-ssh-gen-"));
  try {
    chmodSync(dir, 0o700);
    const keyFile = join(dir, "id_ed25519");
    const res = Bun.spawnSync(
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
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
    if (res.exitCode !== 0) {
      throw new RpcError(
        ErrorCode.Internal,
        "vault.ssh.generate: ssh-keygen could not create an Ed25519 keypair",
      );
    }
    const privateKey = normalizeSshPrivateKey(readFileSync(keyFile, "utf8"));
    const derived = fingerprintOfPublicKey(
      readFileSync(`${keyFile}.pub`, "utf8"),
    );
    return { privateKey, ...derived };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  ];
}

/** Scrub private key material (full key, body lines, encodings), passphrase, and password. */
export function scrubSshText(
  logger: Logger,
  text: string,
  values: {
    privateKey?: string | undefined;
    passphrase?: string | undefined;
    password?: string | undefined;
  },
): string {
  return scrubValues(logger, text, ...sshSecretNeedles(values));
}

export interface VaultSshOptions {
  items: Pick<VaultItems, "resolveForBot">;
  audit: Pick<AuditRepo, "open" | "close">;
  dataDir: string;
  knownHostsPath?: string | undefined;
  sshBin?: string | undefined;
  logger: Logger;
  now?: () => number;
}

export function createVaultSsh(options: VaultSshOptions) {
  const now = options.now ?? Date.now;
  const sshBin = options.sshBin ?? "ssh";
  const knownHostsPath =
    options.knownHostsPath ?? join(options.dataDir, "ssh", "known_hosts");

  const params = z
    .object({
      item: SecretHandle,
      host: SecretHost,
      user: SshUsername.optional(),
      port: z.number().int().min(1).max(65_535).optional(),
      command: z.string().min(1).max(MAX_SSH_COMMAND_CHARS),
      timeoutMs: z.number().int().min(1_000).max(MAX_SSH_TIMEOUT_MS).optional(),
    })
    .strict();

  const tool: HubTool = {
    def: defineTool({
      name: VAULT_SSH_TOOL,
      description: [
        "Run a remote shell command over SSH from the Hub using an `ssh_key` item in the",
        "user's Secret Vault (either an SSH private key or SSH username + password",
        "credential), without revealing the key, passphrase, or password. Find the",
        "credential's `vlt_…` handle with `vault_list` (type: `ssh_key`). Pass `item`,",
        "`host` (optional `:port`), optional `user` (defaults to the item's `sshUsername`),",
        "optional `port` (default 22), and `command`. Enforces the item's bot allowlist",
        "and optional `hosts` restriction; outputs are scrubbed of any secret material.",
      ].join(" "),
      params,
      targetable: false,
      risk: "exec",
      egress: true,
    }),
    source: "shell",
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

      const resolved = options.items.resolveForBot(
        { userId: ctx.userId, bot: ctx.bot },
        handle,
        { type: "ssh_key", tool: VAULT_SSH_TOOL, record: false },
      );
      if ("error" in resolved) {
        return toolError(
          "unknown_handle",
          `${VAULT_SSH_TOOL}: ${resolved.error}`,
        );
      }
      const { item, values } = resolved;

      if (!sshHostAllowed(item.hosts, target.hostname, effectivePort)) {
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

      const isPasswordAuth = values.password !== undefined;
      if (!isPasswordAuth && values.privateKey === undefined) {
        return toolError(
          "ssh_failed",
          `${VAULT_SSH_TOOL}: SSH credential has no private key or password`,
        );
      }

      // Now that preflight checks passed, record `lastUsedAt` and `vault.used`.
      const recorded = options.items.resolveForBot(
        { userId: ctx.userId, bot: ctx.bot },
        handle,
        { type: "ssh_key", tool: VAULT_SSH_TOOL },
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

      mkdirSync(dirname(knownHostsPath), { recursive: true, mode: 0o700 });

      const argsHash = await hashArgs({
        item: handle,
        host: target.hostname,
        port: effectivePort,
        user: effectiveUser,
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
          name: item.name,
          auth: isPasswordAuth ? "password" : "key",
          host: target.hostname,
          port: effectivePort,
          user: effectiveUser,
          command:
            command.length > 4_000 ? `${command.slice(0, 4_000)}…` : command,
        },
      });

      const tmpDir = mkdtempSync(join(tmpdir(), "boky-ssh-run-"));
      let timedOut = false;
      let aborted = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      try {
        chmodSync(tmpDir, 0o700);
        const env: Record<string, string | undefined> = { ...process.env };
        delete env.SSH_AUTH_SOCK;

        let sshArgs: string[];
        if (isPasswordAuth) {
          const { askpassFile } = writeAskpassFiles(
            tmpDir,
            values.password as string,
          );
          env.DISPLAY = "none";
          env.SSH_ASKPASS = askpassFile;
          env.SSH_ASKPASS_REQUIRE = "force";
          sshArgs = [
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
            "StrictHostKeyChecking=accept-new",
            "-o",
            `UserKnownHostsFile=${knownHostsPath}`,
            "-o",
            "ConnectTimeout=15",
            "-o",
            "ServerAliveInterval=30",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "BatchMode=no",
            "-p",
            String(effectivePort),
            "--",
            `${effectiveUser}@${target.hostname}`,
            command,
          ];
        } else {
          const keyFile = join(tmpDir, "id_key");
          writeFileSync(
            keyFile,
            normalizeSshPrivateKey(values.privateKey as string),
            {
              mode: 0o600,
            },
          );
          if (values.passphrase !== undefined) {
            const { askpassFile } = writeAskpassFiles(
              tmpDir,
              values.passphrase,
            );
            env.DISPLAY = "none";
            env.SSH_ASKPASS = askpassFile;
            env.SSH_ASKPASS_REQUIRE = "force";
          }
          sshArgs = [
            "-i",
            keyFile,
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "PreferredAuthentications=publickey",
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
            "-o",
            values.passphrase !== undefined ? "BatchMode=no" : "BatchMode=yes",
            "-p",
            String(effectivePort),
            "--",
            `${effectiveUser}@${target.hostname}`,
            command,
          ];
        }

        const proc = Bun.spawn([sshBin, ...sshArgs], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env,
        });

        const timeout = timeoutMs ?? DEFAULT_SSH_TIMEOUT_MS;
        timer = setTimeout(() => {
          timedOut = true;
          try {
            proc.kill("SIGKILL");
          } catch {}
        }, timeout);
        onAbort = () => {
          aborted = true;
          try {
            proc.kill("SIGKILL");
          } catch {}
        };
        ctx.signal.addEventListener("abort", onAbort, { once: true });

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

        const combined =
          stdout.length > 0 && stderr.length > 0
            ? `${stdout.replace(/\n$/, "")}\n${stderr}`
            : stdout || stderr;
        const scrubbed = scrubSshText(options.logger, combined, values);
        const secretNeedles = sshSecretNeedles(values);

        if (timedOut) {
          options.audit.close(ctx.userId, auditId, {
            status: "timeout",
            closedAt: now(),
          });
          const clipped = clipOutput(scrubbed, LIMITS.toolOutput);
          return {
            status: "error",
            ...clipped,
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

        if (aborted) {
          options.audit.close(ctx.userId, auditId, {
            status: "aborted",
            closedAt: now(),
          });
          return toolError("aborted", `${VAULT_SSH_TOOL}: aborted`);
        }

        if (exitCode !== 0) {
          options.audit.close(ctx.userId, auditId, {
            status: "error",
            closedAt: now(),
          });
          const clipped = clipOutput(scrubbed, LIMITS.toolOutput);
          return {
            status: "error",
            ...clipped,
            error: scrubError(
              options.logger,
              {
                code: "exit_nonzero",
                message: `${VAULT_SSH_TOOL}: ssh exited with code ${exitCode}`,
              },
              ...secretNeedles,
            ),
          };
        }

        options.audit.close(ctx.userId, auditId, {
          status: "ok",
          closedAt: now(),
        });
        return {
          status: "ok",
          ...clipOutput(scrubbed, LIMITS.toolOutput),
        };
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
          scrubSshText(options.logger, msg, values),
        );
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort !== undefined) {
          ctx.signal.removeEventListener("abort", onAbort);
        }
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };

  return { tools: [tool] };
}

export type VaultSsh = ReturnType<typeof createVaultSsh>;
