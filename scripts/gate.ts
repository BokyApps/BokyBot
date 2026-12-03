/**
 * RF-07: the local gate as one fail-closed command (🛡).
 *
 * `bun run gate` runs, in the order that fails fastest, what AGENTS.md §3 calls the local
 * gate: `bun run check`, the no-spikes-in-deploy guard (RF-01), the full test suite, the
 * security suite, then the SEC-02 scanners with .github/workflows/security.yml's own pins —
 * gitleaks over the full history, a frozen lockfile, `bun audit`, osv-scanner, and Semgrep
 * in its pinned image. Every step must pass, and a missing scanner is a failure, never a
 * skip.
 *
 * A passing run mints a receipt at `.gate/receipts/<treeHash>.json`, where `treeHash` is
 * `git rev-parse HEAD^{tree}`: the receipt names the exact committed content that passed.
 * The receipt also carries `gateHash`, a SHA-256 over the gate's own definition files, and
 * an HMAC under a key that never leaves the machine — so a receipt is only accepted by
 * `bun run gate --verify` for the same tree, the same gate definition, on the machine that
 * ran it. Code edited after the gate passed, a gate definition quietly weakened, or a
 * receipt edited by hand all fail closed.
 *
 * There is no bypass flag: `--force` and every unknown argument are refused. The one
 * sanctioned exception is a signed override (`.gate/overrides.jsonl`): an Ed25519 signature
 * by a key pinned in `BOKY_GATE_OVERRIDE_PUBKEY` or `.gate/override.pub`, bound to the same
 * `treeHash` and `gateHash`, carrying a reason, an author and an expiry. `--sign-override`
 * mints one.
 *
 * Receipts are local attestation, not proof against a hostile user who can write to the
 * checkout (that user could edit this script). They exist to make honest mistakes loud:
 * merging or deploying from a tree that never passed the gate, or that passed a weaker one.
 *
 *   bun run gate                        run every step, mint a receipt
 *   bun run gate --verify               check this exact tree has a passing receipt
 *   BOKY_GATE_OVERRIDE_PRIVKEY=<pkcs8-base64url> bun run scripts/gate.ts \
 *     --sign-override --reason "why" --author "who" --expires-days 7
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  fromBase64Url,
  keyFingerprint,
  publicKeyBytes,
  sha256Hex,
  sign as signEd25519,
  toBase64Url,
  verify as verifyEd25519,
} from "../packages/protocol/src/signing.ts";

// ── definitions ─────────────────────────────────────────────────────────────────

export const RECEIPT_VERSION: 1 = 1;
export const OVERRIDE_VERSION: 1 = 1;

/**
 * The files the gate's meaning is made of, sorted by path (the order `gateHashOf` hashes
 * them in). Changing any one of them changes `gateHash`, so an old receipt stops verifying
 * against a new gate definition — the exact thing RF-07's "copy an old receipt" abuse case
 * is about. Kept to these five on purpose: everything else that can change a step's meaning
 * is part of the tree the receipt is already bound to via `treeHash`.
 */
export const GATE_FILES = [
  ".gitleaks.toml",
  ".semgrep.yml",
  "biome.json",
  "scripts/gate.ts",
  "tests/deploy/no-spikes.test.ts",
] as const;
export type GateFile = (typeof GATE_FILES)[number];

/** The gate steps in fail-closed order (see the header comment). */
export const STEP_NAMES = [
  "check",
  "no-spikes",
  "tests",
  "security",
  "gitleaks",
  "frozen-lockfile",
  "bun-audit",
  "osv-scanner",
  "semgrep",
] as const;
export type StepName = (typeof STEP_NAMES)[number];

/** Scanner versions pinned in .github/workflows/security.yml (SEC-02). */
export const GITLEAKS_VERSION = "8.30.1";
export const OSV_SCANNER_VERSION = "2.6.0";
export const SEMGREP_VERSION = "1.180.0";

/** The semgrep image pinned by digest in .github/workflows/security.yml (SEC-02). */
export const SEMGREP_IMAGE =
  "docker.io/semgrep/semgrep@sha256:529ee8a277ec8adc5b534d7c74eea0a47e9de21d62852b6ba7ac6ba9566845c3";

const SEMGREP_SCAN_ARGS = [
  "scan",
  "--metrics=off",
  "--disable-version-check",
  "--config",
  ".semgrep.yml",
  "--config",
  "p/typescript",
  "--config",
  "p/javascript",
  "--error",
  "--severity",
  "ERROR",
] as const;

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
// Strict UTC ISO-8601: what Date.toISOString writes, and nothing looser.
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
// 64 bytes base64url = 86 chars, the last one carrying 4 unused bits (see signing.ts).
const SIG_RE = /^[A-Za-z0-9_-]{85}[AQgw]$/;

const KEY_BYTES = 32;
const RECEIPT_KEY_ENV = "BOKY_GATE_RECEIPT_KEY";
const RECEIPT_KEY_FILE = join(".local", "share", "boky", "gate-receipt.key");
const SCANNER_DIR = join(".local", "share", "boky-scanners");

export type Env = Record<string, string | undefined>;

/** Everything a gate run touches the outside world through, injectable for tests. */
export interface GateOptions {
  cwd?: string;
  env?: Env;
  home?: string;
  now?: () => number;
}

// ── small helpers ───────────────────────────────────────────────────────────────

function envOf(opts: GateOptions): Env {
  return opts.env ?? process.env;
}

function homeOf(opts: GateOptions): string {
  return opts.home ?? envOf(opts).HOME ?? homedir();
}

