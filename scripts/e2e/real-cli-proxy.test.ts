/**
 * The H-18b real-CLI e2e script must launch the CLIs the way the node does.
 *
 * `real-cli-proxy.sh` runs the real `codex exec` and `claude -p` through a throwaway Hub.
 * Its proxy env and argv come from `proxyTargetsScript`, which calls the node's own
 * `proxyTarget`, so the run cannot drift from `coding-cli.ts` (review #111 finding 5). These
 * cases check that every variable and argument `proxyTarget` returns reaches the sourced
 * shell fragment, and that the Codex token never lands in an OpenAI variable another provider
 * could read (review #111 finding 3).
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proxyTarget } from "@bokybot/node";
import { proxyTargetsScript } from "./real-cli-proxy.setup.ts";

const HUB = "http://127.0.0.1:8080";
const TOKEN = "bkp1.device1.1700000000000.the-signature";
const MODEL_REF = "prov/m";

describe("H-18b real CLI proxy targets", () => {
  test("every proxyTarget env var and arg reaches the sourced shell fragment", () => {
    const ws = "ws://127.0.0.1:8080";
    const codex = proxyTarget("codex", ws, TOKEN, MODEL_REF);
    const claude = proxyTarget("claude", ws, TOKEN, MODEL_REF);
    if (codex === null || claude === null)
      throw new Error("proxyTarget refused");

    const script = proxyTargetsScript(HUB, TOKEN, MODEL_REF);

    expect(script).toContain(`MODEL_REF='${MODEL_REF}'`);
    for (const [name, value] of Object.entries(codex.env)) {
      expect(script).toContain(`${name}=${value}`);
    }
    for (const arg of codex.args) expect(script).toContain(arg);
    for (const [name, value] of Object.entries(claude.env)) {
      expect(script).toContain(`${name}=${value}`);
    }
    for (const arg of claude.args) expect(script).toContain(arg);
  });

  test("the Codex token is Boky-only: no OpenAI variable can carry it off-Hub", () => {
    const script = proxyTargetsScript(HUB, TOKEN, MODEL_REF);
    expect(script).toContain(`BOKYBOT_PROXY_TOKEN=${TOKEN}`);
    expect(script).toContain(
      "model_providers.boky.env_key=BOKYBOT_PROXY_TOKEN",
    );
    // A profile or project provider that selects another `model_provider` reads
    // OPENAI_API_KEY; the token must not be there (review #111 finding 3).
    expect(script).not.toContain("OPENAI_");
  });

  test("a token with a quote cannot break out of the generated shell word", () => {
    const nasty = "a'b";
    const script = proxyTargetsScript(HUB, nasty, MODEL_REF);
    expect(script).toContain("BOKYBOT_PROXY_TOKEN=a'\\''b");
  });

  test("a hub URL proxyTarget cannot serve is refused, not guessed", () => {
    expect(() =>
      proxyTargetsScript("ftp://hub.example", TOKEN, MODEL_REF),
    ).toThrow();
  });
});

/**
 * The script itself, run against a real throwaway Hub with stub `codex` and `claude` that
 * exit with a chosen code (review #111 e2e findings 2-3). The provider points at the fake-IP
 * proxy range, which the owner may add without DNS and which the stubs never call. It spawns
 * a Hub, so it only runs with `E2E=1`: a plain `bun test` should not pay for guarding manual
 * tooling (review #111).
 */
const KEY = "sk-real-cli-e2e-test-0123456789abcdef";
const canRun =
  process.env.E2E !== undefined &&
  process.platform !== "win32" &&
  Bun.which("bash") !== null &&
  Bun.which("curl") !== null;

function runScript(exit: { codex: number; claude: number }) {
  const dir = mkdtempSync(join(tmpdir(), "boky-real-cli-test-"));
  try {
    for (const [cli, code] of Object.entries(exit)) {
      const stub = join(dir, cli);
      writeFileSync(stub, `#!/bin/sh\necho "${cli} stub"\nexit ${code}\n`);
      chmodSync(stub, 0o755);
    }
    const transcript = join(dir, "out", "run.txt");
    const env: Record<string, string> = {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      HOME: dir,
      TMPDIR: dir,
      BOKY_NODE_HOME: join(dir, "node"),
      OPENCODE_GO_BASE_URL: "https://198.18.0.1/v1",
      OPENCODE_GO_API_KEY: KEY,
      BOKY_E2E_TRANSCRIPT: transcript,
    };
    const p = Bun.spawnSync(
      ["bash", join(import.meta.dir, "real-cli-proxy.sh")],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const hubLog = join(dir, "out", "run.hub.log");
    return {
      exitCode: p.exitCode,
      stderr: p.stderr.toString(),
      transcript: existsSync(transcript)
        ? readFileSync(transcript, "utf8")
        : "",
      hubLog: existsSync(hubLog) ? readFileSync(hubLog, "utf8") : null,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!canRun)("H-18b real CLI proxy script", () => {
  test("a failing CLI fails the run, says FAIL, and keeps the Hub's log without the key", () => {
    const r = runScript({ codex: 1, claude: 0 });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("FAIL: 2 CLI run(s) exited non-zero");
    expect(r.transcript).toContain("FAIL: 2 CLI run(s) exited non-zero");
    expect(r.transcript).toContain("--- hub warnings and errors");
    expect(r.hubLog).not.toBeNull();
    expect(r.hubLog).not.toContain(KEY);
    expect(r.transcript).not.toContain(KEY);
  }, 60_000);

  test("a clean run exits 0, says PASS, and leaves no Hub log behind", () => {
    const r = runScript({ codex: 0, claude: 0 });
    expect(r.stderr).toContain("PASS: every CLI run exited 0");
    expect(r.transcript).toContain("PASS: every CLI run exited 0");
    expect(r.transcript).toContain("model: prv_");
    expect(r.transcript).toContain("/deepseek-v4.1-flash");
    expect(r.hubLog).toBeNull();
    expect(r.exitCode).toBe(0);
  }, 60_000);
});
