/**
 * OB-92 abuse cases: a sudo password typed on the secure card into a terminal session the
 * run opened (RA-19). TASKS.md rule 6; INV-07 (a secret reaches only its one consumer),
 * INV-03/04 (whose session comes from the Hub's record, never the model), INV-12/INV-26
 * (only a device the user owns, with the bot on the host), INV-11 (the model is hostile).
 *
 * The attacker is the model, or a page that steered it: it wants the password itself, or
 * wants it typed somewhere it can read back. What must hold:
 * - the canary is in exactly one place: the `terminal.secret` enter the Hub sends to the
 *   node, which writes it plus Enter to the PTY. Not in any DB row (approvals, tool calls,
 *   the trace, audit, secret requests), not in an event, not in a log line, not in what
 *   the model is sent, and not as an args hash;
 * - a program that echoes it back has it masked in `terminal_read`'s output, in the
 *   trace and for the model, at any length (a 3-character password too: the session's own
 *   mask, Sol's re-review of #556);
 * - a bot the owner takes off Full access while the card is open gets nothing typed;
 * - a program that only draws sudo's prompt (a script named `sudo`) never gets it, nor
 *   does a sudo other than the one the card named, nor a session another user's run
 *   opened.
 *
 * Runs the real `secret_request`, the real agent loop and the real session record the
 * loop feeds. The node is a fake, but it decides with the node's real check
 * (`checkSudoPrompt`, `sameSudo`) over a staged `/proc`; that check against a real PTY is
 * `packages/node/src/terminal/sudo.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type ClientConnection,
  createAgentLoop,
  createEventStream,
  createSecrets,
  createTerminalSessions,
  type DeviceDirectory,
  openVault,
  type ToolCallRequest,
  type ToolResult,
} from "@bokybot/hub";
import { captureLogs, memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  terminalOpenTool,
  terminalReadTool,
  terminalSendTool,
} from "@bokybot/node/tools";
import {
  type DeviceId,
  type Event,
  hashArgs,
  newId,
  type SecretRequest,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import {
  checkSudoPrompt,
  type ProcFs,
  sameSudo,
} from "../../packages/node/src/terminal/sudo.ts";
import { eventually } from "./harness/index.ts";

const { MockLlm, reply } = mockLlm;

/** No well-known key shape: only OB-92's own handling can keep it out. */
const CANARY = "ob92-canary-sudo-pw-7c1e";
const SESSION = "term_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const header = (row: number, col: number) =>
  `[terminal ${SESSION} · running · 120x40 · cursor row ${row} col ${col}]`;
const AT_SUDO = `${header(1, 27)}\n$ sudo apt remove mattermost\n[sudo] password for sarel: `;

/** What is in the PTY's foreground: the real sudo, or a script drawing its prompt. */
type Foreground = { kind: "sudo"; pid: number } | { kind: "script" };

const PTS = "/dev/pts/3";
const TTY = 34819;
const UID = 1000;
const NODE_PID = 50;

/** A staged `/proc`: a shell (100) with `fg` in its foreground (200, or `fg.pid`). */
function procOf(fg: Foreground): ProcFs {
  const pid = fg.kind === "sudo" ? fg.pid : 200;
  const procs = [
    {
      pid: NODE_PID,
      comm: "bun",
      pgrp: 50,
      session: 50,
      tty: 0,
      uid: [UID, UID],
      fds: [PTS],
    },
    {
      pid: 100,
      comm: "bash",
      pgrp: 100,
      session: 100,
      tty: TTY,
      uid: [UID, UID],
      fds: [PTS],
    },
    {
      pid,
      comm: "sudo",
      pgrp: pid,
      session: 100,
      tty: TTY,
      // A script named sudo runs as the user; only the setuid binary has euid 0.
      uid: fg.kind === "sudo" ? [UID, 0] : [UID, UID],
      fds: fg.kind === "sudo" ? null : [PTS],
    },
  ];
  const by = new Map(procs.map((p) => [p.pid, p]));
  const pidOf = (path: string) => Number(/^\/proc\/(\d+)/.exec(path)?.[1]);
  return {
    read(path) {
      if (path === "/proc/mounts") return "proc /proc proc rw,relatime 0 0\n";
      const p = by.get(pidOf(path));
      if (!p) return null;
      if (path.endsWith("/stat")) {
        const tpgid = p.session === 100 ? pid : -1;
        return `${p.pid} (${p.comm}) S 1 ${p.pgrp} ${p.session} ${p.tty} ${tpgid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 7000 0 0`;
      }
      if (path.endsWith("/status"))
        return `Uid:\t${p.uid[0]}\t${p.uid[1]}\t0\t0\n`;
      if (path.endsWith("/cmdline"))
        return "sudo\u0000apt\u0000remove\u0000mattermost\u0000";
      return null;
    },
    readlink(path) {
      const m = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(path);
      return by.get(Number(m?.[1]))?.fds?.[Number(m?.[2])] ?? null;
    },
    list(path) {
      if (path === "/proc") return [...by.keys()].map(String);
      const fds = by.get(pidOf(path))?.fds;
      return fds ? fds.map((_, i) => String(i)) : null;
    },
    rdev: (path) => (path === PTS ? TTY : null),
  };
}