function nowOf(opts: GateOptions): number {
  return opts.now ? opts.now() : Date.now();
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(
  cmd: string[],
  opts: { cwd: string; env: Env; capture: boolean },
): RunResult {
  const [head, ...rest] = cmd;
  if (head === undefined)
    return { status: null, stdout: "", stderr: "empty command" };
  const res = spawnSync(head, rest, {
    cwd: opts.cwd,
    env: opts.env as NodeJS.ProcessEnv,
    encoding: "utf8",
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
  };
}

/** PATH lookup against the *injected* environment, so tests are not hostage to this host. */
function which(name: string, opts: GateOptions): string | null {
  const path = envOf(opts).PATH ?? "";
  if (path === "") return null;
  const found = Bun.which(name, { PATH: path });
  return found;
}

// ── the repository and its state ───────────────────────────────────────────────

function repoRoot(opts: GateOptions): string | null {
  const res = run(["git", "rev-parse", "--show-toplevel"], {
    cwd: opts.cwd ?? process.cwd(),
    env: envOf(opts),
    capture: true,
  });
  if (res.status !== 0) return null;
  const out = res.stdout.trim();
  return out === "" ? null : out;
}

function revParse(rev: string, root: string, opts: GateOptions): string | null {
  const res = run(["git", "rev-parse", rev], {
    cwd: root,
    env: envOf(opts),
    capture: true,
  });
  if (res.status !== 0) return null;
  const out = res.stdout.trim();
  return HEX40.test(out) ? out : null;
}

export type DirtyResult =
  | { ok: true; dirty: boolean }
  | { ok: false; error: string };

/**
 * True when anything besides `.gate/` is uncommitted, staged or untracked (RF-07's
 * clean-tree invariant: a receipt may only name a tree whose bytes are exactly what is on
 * disk, so one cannot test dirty code and claim `HEAD^{tree}` passed). `-z --no-renames`
 * gives NUL-separated, unquoted paths, so a filename that looks like a status column or a
 * path with spaces cannot fake a clean tree.
 */
export function workingTreeDirty(root: string, opts: GateOptions): DirtyResult {
  const res = run(
    [
      "git",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--no-renames",
    ],
    { cwd: root, env: envOf(opts), capture: true },
  );
  if (res.status !== 0) {
    return {
      ok: false,
      error: "git status failed; the gate cannot see the tree it would bind",
    };
  }
  for (const record of res.stdout.split("\0")) {
    if (record === "") continue;
    // "XY <path>" — two status columns, one space, then the raw path.
    const path = record.length > 3 ? record.slice(3) : record;
    if (path === ".gate" || path.startsWith(".gate/")) continue;
    return { ok: true, dirty: true };
  }
  return { ok: true, dirty: false };
}

// ── the gate definition hash ────────────────────────────────────────────────────

/**
 * SHA-256 over the given files sorted by path, each framed as `path \0 byteLength \0`
 * followed by its bytes, so no two different file sets concatenate to the same input
 * (RF-07: "a/b" + "c" can never collide with "a" + "b/c").
 */
export async function gateHashOf(
  entries: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
): Promise<string> {
  const sorted = [...entries].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const entry of sorted) {
    parts.push(
      enc.encode(`${entry.path}\0${entry.bytes.length}\0`),
      entry.bytes,
    );
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    buf.set(part, off);
    off += part.length;
  }
  return sha256Hex(buf);
}

export type GateDefinitionResult =
  | { ok: true; gateHash: string; gateFiles: Record<GateFile, string> }
  | { ok: false; missing: string };

export async function computeGateDefinition(
  root: string,
): Promise<GateDefinitionResult> {
  const entries: Array<{ path: string; bytes: Uint8Array }> = [];
  const gateFiles = {} as Record<GateFile, string>;
  for (const path of GATE_FILES) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(join(root, path)));
    } catch {
      // A gate definition that is not even present cannot be hashed, so nothing can verify.
      return { ok: false, missing: path };
    }
    entries.push({ path, bytes });
    gateFiles[path] = await sha256Hex(bytes);
  }
  return { ok: true, gateHash: await gateHashOf(entries), gateFiles };
}

// ── the receipt key and its HMAC ────────────────────────────────────────────────

export type ReceiptKeyResult =
  | { ok: true; key: Uint8Array }
  | { ok: false; error: string };

export function receiptKeyPath(opts: GateOptions): string {
  return join(homeOf(opts), RECEIPT_KEY_FILE);
}

export async function hmacSha256Hex(
  key: Uint8Array,
  message: string,
): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key as Uint8Array<ArrayBuffer>,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      cryptoKey,
      new TextEncoder().encode(message),
    ),
  );
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The receipt HMAC key: `BOKY_GATE_RECEIPT_KEY` (base64url, 32 bytes) or the local key file.
 * An explicit key that is malformed is an error, not a reason to fall back to the file.
 */
export function loadReceiptKey(opts: GateOptions): ReceiptKeyResult {
  const raw = envOf(opts)[RECEIPT_KEY_ENV];
  if (raw !== undefined && raw !== "") {
    const key = fromBase64Url(raw);
    if (key === null || key.length !== KEY_BYTES) {
      return {
        ok: false,
        error: `${RECEIPT_KEY_ENV} is not 32 bytes of base64url`,
      };
    }
    return { ok: true, key };
  }
  let text: string;
  try {
    text = readFileSync(receiptKeyPath(opts), "utf8");
  } catch {
    return {
      ok: false,
      error:
        `no receipt key: set ${RECEIPT_KEY_ENV} or run \`bun run gate\` once to generate ` +
        receiptKeyPath(opts),
    };
  }
  const key = fromBase64Url(text.trim());
  if (key === null || key.length !== KEY_BYTES) {
    return {
      ok: false,
      error: "the receipt key file does not hold 32 bytes of base64url",
    };
  }
  return { ok: true, key };
}

