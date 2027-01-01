import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import type { CodexProcess, CodexSpawn } from "../runtimes/codex.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import { codexMediaAdapter, codexMediaRun } from "./codex.ts";
import {
  type CapabilitySourceContext,
  CapabilitySourceError,
  CODEX_MEDIA_MODEL,
} from "./sources.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const install: RuntimeInstall = {
  status: "managed",
  path: "/usr/bin/codex",
  version: "0.177.4",
};

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
  "base64",
);

function dataDir() {
  const dir = mkdtempSync(join(tmpdir(), "boky-codex-cap-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeCodexProcess(
  onWrite: (
    msg: Record<string, unknown>,
    send: (frame: Record<string, unknown>) => void,
    close: () => void,
  ) => void,
): CodexProcess & { killed: boolean } {
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const send = (frame: Record<string, unknown>) => {
    if (closed) return;
    queue.push(JSON.stringify(frame));
    wake?.();
    wake = undefined;
  };
  const close = () => {
    closed = true;
    wake?.();
    wake = undefined;
  };
  const proc: CodexProcess & { killed: boolean } = {
    killed: false,
    write(line: string) {
      const parsed = JSON.parse(line.trim()) as Record<string, unknown>;
      queueMicrotask(() => onWrite(parsed, send, close));
    },
    lines: {
      async *[Symbol.asyncIterator]() {
        while (!closed || queue.length > 0) {
          if (queue.length > 0) {
            const next = queue.shift();
            if (next !== undefined) yield next;
            continue;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    },
    kill() {
      proc.killed = true;
      close();
    },
  };
  return proc;
}

test("codexMediaRun runs ephemeral read-only app-server turn, declines tool approvals, and reads saved image", async () => {
  const dir = dataDir();
  const seenArgv: string[][] = [];
  const seenEnv: Record<string, string>[] = [];
  const seenCwd: string[] = [];
  const seenRequests: { method: string; params: unknown }[] = [];
  const approvalDecisions: unknown[] = [];

  const spawn: CodexSpawn = (argv, options) => {
    seenArgv.push(argv);
    seenEnv.push(options.env);
    seenCwd.push(options.cwd);
    const home = options.env.CODEX_HOME ?? "";
    const imgDir = join(home, "generated_images");
    mkdirSync(imgDir, { recursive: true });
    const savedPath = join(imgDir, "apple.png");
    writeFileSync(savedPath, png);

    return fakeCodexProcess((msg, send) => {
      if (typeof msg.method === "string") {
        seenRequests.push({ method: msg.method, params: msg.params });
        if (msg.method === "initialize") {
          send({ id: msg.id, result: { userAgent: "codex" } });
        } else if (msg.method === "account/read") {
          send({
            id: msg.id,
            result: { account: { type: "chatgpt", email: "me@example.com" } },
          });
        } else if (msg.method === "thread/start") {
          send({ id: msg.id, result: { thread: { id: "thr_img_1" } } });
        } else if (msg.method === "turn/start") {
          send({ id: msg.id, result: { turn: { id: "trn_1" } } });
          // Ask for shell approval — capability runner must decline.
          send({
            id: "req_cmd_1",
            method: "item/commandExecution/requestApproval",
            params: { threadId: "thr_img_1", itemId: "cmd_1", command: "ls" },
          });
          send({
            method: "item/completed",
            params: {
              threadId: "thr_img_1",
              item: {
                id: "ig_1",
                type: "imageGeneration",
                status: "completed",
                savedPath,
              },
            },
          });
          send({
            method: "turn/completed",
            params: { threadId: "thr_img_1", turn: { status: "completed" } },
          });
        }
      } else if (msg.id === "req_cmd_1") {
        approvalDecisions.push(msg.result);
      }
    });
  };

  const runner = codexMediaRun({
    dataDir: dir,
    env: {
      PATH: "/usr/bin",
      BOKY_TOKEN: "hub-secret",
      OPENAI_API_KEY: "ambient-openai-secret",
    },
    detect: async () => install,
    spawn,
  });

  const media = await runner({
    accountId: "default",
    prompt: "a red apple",
    slot: "image",
    signal: AbortSignal.timeout(5000),
  });

  expect(media.mediaType).toBe("image/png");
  expect(Buffer.from(media.bytes)).toEqual(png);
  expect(seenArgv[0]).toContain("features.image_generation=true");
  expect(seenArgv[0]?.at(-1)).toBe("app-server");
  expect(seenEnv[0]?.BOKY_TOKEN).toBeUndefined();
  expect(seenEnv[0]?.OPENAI_API_KEY).toBeUndefined();
  expect(seenEnv[0]?.CODEX_HOME).toEndWith("runtimes/codex/home");
  const threadStart = seenRequests.find((r) => r.method === "thread/start")
    ?.params as Record<string, unknown>;
  expect(threadStart.ephemeral).toBe(true);
  expect(threadStart.sandbox).toBe("read-only");
  expect(threadStart.approvalPolicy).toBe("on-request");
  expect(approvalDecisions).toEqual([{ decision: "decline" }]);
  expect(existsSync(seenCwd[0] ?? "")).toBe(false);
});

test("codexMediaRun supports inline base64 imageGeneration result and reports usage limit failures", async () => {
  const dir = dataDir();
  const base64Spawn: CodexSpawn = () =>
    fakeCodexProcess((msg, send) => {
      if (msg.method === "initialize") send({ id: msg.id, result: {} });
      else if (msg.method === "account/read")
        send({ id: msg.id, result: { account: { type: "chatgpt" } } });
      else if (msg.method === "thread/start")
        send({ id: msg.id, result: { thread: { id: "thr_b64" } } });
      else if (msg.method === "turn/start") {
        send({ id: msg.id, result: { turn: { id: "trn_b64" } } });
        send({
          method: "item/completed",
          params: {
            threadId: "thr_b64",
            item: {
              id: "ig_b64",
              type: "imageGeneration",
              status: "completed",
              result: png.toString("base64"),
            },
          },
        });
        send({
          method: "turn/completed",
          params: { threadId: "thr_b64", turn: { status: "completed" } },
        });
      }
    });

  const media = await codexMediaRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    spawn: base64Spawn,
  })({
    accountId: "default",
    prompt: "a fox",
    slot: "image",
    signal: AbortSignal.timeout(5000),
  });
  expect(media.mediaType).toBe("image/png");
  expect(Buffer.from(media.bytes)).toEqual(png);

  const limitSpawn: CodexSpawn = () =>
    fakeCodexProcess((msg, send) => {
      if (msg.method === "initialize") send({ id: msg.id, result: {} });
      else if (msg.method === "account/read")
        send({ id: msg.id, result: { account: { type: "chatgpt" } } });
      else if (msg.method === "thread/start")
        send({ id: msg.id, result: { thread: { id: "thr_lim" } } });
      else if (msg.method === "turn/start") {
        send({ id: msg.id, result: { turn: { id: "trn_lim" } } });
        send({
          method: "item/completed",
          params: {
            threadId: "thr_lim",
            item: {
              id: "ig_lim",
              type: "imageGeneration",
              status: "failed",
              failure: { type: "usageLimitExceeded" },
            },
          },
        });
        send({
          method: "turn/completed",
          params: { threadId: "thr_lim", turn: { status: "completed" } },
        });
      }
    });

  await expect(
    codexMediaRun({
      dataDir: dir,
      env: {},
      detect: async () => install,
      spawn: limitSpawn,
    })({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    }),
  ).rejects.toThrow("image limit was reached");
});

test("codexMediaRun rejects signed-out accounts and missing installs", async () => {
  const dir = dataDir();
  await expect(
    codexMediaRun({
      dataDir: dir,
      env: {},
      detect: async () => ({ status: "missing" }),
    })({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    }),
  ).rejects.toThrow("not installed");

  const signedOutSpawn: CodexSpawn = () =>
    fakeCodexProcess((msg, send) => {
      if (msg.method === "initialize") send({ id: msg.id, result: {} });
      else if (msg.method === "account/read")
        send({ id: msg.id, result: { account: null } });
    });
  await expect(
    codexMediaRun({
      dataDir: dir,
      env: {},
      detect: async () => install,
      spawn: signedOutSpawn,
    })({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    }),
  ).rejects.toThrow("not signed in");
});

test("codexMediaAdapter validates bytes and surfaces errors cleanly", async () => {
  const adapter = codexMediaAdapter({
    slot: "image",
    run: async () => ({ bytes: new Uint8Array(png), mediaType: "image/png" }),
  });
  expect(adapter.models()).toEqual([CODEX_MEDIA_MODEL]);
  const ctx: CapabilitySourceContext = {
    userId: newId("user"),
    callId: newId("toolCall"),
    tainted: false,
    signal: AbortSignal.timeout(5000),
    selection: {
      source: { kind: "brain", brainId: "harness:codex:default" },
      model: CODEX_MEDIA_MODEL,
    },
    source: { kind: "brain", brainId: "harness:codex:default" },
    label: "Codex · ChatGPT sub",
  };
  const ok = await adapter.run({ text: "a cat" }, ctx);
  expect(ok.status).toBe("ok");
  expect(ok.media?.mediaType).toBe("image/png");

  const badAdapter = codexMediaAdapter({
    slot: "image",
    run: async () => {
      throw new CapabilitySourceError("rate_limited", "limit reached");
    },
  });
  const err = await badAdapter.run({ text: "a cat" }, ctx);
  expect(err.status).toBe("error");
  expect(err.error?.code).toBe("rate_limited");
});
