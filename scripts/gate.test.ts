/**
 * RF-07: the local gate fails closed, and its receipts only verify for the exact tree
 * and gate definition that produced them.
 *
 * Everything runs against throwaway git repos with stubbed commands (a stub `bun`, stub
 * scanners, a stub `podman`): the tests must be fast and must never recursively run the
 * real suite, and the stub log is how the tests see which steps ran, with which arguments.
 * `HOME` points into the fixture, so the receipt HMAC key and the scanner fallback dir are
 * isolated per test. Receipts are HMACed with a fixed test key (`BOKY_GATE_RECEIPT_KEY`),
 * which is also how the "competent forger" tests reseal a tampered receipt — proving the
 * treeHash and gateHash checks catch what the HMAC alone cannot.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fromBase64Url,
  toBase64Url,
} from "../packages/protocol/src/signing.ts";
import {
  canonicalReceipt,
  computeGateDefinition,
  GITLEAKS_PIN,
  GITLEAKS_VERSION,
  gateHashOf,
  hmacSha256Hex,
  OSV_SCANNER_PIN,
  OSV_SCANNER_VERSION,
  type OverrideEntry,
  overridePayload,
  parseOverrideLine,
  parseReceipt,
  type Receipt,
  resolveBinary,
  resolveSemgrep,
  SEMGREP_IMAGE,
  SEMGREP_VERSION,
  STEP_NAMES,
} from "./gate.ts";

const gateScript = join(import.meta.dir, "gate.ts");
const mergePr = join(import.meta.dir, "merge-pr.sh");
const deployLocal = join(import.meta.dir, "deploy-local.sh");
const prePush = join(import.meta.dir, "pre-push-gate.sh");

// A fixed 32-byte key, so every receipt the tests mint (or reseal) is deterministic.
const TEST_KEY = Uint8Array.from({ length: 32 }, (_, i) => i);
const TEST_KEY_B64 = toBase64Url(TEST_KEY);

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/**
 * A stub that logs its arguments and exits `$<EXIT_VAR>` when that env var is set, 0
 * otherwise. Written without shell parameter expansion (`${...}`) so no tool mistakes the
 * script body for a JavaScript template literal.
 */
function stubScript(name: string, exitVar: string): string {
  return [
    "#!/bin/sh",
    `printf '${name} %s\\n' "$*" >> "$STUB_LOG"`,
    `if [ -n "$${exitVar}" ]; then exit "$${exitVar}"; fi`,
    "exit 0",
    "",
  ].join("\n");
}

function versionedStubScript(
  name: string,
  versionArg: string,
  versionVar: string,
  versionExitVar: string,
  defaultVersion: string,
  prefix: string,
  exitVar: string,
): string {
  return [
    "#!/bin/sh",
    `if [ "$1" = "${versionArg}" ]; then`,
    `  if [ -n "$${versionExitVar}" ]; then exit "$${versionExitVar}"; fi`,
    `  v="$${versionVar}"`,
    `  if [ -z "$v" ]; then v="${defaultVersion}"; fi`,
    `  printf '${prefix}%s\\n' "$v"`,
    "  exit 0",
    "fi",
    `printf '${name} %s\\n' "$*" >> "$STUB_LOG"`,
    `if [ -n "$${exitVar}" ]; then exit "$${exitVar}"; fi`,
    "exit 0",
    "",
  ].join("\n");
}

const GH_STUB = [
  "#!/bin/sh",
  'printf \'gh %s\\n\' "$*" >> "$STUB_LOG"',
  'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
  '  if [ -n "$STUB_GH_VIEW_EXIT" ]; then exit "$STUB_GH_VIEW_EXIT"; fi',
  "  printf '%s\\n' \"$STUB_GH_PR_HEAD\"",
  "  exit 0",
  "fi",
  'if [ -n "$STUB_GH_EXIT" ]; then exit "$STUB_GH_EXIT"; fi',
  "exit 0",
  "",
].join("\n");

const SEMGREP_STUB = versionedStubScript(
  "semgrep",
  "--version",
  "STUB_SEMGREP_VERSION",
  "STUB_SEMGREP_VERSION_EXIT",
  SEMGREP_VERSION,
  "",
  "STUB_SEMGREP_EXIT",
);

/** Every stub logs `name <args>` to $STUB_LOG, so assertions can see the real command. */
const STUBS: Record<string, string> = {
  bun: stubScript("bun", "STUB_BUN_EXIT"),
  gitleaks: versionedStubScript(
    "gitleaks",
    "version",
    "STUB_GITLEAKS_VERSION",
    "STUB_GITLEAKS_VERSION_EXIT",
    GITLEAKS_VERSION,
    "",
    "STUB_GITLEAKS_EXIT",
  ),
  "osv-scanner": versionedStubScript(
    "osv-scanner",
    "--version",
    "STUB_OSV_VERSION",
    "STUB_OSV_VERSION_EXIT",
    OSV_SCANNER_VERSION,
    "osv-scanner version: ",
    "STUB_OSV_EXIT",
  ),
  podman: stubScript("podman", "STUB_PODMAN_EXIT"),
  gh: GH_STUB,
};

