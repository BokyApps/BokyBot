import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import type { run } from "../runtimes/scan.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import {
  antigravityMediaAdapter,
  antigravityMediaRun,
  parseAntigravityPrintOutput,
} from "./antigravity.ts";
import {
  ANTIGRAVITY_MEDIA_MODEL,
  type CapabilitySourceContext,
  CapabilitySourceError,
} from "./sources.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const install: RuntimeInstall = {
  status: "managed",
  path: "/usr/bin/agy",
  version: "1.6.7",
};

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
  "base64",
);

function makeSignedInDataDir(accountId = "default") {
  const dir = mkdtempSync(join(tmpdir(), "boky-agy-cap-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const acpDir =
    accountId === "default"
      ? join(dir, "runtimes", "antigravity", "home", "antigravity-acp")
      : join(
          dir,
          "runtimes",
          "antigravity",
          "accounts",
          accountId,
          "home",
          "antigravity-acp",
        );
  mkdirSync(acpDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(acpDir, "antigravity-oauth-token"), "tok", {
    mode: 0o600,
  });
  return { dir, acpDir };
}

test("parseAntigravityPrintOutput extracts conversation id, status and response", () => {
  const parsed = parseAntigravityPrintOutput(
    JSON.stringify({
      conversation_id: "conv-1234",
      status: "SUCCESS",
      response: "/tmp/out/apple.png\n",
    }),
  );
  expect(parsed).toEqual({
    conversationId: "conv-1234",
    status: "SUCCESS",
    answer: "/tmp/out/apple.png\n",
  });
});

test("antigravityMediaRun runs sandboxed print mode, reads generated image, scrubs secrets and cleans artifacts", async () => {
  const { dir, acpDir } = makeSignedInDataDir();
  const calls: {
    argv: string[];
    env: Record<string, string>;
    cwd?: string;
  }[] = [];
  const conversationId = "conv-img-01";
  const fake: typeof run = async (argv, env, _timeoutMs, options) => {
    calls.push({ argv, env, ...(options?.cwd ? { cwd: options.cwd } : {}) });
    const brainDir = join(acpDir, "brain", conversationId);
    const convDir = join(acpDir, "conversations");
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(brainDir, "apple.png"), png);
    writeFileSync(join(convDir, `${conversationId}.db`), "sqlite");
    const reported = join(
      env.GEMINI_HOME ?? "",
      ".gemini",
      "antigravity-cli",
      "brain",
      conversationId,
      "apple.png",
    );
    return {
      code: 0,
      stdout: JSON.stringify({
        conversation_id: conversationId,
        status: "SUCCESS",
        response: `${reported}\n`,
      }),
    };
  };

  const runner = antigravityMediaRun({
    dataDir: dir,
    env: {
      PATH: "/usr/bin",
      BOKY_TOKEN: "hub-secret",
      GOOGLE_API_KEY: "google-secret",
      GEMINI_API_KEY: "gemini-secret",
    },
    detect: async () => install,
    run: fake,
  });

  const media = await runner({
    accountId: "default",
    prompt: "a red apple",
    slot: "image",
    signal: AbortSignal.timeout(5000),
  });
  expect(media.mediaType).toBe("image/png");
  expect(Buffer.from(media.bytes)).toEqual(png);

  const call = calls[0];
  if (!call) throw new Error("agy was not invoked");
  expect(call.argv[0]).toBe("/usr/bin/agy");
  expect(call.argv).toContain("--no-server");
  expect(call.argv).toContain("--sandbox");
  expect(call.argv).toContain("--disable-slash-commands");
  expect(call.argv).toContain("--dangerously-skip-permissions");
  expect(
    call.argv.some(
      (a) => a.startsWith("--print=") && a.includes("a red apple"),
    ),
  ).toBe(true);
  expect(call.env.BOKY_TOKEN).toBeUndefined();
  expect(call.env.GOOGLE_API_KEY).toBeUndefined();
  expect(call.env.GEMINI_API_KEY).toBeUndefined();
  expect(call.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
  // Temporary cwd, temp home, and conversation artifacts are all cleaned up.
  expect(existsSync(call.cwd ?? "")).toBe(false);
  expect(existsSync(call.env.HOME ?? "")).toBe(false);
  expect(existsSync(join(acpDir, "brain", conversationId))).toBe(false);
  expect(
    existsSync(join(acpDir, "conversations", `${conversationId}.db`)),
  ).toBe(false);
});

test("antigravityMediaRun rejects symlinked images escaping the conversation folder", async () => {
  const { dir, acpDir } = makeSignedInDataDir();
  const outside = join(dir, "outside.png");
  writeFileSync(outside, png);
  const conversationId = "conv-escape-01";
  const fake: typeof run = async () => {
    const brainDir = join(acpDir, "brain", conversationId);
    mkdirSync(brainDir, { recursive: true });
    symlinkSync(outside, join(brainDir, "link.png"));
    return {
      code: 0,
      stdout: JSON.stringify({
        conversation_id: conversationId,
        status: "SUCCESS",
        response: join(brainDir, "link.png"),
      }),
    };
  };
  const runner = antigravityMediaRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    run: fake,
  });
  await expect(
    runner({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    }),
  ).rejects.toThrow("did not return an image");
});

test("antigravityMediaRun reports signed-out accounts and quota errors cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boky-agy-signedout-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const signedOut = antigravityMediaRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    run: async () => null,
  });
  await expect(
    signedOut({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    }),
  ).rejects.toThrow("not signed in");

  const { dir: quotaDir } = makeSignedInDataDir();
  const quotaRunner = antigravityMediaRun({
    dataDir: quotaDir,
    env: {},
    detect: async () => install,
    run: async () => ({
      code: 1,
      stdout: JSON.stringify({
        status: "ERROR",
        error: "RESOURCE_EXHAUSTED: 429 quota exceeded",
      }),
    }),
  });
  await expect(
    quotaRunner({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    }),
  ).rejects.toThrow("image limit was reached");
});

test("antigravityMediaAdapter validates bytes and returns media", async () => {
  const adapter = antigravityMediaAdapter({
    slot: "image",
    run: async () => ({ bytes: new Uint8Array(png), mediaType: "image/png" }),
  });
  expect(adapter.models()).toEqual([ANTIGRAVITY_MEDIA_MODEL]);
  const ctx: CapabilitySourceContext = {
    userId: newId("user"),
    callId: newId("toolCall"),
    tainted: false,
    signal: AbortSignal.timeout(5000),
    selection: {
      source: { kind: "brain", brainId: "harness:antigravity:default" },
      model: ANTIGRAVITY_MEDIA_MODEL,
    },
    source: { kind: "brain", brainId: "harness:antigravity:default" },
    label: "Antigravity · Google sub",
  };
  const ok = await adapter.run({ text: "a cat" }, ctx);
  expect(ok.status).toBe("ok");
  expect(ok.media?.mediaType).toBe("image/png");

  const badAdapter = antigravityMediaAdapter({
    slot: "image",
    run: async () => {
      throw new CapabilitySourceError("rate_limited", "limit reached");
    },
  });
  const err = await badAdapter.run({ text: "a cat" }, ctx);
  expect(err.status).toBe("error");
  expect(err.error?.code).toBe("rate_limited");
});
