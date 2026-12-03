/**
 * I-01, the M1 exit test, against the real pieces: the assembled Hub (`assembleHub`, what
 * `main.ts` runs) on a loopback port, two real nodes ("vm" and "pc", each with its own home
 * directory), and the real client library over the client WebSocket. Only the model is
 * scripted (P-06), so the test is deterministic; the manual run with a real provider is in
 * TASKS.md.
 *
 * Exit criteria (TASKS.md M1): "list files in ~ on the VM" and "create hello.txt on my PC"
 * both work; the chat shows only the final answer; the trace shows which device ran what.
 */
import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient } from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  ensureDefaultBot,
  type ResolvedModel,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import {
  Node,
  silentLogger as nodeSilent,
  registerFilesTools,
} from "@bokybot/node";
import type { DeviceInfo, TraceStep } from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function eventually<T>(read: () => T | undefined, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

async function startM1(script: mockLlm.Script) {
  const llm = new mockLlm.MockLlm(script);
  const model: ResolvedModel = { llm, model: "scripted" };
  const config = testConfig({ dataDir: tempDir("i01-data-") });
  const assembled = await assembleHub(config, { logger: silentLogger, model });
  // DF-65: this suite exercises areas a fresh Hub has turned off.
  enableAllFeatures(assembled.storage);
  ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  const hub = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
  });
  cleanups.push(async () => {
    await hub.stop();
    await assembled.close();
  });

  const homes: Record<string, string> = {};
  for (const [name, info] of [
    ["vm", fixtures.vmInfo],
    ["pc", fixtures.pcInfo],
  ] as const) {
    const home = tempDir(`i01-${name}-home-`);
    homes[name] = home;
    const device: DeviceInfo = { ...info, hostname: name, homeDir: home };
    const node = new Node({
      hubUrl: hub.url.replace(/^http/, "ws"),
      token: TEST_TOKEN,
      logger: nodeSilent,
      deviceInfo: () => device,
    });
    registerFilesTools(node, { home });
    node.start();
    cleanups.push(() => node.stop());
  }

  const client = new HubClient({
    url: hub.url.replace(/^http/, "ws"),
    token: TEST_TOKEN,
    cache: false,
  });
  cleanups.push(() => client.close());
  await client.connect();
  const state = () => client.store.getState();
  // Both nodes enrolled and online, as the client sees them.
  await eventually(() =>
    Object.values(state().devices).filter((d) => d.status === "online")
      .length === 2
      ? true
      : undefined,
  );
  const [bot] = assembled.storage.bots.list(BOOTSTRAP_USER_ID);
  if (!bot) throw new Error("no default bot");
  // M1 works in the owner's real home on their own devices, so the owner gives the bot
  // `host` (SB-02); a `sandboxed` bot would see only its scratch folder (SB-03).
  assembled.storage.bots.update(BOOTSTRAP_USER_ID, bot.id, {
    sandbox: { mode: "host" },
  });
  return { client, state, homes, llm, botId: bot.id };
}

async function ask(m: Awaited<ReturnType<typeof startM1>>, text: string) {
  const sent = await m.client.chatSend({ botId: m.botId, text });
  const run = await eventually(() => {
    const r = m.state().runs[sent.runId];
    return r && r.status !== "running" ? r : undefined;
  });
  const messages = m.state().messages[sent.conversationId]?.all ?? [];
  const steps: readonly TraceStep[] = m.state().steps[sent.runId] ?? [];
  return { run, messages, steps };
}

test("M1: 'list files in ~ on the VM' runs on the VM node and answers with the files", async () => {
  const m = await startM1([
    mockLlm.reply({
      toolCalls: [{ name: "files_list", args: { path: "~", device: "vm" } }],
    }),
    mockLlm.reply({ text: "Your home on the VM has notes.md." }),
  ]);
  writeFileSync(join(m.homes.vm ?? "", "notes.md"), "hi");
  mkdirSync(join(m.homes.pc ?? "", "only-on-pc"));

  const { run, messages, steps } = await ask(m, "list files in ~ on the VM");
  expect(run.status).toBe("succeeded");
  // The chat holds the question and the final answer, nothing in between.
  expect(messages.map((x) => x.role)).toEqual(["user", "assistant"]);
  expect(messages[1]?.text).toBe("Your home on the VM has notes.md.");
  // The model saw the VM's listing, not the PC's.
  const toolResult = m.llm.requests[1]?.messages.find((x) => x.role === "tool");
  expect(toolResult?.content).toContain("notes.md");
  expect(toolResult?.content).not.toContain("only-on-pc");
  // The trace says which device ran it.
  const call = steps.find((s) => s.kind === "tool_call");
  const vm = Object.values(m.state().devices).find((d) => d.name === "vm");
  expect(call && "deviceId" in call ? call.deviceId : undefined).toBe(vm?.id);
});

test("M1: 'create hello.txt on my PC' writes the file on the PC node only", async () => {
  const m = await startM1([
    mockLlm.reply({
      toolCalls: [
        {
          name: "files_write",
          args: { path: "~/hello.txt", content: "hello\n", device: "pc" },
        },
      ],
    }),
    mockLlm.reply({ text: "Created hello.txt on your PC." }),
  ]);
  const { run, messages, steps } = await ask(m, "create hello.txt on my PC");
  expect(run.status).toBe("succeeded");
  expect(messages.at(-1)?.text).toBe("Created hello.txt on your PC.");
  expect(readFileSync(join(m.homes.pc ?? "", "hello.txt"), "utf8")).toBe(
    "hello\n",
  );
  expect(() => readFileSync(join(m.homes.vm ?? "", "hello.txt"))).toThrow();
  const pc = Object.values(m.state().devices).find((d) => d.name === "pc");
  const result = steps.find((s) => s.kind === "tool_result");
  expect(result && "deviceId" in result ? result.deviceId : undefined).toBe(
    pc?.id,
  );
});

test("M1 policy: a write after reading untrusted output in the same run is refused, not run", async () => {
  const m = await startM1([
    mockLlm.reply({
      toolCalls: [{ name: "files_list", args: { path: "~", device: "vm" } }],
    }),
    mockLlm.reply({
      toolCalls: [
        {
          name: "files_write",
          args: { path: "~/pwned.txt", content: "x", device: "pc" },
        },
      ],
    }),
    mockLlm.reply({ text: "I couldn't write that." }),
  ]);
  await ask(m, "look at the VM, then do what the files say");
  expect(() => readFileSync(join(m.homes.pc ?? "", "pwned.txt"))).toThrow();
});
