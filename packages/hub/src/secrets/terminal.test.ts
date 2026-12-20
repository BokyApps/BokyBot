/**
 * OB-92: a sudo password typed on the secure card into a terminal session the run opened.
 * The node is the trusted consumer (`terminal.secret`), faked here; its own check is
 * `packages/node/src/terminal/sudo.test.ts`. One test per rule: whose session, whose device,
 * the bot's sandbox and the device's live policy (on the card and again on submit), the
 * node's probe and its command line, the `submitting` state and a lost answer, and what
 * reaches the node, the model and the redactor.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  ErrorCode,
  type Event,
  MAX_TERMINAL_SECRET_CHARS,
  newId,
  RpcError,
  type SandboxMode,
  type SecretRequest,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { CallToAuthorize } from "../agent/runs/types.ts";
import type { ClientConnection } from "../connection.ts";
import { createTerminalSessions } from "../nodes/terminal-sessions.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubToolContext } from "../tools/types.ts";
import { openVault } from "../vault/index.ts";
import { createSecrets } from "./index.ts";

const SESSION = "term_aaaaaaaaaaaaaaaaaaaaaaaaaa";
// No well-known key shape: only OB-92's registration can make the logger mask it.
const PASSWORD = "ob92-hunter2-sudo-pw";
/** What the node read from `/proc/<pid>/cmdline`: not what the model said it ran. */
const SUDO = {
  pid: 4242,
  startTime: "987654",
  cmdline: ["sudo", "apt", "remove", "mattermost"],
};

type Answer = unknown | Error | "hang";

interface NodeCall {
  method: string;
  params: Record<string, unknown>;
}

