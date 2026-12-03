/**
 * Abuse cases for RA-19, the node's interactive terminal sessions. TASKS.md rule 6.
 *
 * A session is a shell as the device's own user with a live credential-free environment. These
 * tests are about the boundaries policy cannot see once a call is approved:
 *
 * - a session id belongs to the bot that opened it: another bot's read/send/close gets exactly
 *   the same `no_session` answer as a made-up id, so the tool is not an existence oracle;
 * - a confined call is refused, because a PTY runs on the host and never in the container;
 * - the node's own `BOKY_*` secrets never reach the child (INV-24), and a secret the child does
 *   print is redacted before the result leaves the node (INV-07);
 * - the advertised limits (8 per node, 4 per bot) hold, so one bot cannot exhaust the device.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Node,
  REDACTED,
  registerTerminalTools,
  type TerminalToolOptions,
  type TerminalTools,
} from "@bokybot/node";
import type {
  BotId,
  DeviceId,
  ToolCallId,
  ToolCallSandbox,
  ToolDef,
} from "@bokybot/protocol";
import { FakeHub, fixtures } from "@bokybot/protocol/testing";
import type {
  ToolContext,
  ToolHandler,
  ToolOutput,
} from "../../packages/node/src/registry.ts";

const POSIX = process.platform !== "win32";
const CANARY = `boky-canary-${crypto.randomUUID()}`;

let home: string;
let handles: TerminalTools[];
let cleanups: (() => void | Promise<void>)[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "boky-terminal-abuse-"));
  handles = [];
  cleanups = [];
});

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.closeAll();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  rmSync(home, { recursive: true, force: true });
});

interface CallOptions {
  bot?: string;
  sandbox?: ToolCallSandbox;
}

function terminal(options: TerminalToolOptions = {}) {
  const tools = new Map<
    string,
    { def: ToolDef; handler: ToolHandler<unknown> }
  >();
  const handle = registerTerminalTools(
    {
      registerTool(def: ToolDef, handler: ToolHandler<unknown>) {
        tools.set(def.spec.name, { def, handler });
      },
      // OB-92's `terminal.secret` is the Hub's, not a tool; these tests don't send it.
      onHubRequest() {},
    } as unknown as Node,
    {
      home,
      settleMs: 50,
      openSettleMs: 2000,
      killGraceMs: 200,
      ...options,
    },
  );
  handles.push(handle);
  return (
    name: string,
    args: Record<string, unknown>,
    call: CallOptions = {},
  ): Promise<ToolOutput> => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`${name} is not registered`);
    const ctx: ToolContext = {
      callId: "call_terminals1" as ToolCallId,
      deviceId: "dev_terminals1" as DeviceId,
      risk: name === "terminal_read" ? "read" : "exec",
      signal: new AbortController().signal,
      progress: () => {},
      registerSecret: () => {},
      registerDigits: () => {},
      ...(call.bot === undefined ? {} : { bot: call.bot as BotId }),
      ...(call.sandbox === undefined ? {} : { sandbox: call.sandbox }),
    };
    return Promise.resolve(tool.handler(tool.def.params.parse(args), ctx));
  };
}

const SESSION_ID = /\[terminal (term_[a-z2-7]{26}) ·/;

function sessionId(out: ToolOutput): string {
  const id = SESSION_ID.exec(out.output)?.[1];
  if (id === undefined) throw new Error("no session id in the output");
  return id;
}

async function untilScreen(
  read: () => Promise<ToolOutput>,
  pattern: RegExp,
  timeoutMs = 5000,
): Promise<ToolOutput> {
  const deadline = Date.now() + timeoutMs;
  let out = await read();
  while (!pattern.test(out.output) && Date.now() < deadline) {
    out = await read();
  }
  return out;
}

const WAITING_DEFAULT =
  "process.stdout.write('waiting> '); setInterval(() => {}, 1000);";

describe.skipIf(!POSIX)("SEC RA-19: a session belongs to one bot", () => {
  test("another bot's read, send and close answer exactly like a random id", async () => {
    const call = terminal();
    const scriptPath = join(home, "waiting.js");
    writeFileSync(scriptPath, WAITING_DEFAULT);
    const command = `'${process.execPath}' '${scriptPath}'`;
    const opened = await call(
      "terminal_open",
      { command },
      { bot: "bot_alice" },
    );
    const id = sessionId(opened);
    const random = "term_aaaaaaaaaaaaaaaaaaaaaaaaaa";

    const cases: { name: string; args: Record<string, unknown> }[] = [
      { name: "terminal_read", args: {} },
      { name: "terminal_send", args: { text: "hidden-command\r" } },
      { name: "terminal_close", args: {} },
    ];
    for (const { name, args } of cases) {
      const foreign = await call(
        name,
        { session: id, ...args },
        { bot: "bot_mallory" },
      );
      const unknown = await call(
        name,
        { session: random, ...args },
        { bot: "bot_alice" },
      );
      expect(foreign).toEqual(unknown);
      expect(foreign.error).toEqual({
        code: "no_session",
        message: "no such terminal session",
      });
      expect(foreign.output).toBe("");
    }

    // The owner still has it, and Mallory's attempts did not touch it.
    const owner = await untilScreen(
      () => call("terminal_read", { session: id }, { bot: "bot_alice" }),
      /waiting>/,
    );
    expect(owner.status).toBe("ok");
    expect(owner.output).toContain("waiting>");
  });

  test("session ids are unguessable: 26 base32 characters from 16 random bytes, and distinct", async () => {
    const call = terminal();
    const first = await call(
      "terminal_open",
      { command: "sleep 30" },
      { bot: "bot_alice" },
    );
    const second = await call(
      "terminal_open",
      { command: "sleep 30" },
      { bot: "bot_alice" },
    );
    const a = sessionId(first);
    const b = sessionId(second);
    expect(a).toMatch(/^term_[a-z2-7]{26}$/);
    expect(b).toMatch(/^term_[a-z2-7]{26}$/);
    expect(a).not.toBe(b);
  });
});

describe.skipIf(!POSIX)(
  "SEC RA-19: a confined call never gets a host PTY",
  () => {
    test("every terminal tool refuses a sandboxed call", async () => {
      const call = terminal();
      const sandbox: ToolCallSandbox = { bot: "bot_alice" as BotId, roots: [] };
      const cases: { name: string; args: Record<string, unknown> }[] = [
        { name: "terminal_open", args: { command: "true" } },
        { name: "terminal_send", args: { session: "term_x", text: "x" } },
        { name: "terminal_read", args: { session: "term_x" } },
        { name: "terminal_close", args: { session: "term_x" } },
      ];
      for (const { name, args } of cases) {
        const out = await call(name, args, { sandbox });
        expect(out.status).toBe("error");
        expect(out.error?.code).toBe("sandboxed");
        expect(out.error?.message).toContain("not offered in a sandboxed run");
      }
    });
  },
);

describe.skipIf(!POSIX)(
  "SEC RA-19: the node's secrets never reach the child",
  () => {
    test("BOKY_* variables are filtered out and cannot be asked for", async () => {
      const call = terminal({
        env: {
          ...process.env,
          BOKY_NODE_TOKEN: CANARY,
          BOKY_HUB_URL: `wss://${CANARY}.example`,
          AWS_SECRET_ACCESS_KEY: CANARY,
        },
      });
      const opened = await call("terminal_open", {
        command: `${process.execPath} -e 'console.log(Object.entries(process.env).map(([k, v]) => k + "=" + v).join("\\n"))'`,
      });
      const id = sessionId(opened);
      const out = await untilScreen(
        () => call("terminal_read", { session: id, waitMs: 500 }),
        /exited \(code 0\)/,
      );
      expect(out.status).toBe("ok");
      expect(out.output).not.toContain(CANARY);
      expect(out.output).not.toMatch(/BOKY_/i);
      expect(out.output).toContain("TERM=xterm-256color");
      expect(out.output).toContain("COLORTERM=truecolor");

      for (const name of [
        "BOKY_NODE_TOKEN",
        "boky_node_token",
        "Boky_Hub_Url",
      ]) {
        expect(() =>
          call("terminal_open", { command: "true", env: { [name]: "x" } }),
        ).toThrow();
      }
    });

    test("the node's token, printed by the program, is redacted from the result", async () => {
      const hub = await FakeHub.start({ devices: [fixtures.vm] });
      const node = new Node({
        hubUrl: hub.nodeUrl,
        token: hub.nodeToken,
        deviceInfo: () => fixtures.vmInfo,
      });
      const handle = registerTerminalTools(node, {
        home,
        settleMs: 50,
        openSettleMs: 2000,
      });
      handles.push(handle);
      cleanups.push(async () => {
        await node.stop();
        await hub.stop();
      });
      node.start();
      await node.whenReady(5000);

      const token = hub.nodeToken;
      const script = `process.stdout.write(${JSON.stringify(token)} + "\\n");`;
      const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;

      let outcome: { output?: string; status?: string } | undefined;
      await hub.play(async function* (ctx) {
        outcome = await ctx.callTool({
          tool: "terminal_open",
          args: { command },
          deviceId: fixtures.ids.vm as DeviceId,
          risk: "exec",
        });
        yield { delayMs: 0 };
      });
      const sent = hub.received
        .flatMap((frame) =>
          frame.method === "tool.result" && frame.params
            ? [String((frame.params as { output?: unknown }).output ?? "")]
            : [],
        )
        .join("");
      expect(sent).not.toContain(token);
      expect(sent).toContain(REDACTED);
      expect(outcome?.output ?? "").not.toContain(token);
      expect(outcome?.output ?? "").toContain(REDACTED);
    });
  },
);

describe.skipIf(!POSIX)("SEC RA-19: one bot cannot exhaust the device", () => {
  test("the 5th live session of a bot and the 9th on the node are refused", async () => {
    const call = terminal({ settleMs: 5, openSettleMs: 500 });
    for (let i = 0; i < 4; i++) {
      const out = await call(
        "terminal_open",
        { command: "sleep 30" },
        { bot: "bot_alpha" },
      );
      expect(out.status).toBe("ok");
    }
    expect(
      (
        await call(
          "terminal_open",
          { command: "sleep 30" },
          { bot: "bot_alpha" },
        )
      ).error?.code,
    ).toBe("too_many_sessions");

    for (let i = 0; i < 4; i++) {
      const out = await call(
        "terminal_open",
        { command: "sleep 30" },
        { bot: "bot_beta" },
      );
      expect(out.status).toBe("ok");
    }
    expect(
      (
        await call(
          "terminal_open",
          { command: "sleep 30" },
          { bot: "bot_beta" },
        )
      ).error?.code,
    ).toBe("too_many_sessions");
    expect(
      (
        await call(
          "terminal_open",
          { command: "sleep 30" },
          { bot: "bot_gamma" },
        )
      ).error?.code,
    ).toBe("too_many_sessions");
  });
});