/** Load the key, or create it (mode 0600) on first mint. */
export function loadOrCreateReceiptKey(opts: GateOptions): ReceiptKeyResult {
  const raw = envOf(opts)[RECEIPT_KEY_ENV];
  if (raw !== undefined && raw !== "") return loadReceiptKey(opts);
  const path = receiptKeyPath(opts);
  if (!existsSync(path)) {
    const key = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${toBase64Url(key)}\n`, { mode: 0o600 });
  }
  return loadReceiptKey(opts);
}

// ── receipts ─────────────────────────────────────────────────────────────────────

export interface ReceiptStep {
  name: StepName;
  status: "pass";
  durationMs: number;
}

export interface Receipt {
  version: typeof RECEIPT_VERSION;
  treeHash: string;
  headSha: string;
  gateHash: string;
  gateFiles: Record<GateFile, string>;
  steps: ReceiptStep[];
  passedAt: string;
  hmac: string;
}

/** The exact bytes the receipt HMAC covers: fixed key order, no formatting freedom. */
export function canonicalReceipt(r: Omit<Receipt, "hmac">): string {
  return JSON.stringify({
    version: r.version,
    treeHash: r.treeHash,
    headSha: r.headSha,
    gateHash: r.gateHash,
    gateFiles: r.gateFiles,
    steps: r.steps.map((s) => ({
      name: s.name,
      status: s.status,
      durationMs: s.durationMs,
    })),
    passedAt: r.passedAt,
  });
}

/**
 * Strict receipt parse: every required field present, well-typed and canonical, no extra
 * keys, every step of the gate accounted for with `status: "pass"`. Anything else is null —
 * a receipt the gate did not mint cannot look like one it did.
 */
export function parseReceipt(text: string): Receipt | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw).sort();
  const expected = [
    "gateFiles",
    "gateHash",
    "headSha",
    "hmac",
    "passedAt",
    "steps",
    "treeHash",
    "version",
  ];
  if (
    keys.length !== expected.length ||
    keys.some((k, i) => k !== expected[i])
  ) {
    return null;
  }
  if (raw.version !== RECEIPT_VERSION) return null;
  if (typeof raw.treeHash !== "string" || !HEX40.test(raw.treeHash))
    return null;
  if (typeof raw.headSha !== "string" || !HEX40.test(raw.headSha)) return null;
  if (typeof raw.gateHash !== "string" || !HEX64.test(raw.gateHash))
    return null;
  if (typeof raw.hmac !== "string" || !HEX64.test(raw.hmac)) return null;
  if (!isPlainObject(raw.gateFiles)) return null;
  const fileKeys = Object.keys(raw.gateFiles).sort();
  if (fileKeys.length !== GATE_FILES.length) return null;
  if (fileKeys.some((k, i) => k !== GATE_FILES[i])) return null;
  const gateFiles = {} as Record<GateFile, string>;
  for (const path of GATE_FILES) {
    const hash = raw.gateFiles[path];
    if (typeof hash !== "string" || !HEX64.test(hash)) return null;
    gateFiles[path] = hash;
  }
  if (!Array.isArray(raw.steps) || raw.steps.length !== STEP_NAMES.length)
    return null;
  const seen = new Set<StepName>();
  const steps: ReceiptStep[] = [];
  for (const s of raw.steps) {
    if (!isPlainObject(s)) return null;
    const stepKeys = Object.keys(s).sort();
    if (
      stepKeys.length !== 3 ||
      stepKeys[0] !== "durationMs" ||
      stepKeys[1] !== "name" ||
      stepKeys[2] !== "status"
    ) {
      return null;
    }
    if (
      typeof s.name !== "string" ||
      !STEP_NAMES.includes(s.name as StepName)
    ) {
      return null;
    }
    const name = s.name as StepName;
    if (seen.has(name)) return null;
    seen.add(name);
    // A receipt is minted only when every step passed, so anything else is a forgery.
    if (s.status !== "pass") return null;
    if (
      typeof s.durationMs !== "number" ||
      !Number.isSafeInteger(s.durationMs) ||
      s.durationMs < 0
    ) {
      return null;
    }
    steps.push({ name, status: "pass", durationMs: s.durationMs });
  }
  if (STEP_NAMES.some((n) => !seen.has(n))) return null;
  if (
    typeof raw.passedAt !== "string" ||
    !ISO_Z.test(raw.passedAt) ||
    Number.isNaN(Date.parse(raw.passedAt))
  ) {
    return null;
  }
  return {
    version: RECEIPT_VERSION,
    treeHash: raw.treeHash,
    headSha: raw.headSha,
    gateHash: raw.gateHash,
    gateFiles,
    steps,
    passedAt: raw.passedAt,
    hmac: raw.hmac,
  };
}

// ── scanner resolution, fail-closed ─────────────────────────────────────────────

export type BinaryResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

export interface ScannerPin {
  readonly args: readonly string[];
  readonly expected: string;
  readonly parse: (output: string) => string | null;
}

export const GITLEAKS_PIN: ScannerPin = {
  args: ["version"],
  expected: GITLEAKS_VERSION,
  // `gitleaks version` prints "8.30.1" (or "v8.30.1").
  parse: (out) => {
    const m = out.trim().match(/^v?(\d+\.\d+\.\d+)$/);
    return m?.[1] ?? null;
  },
};

export const OSV_SCANNER_PIN: ScannerPin = {
  args: ["--version"],
  expected: OSV_SCANNER_VERSION,
  // `osv-scanner --version` prints "osv-scanner version: 2.6.0\n..."
  parse: (out) => {
    const m = out.match(/^osv-scanner version:\s*v?(\d+\.\d+\.\d+)\b/m);
    return m?.[1] ?? null;
  },
};

export const SEMGREP_PIN: ScannerPin = {
  args: ["--version"],
  expected: SEMGREP_VERSION,
  // `semgrep --version` prints "1.180.0" on its own line.
  parse: (out) => {
    const m = out.match(/^v?(\d+\.\d+\.\d+)\s*$/m);
    return m?.[1] ?? null;
  },
};

function verifyScannerVersion(
  name: string,
  binPath: string,
  pin: ScannerPin,
  opts: GateOptions,
): BinaryResult {
  const res = run([binPath, ...pin.args], {
    cwd: opts.cwd ?? process.cwd(),
    env: envOf(opts),
    capture: true,
  });
  if (res.status !== 0) {
    return {
      ok: false,
      error:
        `${name} at ${binPath} failed version check ` +
        `(${pin.args.join(" ")}, exit ${res.status ?? "signal"}); ` +
        `expected pinned ${pin.expected} (see .github/workflows/security.yml)`,
    };
  }
  const actual = pin.parse(res.stdout) ?? pin.parse(res.stderr);
  if (actual !== pin.expected) {
    return {
      ok: false,
      error:
        `${name} at ${binPath} reported version ${actual ?? "unknown"}, ` +
        `expected pinned ${pin.expected} (see .github/workflows/security.yml)`,
    };
  }
  return { ok: true, path: binPath };
}

/**
 * A scanner binary: the `BOKY_*_BIN` override, then the shared pinned scanner dir, then
 * PATH. Every resolved binary is checked against its workflow version pin, and an override
 * that points nowhere (or fails the version check) is an error, never a silent fallback.
 */
export function resolveBinary(
  name: string,
  envVar: string,
  opts: GateOptions & { fallbackDir: string; pin: ScannerPin },
): BinaryResult {
  const override = envOf(opts)[envVar];
  if (override !== undefined && override !== "") {
    if (!isFile(override)) {
      return {
        ok: false,
        error: `${envVar} is set but does not point at a file`,
      };
    }
    return verifyScannerVersion(name, override, opts.pin, opts);
  }
  const fallback = join(opts.fallbackDir, name);
  if (isFile(fallback)) {
    return verifyScannerVersion(name, fallback, opts.pin, opts);
  }
  const onPath = which(name, opts);
  if (onPath !== null) {
    return verifyScannerVersion(name, onPath, opts.pin, opts);
  }
  return {
    ok: false,
    error:
      `no ${name} found: set ${envVar}, install pinned ${name} (${opts.pin.expected}) at ` +
      `${fallback}, or put it on PATH`,
  };
}

export type SemgrepPlan =
  | { kind: "binary"; path: string }
  | { kind: "image"; runtime: string; image: string }
  | { error: string };

/**
 * Semgrep: an explicit `BOKY_SEMGREP_BIN` override (verified against SEMGREP_VERSION),
 * else the digest-pinned container image via podman/docker (as in security.yml), else a
 * local `semgrep` on PATH only if its version matches SEMGREP_VERSION.
 */
export function resolveSemgrep(opts: GateOptions): SemgrepPlan {
  const override = envOf(opts).BOKY_SEMGREP_BIN;
  if (override !== undefined && override !== "") {
    if (!isFile(override)) {
      return { error: "BOKY_SEMGREP_BIN is set but does not point at a file" };
    }
    const verified = verifyScannerVersion(
      "semgrep",
      override,
      SEMGREP_PIN,
      opts,
    );
    if (!verified.ok) return { error: verified.error };
    return { kind: "binary", path: verified.path };
  }
  const runtime = which("podman", opts) ?? which("docker", opts);
  if (runtime !== null) {
    return { kind: "image", runtime, image: SEMGREP_IMAGE };
  }
  const local = which("semgrep", opts);
  if (local !== null) {
    const verified = verifyScannerVersion("semgrep", local, SEMGREP_PIN, opts);
    if (!verified.ok) return { error: verified.error };
    return { kind: "binary", path: verified.path };
  }
  return {
    error:
      "no container runtime (podman or docker) to run the pinned semgrep image and " +
      `no pinned semgrep (${SEMGREP_VERSION}) on PATH; set BOKY_SEMGREP_BIN or install a runtime`,
  };
}

export function scannerDir(opts: GateOptions): string {
  return join(homeOf(opts), SCANNER_DIR);
}

export interface GateStep {
  name: StepName;
  command: string[];
}

/**
 * The nine steps, resolved up front so a missing or mismatched scanner fails before the
 * first minute of tests is spent, not after the last (fail-closed, and fail-fast where it
 * is free).
 */
export function buildSteps(
  root: string,
  opts: GateOptions,
): GateStep[] | { error: string } {
  const gitleaks = resolveBinary("gitleaks", "BOKY_GITLEAKS_BIN", {
    ...opts,
    fallbackDir: scannerDir(opts),
    pin: GITLEAKS_PIN,
  });
  if (!gitleaks.ok) return { error: gitleaks.error };
  const osv = resolveBinary("osv-scanner", "BOKY_OSV_SCANNER_BIN", {
    ...opts,
    fallbackDir: scannerDir(opts),
    pin: OSV_SCANNER_PIN,
  });
  if (!osv.ok) return { error: osv.error };
  const semgrep = resolveSemgrep(opts);
  if ("error" in semgrep) return { error: semgrep.error };
  const semgrepCmd =
    semgrep.kind === "binary"
      ? [semgrep.path, ...SEMGREP_SCAN_ARGS]
      : [
          semgrep.runtime,
          "run",
          "--rm",
          "-v",
          `${root}:/src`,
          "-w",
          "/src",
          semgrep.image,
          "semgrep",
          ...SEMGREP_SCAN_ARGS,
        ];
  return [
    { name: "check", command: ["bun", "run", "check"] },
    {
      name: "no-spikes",
      command: ["bun", "test", "tests/deploy/no-spikes.test.ts"],
    },
    { name: "tests", command: ["bun", "test"] },
    { name: "security", command: ["bun", "test", "tests/security"] },
    {
      // Full history, redacted, with the repo's own rules — as in security.yml.
      name: "gitleaks",
      command: [
        gitleaks.path,
        "detect",
        "--source",
        ".",
        "--config",
        ".gitleaks.toml",
        "--log-opts=--all",
        "--redact",
        "--no-banner",
      ],
    },
    {
      name: "frozen-lockfile",
      command: ["bun", "install", "--frozen-lockfile"],
    },
    { name: "bun-audit", command: ["bun", "audit", "--audit-level=high"] },
    {
      name: "osv-scanner",
      command: [osv.path, "scan", "source", "-L", "bun.lock"],
    },
    { name: "semgrep", command: semgrepCmd },
  ];
}

// ── running the gate ────────────────────────────────────────────────────────────

export type GateOutcome =
  | { ok: true; receiptPath: string; treeHash: string }
  | { ok: false; reason: string };

export async function runGate(opts: GateOptions): Promise<GateOutcome> {
  const root = repoRoot(opts);
  if (root === null) return { ok: false, reason: "not a git repository" };
  const def = await computeGateDefinition(root);
  if (!def.ok) {
    return {
      ok: false,
      reason: `the gate definition is incomplete: ${def.missing} is missing`,
    };
  }
  // Refuse before the minutes of tests, and again before the receipt: the tree the receipt
  // names must be the tree that was tested, for the whole duration of the run.
  const dirtyBefore = workingTreeDirty(root, opts);
  if (!dirtyBefore.ok) return { ok: false, reason: dirtyBefore.error };
  if (dirtyBefore.dirty) {
    return {
      ok: false,
      reason:
        "the working tree is dirty before the steps: something besides .gate/ is " +
        "uncommitted, staged or untracked; commit it, then run the gate",
    };
  }
  const initialTreeHash = revParse("HEAD^{tree}", root, opts);
  const initialHeadSha = revParse("HEAD", root, opts);
  if (initialTreeHash === null || initialHeadSha === null) {
    return { ok: false, reason: "HEAD has no tree to bind a receipt to" };
  }
  const steps = buildSteps(root, opts);
  if ("error" in steps) return { ok: false, reason: steps.error };
  const recorded: ReceiptStep[] = [];
  for (const [i, step] of steps.entries()) {
    process.stderr.write(`gate: [${i + 1}/${steps.length}] ${step.name}\n`);
    const started = nowOf(opts);
    const res = run(step.command, {
      cwd: root,
      env: envOf(opts),
      capture: false,
    });
    const durationMs = nowOf(opts) - started;
    if (res.status !== 0) {
      return {
        ok: false,
        reason: `step ${step.name} failed with exit code ${res.status}; no receipt was minted`,
      };
    }
    recorded.push({ name: step.name, status: "pass", durationMs });
  }
  const dirtyAfter = workingTreeDirty(root, opts);
  if (!dirtyAfter.ok) return { ok: false, reason: dirtyAfter.error };
  if (dirtyAfter.dirty) {
    return {
      ok: false,
      reason:
        "the working tree changed while the gate ran; the receipt would name a tree " +
        "that was not the one tested. Commit the change and run the gate again",
    };
  }
  const treeHash = revParse("HEAD^{tree}", root, opts);
  const headSha = revParse("HEAD", root, opts);
  if (treeHash === null || headSha === null) {
    return { ok: false, reason: "HEAD has no tree to bind a receipt to" };
  }
  if (treeHash !== initialTreeHash || headSha !== initialHeadSha) {
    return {
      ok: false,
      reason:
        "HEAD or its tree changed while the gate ran; the receipt would name a commit " +
        "that was not the one tested. Run the gate again on the final commit",
    };
  }
  const defAfter = await computeGateDefinition(root);
  if (!defAfter.ok || defAfter.gateHash !== def.gateHash) {
    return {
      ok: false,
      reason:
        "the gate definition changed while the gate ran; run the gate again",
    };
  }
  const key = loadOrCreateReceiptKey(opts);
  if (!key.ok) return { ok: false, reason: key.error };
  const receipt: Receipt = {
    version: RECEIPT_VERSION,
    treeHash,
    headSha,
    gateHash: def.gateHash,
    gateFiles: def.gateFiles,
    steps: recorded,
    passedAt: new Date(nowOf(opts)).toISOString(),
    hmac: "",
  };
  receipt.hmac = await hmacSha256Hex(key.key, canonicalReceipt(receipt));
  const receiptPath = join(root, ".gate", "receipts", `${treeHash}.json`);
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return { ok: true, receiptPath, treeHash };
}

// ── signed overrides ─────────────────────────────────────────────────────────────

export interface OverrideEntry {
  version: typeof OVERRIDE_VERSION;
  treeHash: string;
  gateHash: string;
  reason: string;
  author: string;
  timestamp: string;
  expiresAt: string;
  signature: string;
}

const OVERRIDE_KEYS = [
  "author",
  "expiresAt",
  "gateHash",
  "reason",
  "signature",
  "timestamp",
  "treeHash",
  "version",
] as const;

/**
 * The exact bytes an override's signature covers. Reason and author are single-line, so
 * the newline framing is unambiguous (parseOverrideLine enforces that).
 */
export function overridePayload(e: Omit<OverrideEntry, "signature">): string {
  return [
    `boky-gate-override/${OVERRIDE_VERSION}`,
    e.treeHash,
    e.gateHash,
    e.reason,
    e.author,
    e.timestamp,
    e.expiresAt,
  ].join("\n");
}

/**
 * True for a newline, carriage return or any other control character: reason and author
 * are single-line fields inside the newline-framed payload an override signs, so a control
 * character would let two different payloads share one signature.
 */
function hasControlChar(s: string): boolean {
  for (const c of s) {
    const code = c.codePointAt(0);
    if (code !== undefined && (code <= 0x1f || code === 0x7f)) return true;
  }
  return false;
}

/**
 * Strict override parse, on the same terms as a receipt. Reasons and authors are
 * single-line and length-capped: they are signed as newline-framed fields, and a book-length
 * "reason" is an abuse of the escape hatch, not an explanation.
 */
export function parseOverrideLine(line: string): OverrideEntry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw).sort();
  if (
    keys.length !== OVERRIDE_KEYS.length ||
    keys.some((k, i) => k !== OVERRIDE_KEYS[i])
  ) {
    return null;
  }
  if (raw.version !== OVERRIDE_VERSION) return null;
  if (typeof raw.treeHash !== "string" || !HEX40.test(raw.treeHash))
    return null;
  if (typeof raw.gateHash !== "string" || !HEX64.test(raw.gateHash))
    return null;
  if (typeof raw.signature !== "string" || !SIG_RE.test(raw.signature))
    return null;
  if (
    typeof raw.reason !== "string" ||
    raw.reason.length === 0 ||
    raw.reason.length > 500
  ) {
    return null;
  }
  if (hasControlChar(raw.reason)) return null;
  if (
    typeof raw.author !== "string" ||
    raw.author.length === 0 ||
    raw.author.length > 100
  ) {
    return null;
  }
  if (hasControlChar(raw.author)) return null;
  for (const field of ["timestamp", "expiresAt"] as const) {
    if (typeof raw[field] !== "string") return null;
    if (!ISO_Z.test(raw[field]) || Number.isNaN(Date.parse(raw[field])))
      return null;
  }
  if (typeof raw.timestamp !== "string" || typeof raw.expiresAt !== "string") {
    return null;
  }
  return {
    version: OVERRIDE_VERSION,
    treeHash: raw.treeHash,
    gateHash: raw.gateHash,
    reason: raw.reason,
    author: raw.author,
    timestamp: raw.timestamp,
    expiresAt: raw.expiresAt,
    signature: raw.signature,
  };
}

export type OverrideLookup =
  | { ok: true; entry: OverrideEntry }
  | { ok: false; error: string };

/** The override key: `BOKY_GATE_OVERRIDE_PUBKEY`, or `.gate/override.pub`. */
export function overridePubkey(root: string, opts: GateOptions): string | null {
  const envKey = envOf(opts).BOKY_GATE_OVERRIDE_PUBKEY;
  if (envKey !== undefined && envKey !== "") return envKey;
  const file = join(root, ".gate", "override.pub");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  // Exactly one key, or the pin is ambiguous and no override is accepted.
  const only = lines[0];
  return lines.length === 1 && only !== undefined ? only : null;
}

const OVERRIDES_MAX_BYTES = 1 << 20;

/**
 * The one sanctioned way a tree without a receipt may pass `--verify`: a signed entry in
 * `.gate/overrides.jsonl` matching this exact `treeHash` and `gateHash`, unexpired, signed
 * by the pinned key. Unsigned, forged, stale, or mismatched entries are all just absent.
 */
export async function findValidOverride(
  root: string,
  treeHash: string,
  gateHash: string,
  opts: GateOptions,
): Promise<OverrideLookup> {
  const pubkey = overridePubkey(root, opts);
  if (pubkey === null) {
    return {
      ok: false,
      error:
        "no override key is pinned (BOKY_GATE_OVERRIDE_PUBKEY or .gate/override.pub), " +
        "so no override can be accepted",
    };
  }
  if (publicKeyBytes(pubkey) === null) {
    return {
      ok: false,
      error: "the pinned override key is not a valid Ed25519 public key",
    };
  }
  const file = join(root, ".gate", "overrides.jsonl");
  let text: string;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile())
      return {
        ok: false,
        error: ".gate/overrides.jsonl is not a regular file",
      };
    if (stat.size > OVERRIDES_MAX_BYTES) {
      return { ok: false, error: ".gate/overrides.jsonl is too large to read" };
    }
    text = readFileSync(file, "utf8");
  } catch {
    return { ok: false, error: "no signed override matches this tree" };
  }
  const now = nowOf(opts);
  let best: OverrideEntry | null = null;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const entry = parseOverrideLine(line);
    if (entry === null) continue;
    if (entry.treeHash !== treeHash || entry.gateHash !== gateHash) continue;
    if (Date.parse(entry.timestamp) > now) continue; // future-dated: refuse
    if (Date.parse(entry.expiresAt) <= now) continue; // expired: refuse
    const signed = await verifyEd25519(
      pubkey,
      new TextEncoder().encode(overridePayload(entry)),
      entry.signature,
    );
    if (!signed) continue;
    if (best === null || entry.expiresAt > best.expiresAt) best = entry;
  }
  if (best === null) {
    return {
      ok: false,
      error:
        "no signed, unexpired override matches this tree and gate definition",
    };
  }
  return { ok: true, entry: best };
}

// ── verifying ────────────────────────────────────────────────────────────────────

export type VerifyOutcome =
  | { ok: true; via: "receipt"; treeHash: string }
  | { ok: true; via: "override"; entry: OverrideEntry }
  | { ok: false; reason: string };

export async function verifyGate(opts: GateOptions): Promise<VerifyOutcome> {
  const root = repoRoot(opts);
  if (root === null) return { ok: false, reason: "not a git repository" };
  const dirty = workingTreeDirty(root, opts);
  if (!dirty.ok) return { ok: false, reason: dirty.error };
  if (dirty.dirty) {
    return {
      ok: false,
      reason:
        "the working tree is dirty: a receipt says a commit passed, not whatever is " +
        "on disk now; commit or discard the changes first",
    };
  }
  const treeHash = revParse("HEAD^{tree}", root, opts);
  if (treeHash === null) {
    return {
      ok: false,
      reason: "HEAD has no tree to verify a receipt against",
    };
  }
  const def = await computeGateDefinition(root);
  if (!def.ok) {
    return {
      ok: false,
      reason: `the gate definition is incomplete: ${def.missing} is missing`,
    };
  }
  const receiptOutcome = await verifyReceipt(
    root,
    treeHash,
    def.gateHash,
    opts,
  );
  if (receiptOutcome.ok) return { ok: true, via: "receipt", treeHash };
  const override = await findValidOverride(root, treeHash, def.gateHash, opts);
  if (override.ok) return { ok: true, via: "override", entry: override.entry };
  return { ok: false, reason: `${receiptOutcome.reason}; ${override.error}` };
}

type ReceiptVerifyOutcome = { ok: true } | { ok: false; reason: string };

async function verifyReceipt(
  root: string,
  treeHash: string,
  gateHash: string,
  opts: GateOptions,
): Promise<ReceiptVerifyOutcome> {
  const path = join(root, ".gate", "receipts", `${treeHash}.json`);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return { ok: false, reason: "no receipt exists for this tree" };
  }
  // A symlink can point a "receipt" at any file in the world; only what the gate wrote counts.
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return {
      ok: false,
      reason: "the receipt for this tree is not a regular file",
    };
  }
  if (stat.size > OVERRIDES_MAX_BYTES) {
    return {
      ok: false,
      reason: "the receipt for this tree is too large to be one",
    };
  }
  let receipt: Receipt | null;
  try {
    receipt = parseReceipt(readFileSync(path, "utf8"));
  } catch {
    return { ok: false, reason: "the receipt for this tree cannot be read" };
  }
  if (receipt === null) {
    return {
      ok: false,
      reason:
        "the receipt for this tree does not parse (corrupt, or not minted by the gate)",
    };
  }
  const key = loadReceiptKey(opts);
  if (!key.ok) return { ok: false, reason: key.error };
  const hmac = await hmacSha256Hex(key.key, canonicalReceipt(receipt));
  if (hmac !== receipt.hmac) {
    return {
      ok: false,
      reason: "the receipt does not verify against this machine's receipt key",
    };
  }
  if (receipt.treeHash !== treeHash) {
    return { ok: false, reason: "the receipt names a different tree" };
  }
  if (receipt.gateHash !== gateHash) {
    return {
      ok: false,
      reason:
        "the gate definition has changed since the receipt was minted (gateHash mismatch)",
    };
  }
  return { ok: true };
}

// ── --sign-override ──────────────────────────────────────────────────────────────

export interface SignOverrideArgs {
  reason: string;
  author: string;
  expiresDays: number;
}

export function parseSignOverrideArgs(
  argv: string[],
): SignOverrideArgs | { error: string } {
  const out: Partial<SignOverrideArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === undefined || value === undefined) {
      return { error: `${flag ?? "missing"} needs a value` };
    }
    if (flag === "--reason") {
      if (value.length === 0 || value.length > 500 || hasControlChar(value))
        return { error: "--reason must be 1-500 single-line characters" };
      out.reason = value;
    } else if (flag === "--author") {
      if (value.length === 0 || value.length > 100 || hasControlChar(value))
        return { error: "--author must be 1-100 single-line characters" };
      out.author = value;
    } else if (flag === "--expires-days") {
      const days = Number(value);
      if (
        !/^\d+$/.test(value) ||
        !Number.isSafeInteger(days) ||
        days < 1 ||
        days > 365
      ) {
        return { error: "--expires-days must be an integer from 1 to 365" };
      }
      out.expiresDays = days;
    } else {
      return { error: `unknown flag ${flag}` };
    }
    i++;
  }
  if (out.reason === undefined) return { error: "--reason is required" };
  if (out.author === undefined) return { error: "--author is required" };
  return {
    reason: out.reason,
    author: out.author,
    expiresDays: out.expiresDays ?? 7,
  };
}

/**
 * Mints a signed override for the *current* tree and gate definition. The tree must be
 * clean, because `--verify` only accepts overrides on a clean tree — an override minted for
 * a dirty state could never be used, and minting it would only be confusing.
 */
export async function signOverride(
  args: SignOverrideArgs,
  opts: GateOptions,
): Promise<{ ok: true; message: string } | { ok: false; reason: string }> {
  const root = repoRoot(opts);
  if (root === null) return { ok: false, reason: "not a git repository" };
  const dirty = workingTreeDirty(root, opts);
  if (!dirty.ok) return { ok: false, reason: dirty.error };
  if (dirty.dirty) {
    return {
      ok: false,
      reason:
        "the working tree is dirty: overrides are bound to committed trees, like receipts",
    };
  }
  const treeHash = revParse("HEAD^{tree}", root, opts);
  if (treeHash === null)
    return { ok: false, reason: "HEAD has no tree to bind an override to" };
  const def = await computeGateDefinition(root);
  if (!def.ok) {
    return {
      ok: false,
      reason: `the gate definition is incomplete: ${def.missing} is missing`,
    };
  }
  const rawKey = envOf(opts).BOKY_GATE_OVERRIDE_PRIVKEY;
  if (rawKey === undefined || rawKey === "") {
    return {
      ok: false,
      reason:
        "set BOKY_GATE_OVERRIDE_PRIVKEY to an Ed25519 pkcs8 key, base64url",
    };
  }
  const keyBytes = fromBase64Url(rawKey);
  if (keyBytes === null)
    return { ok: false, reason: "BOKY_GATE_OVERRIDE_PRIVKEY is not base64url" };
  let privateKey: CryptoKey;
  try {
    privateKey = await crypto.subtle.importKey(
      "pkcs8",
      keyBytes as Uint8Array<ArrayBuffer>,
      { name: "Ed25519" },
      // Extractable so the public half can be printed for pinning below.
      true,
      ["sign"],
    );
  } catch {
    return {
      ok: false,
      reason: "BOKY_GATE_OVERRIDE_PRIVKEY is not an Ed25519 pkcs8 key",
    };
  }
  const now = nowOf(opts);
  const unsigned = {
    version: OVERRIDE_VERSION,
    treeHash,
    gateHash: def.gateHash,
    reason: args.reason,
    author: args.author,
    timestamp: new Date(now).toISOString(),
    expiresAt: new Date(now + args.expiresDays * 86_400_000).toISOString(),
  };
  const signature = await signEd25519(
    privateKey,
    new TextEncoder().encode(overridePayload(unsigned)),
  );
  const entry: OverrideEntry = { ...unsigned, signature };
  const file = join(root, ".gate", "overrides.jsonl");
  mkdirSync(join(root, ".gate"), { recursive: true });
  // WebCrypto cannot export "spki" from a private handle; the OKP JWK carries the public
  // half as `x` (raw 32 bytes, base64url — the format publicKeyBytes expects).
  const jwk = (await crypto.subtle.exportKey("jwk", privateKey)) as {
    x?: string;
  };
  if (jwk.x === undefined) {
    return {
      ok: false,
      reason: "the private key's public half could not be derived",
    };
  }
  const publicKey = jwk.x;
  const fingerprint = await keyFingerprint(publicKey);
  writeFileSync(file, `${JSON.stringify(entry)}\n`, { flag: "a" });
  return {
    ok: true,
    message:
      `override signed for tree ${treeHash.slice(0, 12)} (key ${fingerprint}), ` +
      `valid until ${entry.expiresAt}\n` +
      `gate: pin the public key on machines that must accept it: ${publicKey}\n` +
      "gate: (BOKY_GATE_OVERRIDE_PUBKEY or .gate/override.pub)",
  };
}

// ── the CLI ──────────────────────────────────────────────────────────────────────

function usage(): string {
  return [
    "usage:",
    "  bun run gate                                      run every step, mint a receipt",
    "  bun run gate --verify                             check this exact tree passed",
    "  bun run scripts/gate.ts --sign-override --reason <why> --author <who>",
    "                                                   [--expires-days <1-365>]  (needs",
    "                                                   BOKY_GATE_OVERRIDE_PRIVKEY)",
    "",
    "There is no bypass: --force, --skip-gate and every other flag are refused. A failing",
    "--verify accepts only a signed override in .gate/overrides.jsonl (see --sign-override).",
  ].join("\n");
}

export async function cli(argv: string[], opts: GateOptions): Promise<number> {
  if (argv.length === 0) {
    const result = await runGate(opts);
    if (result.ok) {
      process.stdout.write(`gate: passed; receipt at ${result.receiptPath}\n`);
      return 0;
    }
    process.stderr.write(`gate: ${result.reason}\n`);
    return 1;
  }
  if (argv.length === 1 && argv[0] === "--verify") {
    const result = await verifyGate(opts);
    if (result.ok && result.via === "receipt") {
      process.stdout.write(
        `gate: verified: tree ${result.treeHash.slice(0, 12)} has a passing receipt\n`,
      );
      return 0;
    }
    if (result.ok && result.via === "override") {
      process.stderr.write(
        `gate: *** VERIFIED BY OVERRIDE, NOT BY A RECEIPT ***\n` +
          `gate: reason: ${result.entry.reason}\n` +
          `gate: author: ${result.entry.author}\n` +
          `gate: valid until: ${result.entry.expiresAt}\n`,
      );
      return 0;
    }
    process.stderr.write(`gate: verification failed: ${result.reason}\n`);
    return 1;
  }
  if (argv[0] === "--sign-override") {
    const args = parseSignOverrideArgs(argv.slice(1));
    if ("error" in args) {
      process.stderr.write(`gate: ${args.error}\n${usage()}\n`);
      return 2;
    }
    const result = await signOverride(args, opts);
    if (result.ok) {
      process.stdout.write(`gate: ${result.message}\n`);
      return 0;
    }
    process.stderr.write(`gate: ${result.reason}\n`);
    return 1;
  }
  process.stderr.write(
    `gate: refusing "${argv[0]}": unknown or bypass flag; the gate has none\n${usage()}\n`,
  );
  return 2;
}

if (import.meta.main) {
  process.exitCode = await cli(process.argv.slice(2), {});
}