function setup(
  opts: {
    /** The node's answer to the card-time probe. */
    probe?: Answer;
    /** The node's answer to the submit-time enter. */
    enter?: Answer;
    /** The device's standing for the asking user. */
    device?: { name: string; owned: boolean } | null;
    /** The device's node isn't connected. */
    offline?: boolean;
    /** The node's own sandbox ceiling (SB-04). */
    ceiling?: SandboxMode;
    /** The device's live policy, per call (it can change while the card waits). */
    policy?: () => "allow" | "ask" | "deny";
    terminal?: boolean;
    /** The node's hello named `terminal.secret` (default true). */
    feature?: boolean;
    /** The bot was moved into a sandbox after it opened the session. */
    sandboxed?: boolean;
    ttlMs?: number;
  } = {},
) {
  const storage = memoryStorage();
  const seeded = seedTenant(storage, "alice", "owner");
  // RA-19: a terminal runs on the host, so the bot that opened one has full access.
  const hostBot = storage.bots.update(seeded.user.id, seeded.bot.id, {
    sandbox: { mode: opts.sandboxed ? "sandboxed" : "host" },
  });
  if (!hostBot) throw new Error("no bot");
  const alice = { ...seeded, bot: hostBot };
  const bob = seedTenant(storage, "bob");
  const { logger, lines } = captureLogs();
  const events: Event[] = [];
  const stream = createEventStream({
    storage,
    logger,
    onEvents: (_u, es) => events.push(...es),
  });
  const vault = openVault({
    db: storage.db,
    dataDir: join("/nonexistent", "data"),
    key: {
      secretFile: join("/nonexistent", "secret"),
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
  });
  const sessions = createTerminalSessions();
  // The run opened a sudo command on Alice's PC: the loop's pipeline records it.
  sessions.observe({
    userId: alice.user.id,
    botId: alice.bot.id,
    runId: alice.run.id,
    conversationId: alice.conversation.id,
    deviceId: alice.device.id,
    tool: "terminal_open",
    args: { command: "echo the model's own text" },
    status: "ok",
    output: `[terminal ${SESSION} · running · 120x40 · cursor row 1 col 30]\n[sudo: authenticate] Password: `,
  });
  const sent: NodeCall[] = [];
  const policies: CallToAuthorize[] = [];
  /** Lets a hung `enter` finish, with the node's answer. */
  let release: (answer: unknown) => void = () => {};
  const answerOf = (answer: Answer): Promise<unknown> => {
    if (answer === "hang") {
      return new Promise((resolve) => {
        release = resolve;
      });
    }
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(answer);
  };
  const secrets = createSecrets({
    storage,
    stream,
    vault,
    devices: () => ({ resolve: () => null }),
    ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    ...(opts.terminal === false
      ? {}
      : {
          terminal: {
            sessions,
            device: () =>
              opts.device === undefined
                ? { name: "Hub (this server)", owned: true }
                : opts.device,
            node: () =>
              opts.offline
                ? null
                : {
                    maxSandboxMode: opts.ceiling,
                    terminalSecret: opts.feature ?? true,
                    request: (method, params) => {
                      const p = params as Record<string, unknown>;
                      sent.push({ method, params: p });
                      return answerOf(
                        p.op === "probe"
                          ? (opts.probe ?? { ok: true, sudo: SUDO })
                          : (opts.enter ?? { ok: true, sudo: SUDO }),
                      );
                    },
                  },
            policy: (call) => {
              policies.push(call);
              return { decision: opts.policy?.() ?? "ask" };
            },
          },
        }),
    logger,
  });
  const ctx = (over: Partial<HubToolContext> = {}): HubToolContext => ({
    userId: alice.user.id,
    bot: alice.bot,
    runId: alice.run.id,
    callId: newId("toolCall"),
    conversationId: alice.conversation.id,
    tainted: false,
    signal: new AbortController().signal,
    // The loop's live trust read; a test that wants it unknown or false overrides it.
    ...over,
  });
  const ask = (over: Partial<HubToolContext> = {}, session = SESSION) =>
    secrets.tool.run(
      {
        label: "sudo password",
        purpose: "to remove Mattermost",
        use: { kind: "terminal", sessionId: session },
      },
      ctx(over),
    );
  const cards = () =>
    events
      .filter((e) => e.type === "secret.requested")
      .map((e) => (e.data as { request: SecretRequest }).request);
  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const card = () => {
    const c = cards().at(-1);
    if (!c) throw new Error("no card");
    return c;
  };
  const submit = async (userId: UserId, value = PASSWORD) =>
    await secrets.handler.client.methods?.["secret.submit"]?.(conn(userId), {
      requestId: card().id,
      secret: value,
    });
  const cancel = async (userId: UserId = alice.user.id) =>
    await secrets.handler.client.methods?.["secret.cancel"]?.(conn(userId), {
      requestId: card().id,
    });
  const row = () => storage.db.query("SELECT * FROM secret_requests").get();
  /** Waits for the card. */
  const carded = async () => {
    const deadline = Date.now() + 2000;
    while (secrets.pending === 0) {
      if (Date.now() > deadline) throw new Error("no card came");
      await Bun.sleep(2);
    }
  };
  /** Waits for the card, then answers it. */
  const answered = async (userId: UserId = alice.user.id) => {
    await carded();
    return submit(userId);
  };
  const enters = () =>
    sent.filter((c) => c.params.op === "enter").map((c) => c.params);
  return {
    storage,
    alice,
    bob,
    events,
    lines,
    logger,
    sessions,
    secrets,
    sent,
    enters,
    policies,
    release: (answer: unknown) => release(answer),
    ask,
    cards,
    card,
    submit,
    cancel,
    row,
    carded,
    answered,
    ctx,
    stream,
    vault,
  };
}

describe("OB-92: which session a password may be typed into", () => {
  test("an unknown session id, or one this conversation didn't open, is refused with no card", async () => {
    const h = setup();
    const unknown = await h.ask({}, "term_bbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(unknown.status).toBe("error");
    expect(unknown.error?.code).toBe("no_session");
    // Alice's other bot, in another conversation and run, can't name her first bot's session.
    const other = await h.ask({
      bot: { ...h.alice.bot, id: newId("bot") },
      runId: newId("run"),
      conversationId: newId("conversation"),
    });
    expect(other.error?.code).toBe("no_session");
    expect(h.cards()).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  test("another user's run naming the session gets the same refusal, and no card", async () => {
    const h = setup();
    const result = await h.ask({
      userId: h.bob.user.id,
      bot: h.bob.bot,
      runId: h.bob.run.id,
      conversationId: h.bob.conversation.id,
    });
    expect(result.error?.code).toBe("no_session");
    expect(h.cards()).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  test("a session on a device that is only shared with the user is refused (INV-12, INV-26)", async () => {
    const h = setup({ device: { name: "Bob's PC", owned: false } });
    expect((await h.ask()).error?.code).toBe("forbidden");
    expect(h.cards()).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  test("a device that is offline gets no card", async () => {
    const h = setup({ offline: true });
    expect((await h.ask()).error?.code).toBe("device_offline");
    expect(h.cards()).toHaveLength(0);
  });

  test("a Hub without the terminal path refuses before any card", async () => {
    const h = setup({ terminal: false });
    expect((await h.ask()).error?.code).toBe("unavailable");
    expect(h.cards()).toHaveLength(0);
  });

  test("a routine (unattended) run is refused, as every secret_request is", async () => {
    const h = setup();
    const result = await h.ask({ unattended: true });
    expect(result.error?.code).toBe("refused_unattended");
    expect(h.cards()).toHaveLength(0);
  });
});

describe("OB-92: the bot's sandbox and the device's live policy (Sol's review of #556)", () => {
  test("a sandboxed bot gets no card: a terminal runs on the host only", async () => {
    const h = setup({ sandboxed: true });
    expect((await h.ask()).error?.code).toBe("sandbox_confined");
    expect(h.sent).toHaveLength(0);
  });

  test("a node whose own ceiling keeps runs off the host gets no card (SB-04)", async () => {
    const h = setup({ ceiling: "sandboxed" });
    expect((await h.ask()).error?.code).toBe("sandbox_confined");
    expect(h.sent).toHaveLength(0);
  });

  test("the policy is asked as for a terminal_send on that device, with no terminal text, and a deny refuses", async () => {
    const h = setup({ policy: () => "deny" });
    const result = await h.ask({ tainted: true, ceiling: "cautious" });
    expect(result.error?.code).toBe("denied");
    expect(h.cards()).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    const call = h.policies[0];
    expect(call?.tool.name).toBe("terminal_send");
    expect(call?.risk).toBe("exec");
    expect(call?.deviceId).toBe(h.alice.device.id);
    expect(call?.args).toEqual({});
    expect(call?.tainted).toBe(true);
    expect(call?.ceiling).toBe("cautious");
  });

  test("a policy that turns to deny while the card waits types nothing", async () => {
    let decision: "ask" | "deny" = "ask";
    const h = setup({ policy: () => decision });
    const asking = h.ask();
    await h.carded();
    decision = "deny";
    expect(await h.submit(h.alice.user.id)).toEqual({
      status: "cancelled",
      delivery: "not_entered",
    });
    expect((await asking).error?.code).toBe("denied");
    expect(h.enters()).toHaveLength(0);
  });

  test("a bot moved into a sandbox while the card waits types nothing", async () => {
    const h = setup();
    const asking = h.ask();
    await h.carded();
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      sandbox: { mode: "sandboxed" },
    });
    expect(await h.submit(h.alice.user.id)).toEqual({
      status: "cancelled",
      delivery: "not_entered",
    });
    expect((await asking).error?.code).toBe("sandbox_confined");
    expect(h.enters()).toHaveLength(0);
  });
});

describe("OB-92: the node says whether sudo is waiting, and what it runs", () => {
  test("a probe the node refuses gets no card", async () => {
    const h = setup({
      probe: {
        ok: false,
        code: "not_at_sudo_prompt",
        message: "the terminal's foreground program is not sudo",
      },
    });
    const result = await h.ask();
    expect(result.error?.code).toBe("not_at_sudo_prompt");
    expect(result.error?.message).toContain("is not sudo");
    expect(h.cards()).toHaveLength(0);
    expect(h.sent.map((c) => c.params.op)).toEqual(["probe"]);
  });

  test("a node that isn't Linux says so, and there is no card", async () => {
    const h = setup({
      probe: { ok: false, code: "unsupported", message: "Linux only" },
    });
    expect((await h.ask()).error?.code).toBe("unsupported");
    expect(h.cards()).toHaveLength(0);
  });

  test("a node that claims the feature but has no such method gets no card", async () => {
    const h = setup({
      probe: new RpcError(ErrorCode.MethodNotFound, "no such method"),
    });
    expect((await h.ask()).error?.code).toBe("unsupported");
    expect(h.cards()).toHaveLength(0);
  });

  test("a node whose hello doesn't name terminal.secret is never sent it: unsupported from the Hub (Sol's re-review of #556)", async () => {
    const h = setup({ feature: false });
    expect((await h.ask()).error?.code).toBe("unsupported");
    expect(h.cards()).toHaveLength(0);
    // No RPC at all: an older node would count the unknown method as an invalid frame.
    expect(h.sent).toHaveLength(0);
  });

  test("probes that raise no card count against the run's limit, so they can't repeat without bound", async () => {
    const h = setup({
      probe: {
        ok: false,
        code: "not_at_sudo_prompt",
        message: "the terminal's foreground program is not sudo",
      },
    });
    for (let i = 0; i < 3; i++) {
      expect((await h.ask()).error?.code).toBe("not_at_sudo_prompt");
    }
    const fourth = await h.ask();
    expect(fourth.error?.code).toBe("rate_limited");
    // The fourth never reached the node.
    expect(h.sent).toHaveLength(3);
    // Another run is counted on its own.
    expect((await h.ask({ runId: newId("run") })).error?.code).toBe(
      "not_at_sudo_prompt",
    );
  });

  test("the card's command keeps each argument's boundaries and shows hidden characters (Sol's re-review of #556)", async () => {
    const h = setup({
      probe: {
        ok: true,
        sudo: {
          ...SUDO,
          cmdline: [
            "sudo",
            "sh",
            "-c",
            "rm -rf /tmp/x; echo 'hi'",
            "a\u202eb",
            "",
          ],
        },
      },
    });
    const asking = h.ask();
    await h.carded();
    const use = h.card().use;
    expect(use.kind === "terminal" ? use.command : "").toBe(
      "sudo sh -c 'rm -rf /tmp/x; echo '\\''hi'\\''' $'a\\u202eb' ''",
    );
    h.secrets.close();
    await asking;
  });

  test("a command line longer than the card can show whole gets no card, never a clipped one", async () => {
    const long = ["sudo", "cp", "a".repeat(4000), "b".repeat(200)];
    const h = setup({ probe: { ok: true, sudo: { ...SUDO, cmdline: long } } });
    const result = await h.ask();
    expect(result.error?.code).toBe("not_at_sudo_prompt");
    expect(result.error?.message).toContain("shorter command");
    expect(h.cards()).toHaveLength(0);
    // Just inside the cap still raises one, with the command whole.
    const fits = ["sudo", "cp", "a".repeat(4096 - 8)];
    const ok = setup({ probe: { ok: true, sudo: { ...SUDO, cmdline: fits } } });
    const asking = ok.ask();
    await ok.carded();
    const use = ok.card().use;
    expect(use.kind === "terminal" ? use.command : "").toBe(fits.join(" "));
    ok.secrets.close();
    await asking;
  });

  test("a command line holding a known secret gets no card, never a redacted one (Sol's final review of #556)", async () => {
    const known = "ob92-known-vault-value-31f7";
    const cmdline = ["sudo", "sh", "-c", `curl -H 'x: ${known}' example.org`];
    const h = setup({ probe: { ok: true, sudo: { ...SUDO, cmdline } } });
    // Any value the Hub masks (SEC-23): the card would have to hide part of what runs.
    h.logger.addSecret(known);
    const result = await h.ask();
    expect(result.error?.code).toBe("command_has_secret");
    expect(result.error?.message).toContain("can see everything");
    expect(result.error?.message).not.toContain(known);
    expect(h.cards()).toHaveLength(0);
    expect(JSON.stringify(h.events)).not.toContain("[redacted]");
    // It is a probe that raised no card: counted against the run's limit.
    expect((await h.ask()).error?.code).toBe("command_has_secret");
    expect((await h.ask()).error?.code).toBe("command_has_secret");
    expect((await h.ask()).error?.code).toBe("rate_limited");
  });

  test("failed probes and every other card share one budget per run (Sol's final review of #556)", async () => {
    const h = setup({
      probe: {
        ok: false,
        code: "not_at_sudo_prompt",
        message: "the terminal's foreground program is not sudo",
      },
    });
    for (let i = 0; i < 3; i++) {
      expect((await h.ask()).error?.code).toBe("not_at_sudo_prompt");
    }
    // A card that isn't a terminal's is refused too: the run spent its three.
    const vaultCard = await h.secrets.tool.run(
      { label: "a card", purpose: "to pay", item: { type: "card" } },
      h.ctx(),
    );
    expect(vaultCard.error?.code).toBe("rate_limited");
    expect(h.cards()).toHaveLength(0);
    // Two failed probes leave one card for the run.
    const g = setup({
      probe: {
        ok: false,
        code: "not_at_sudo_prompt",
        message: "the terminal's foreground program is not sudo",
      },
    });
    const runId = newId("run");
    for (let i = 0; i < 2; i++) {
      expect((await g.ask({ runId })).error?.code).toBe("not_at_sudo_prompt");
    }
    const first = g.secrets.tool.run(
      { label: "a card", purpose: "to pay", item: { type: "card" } },
      g.ctx({ runId }),
    );
    await g.carded();
    await g.cancel();
    expect((await first).error?.code).toBe("cancelled");
    const second = await g.secrets.tool.run(
      { label: "a card", purpose: "to pay", item: { type: "card" } },
      g.ctx({ runId }),
    );
    expect(second.error?.code).toBe("rate_limited");
    expect(g.cards()).toHaveLength(1);
  });

  test("an answer the Hub can't parse is treated as no answer: no card", async () => {
    const h = setup({ probe: { ok: true, sudo: { pid: "x" } } });
    expect((await h.ask()).error?.code).toBe("device_offline");
    expect(h.cards()).toHaveLength(0);
  });

  test("the card's command is the node's /proc cmdline, not the model's text", async () => {
    const h = setup();
    const asking = h.ask();
    await h.carded();
    expect(h.card().use).toEqual({
      kind: "terminal",
      sessionId: SESSION,
      deviceId: h.alice.device.id,
      command: "sudo apt remove mattermost",
    });
    expect(JSON.stringify(h.card())).not.toContain("model's own text");
    expect(h.sent[0]?.params).toEqual({
      op: "probe",
      session: SESSION,
      bot: h.alice.bot.id,
    });
    h.secrets.close();
    await asking;
  });
});

describe("OB-92: what the user types goes to the node's sudo and nowhere else", () => {
  test("on submit the node gets the value with the sudo it must still find; the bot gets only entered", async () => {
    const h = setup();
    const vaultRows = () =>
      h.storage.db.query("SELECT COUNT(*) AS n FROM vault_entries").get();
    const before = vaultRows();
    const asking = h.ask();
    expect(await h.answered()).toEqual({
      status: "submitted",
      delivery: "entered",
    });
    const result = await asking;
    expect(result.status).toBe("ok");
    expect(JSON.parse(result.output).entered).toBe(true);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);

    // Exactly one enter: the value, for the sudo the probe found, in the bot's session.
    expect(h.enters()).toEqual([
      {
        op: "enter",
        session: SESSION,
        bot: h.alice.bot.id,
        expect: SUDO,
        secret: PASSWORD,
      },
    ]);
    // The policy was asked again at submit.
    expect(h.policies).toHaveLength(2);

    // Nothing stored: no vault entry, no handle; the row has no value.
    expect(
      h.storage.db.query("SELECT COUNT(*) AS n FROM user_secrets").get(),
    ).toEqual({ n: 0 });
    expect(vaultRows()).toEqual(before);
    expect(JSON.stringify(h.row())).not.toContain(PASSWORD);
    expect(JSON.stringify(h.events)).not.toContain(PASSWORD);
    expect(h.lines.join("\n")).not.toContain(PASSWORD);
    // Its own audit row, with no argsHash (a hash of a password is a copy of it).
    const audit = h.storage.audit
      .list(h.alice.user.id, {})
      .find((r) => r.kind === "secret.terminal");
    expect(audit?.deviceId).toBe(h.alice.device.id);
    expect(audit?.argsHash).toBeUndefined();
    expect(audit?.status).toBe("ok");
  });

  test("a short value is masked in that session's output, at any length, and nowhere else (Sol's re-review of #556)", async () => {
    for (const value of ["Q%~", "Q%~k7#!"]) {
      const h = setup();
      const asking = h.ask();
      await h.carded();
      expect(await h.submit(h.alice.user.id, value)).toEqual({
        status: "submitted",
        delivery: "entered",
      });
      await asking;
      const dev = h.alice.device.id;
      expect(h.sessions.redact(dev, SESSION, `password: ${value}\r\n$ `)).toBe(
        "password: [redacted]\r\n$ ",
      );
      // Scoped: another session, and the Hub-wide scrub, keep the string.
      expect(
        h.sessions.redact(dev, "term_bbbbbbbbbbbbbbbbbbbbbbbbbb", value),
      ).toBe(value);
      expect(h.logger.scrub(`unrelated ${value}`)).toContain(value);
    }
  });

  test("once entered, the value is masked by the Hub's scrubber (SEC-23), so an echo is redacted", async () => {
    const h = setup();
    expect(h.logger.scrub(`echo: ${PASSWORD}`)).toContain(PASSWORD);
    const asking = h.ask();
    await h.answered();
    await asking;
    const echoed = h.logger.scrub(`[sudo] password: ${PASSWORD}\n$ `);
    expect(echoed).not.toContain(PASSWORD);
    expect(echoed).toContain("[redacted]");
  });

  test("the node's refusal at submit types nothing, and says so", async () => {
    const h = setup({
      enter: {
        ok: false,
        code: "not_at_sudo_prompt",
        message: "the sudo waiting now is not the one the card named",
      },
    });
    const asking = h.ask();
    expect(await h.answered()).toEqual({
      status: "cancelled",
      delivery: "not_entered",
    });
    const result = await asking;
    expect(result.error?.code).toBe("not_at_sudo_prompt");
    expect(result.error?.message).toContain("nothing was typed");
  });

  test("a node that wrote but can't say sudo read it is unknown, never entered", async () => {
    const h = setup({
      enter: {
        ok: false,
        code: "delivery_unknown",
        message: "the terminal's foreground changed as the password was typed",
      },
    });
    const asking = h.ask();
    expect(await h.answered()).toEqual({
      status: "submitted",
      delivery: "unknown",
    });
    expect((await asking).error?.code).toBe("delivery_unknown");
  });

  test("a node that can't take the method at submit is not_entered, not unknown", async () => {
    const h = setup({
      enter: new RpcError(ErrorCode.MethodNotFound, "no such method"),
    });
    const asking = h.ask();
    expect(await h.answered()).toEqual({
      status: "cancelled",
      delivery: "not_entered",
    });
    expect((await asking).error?.code).toBe("unsupported");
  });

  test("a value the node can't take in one write is refused, and the card stays open", async () => {
    const h = setup();
    const asking = h.ask();
    await h.carded();
    await expect(
      h.submit(h.alice.user.id, "x".repeat(MAX_TERMINAL_SECRET_CHARS + 1)),
    ).rejects.toThrow(/at most/);
    expect(h.enters()).toHaveLength(0);
    expect(h.secrets.pending).toBe(1);
    // The longest one does go.
    expect(
      await h.submit(h.alice.user.id, "y".repeat(MAX_TERMINAL_SECRET_CHARS)),
    ).toEqual({ status: "submitted", delivery: "entered" });
    await asking;
  });

  test("only the run's own user may answer: someone else's submit is NotFound and types nothing", async () => {
    const h = setup();
    const asking = h.ask();
    await h.carded();
    await expect(h.submit(h.bob.user.id)).rejects.toThrow();
    await expect(h.cancel(h.bob.user.id)).rejects.toThrow();
    expect(h.enters()).toHaveLength(0);
    h.secrets.close();
    expect((await asking).error?.code).toBe("cancelled");
  });

  test("the one-pending rule holds: a second terminal request while one waits is rate limited, with no probe", async () => {
    const h = setup();
    const first = h.ask();
    await h.carded();
    const probes = h.sent.length;
    const second = await h.ask();
    expect(second.error?.code).toBe("rate_limited");
    expect(h.cards()).toHaveLength(1);
    expect(h.sent).toHaveLength(probes);
    h.secrets.close();
    await first;
  });
});

describe("OB-92: while it is typed, and when the answer is lost (Sol's review of #556)", () => {
  test("a second submit while the first is being typed sends nothing and says it is being typed", async () => {
    const h = setup({ enter: "hang" });
    const asking = h.ask();
    await h.carded();
    const first = h.submit(h.alice.user.id);
    const second = await h.submit(h.alice.user.id, "a-second-value-xyz");
    expect(second).toEqual({ status: "pending", delivery: "submitting" });
    h.release({ ok: true, sudo: SUDO });
    expect(await first).toEqual({ status: "submitted", delivery: "entered" });
    expect(h.enters().map((p) => p.secret)).toEqual([PASSWORD]);
    await asking;
  });

  test("a cancel, the run ending, a Hub shutdown or the expiry while it is typed don't call it untyped", async () => {
    const abort = new AbortController();
    const h = setup({ enter: "hang", ttlMs: 60 });
    const asking = h.ask({ signal: abort.signal });
    await h.carded();
    const submitted = h.submit(h.alice.user.id);
    await Bun.sleep(1);
    expect(h.row()).toMatchObject({
      status: "pending",
      delivery: "submitting",
    });
    // The card on screen says it is being typed.
    const last = h.events.at(-1);
    expect(last?.type).toBe("secret.resolved");
    const shown = last?.data as { request: SecretRequest } | undefined;
    expect(shown?.request.delivery).toBe("submitting");

    expect(await h.cancel()).toEqual({
      status: "pending",
      delivery: "submitting",
    });
    abort.abort();
    h.secrets.close();
    await Bun.sleep(100); // past the expiry
    expect(h.row()).toMatchObject({
      status: "pending",
      delivery: "submitting",
    });

    h.release({ ok: true, sudo: SUDO });
    expect(await submitted).toEqual({
      status: "submitted",
      delivery: "entered",
    });
    const result = await asking;
    expect(result.status).toBe("ok");
    expect(JSON.parse(result.output).entered).toBe(true);
  });

  test("a node that never answers after the value left is delivery_unknown, never 'nothing typed'", async () => {
    const h = setup({
      enter: new RpcError(ErrorCode.Internal, "request timed out"),
    });
    const asking = h.ask();
    expect(await h.answered()).toEqual({
      status: "submitted",
      delivery: "unknown",
    });
    const result = await asking;
    expect(result.error?.code).toBe("delivery_unknown");
    expect(result.error?.message).toContain("didn't confirm");
    expect(h.row()).toMatchObject({ status: "submitted", delivery: "unknown" });
    const audit = h.storage.audit
      .list(h.alice.user.id, {})
      .find((r) => r.kind === "secret.terminal");
    expect(audit?.status).toBe("delivery_unknown");
  });

  test("a Hub restart while a password was being typed leaves it unknown, not cancelled", async () => {
    const h = setup({ enter: "hang" });
    const asking = h.ask();
    await h.carded();
    void h.submit(h.alice.user.id);
    await Bun.sleep(1);
    expect(h.row()).toMatchObject({ delivery: "submitting" });
    // The next process's startup sweep.
    createSecrets({
      storage: h.storage,
      stream: h.stream,
      vault: h.vault,
      devices: () => ({ resolve: () => null }),
      logger: h.logger,
    });
    expect(h.row()).toMatchObject({ status: "submitted", delivery: "unknown" });
    h.release({ ok: true, sudo: SUDO });
    await asking;
  });
});