function stub(bin: string, name: string, body: string) {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

interface Fixture {
  repo: string;
  bin: string;
  home: string;
  log: string;
}

/** A real git repo with the gate's definition files and stub commands on PATH. */
function newRepo(without: string[] = []): Fixture {
  const root = mkdtempSync(join(tmpdir(), "rf07-"));
  roots.push(root);
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const log = join(root, "stub.log");
  mkdirSync(repo);
  mkdirSync(bin);
  mkdirSync(home);
  mkdirSync(join(home, ".local", "share", "boky-scanners"), {
    recursive: true,
  });
  for (const [name, body] of Object.entries(STUBS)) {
    if (!without.includes(name)) stub(bin, name, body);
  }
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitleaks.toml"), "# fixture\n");
  writeFileSync(join(repo, ".semgrep.yml"), "rules: []\n");
  writeFileSync(join(repo, "biome.json"), "{}\n");
  mkdirSync(join(repo, "scripts"));
  copyFileSync(gateScript, join(repo, "scripts", "gate.ts"));
  mkdirSync(join(repo, "tests", "deploy"), { recursive: true });
  writeFileSync(
    join(repo, "tests", "deploy", "no-spikes.test.ts"),
    "// fixture\n",
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  return { repo, bin, home, log };
}

/** Stub commands without a git repo, for the resolution functions that need no tree. */
function newStubDir(): { bin: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "rf07-bin-"));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries(STUBS)) stub(bin, name, body);
  return { bin, home: join(root, "home") };
}

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
  const text = (b: unknown) => (b == null ? "" : String(b));
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${text(r.stderr)}`);
  }
  return text(r.stdout).trim();
}

function gateEnv(
  f: Fixture,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    PATH: `${f.bin}:/usr/bin:/bin`,
    HOME: f.home,
    STUB_LOG: f.log,
    BOKY_GATE_RECEIPT_KEY: TEST_KEY_B64,
    ...extra,
  };
}

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function gateCli(
  f: Fixture,
  args: string[],
  extra: Record<string, string> = {},
): CliResult {
  const r = Bun.spawnSync([process.execPath, gateScript, ...args], {
    cwd: f.repo,
    env: gateEnv(f, extra),
  });
  return {
    status: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
  };
}

function shCli(
  script: string,
  cwd: string,
  f: Fixture,
  args: string[],
  extra: Record<string, string> = {},
): CliResult {
  const r = Bun.spawnSync(["sh", script, ...args], {
    cwd,
    env: gateEnv(f, extra),
  });
  return {
    status: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
  };
}

const tree = (f: Fixture) => git(f.repo, "rev-parse", "HEAD^{tree}");
const head = (f: Fixture) => git(f.repo, "rev-parse", "HEAD");
const receiptPath = (f: Fixture) =>
  join(f.repo, ".gate", "receipts", `${tree(f)}.json`);

async function gateDef(f: Fixture) {
  const def = await computeGateDefinition(f.repo);
  if (!def.ok)
    throw new Error(`fixture gate definition incomplete: ${def.missing}`);
  return def;
}

function logLines(f: Fixture): string[] {
  try {
    return readFileSync(f.log, "utf8")
      .split("\n")
      .filter((l) => l !== "");
  } catch {
    return [];
  }
}

// ── keys, signatures and overrides ──────────────────────────────────────────────

interface KeyPair {
  priv: string;
  pub: string;
}

async function newKey(): Promise<KeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  const spki = new Uint8Array(
    await crypto.subtle.exportKey("spki", pair.publicKey),
  );
  return {
    priv: toBase64Url(pkcs8),
    pub: toBase64Url(spki.slice(spki.length - 32)),
  };
}

async function signPayload(priv: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    fromBase64Url(priv) as Uint8Array<ArrayBuffer>,
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    { name: "Ed25519" },
    key,
    new TextEncoder().encode(payload),
  );
  return toBase64Url(new Uint8Array(sig));
}

async function entryFor(
  f: Fixture,
  key: KeyPair,
  fields: Partial<Omit<OverrideEntry, "version" | "signature">> = {},
): Promise<OverrideEntry> {
  const def = await gateDef(f);
  const unsigned = {
    version: 1 as const,
    treeHash: fields.treeHash ?? tree(f),
    gateHash: fields.gateHash ?? def.gateHash,
    reason: fields.reason ?? "osv-scanner is broken on this host",
    author: fields.author ?? "sarel",
    timestamp: fields.timestamp ?? new Date(Date.now() - 60_000).toISOString(),
    expiresAt:
      fields.expiresAt ?? new Date(Date.now() + 86_400_000).toISOString(),
  };
  return {
    ...unsigned,
    signature: await signPayload(key.priv, overridePayload(unsigned)),
  };
}

const writeOverrides = (f: Fixture, entries: OverrideEntry[]) => {
  mkdirSync(join(f.repo, ".gate"), { recursive: true });
  writeFileSync(
    join(f.repo, ".gate", "overrides.jsonl"),
    `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`,
  );
};

const pinPubkey = (f: Fixture, pub: string) => {
  mkdirSync(join(f.repo, ".gate"), { recursive: true });
  writeFileSync(join(f.repo, ".gate", "override.pub"), `${pub}\n`);
};

// ── receipt forging helpers ─────────────────────────────────────────────────────

async function mintHmac(body: Omit<Receipt, "hmac">): Promise<string> {
  return hmacSha256Hex(TEST_KEY, canonicalReceipt(body));
}

/** A receipt the gate itself would accept for the fixture's current tree. */
async function validReceiptBody(f: Fixture): Promise<Omit<Receipt, "hmac">> {
  const def = await gateDef(f);
  return {
    version: 1,
    treeHash: tree(f),
    headSha: head(f),
    gateHash: def.gateHash,
    gateFiles: def.gateFiles,
    steps: STEP_NAMES.map((name) => ({
      name,
      status: "pass" as const,
      durationMs: 1,
    })),
    passedAt: "2026-11-22T00:00:00.000Z",
  };
}

/**
 * The minted receipt with `mutate` applied and the HMAC resealed — what a forger with
 * the local key could produce. The point of these tests is that the checks the HMAC cannot
 * make (treeHash, gateHash, structure) still refuse it.
 */
async function sealedVariant(
  f: Fixture,
  mutate: (raw: Record<string, unknown>) => void,
): Promise<string> {
  const raw = JSON.parse(readFileSync(receiptPath(f), "utf8")) as Record<
    string,
    unknown
  >;
  mutate(raw);
  raw.hmac = await mintHmac(raw as unknown as Omit<Receipt, "hmac">);
  return `${JSON.stringify(raw, null, 2)}\n`;
}

/** Applies `mutate` without resealing: what a hand edit looks like. */
function unsealedVariant(
  f: Fixture,
  mutate: (raw: Record<string, unknown>) => void,
): string {
  const raw = JSON.parse(readFileSync(receiptPath(f), "utf8")) as Record<
    string,
    unknown
  >;
  mutate(raw);
  return `${JSON.stringify(raw, null, 2)}\n`;
}

// ── pure-function behaviour ─────────────────────────────────────────────────────

describe("the gate definition hash", () => {
  test("frames each file so no two sets concatenate to the same bytes", async () => {
    const enc = new TextEncoder();
    const ab = await gateHashOf([
      { path: "f1", bytes: enc.encode("ab") },
      { path: "f2", bytes: enc.encode("c") },
    ]);
    const ba = await gateHashOf([
      { path: "f1", bytes: enc.encode("a") },
      { path: "f2", bytes: enc.encode("bc") },
    ]);
    expect(ab).not.toBe(ba);
  });

  test("is independent of the order the files are listed in", async () => {
    const enc = new TextEncoder();
    const files = [
      { path: "a", bytes: enc.encode("1") },
      { path: "b", bytes: enc.encode("2") },
    ];
    expect(await gateHashOf(files)).toBe(
      await gateHashOf([...files].reverse()),
    );
  });
});

// A structurally valid receipt, with fake hashes: parseReceipt only judges the shape.
const BASE_RECEIPT: Record<string, unknown> = {
  version: 1,
  treeHash: "a".repeat(40),
  headSha: "b".repeat(40),
  gateHash: "c".repeat(64),
  gateFiles: {
    ".gitleaks.toml": "1".repeat(64),
    ".semgrep.yml": "2".repeat(64),
    "biome.json": "3".repeat(64),
    "scripts/gate.ts": "4".repeat(64),
    "tests/deploy/no-spikes.test.ts": "5".repeat(64),
  },
  steps: STEP_NAMES.map((name) => ({ name, status: "pass", durationMs: 1 })),
  passedAt: "2026-11-22T00:00:00.000Z",
  hmac: "0".repeat(64),
};

const receiptJson = () => JSON.stringify(BASE_RECEIPT);

describe("parseReceipt", () => {
  test("accepts the canonical form", () => {
    expect(parseReceipt(receiptJson())).not.toBeNull();
  });

  test("rejects a receipt that is not strict JSON", () => {
    expect(parseReceipt("{")).toBeNull();
    expect(parseReceipt("null")).toBeNull();
    expect(parseReceipt("[]")).toBeNull();
  });

  test("rejects truncated, extra, unknown or wrong-version receipts", () => {
    const entries = Object.entries(BASE_RECEIPT);
    expect(
      parseReceipt(JSON.stringify(Object.fromEntries(entries.slice(0, 7)))),
    ).toBeNull();
    expect(
      parseReceipt(JSON.stringify({ ...BASE_RECEIPT, extra: 1 })),
    ).toBeNull();
    expect(
      parseReceipt(JSON.stringify({ ...BASE_RECEIPT, version: 2 })),
    ).toBeNull();
  });

  test("rejects a missing step, a failed step, or an unknown step", () => {
    const steps = BASE_RECEIPT.steps as Array<Record<string, unknown>>;
    expect(
      parseReceipt(
        JSON.stringify({ ...BASE_RECEIPT, steps: steps.slice(0, 8) }),
      ),
    ).toBeNull();
    expect(
      parseReceipt(
        JSON.stringify({
          ...BASE_RECEIPT,
          steps: steps.map((s, i) => (i === 2 ? { ...s, status: "fail" } : s)),
        }),
      ),
    ).toBeNull();
    expect(
      parseReceipt(
        JSON.stringify({
          ...BASE_RECEIPT,
          steps: steps.map((s, i) => (i === 2 ? { ...s, name: "wat" } : s)),
        }),
      ),
    ).toBeNull();
  });

  test("rejects malformed hashes, durations and timestamps", () => {
    expect(
      parseReceipt(JSON.stringify({ ...BASE_RECEIPT, treeHash: "x" })),
    ).toBeNull();
    expect(
      parseReceipt(JSON.stringify({ ...BASE_RECEIPT, hmac: "not-hex" })),
    ).toBeNull();
    const steps = BASE_RECEIPT.steps as Array<Record<string, unknown>>;
    expect(
      parseReceipt(
        JSON.stringify({
          ...BASE_RECEIPT,
          steps: steps.map((s, i) => (i === 0 ? { ...s, durationMs: 1.5 } : s)),
        }),
      ),
    ).toBeNull();
    expect(
      parseReceipt(JSON.stringify({ ...BASE_RECEIPT, passedAt: "yesterday" })),
    ).toBeNull();
  });
});

// A structurally valid override entry, with a fake but correctly shaped signature.
const BASE_ENTRY: OverrideEntry = {
  version: 1,
  treeHash: "a".repeat(40),
  gateHash: "c".repeat(64),
  reason: "osv-scanner is broken on this host",
  author: "sarel",
  timestamp: "2026-11-22T00:00:00.000Z",
  expiresAt: "2026-11-29T00:00:00.000Z",
  signature: `A${"B".repeat(84)}w`,
};

describe("parseOverrideLine", () => {
  test("accepts a well-formed entry", () => {
    expect(parseOverrideLine(JSON.stringify(BASE_ENTRY))).not.toBeNull();
  });

  test("rejects control characters in the reason and author fields", () => {
    expect(
      parseOverrideLine(
        JSON.stringify({ ...BASE_ENTRY, reason: "line\ninjection" }),
      ),
    ).toBeNull();
  });

  test("rejects an extra key, an empty author, or a malformed signature", () => {
    expect(
      parseOverrideLine(JSON.stringify({ ...BASE_ENTRY, extra: 1 })),
    ).toBeNull();
    expect(
      parseOverrideLine(JSON.stringify({ ...BASE_ENTRY, author: "" })),
    ).toBeNull();
    expect(
      parseOverrideLine(JSON.stringify({ ...BASE_ENTRY, signature: "AAAA" })),
    ).toBeNull();
  });

  test("rejects a non-UTC or unparseable expiry", () => {
    expect(
      parseOverrideLine(
        JSON.stringify({ ...BASE_ENTRY, expiresAt: "2026-11-22" }),
      ),
    ).toBeNull();
  });
});

describe("scanner resolution", () => {
  const opts = (env: Record<string, string | undefined>) => ({
    cwd: "/tmp",
    env,
    home: "/tmp",
  });

  test("prefers the BOKY_*_BIN override, and fails if it points nowhere", () => {
    const { bin, home } = newStubDir();
    const ok = resolveBinary("gitleaks", "BOKY_GITLEAKS_BIN", {
      ...opts({ BOKY_GITLEAKS_BIN: join(bin, "gitleaks"), PATH: "" }),
      fallbackDir: bin,
      pin: GITLEAKS_PIN,
      home,
    });
    expect(ok.ok && ok.path).toBe(join(bin, "gitleaks"));
    const broken = resolveBinary("gitleaks", "BOKY_GITLEAKS_BIN", {
      ...opts({ BOKY_GITLEAKS_BIN: "/definitely/not/here", PATH: bin }),
      fallbackDir: bin,
      pin: GITLEAKS_PIN,
      home,
    });
    expect(broken.ok).toBe(false);
    expect(!broken.ok && broken.error).toContain("BOKY_GITLEAKS_BIN");
  });

  test("checks the shared pinned scanner dir, then PATH, enforcing version pins", () => {
    const { bin, home } = newStubDir();
    const inDir = resolveBinary("gitleaks", "BOKY_GITLEAKS_BIN", {
      ...opts({ PATH: "/nowhere" }),
      fallbackDir: bin,
      pin: GITLEAKS_PIN,
      home,
    });
    expect(inDir.ok && inDir.path).toBe(join(bin, "gitleaks"));
    const onPath = resolveBinary("gitleaks", "BOKY_GITLEAKS_BIN", {
      ...opts({ PATH: bin }),
      fallbackDir: "/nowhere",
      pin: GITLEAKS_PIN,
      home,
    });
    expect(onPath.ok && onPath.path).toBe(join(bin, "gitleaks"));
    const wrongVersion = resolveBinary("gitleaks", "BOKY_GITLEAKS_BIN", {
      ...opts({ PATH: bin, STUB_GITLEAKS_VERSION: "8.20.0" }),
      fallbackDir: "/nowhere",
      pin: GITLEAKS_PIN,
      home,
    });
    expect(wrongVersion.ok).toBe(false);
    expect(!wrongVersion.ok && wrongVersion.error).toContain(GITLEAKS_VERSION);
    const wrongOsv = resolveBinary("osv-scanner", "BOKY_OSV_SCANNER_BIN", {
      ...opts({ PATH: bin, STUB_OSV_VERSION: "2.5.0" }),
      fallbackDir: "/nowhere",
      pin: OSV_SCANNER_PIN,
      home,
    });
    expect(wrongOsv.ok).toBe(false);
    expect(!wrongOsv.ok && wrongOsv.error).toContain(OSV_SCANNER_VERSION);
    const nowhere = resolveBinary("gitleaks", "BOKY_GITLEAKS_BIN", {
      ...opts({ PATH: "/nowhere" }),
      fallbackDir: "/nowhere",
      pin: GITLEAKS_PIN,
      home,
    });
    expect(nowhere.ok).toBe(false);
  });

  test("semgrep prefers the digest-pinned image via podman even if local semgrep is on PATH", () => {
    const { bin } = newStubDir();
    stub(bin, "semgrep", SEMGREP_STUB);
    const plan = resolveSemgrep(opts({ PATH: bin }));
    expect(plan).toEqual({
      kind: "image",
      runtime: join(bin, "podman"),
      image: SEMGREP_IMAGE,
    });
  });

  test("local semgrep fallback requires exact pinned SEMGREP_VERSION", () => {
    const { bin } = newStubDir();
    rmSync(join(bin, "podman"));
    stub(bin, "semgrep", SEMGREP_STUB);
    const ok = resolveSemgrep(opts({ PATH: bin }));
    expect(ok).toEqual({ kind: "binary", path: join(bin, "semgrep") });
    const obsolete = resolveSemgrep(
      opts({ PATH: bin, STUB_SEMGREP_VERSION: "1.100.0" }),
    );
    expect("error" in obsolete && obsolete.error).toContain(SEMGREP_VERSION);
  });

  test("BOKY_SEMGREP_BIN override requires exact pinned SEMGREP_VERSION", () => {
    const { bin } = newStubDir();
    stub(bin, "semgrep", SEMGREP_STUB);
    const ok = resolveSemgrep(
      opts({ PATH: "", BOKY_SEMGREP_BIN: join(bin, "semgrep") }),
    );
    expect(ok).toEqual({ kind: "binary", path: join(bin, "semgrep") });
    const wrong = resolveSemgrep(
      opts({
        PATH: "",
        BOKY_SEMGREP_BIN: join(bin, "semgrep"),
        STUB_SEMGREP_VERSION: "1.99.0",
      }),
    );
    expect("error" in wrong && wrong.error).toContain(SEMGREP_VERSION);
  });

  test("semgrep with no binary and no container runtime fails closed", () => {
    const plan = resolveSemgrep(opts({ PATH: "/nowhere" }));
    if (!("error" in plan)) throw new Error("expected the no-runtime error");
    expect(plan.error).toContain("BOKY_SEMGREP_BIN");
  });
});

// ── the gate run, end to end against stubs ──────────────────────────────────────

describe("a passing gate run", () => {
  test("mints a receipt for the current tree that --verify accepts", () => {
    const f = newRepo();
    const run = gateCli(f, []);
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("semgrep");
    expect(existsSync(receiptPath(f))).toBe(true);
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(0);
    expect(verify.stdout).toContain("verified");
  });

  test("runs the nine steps in exact order, with the workflow's pinned arguments", () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const lines = logLines(f);
    expect(lines).toEqual([
      "bun run check",
      "bun test tests/deploy/no-spikes.test.ts",
      "bun test",
      "bun test tests/security",
      "gitleaks detect --source . --config .gitleaks.toml --log-opts=--all --redact --no-banner",
      "bun install --frozen-lockfile",
      "bun audit --audit-level=high",
      "osv-scanner scan source -L bun.lock",
      `podman run --rm -v ${f.repo}:/src -w /src ${SEMGREP_IMAGE} semgrep scan --metrics=off --disable-version-check --config .semgrep.yml --config p/typescript --config p/javascript --error --severity ERROR`,
    ]);
  });

  test("records the tree, the gate files and the nine passing steps in the receipt", async () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const receipt = JSON.parse(readFileSync(receiptPath(f), "utf8")) as Receipt;
    const def = await gateDef(f);
    expect(receipt.version).toBe(1);
    expect(receipt.treeHash).toBe(tree(f));
    expect(receipt.headSha).toBe(head(f));
    expect(receipt.gateHash).toBe(def.gateHash);
    expect(Object.keys(receipt.gateFiles).sort()).toEqual([
      ".gitleaks.toml",
      ".semgrep.yml",
      "biome.json",
      "scripts/gate.ts",
      "tests/deploy/no-spikes.test.ts",
    ]);
    expect(receipt.steps.map((s) => s.name)).toEqual([...STEP_NAMES]);
    expect(receipt.steps.every((s) => s.status === "pass")).toBe(true);
  });

  test("is idempotent over its own receipts directory", () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    // The receipt .gate/ is untracked, but the gate ignores its own state.
    expect(gateCli(f, []).status).toBe(0);
  });
});

describe("the clean-tree invariant", () => {
  test("refuses to mint a receipt when a tracked file is edited", () => {
    const f = newRepo();
    writeFileSync(join(f.repo, "biome.json"), "{} // dirtied\n");
    const run = gateCli(f, []);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("dirty");
    expect(existsSync(receiptPath(f))).toBe(false);
  });

  test("refuses when an untracked file appears outside .gate/", () => {
    const f = newRepo();
    writeFileSync(join(f.repo, "notes.txt"), "not committed\n");
    const run = gateCli(f, []);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("dirty");
  });

  test("refuses when a clean source commit lands during a gate step (TOCTOU)", () => {
    const f = newRepo();
    const initialReceipt = receiptPath(f);
    // Simulate another process committing a clean source change while gitleaks runs:
    // ordinary source changes leave gateHash untouched and leave the tree clean, so only
    // comparing HEAD / HEAD^{tree} before vs after catches this.
    stub(
      f.bin,
      "gitleaks",
      [
        'if [ "$1" = "version" ]; then',
        `  printf '%s\\n' "${GITLEAKS_VERSION}"`,
        "  exit 0",
        "fi",
        'printf \'gitleaks %s\\n\' "$*" >> "$STUB_LOG"',
        "printf 'export const sneaky = true;\\n' > sneaky.ts",
        "git add sneaky.ts",
        'GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t git commit -qm "mid-run commit"',
        "exit 0",
      ].join("\n"),
    );
    const run = gateCli(f, []);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("HEAD or its tree changed while the gate ran");
    expect(existsSync(initialReceipt)).toBe(false);
    expect(existsSync(receiptPath(f))).toBe(false);
    expect(gateCli(f, ["--verify"]).status).toBe(1);
  });

  test("refuses when a scanner step fails, and mints nothing after it", () => {
    const f = newRepo();
    const run = gateCli(f, [], { STUB_OSV_EXIT: "1" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("step osv-scanner failed");
    expect(existsSync(receiptPath(f))).toBe(false);
    // Fail-closed means fail-fast: semgrep never ran after the failing step.
    expect(logLines(f).some((l) => l.startsWith("podman"))).toBe(false);
  });
});

// ── --verify against a changed checkout ─────────────────────────────────────────

describe("--verify against a changed checkout", () => {
  test("fails when a tracked file is edited after the gate passed", () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    writeFileSync(join(f.repo, ".semgrep.yml"), "rules: [] # weakened\n");
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(1);
    expect(verify.stderr).toContain("dirty");
  });

  test("fails after a new commit, even when the old receipt is copied to the new filename", () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const oldReceipt = readFileSync(receiptPath(f), "utf8");
    writeFileSync(join(f.repo, "code.ts"), "new\n");
    git(f.repo, "add", "-A");
    git(f.repo, "commit", "-qm", "new tree");
    writeFileSync(receiptPath(f), oldReceipt);
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(1);
    expect(verify.stderr).toContain("names a different tree");
  });

  test("fails when the receipt's treeHash is edited without the key", () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const oldPath = receiptPath(f);
    writeFileSync(join(f.repo, "code.ts"), "new\n");
    git(f.repo, "add", "-A");
    git(f.repo, "commit", "-qm", "new tree");
    const raw = JSON.parse(readFileSync(oldPath, "utf8")) as Record<
      string,
      unknown
    >;
    raw.treeHash = tree(f);
    writeFileSync(receiptPath(f), JSON.stringify(raw, null, 2));
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(1);
    expect(verify.stderr).toContain("receipt key");
  });

  test("fails on a gateHash mismatch even when the receipt is competently resealed", async () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const oldGateHash = (
      JSON.parse(readFileSync(receiptPath(f), "utf8")) as Receipt
    ).gateHash;
    // Weaken a gate definition file and commit it: new tree, new gateHash.
    writeFileSync(join(f.repo, "biome.json"), '{"linter":{"enabled":false}}\n');
    git(f.repo, "add", "-A");
    git(f.repo, "commit", "-qm", "weakened gate");
    // A forger with the local key reseals a receipt for the new tree that claims the
    // OLD (stronger) gate definition passed it.
    const body = await validReceiptBody(f);
    const forged: Receipt = {
      ...body,
      gateHash: oldGateHash,
      hmac: await mintHmac({ ...body, gateHash: oldGateHash }),
    };
    writeFileSync(receiptPath(f), `${JSON.stringify(forged, null, 2)}\n`);
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(1);
    expect(verify.stderr).toContain("gateHash mismatch");
  });

  test("a fresh gate run after a committed change verifies again", () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    writeFileSync(join(f.repo, "biome.json"), '{"linter":{"enabled":true}}\n');
    git(f.repo, "add", "-A");
    git(f.repo, "commit", "-qm", "changed gate");
    expect(gateCli(f, []).status).toBe(0);
    expect(gateCli(f, ["--verify"]).status).toBe(0);
  });
});

describe("receipt tampering makes --verify fail closed", () => {
  test("a truncated receipt fails to parse", () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    writeFileSync(
      receiptPath(f),
      readFileSync(receiptPath(f), "utf8").slice(0, 40),
    );
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(1);
    expect(verify.stderr).toContain("does not parse");
  });

  test("a resealed receipt with a step removed fails to parse", async () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const text = await sealedVariant(f, (raw) => {
      raw.steps = (raw.steps as unknown[]).slice(0, 8);
    });
    writeFileSync(receiptPath(f), text);
    expect(gateCli(f, ["--verify"]).stderr).toContain("does not parse");
  });

  test("a resealed receipt with a failed step fails to parse", async () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const text = await sealedVariant(f, (raw) => {
      const steps = raw.steps as Array<Record<string, unknown>>;
      steps[0] = { ...steps[0], status: "fail" } as Record<string, unknown>;
      raw.steps = steps;
    });
    writeFileSync(receiptPath(f), text);
    expect(gateCli(f, ["--verify"]).stderr).toContain("does not parse");
  });

  test("a resealed receipt with an extra unknown field fails to parse", async () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const text = await sealedVariant(f, (raw) => {
      raw.sneaky = "1";
    });
    writeFileSync(receiptPath(f), text);
    expect(gateCli(f, ["--verify"]).stderr).toContain("does not parse");
  });

  test("a resealed receipt with the wrong version fails to parse", async () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const text = await sealedVariant(f, (raw) => {
      raw.version = 2;
    });
    writeFileSync(receiptPath(f), text);
    expect(gateCli(f, ["--verify"]).stderr).toContain("does not parse");
  });

  test("a resealed receipt with a forged treeHash names a different tree", async () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const text = await sealedVariant(f, (raw) => {
      raw.treeHash = "0".repeat(40);
    });
    writeFileSync(receiptPath(f), text);
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(1);
    expect(verify.stderr).toContain("names a different tree");
  });

  test("a flipped HMAC is refused", () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const text = unsealedVariant(f, (raw) => {
      const hmac = raw.hmac as string;
      raw.hmac = (hmac.startsWith("0") ? "1" : "0") + hmac.slice(1);
    });
    writeFileSync(receiptPath(f), text);
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(1);
    expect(verify.stderr).toContain("receipt key");
  });

  test("a symlinked receipt is refused", () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const real = join(f.home, "elsewhere.json");
    copyFileSync(receiptPath(f), real);
    rmSync(receiptPath(f));
    symlinkSync(real, receiptPath(f));
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(1);
    expect(verify.stderr).toContain("not a regular file");
  });

  test("a malformed receipt key fails verification closed", () => {
    const f = newRepo();
    expect(gateCli(f, []).status).toBe(0);
    const verify = gateCli(f, ["--verify"], { BOKY_GATE_RECEIPT_KEY: "zzz" });
    expect(verify.status).toBe(1);
    expect(verify.stderr).toContain("BOKY_GATE_RECEIPT_KEY");
  });
});

describe("bypass flags are explicitly refused", () => {
  const REFUSED: string[][] = [
    ["--force"],
    ["--skip-gate"],
    ["--no-gate"],
    ["--bypass-gate"],
    ["--allow-override"],
    ["--verify", "--force"],
    ["--verify", "--skip-gate"],
    ["--verify", "extra"],
    ["--wat"],
  ];
  for (const args of REFUSED) {
    test(`refuses ${args.join(" ")} with exit 2 and no receipt`, () => {
      const f = newRepo();
      const run = gateCli(f, args);
      expect(run.status).toBe(2);
      expect(run.stderr).toContain("refusing");
      expect(existsSync(receiptPath(f))).toBe(false);
    });
  }
});

describe("missing scanners fail closed, never silently skipped", () => {
  test("a missing gitleaks fails the gate before any step runs", () => {
    const f = newRepo(["gitleaks"]);
    const run = gateCli(f, []);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("BOKY_GITLEAKS_BIN");
    expect(logLines(f)).toEqual([]);
  });

  test("a missing osv-scanner fails the gate before any step runs", () => {
    const f = newRepo(["osv-scanner"]);
    const run = gateCli(f, []);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("BOKY_OSV_SCANNER_BIN");
    expect(logLines(f)).toEqual([]);
  });

  test("a broken semgrep env override fails the gate before any step runs", () => {
    const f = newRepo(["podman"]);
    const run = gateCli(f, [], { BOKY_SEMGREP_BIN: "/definitely/not/here" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("BOKY_SEMGREP_BIN");
    expect(logLines(f)).toEqual([]);
  });

  test("a scanner env override that points nowhere fails instead of falling back", () => {
    const f = newRepo();
    const run = gateCli(f, [], { BOKY_GITLEAKS_BIN: "/definitely/not/here" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "BOKY_GITLEAKS_BIN is set but does not point at a file",
    );
    // The stub on PATH was never used: an explicit broken pin is not a silent fallback.
    expect(logLines(f)).toEqual([]);
  });

  test("an obsolete gitleaks version fails closed before any step runs", () => {
    const f = newRepo();
    const run = gateCli(f, [], { STUB_GITLEAKS_VERSION: "8.18.0" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(GITLEAKS_VERSION);
    expect(logLines(f)).toEqual([]);
    expect(existsSync(receiptPath(f))).toBe(false);
  });

  test("an obsolete osv-scanner version fails closed before any step runs", () => {
    const f = newRepo();
    const run = gateCli(f, [], { STUB_OSV_VERSION: "2.4.0" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(OSV_SCANNER_VERSION);
    expect(logLines(f)).toEqual([]);
    expect(existsSync(receiptPath(f))).toBe(false);
  });

  test("an obsolete local semgrep override fails closed before any step runs", () => {
    const f = newRepo(["podman"]);
    stub(f.bin, "semgrep", SEMGREP_STUB);
    const run = gateCli(f, [], {
      BOKY_SEMGREP_BIN: join(f.bin, "semgrep"),
      STUB_SEMGREP_VERSION: "1.100.0",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(SEMGREP_VERSION);
    expect(logLines(f)).toEqual([]);
    expect(existsSync(receiptPath(f))).toBe(false);
  });
});

// ── signed overrides ─────────────────────────────────────────────────────────────

describe("the signed emergency override", () => {
  test("a valid signed override passes --verify with a loud warning", async () => {
    const f = newRepo();
    const key = await newKey();
    const entry = await entryFor(f, key);
    writeOverrides(f, [entry]);
    pinPubkey(f, key.pub);
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(0);
    expect(verify.stderr).toContain("OVERRIDE");
    expect(verify.stderr).toContain(entry.reason);
    expect(verify.stderr).toContain(entry.author);
    expect(verify.stderr).toContain(entry.expiresAt);
  });

  test("works pinned via BOKY_GATE_OVERRIDE_PUBKEY instead of the file", async () => {
    const f = newRepo();
    const key = await newKey();
    writeOverrides(f, [await entryFor(f, key)]);
    const verify = gateCli(f, ["--verify"], {
      BOKY_GATE_OVERRIDE_PUBKEY: key.pub,
    });
    expect(verify.status).toBe(0);
  });

  test("an unsigned override is refused", async () => {
    const f = newRepo();
    const key = await newKey();
    const entry = await entryFor(f, key);
    // 64 random bytes, correctly shaped so the regex cannot be the thing that saves us.
    entry.signature = toBase64Url(crypto.getRandomValues(new Uint8Array(64)));
    writeOverrides(f, [entry]);
    pinPubkey(f, key.pub);
    expect(gateCli(f, ["--verify"]).status).toBe(1);
  });

  test("an override signed by a different key is refused", async () => {
    const f = newRepo();
    const pinned = await newKey();
    const attacker = await newKey();
    writeOverrides(f, [await entryFor(f, attacker)]);
    pinPubkey(f, pinned.pub);
    expect(gateCli(f, ["--verify"]).status).toBe(1);
  });

  test("an expired override is refused", async () => {
    const f = newRepo();
    const key = await newKey();
    const expired = new Date(Date.now() - 3_600_000).toISOString();
    writeOverrides(f, [await entryFor(f, key, { expiresAt: expired })]);
    pinPubkey(f, key.pub);
    expect(gateCli(f, ["--verify"]).status).toBe(1);
  });

  test("an override for a different tree is refused", async () => {
    const f = newRepo();
    const key = await newKey();
    writeOverrides(f, [await entryFor(f, key, { treeHash: "1".repeat(40) })]);
    pinPubkey(f, key.pub);
    expect(gateCli(f, ["--verify"]).status).toBe(1);
  });

  test("an override for a different gate definition is refused", async () => {
    const f = newRepo();
    const key = await newKey();
    writeOverrides(f, [await entryFor(f, key, { gateHash: "1".repeat(64) })]);
    pinPubkey(f, key.pub);
    expect(gateCli(f, ["--verify"]).status).toBe(1);
  });

  test("a future-dated override is refused", async () => {
    const f = newRepo();
    const key = await newKey();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    writeOverrides(f, [await entryFor(f, key, { timestamp: future })]);
    pinPubkey(f, key.pub);
    expect(gateCli(f, ["--verify"]).status).toBe(1);
  });

  test("no pinned key means no override is ever accepted", async () => {
    const f = newRepo();
    const key = await newKey();
    writeOverrides(f, [await entryFor(f, key)]);
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(1);
    expect(verify.stderr).toContain("no override key is pinned");
  });

  test("an ambiguous .gate/override.pub (two keys) is refused", async () => {
    const f = newRepo();
    const key = await newKey();
    writeOverrides(f, [await entryFor(f, key)]);
    mkdirSync(join(f.repo, ".gate"), { recursive: true });
    writeFileSync(
      join(f.repo, ".gate", "override.pub"),
      `${key.pub}\n${key.pub}\n`,
    );
    expect(gateCli(f, ["--verify"]).status).toBe(1);
  });

  test("a garbage line neither bypasses nor blocks a valid entry", async () => {
    const f = newRepo();
    const key = await newKey();
    const entry = await entryFor(f, key);
    mkdirSync(join(f.repo, ".gate"), { recursive: true });
    writeFileSync(
      join(f.repo, ".gate", "overrides.jsonl"),
      `not json\n${JSON.stringify(entry)}\n`,
    );
    pinPubkey(f, key.pub);
    expect(gateCli(f, ["--verify"]).status).toBe(0);
  });
});

describe("--sign-override", () => {
  test("appends a signed entry the pinned key accepts", async () => {
    const f = newRepo();
    const key = await newKey();
    const run = gateCli(
      f,
      [
        "--sign-override",
        "--reason",
        "osv is broken on this host",
        "--author",
        "sarel",
        "--expires-days",
        "2",
      ],
      { BOKY_GATE_OVERRIDE_PRIVKEY: key.priv },
    );
    expect(run.status).toBe(0);
    expect(existsSync(join(f.repo, ".gate", "overrides.jsonl"))).toBe(true);
    pinPubkey(f, key.pub);
    const verify = gateCli(f, ["--verify"]);
    expect(verify.status).toBe(0);
    expect(verify.stderr).toContain("osv is broken on this host");
  });

  test("refuses to sign for a dirty tree", async () => {
    const f = newRepo();
    const key = await newKey();
    writeFileSync(join(f.repo, "notes.txt"), "uncommitted\n");
    const run = gateCli(
      f,
      ["--sign-override", "--reason", "r", "--author", "a"],
      { BOKY_GATE_OVERRIDE_PRIVKEY: key.priv },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("dirty");
    expect(existsSync(join(f.repo, ".gate", "overrides.jsonl"))).toBe(false);
  });

  test("requires --reason and --author", async () => {
    const f = newRepo();
    const key = await newKey();
    const env = { BOKY_GATE_OVERRIDE_PRIVKEY: key.priv };
    expect(gateCli(f, ["--sign-override", "--author", "a"], env).status).toBe(
      2,
    );
    expect(gateCli(f, ["--sign-override", "--reason", "r"], env).status).toBe(
      2,
    );
  });

  test("fails closed without BOKY_GATE_OVERRIDE_PRIVKEY", () => {
    const f = newRepo();
    const run = gateCli(f, [
      "--sign-override",
      "--reason",
      "r",
      "--author",
      "a",
    ]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("BOKY_GATE_OVERRIDE_PRIVKEY");
  });

  test("rejects unknown flags as usage errors", () => {
    const f = newRepo();
    const run = gateCli(f, ["--sign-override", "--force", "r"]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("unknown flag");
  });

  test("refuses a multi-line reason, which could never re-parse", async () => {
    const f = newRepo();
    const key = await newKey();
    const run = gateCli(
      f,
      ["--sign-override", "--reason", "a\nb", "--author", "x"],
      { BOKY_GATE_OVERRIDE_PRIVKEY: key.priv },
    );
    expect(run.status).toBe(2);
    expect(existsSync(join(f.repo, ".gate", "overrides.jsonl"))).toBe(false);
  });
});

// ── the wrappers ────────────────────────────────────────────────────────────────

describe("the merge and deploy wrappers", () => {
  test("are valid POSIX sh", () => {
    for (const script of [mergePr, deployLocal, prePush]) {
      const r = Bun.spawnSync(["sh", "-n", script]);
      expect(r.exitCode).toBe(0);
    }
  });

  test("the end-user install path stays receipt-free", () => {
    // deploy/install.sh and deploy/Dockerfile run on fresh machines and in reproducible
    // builds; a .gate dependency there would break both (RF-07's boundary).
    const install = readFileSync(
      join(import.meta.dir, "..", "deploy", "install.sh"),
      "utf8",
    );
    const dockerfile = readFileSync(
      join(import.meta.dir, "..", "deploy", "Dockerfile"),
      "utf8",
    );
    expect(install.includes(".gate")).toBe(false);
    expect(dockerfile.includes(".gate")).toBe(false);
  });
});

describe("merge-pr.sh", () => {
  const withMergeRepo = () => {
    const f = newRepo();
    copyFileSync(mergePr, join(f.repo, "scripts", "merge-pr.sh"));
    return f;
  };

  test("refuses --force without calling the gate or gh", () => {
    const f = withMergeRepo();
    const run = shCli(join(f.repo, "scripts", "merge-pr.sh"), f.repo, f, [
      "--force",
    ]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("refusing");
    expect(logLines(f)).toEqual([]);
  });

  test("refuses --skip-gate too", () => {
    const f = withMergeRepo();
    const run = shCli(join(f.repo, "scripts", "merge-pr.sh"), f.repo, f, [
      "--skip-gate",
    ]);
    expect(run.status).toBe(2);
    expect(logLines(f)).toEqual([]);
  });

  test("refuses cross-repo selectors, PR URLs, caller --match-head-commit, and multiple targets", () => {
    const f = withMergeRepo();
    const cases: Array<{ args: string[]; env?: Record<string, string> }> = [
      { args: ["42", "--repo", "other/repo", "--squash"] },
      { args: ["42", "--repo=other/repo", "--squash"] },
      { args: ["42", "-R", "other/repo", "--squash"] },
      { args: ["42", "-sR", "other/repo"] },
      { args: ["42", "--squash"], env: { GH_REPO: "other/repo" } },
      { args: ["https://github.com/other/repo/pull/42", "--squash"] },
      { args: ["42", "--match-head-commit", head(f), "--squash"] },
      { args: ["42", `--match-head-commit=${head(f)}`, "--squash"] },
      { args: ["42", "43", "--squash"] },
    ];
    for (const c of cases) {
      const run = shCli(
        join(f.repo, "scripts", "merge-pr.sh"),
        f.repo,
        f,
        c.args,
        { STUB_GH_PR_HEAD: head(f), ...c.env },
      );
      expect(run.status).toBe(2);
      expect(run.stderr).toContain("refusing");
      expect(logLines(f)).toEqual([]);
    }
  });

  test("verifies PR headRefOid matches local HEAD and passes --match-head-commit to gh pr merge", () => {
    const f = withMergeRepo();
    const sha = head(f);
    const run = shCli(
      join(f.repo, "scripts", "merge-pr.sh"),
      f.repo,
      f,
      ["42", "--squash"],
      { STUB_GH_PR_HEAD: sha },
    );
    expect(run.status).toBe(0);
    expect(logLines(f)).toEqual([
      "bun run gate --verify",
      "gh pr view --json headRefOid --jq .headRefOid -- 42",
      `gh pr merge --match-head-commit ${sha} 42 --squash`,
    ]);
  });

  test("resolves the current branch PR when no positional PR target is passed", () => {
    const f = withMergeRepo();
    const sha = head(f);
    const run = shCli(
      join(f.repo, "scripts", "merge-pr.sh"),
      f.repo,
      f,
      ["--squash"],
      { STUB_GH_PR_HEAD: sha },
    );
    expect(run.status).toBe(0);
    expect(logLines(f)).toEqual([
      "bun run gate --verify",
      "gh pr view --json headRefOid --jq .headRefOid",
      `gh pr merge --match-head-commit ${sha} --squash`,
    ]);
  });

  test("refuses to merge an unrelated PR whose headRefOid differs from verified local HEAD", () => {
    const f = withMergeRepo();
    const otherSha = "1".repeat(40);
    const run = shCli(
      join(f.repo, "scripts", "merge-pr.sh"),
      f.repo,
      f,
      ["99", "--squash"],
      { STUB_GH_PR_HEAD: otherSha },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("does not match verified local HEAD");
    expect(logLines(f)).toEqual([
      "bun run gate --verify",
      "gh pr view --json headRefOid --jq .headRefOid -- 99",
    ]);
  });

  test("blocks the merge when --verify fails", () => {
    const f = withMergeRepo();
    const run = shCli(
      join(f.repo, "scripts", "merge-pr.sh"),
      f.repo,
      f,
      ["42", "--squash"],
      { STUB_BUN_EXIT: "1", STUB_GH_PR_HEAD: head(f) },
    );
    expect(run.status).toBe(1);
    expect(logLines(f)).toEqual(["bun run gate --verify"]);
  });

  test("refuses to merge when HEAD changes during verification (TOCTOU)", () => {
    const f = withMergeRepo();
    // Simulate HEAD advancing from commit A to unverified commit B during --verify,
    // while the target PR on GitHub already points to B.
    stub(
      f.bin,
      "bun",
      [
        'printf \'bun %s\\n\' "$*" >> "$STUB_LOG"',
        "printf 'export const b = 2;\\n' > b.ts",
        "git add b.ts",
        'GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t git commit -qm "concurrent commit B"',
        "exit 0",
      ].join("\n"),
    );
    stub(
      f.bin,
      "gh",
      [
        'printf \'gh %s\\n\' "$*" >> "$STUB_LOG"',
        'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
        "  git rev-parse HEAD",
        "  exit 0",
        "fi",
        "exit 0",
      ].join("\n"),
    );
    const run = shCli(join(f.repo, "scripts", "merge-pr.sh"), f.repo, f, [
      "42",
      "--squash",
    ]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("local HEAD changed during verification");
    expect(logLines(f)).toEqual(["bun run gate --verify"]);
  });
});

describe("deploy-local.sh", () => {
  const withDeployRepo = () => {
    const f = newRepo();
    copyFileSync(deployLocal, join(f.repo, "scripts", "deploy-local.sh"));
    mkdirSync(join(f.repo, "deploy"));
    writeFileSync(
      join(f.repo, "deploy", "install.sh"),
      '#!/bin/sh\nprintf \'install.sh %s\\n\' "$*" >> "$STUB_LOG"\n',
    );
    return f;
  };

  test("refuses --force without calling the gate or the installer", () => {
    const f = withDeployRepo();
    const run = shCli(join(f.repo, "scripts", "deploy-local.sh"), f.repo, f, [
      "--force",
    ]);
    expect(run.status).toBe(2);
    expect(logLines(f)).toEqual([]);
  });

  test("runs deploy/install.sh only after the gate verifies", () => {
    const f = withDeployRepo();
    const run = shCli(join(f.repo, "scripts", "deploy-local.sh"), f.repo, f, [
      "--env",
      "x",
    ]);
    expect(run.status).toBe(0);
    expect(logLines(f)).toContain("bun run gate --verify");
    expect(logLines(f)).toContain("install.sh --env x");
  });

  test("blocks the deploy when --verify fails", () => {
    const f = withDeployRepo();
    const run = shCli(
      join(f.repo, "scripts", "deploy-local.sh"),
      f.repo,
      f,
      [],
      {
        STUB_BUN_EXIT: "1",
      },
    );
    expect(run.status).toBe(1);
    expect(logLines(f)).toEqual(["bun run gate --verify"]);
  });
});

describe("the opt-in pre-push hook", () => {
  const withHookRepo = () => {
    const f = newRepo();
    copyFileSync(prePush, join(f.repo, "scripts", "pre-push-gate.sh"));
    git(f.repo, "add", "scripts/pre-push-gate.sh");
    git(f.repo, "commit", "-qm", "add pre-push hook script");
    const remote = join(f.home, "remote.git");
    mkdirSync(remote);
    git(remote, "init", "-q", "--bare");
    git(f.repo, "remote", "add", "origin", remote);
    return { f, remote };
  };

  const gitPush = (
    cwd: string,
    f: Fixture,
    refs: string | string[],
    extra: Record<string, string> = {},
  ): CliResult => {
    const args = Array.isArray(refs) ? refs : [refs];
    const r = Bun.spawnSync(["git", "push", "origin", ...args], {
      cwd,
      env: gateEnv(f, extra),
    });
    return {
      status: r.exitCode,
      stdout: r.stdout.toString(),
      stderr: r.stderr.toString(),
    };
  };

  test("enforces the hook during a real git push from a normal repository", () => {
    const { f, remote } = withHookRepo();
    const install = shCli(prePush, f.repo, f, ["--install"]);
    expect(install.status).toBe(0);
    expect(existsSync(join(f.repo, ".git", "hooks", "pre-push"))).toBe(true);

    const blocked = gitPush(f.repo, f, "main", { STUB_BUN_EXIT: "1" });
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain("push blocked");
    expect(git(remote, "branch", "--list")).toBe("");

    const allowed = gitPush(f.repo, f, "main");
    expect(allowed.status).toBe(0);
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(head(f));
    expect(logLines(f)).toContain("bun run gate --verify");
  });

  test("blocks pushing an unverified second branch or multi-branch push from a verified checkout, while allowing deletions", () => {
    const { f, remote } = withHookRepo();
    expect(shCli(prePush, f.repo, f, ["--install"]).status).toBe(0);

    // Create an unverified second branch with a different commit, then return to main.
    git(f.repo, "checkout", "-q", "-b", "other");
    writeFileSync(join(f.repo, "unverified.ts"), "export const u = 1;\n");
    git(f.repo, "add", "unverified.ts");
    git(f.repo, "commit", "-qm", "unverified commit on other");
    git(f.repo, "checkout", "-q", "main");

    const singleOther = gitPush(f.repo, f, "other");
    expect(singleOther.status).not.toBe(0);
    expect(singleOther.stderr).toContain("differs from checked-out HEAD");
    expect(git(remote, "branch", "--list")).toBe("");
    expect(logLines(f)).toEqual([]);

    const multiPush = gitPush(f.repo, f, ["main", "other"]);
    expect(multiPush.status).not.toBe(0);
    expect(multiPush.stderr).toContain("differs from checked-out HEAD");
    expect(git(remote, "branch", "--list")).toBe("");
    expect(logLines(f)).toEqual([]);

    // Pushing checked-out main works, and deleting a remote branch does not require a receipt.
    expect(gitPush(f.repo, f, "main").status).toBe(0);
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(head(f));
    const del = gitPush(f.repo, f, ["--delete", "main"], {
      STUB_BUN_EXIT: "1",
    });
    expect(del.status).toBe(0);
    expect(git(remote, "branch", "--list")).toBe("");
  });

  test("installs into the shared hooks dir and executes on a real git push from a linked worktree", () => {
    const { f, remote } = withHookRepo();
    const wt = join(f.home, "linked-wt");
    git(f.repo, "worktree", "add", "-q", "-b", "feat", wt);
    writeFileSync(join(wt, "feature.ts"), "export const x = 1;\n");
    git(wt, "add", "feature.ts");
    git(wt, "commit", "-qm", "worktree commit");

    // Log pwd alongside bun args so we confirm the hook verified the pushing worktree.
    stub(
      f.bin,
      "bun",
      [
        'printf \'bun@%s %s\\n\' "$(pwd)" "$*" >> "$STUB_LOG"',
        'if [ -n "$STUB_BUN_EXIT" ]; then exit "$STUB_BUN_EXIT"; fi',
        "exit 0",
      ].join("\n"),
    );

    const install = shCli(join(wt, "scripts", "pre-push-gate.sh"), wt, f, [
      "--install",
    ]);
    expect(install.status).toBe(0);
    expect(existsSync(join(f.repo, ".git", "hooks", "pre-push"))).toBe(true);
    expect(
      existsSync(
        join(f.repo, ".git", "worktrees", "linked-wt", "hooks", "pre-push"),
      ),
    ).toBe(false);

    const blocked = gitPush(wt, f, "feat", { STUB_BUN_EXIT: "1" });
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain("push blocked");
    expect(git(remote, "branch", "--list", "feat")).toBe("");

    const allowed = gitPush(wt, f, "feat");
    expect(allowed.status).toBe(0);
    expect(git(remote, "rev-parse", "refs/heads/feat")).toBe(
      git(wt, "rev-parse", "HEAD"),
    );
    expect(logLines(f)).toContain(`bun@${wt} run gate --verify`);
  });

  test("honors core.hooksPath (both relative and absolute) during a real git push", () => {
    const { f, remote } = withHookRepo();
    git(f.repo, "config", "core.hooksPath", ".custom-hooks");
    const relInstall = shCli(prePush, f.repo, f, ["--install"]);
    expect(relInstall.status).toBe(0);
    expect(existsSync(join(f.repo, ".custom-hooks", "pre-push"))).toBe(true);
    expect(existsSync(join(f.repo, ".git", "hooks", "pre-push"))).toBe(false);

    const relBlocked = gitPush(f.repo, f, "main", { STUB_BUN_EXIT: "1" });
    expect(relBlocked.status).not.toBe(0);
    expect(relBlocked.stderr).toContain("push blocked");

    const absHooks = join(f.home, "global-hooks");
    git(f.repo, "config", "core.hooksPath", absHooks);
    const absInstall = shCli(prePush, f.repo, f, ["--install"]);
    expect(absInstall.status).toBe(0);
    expect(existsSync(join(absHooks, "pre-push"))).toBe(true);

    const absBlocked = gitPush(f.repo, f, "main", { STUB_BUN_EXIT: "1" });
    expect(absBlocked.status).not.toBe(0);
    expect(absBlocked.stderr).toContain("push blocked");

    const absAllowed = gitPush(f.repo, f, "main");
    expect(absAllowed.status).toBe(0);
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(head(f));
  });

  test("install refuses to run outside a git repository", () => {
    const { f } = withHookRepo();
    const run = shCli(prePush, f.home, f, ["--install"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("not inside a git repository");
  });
});