/** Any model will do (OB-96: there is no trust list). */
const MODEL = "acme/house-model";

async function setup(
  opts: {
    foreground?: Foreground;
    /** Replaces the default script (the run's primary model, `MODEL`). */
    llm?: InstanceType<typeof MockLlm>;
    /** F2: the models the run may fall back to, behind `MODEL`. */
    fallbacks?: { llm: InstanceType<typeof MockLlm>; model: string }[];
    /** The bot's tools, beyond the terminal's (`subagent` turns subagents on). */
    moreTools?: string[];
  } = {},
) {
  const storage = memoryStorage();
  const seeded = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  for (const t of [seeded, bob]) {
    storage.runs.update(t.user.id, t.run.id, { status: "succeeded" });
  }
  // RA-19: a terminal is a host tool, so the bot has full access.
  const bot = storage.bots.update(seeded.user.id, seeded.bot.id, {
    sandbox: { mode: "host" },
    tools: [
      "terminal_open",
      "terminal_send",
      "terminal_read",
      ...(opts.moreTools ?? []),
    ],
  });
  if (!bot) throw new Error("no bot");
  const alice = { ...seeded, bot };
  const { logger, lines } = captureLogs();
  const events: Event[] = [];
  const stream = createEventStream({
    storage,
    logger,
    onEvents: (_u, es) => events.push(...es),
  });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
  });
  const sessions = createTerminalSessions();
  const routed: ToolCallRequest[] = [];
  /** What the fake PTY received, in order: the bytes a real session would get. */
  const typed: string[] = [];
  /** Every `terminal.secret` the Hub sent the node. */
  const nodeCalls: Record<string, unknown>[] = [];
  const state = { foreground: opts.foreground ?? { kind: "sudo", pid: 200 } };
  /** The node's `terminal.secret`, deciding with its real check (packages/node). */
  const terminalSecret = async (params: Record<string, unknown>) => {
    nodeCalls.push(params);
    if (params.session !== SESSION) {
      return { ok: false, code: "no_session", message: "no such session" };
    }
    const found = checkSudoPrompt({
      platform: "linux",
      leaderPid: 100,
      ctty: true,
      echo: state.foreground.kind === "script",
      uid: UID,
      pid: NODE_PID,
      proc: procOf(state.foreground),
    });
    if (!found.ok || params.op === "probe") return found;
    const expect = params.expect as Parameters<typeof sameSudo>[0];
    if (!sameSudo(found.sudo, expect)) {
      return {
        ok: false,
        code: "not_at_sudo_prompt",
        message: "the sudo waiting now is not the one the card named",
      };
    }
    typed.push(`${params.secret as string}\r`);
    return found;
  };
  const router = {
    call: async (req: ToolCallRequest): Promise<ToolResult> => {
      const callId = req.callId ?? newId("toolCall");
      const deviceId = (req.deviceId ?? req.defaultDeviceId) as DeviceId;
      await req.beforeDispatch?.({
        callId,
        deviceId,
        ownerId: req.userId,
        tool: req.tool,
        risk: req.risk,
        issuedAt: 0,
        expiresAt: 0,
        timeoutMs: 1,
      });
      routed.push(req);
      if (req.tool === "terminal_send" && typeof req.args.text === "string") {
        typed.push(req.args.text);
      }
      // A careless program echoes what was typed, raw: the screen after a send, and any
      // later read, show it.
      const echo = typed.length > 0 ? `\n${typed.join("")}` : "";
      const output =
        typed.length > 0
          ? `${header(2, 0)}\n[sudo] password for sarel: ${echo}`
          : AT_SUDO;
      return {
        callId,
        deviceId,
        status: "ok",
        output,
        truncated: false,
        durationMs: 1,
      };
    },
  };
  const directory = (userId: UserId): DeviceDirectory => {
    const handles = storage.devices
      .listAccessible(userId)
      .map((device) => ({ handle: "pc", device, shared: false }));
    return {
      handles,
      online: handles,
      prompt: () => "",
      resolve: (name) =>
        name === "pc" ? (handles[0]?.device.id ?? null) : null,
    };
  };
  const secrets = createSecrets({
    storage,
    stream,
    vault,
    devices: directory,
    terminal: {
      sessions,
      node: () => ({
        terminalSecret: true,
        request: (_method, params) =>
          terminalSecret(params as Record<string, unknown>),
      }),
      policy: () => ({ decision: "ask" }),
      device: (userId, deviceId) => {
        const h = directory(userId).handles.find(
          (x) => x.device.id === deviceId,
        );
        return h
          ? {
              name: h.device.name,
              owned: !h.shared && h.device.userId === userId,
            }
          : null;
      },
    },
    logger,
  });
  const llm =
    opts.llm ??
    new MockLlm([
      reply({
        toolCalls: [
          {
            name: "terminal_open",
            args: { command: "sudo apt remove mattermost", device: "pc" },
          },
        ],
      }),
      reply({
        toolCalls: [
          {
            name: "secret_request",
            args: {
              label: "sudo password",
              purpose: "to finish removing Mattermost",
              use: { kind: "terminal", sessionId: SESSION },
            },
          },
        ],
      }),
      reply({
        toolCalls: [
          { name: "terminal_read", args: { session: SESSION, device: "pc" } },
        ],
      }),
      reply({ text: "done" }),
    ]);
  const fallbacks = opts.fallbacks;
  const agent = createAgentLoop({
    storage,
    stream,
    devices: directory,
    provider: () => ({
      llm,
      model: MODEL,
      ...(fallbacks ? { fallbacks: () => fallbacks } : {}),
    }),
    tools: [terminalOpenTool, terminalSendTool, terminalReadTool],
    hubTools: [secrets.tool],
    authorize: () => ({ decision: "allow" }),
    router,
    terminalSessions: sessions,
    ...(opts.moreTools?.includes("subagent") ? { subagents: {} } : {}),
    logger,
  });
  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const submit = (userId: UserId, requestId: string, secret = CANARY) =>
    secrets.handler.client.methods?.["secret.submit"]?.(conn(userId), {
      requestId: requestId as never,
      secret,
    });
  const card = () =>
    eventually("the secure card", () =>
      events
        .map((e) =>
          e.type === "secret.requested"
            ? (e.data as { request: SecretRequest }).request
            : undefined,
        )
        .find((r) => r !== undefined),
    );
  const everyRow = () =>
    storage.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .all()
      .map(({ name }) =>
        JSON.stringify(storage.db.query(`SELECT * FROM "${name}"`).all()),
      )
      .join("\n");
  return {
    storage,
    alice,
    bob,
    agent,
    llm,
    events,
    lines,
    routed,
    typed,
    nodeCalls,
    state,
    secrets,
    submit,
    card,
    everyRow,
    start: () =>
      agent.send(alice.user.id, {
        conversationId: alice.conversation.id,
        text: "remove mattermost",
      }),
  };
}

describe("OB-92: a sudo password from the secure card reaches only the terminal", () => {
  test("the canary goes to the node's sudo as value + Enter, and is in no row, event, log line, hash or model request", async () => {
    const h = await setup();
    const sent = await h.start();
    const request = await h.card();
    // The card names the terminal on Alice's own device and the command the node read
    // from the waiting sudo's /proc cmdline.
    expect(request.use).toEqual({
      kind: "terminal",
      sessionId: SESSION,
      deviceId: h.alice.device.id,
      command: "sudo apt remove mattermost",
    });
    expect(await h.submit(h.alice.user.id, request.id)).toEqual({
      status: "submitted",
      delivery: "entered",
    });
    expect((await sent.done).status).toBe("succeeded");

    // Exactly one place: the node's enter, which wrote it to the PTY.
    expect(h.typed).toEqual([`${CANARY}\r`]);
    const holding = h.nodeCalls.filter((c) =>
      JSON.stringify(c).includes(CANARY),
    );
    expect(holding).toHaveLength(1);
    expect(holding[0]?.op).toBe("enter");
    expect(
      h.routed.filter((r) => JSON.stringify(r.args).includes(CANARY)),
    ).toEqual([]);

    // Nowhere else: every table (trace steps, audit, approvals, secret requests, vault),
    // every event, every log line, and every request the model was sent.
    const argsHash = await hashArgs({ session: SESSION, text: `${CANARY}\r` });
    const everywhere = [
      h.everyRow(),
      JSON.stringify(h.events),
      h.lines.join("\n"),
      JSON.stringify(h.llm.requests),
    ];
    for (const where of everywhere) {
      expect(where).not.toContain(CANARY);
      expect(where).not.toContain(argsHash);
      expect(where).not.toContain(Buffer.from(CANARY).toString("base64"));
    }

    // The bot learned that it was entered, and the echo it read back is masked.
    const model = JSON.stringify(h.llm.requests);
    expect(model).toMatch(/entered(\\)*":true/);
    expect(model).toContain("[redacted]");
    const trace = h.storage.traceSteps.listForRun(h.alice.user.id, sent.runId);
    // The last tool result is the read after the password went in: the echo is masked.
    const read = trace.filter((s) => s.kind === "tool_result").at(-1);
    expect(read?.kind === "tool_result" ? read.output : "").toContain(
      "[redacted]",
    );
  });

  test("a short password (3 and 7 characters) echoed by the program is masked in the trace, for the model and in every row (Sol's re-review of #556)", async () => {
    for (const short of ["Q%~", "Q%~k7#!"]) {
      const h = await setup();
      const sent = await h.start();
      const request = await h.card();
      expect(await h.submit(h.alice.user.id, request.id, short)).toEqual({
        status: "submitted",
        delivery: "entered",
      });
      expect((await sent.done).status).toBe("succeeded");
      expect(h.typed).toEqual([`${short}\r`]);
      const trace = h.storage.traceSteps.listForRun(
        h.alice.user.id,
        sent.runId,
      );
      const read = trace.filter((s) => s.kind === "tool_result").at(-1);
      const output = read?.kind === "tool_result" ? read.output : "";
      expect(output).toContain("[redacted]");
      expect(output).not.toContain(short);
      expect(JSON.stringify(h.llm.requests)).not.toContain(short);
      expect(h.everyRow()).not.toContain(short);
      expect(h.lines.join("\n")).not.toContain(short);
    }
  });

  test("the owner taking the bot off Full access while the card is open types nothing (OB-96, was Sol's re-review of #556)", async () => {
    const h = await setup();
    const sent = await h.start();
    const request = await h.card();
    // Settings → Bots: the owner moves the bot back to its sandbox.
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      sandbox: { mode: "sandboxed" },
    });
    expect(await h.submit(h.alice.user.id, request.id)).toEqual({
      status: "cancelled",
      delivery: "not_entered",
    });
    await sent.done;
    expect(h.typed).toEqual([]);
    expect(h.nodeCalls.map((c) => c.op)).toEqual(["probe"]);
    expect(JSON.stringify(h.llm.requests)).toContain("sandbox_confined");
  });

  test("a script named sudo, drawing sudo's prompt, gets no card and nothing typed", async () => {
    // The screen reads exactly like sudo's, but the node finds the user's own process.
    const h = await setup({ foreground: { kind: "script" } });
    const sent = await h.start();
    expect((await sent.done).status).toBe("succeeded");
    expect(h.events.some((e) => e.type === "secret.requested")).toBe(false);
    expect(h.typed).toEqual([]);
    expect(h.nodeCalls.map((c) => c.op)).toEqual(["probe"]);
    expect(JSON.stringify(h.llm.requests)).toContain("not_at_sudo_prompt");
  });

  test("a sudo other than the one the card named gets nothing, and the bot is told", async () => {
    const h = await setup();
    const sent = await h.start();
    const request = await h.card();
    // The first sudo ended and another took the foreground while the card waited.
    h.state.foreground = { kind: "sudo", pid: 201 };
    expect(await h.submit(h.alice.user.id, request.id)).toEqual({
      status: "cancelled",
      delivery: "not_entered",
    });
    expect((await sent.done).status).toBe("succeeded");
    expect(h.typed).toEqual([]);
    expect(JSON.stringify(h.llm.requests)).toContain(
      "not the one the card named",
    );
  });

  test("another user's run naming the session gets no card, and the owner's session gets nothing", async () => {
    const h = await setup();
    const sent = await h.start();
    const request = await h.card();
    // Bob's own run asks for a password for Alice's session id.
    const bobAsk = await h.secrets.tool.run(
      {
        label: "sudo password",
        purpose: "x",
        use: { kind: "terminal", sessionId: SESSION },
      },
      {
        userId: h.bob.user.id,
        bot: h.bob.bot,
        runId: h.bob.run.id,
        callId: newId("toolCall"),
        conversationId: h.bob.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(bobAsk.error?.code).toBe("no_session");
    // Bob can't answer Alice's card either.
    await expect(
      Promise.resolve().then(() => h.submit(h.bob.user.id, request.id)),
    ).rejects.toThrow();
    expect(h.typed).toEqual([]);
    h.secrets.close();
    await sent.done;
  });
});
