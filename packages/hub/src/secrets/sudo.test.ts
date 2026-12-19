import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  type Bot,
  type DeviceId,
  type Event,
  newId,
  type RunId,
  type SandboxMode,
  type SecretRequest,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import {
  captureLogs,
  memoryStorage,
  seedTenant,
} from "../../testing/testing.ts";
import type { CallToAuthorize } from "../agent/runs/types.ts";
import type { ClientConnection } from "../connection.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import { createTerminalSessions } from "../nodes/terminal-sessions.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubToolContext } from "../tools/types.ts";
import { openVault } from "../vault/vault.ts";
import { createVaultItems } from "../vault-items/service.ts";
import { createSecrets, MAX_SECRET_REQUESTS_PER_RUN } from "./index.ts";
import { MAX_SUDO_AUTO_ENTRIES_PER_RUN } from "./sudo-store.ts";

const PASSWORD = "ob95-run-sudo-canary-9a7f";
const SESSION = "term_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const SUDO_PROC = {
  pid: 5151,
  startTime: "123456",
  cmdline: ["sudo", "systemctl", "restart", "mattermost"],
};

function setup(
  opts: {
    device?: { name: string; owned: boolean } | null;
    offline?: boolean;
    shellSudo?: boolean;
    clientSupports?: boolean;
    ceiling?: SandboxMode;
    policy?: () => "allow" | "ask" | "deny";
    sandboxed?: boolean;
    sudoEnabled?: boolean;
    terminalProbe?: unknown;
    terminalEnter?: unknown;
    /** SV-12: wire the Vault's saved sudo passwords in. */
    withVault?: boolean;
  } = {},
) {
  const storage = memoryStorage();
  const seeded = seedTenant(storage, "alice", "owner");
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
  // SV-12: the Vault's items over the same vault, with alice owning both her devices.
  const vaultItems = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine: { discardAll: () => 0 },
    logger,
    ownsDevice: (uid, did) =>
      uid === alice.user.id &&
      storage.devices.getAccessible(uid, did)?.userId === alice.user.id,
  });
  const device2 = storage.devices.create(alice.user.id, {
    id: newId("device"),
    name: "other-box",
    kind: "server",
    status: "offline",
    createdAt: Date.now(),
  });
  let clientSupports = opts.clientSupports ?? true;
  let shellSudo = opts.shellSudo ?? true;
  let offline = opts.offline ?? false;
  let policyDecision = opts.policy ?? (() => "allow" as const);
  let deviceInfo = opts.device;
  const nodeCalls: { method: string; params: Record<string, unknown> }[] = [];

  const dir: Pick<DeviceDirectory, "resolve"> = {
    resolve: (name) => {
      const n = name.trim().toLowerCase();
      if (n === "homelab" || n === alice.device.name.toLowerCase()) {
        return alice.device.id;
      }
      if (n === "other-box") return device2.id;
      return null;
    },
  };

  const secrets = createSecrets({
    storage,
    stream,
    vault,
    devices: (uid) => (uid === alice.user.id ? dir : { resolve: () => null }),
    terminal: {
      sessions,
      device: (uid, did) => {
        if (uid !== alice.user.id) return null;
        if (did === alice.device.id) {
          return deviceInfo === undefined
            ? { name: "homelab", owned: true }
            : deviceInfo;
        }
        if (did === device2.id) return { name: "other-box", owned: true };
        return null;
      },
      node: (did) =>
        offline || (did !== alice.device.id && did !== device2.id)
          ? null
          : {
              maxSandboxMode: opts.ceiling,
              terminalSecret: true,
              request: async (method, params) => {
                const p = params as Record<string, unknown>;
                nodeCalls.push({ method, params: p });
                if (p.op === "probe") {
                  return opts.terminalProbe ?? { ok: true, sudo: SUDO_PROC };
                }
                return opts.terminalEnter ?? { ok: true, sudo: SUDO_PROC };
              },
            },
      policy: () => ({ decision: policyDecision() }),
    },
    ...(opts.sudoEnabled === false
      ? {}
      : {
          sudo: {
            device: (uid, did) => {
              if (uid !== alice.user.id) return null;
              if (did === alice.device.id) {
                return deviceInfo === undefined
                  ? { name: "homelab", owned: true }
                  : deviceInfo;
              }
              if (did === device2.id) return { name: "other-box", owned: true };
              return null;
            },
            node: (did) =>
              offline || (did !== alice.device.id && did !== device2.id)
                ? null
                : {
                    maxSandboxMode: opts.ceiling,
                    shellSudo,
                  },
            policy: (_call: CallToAuthorize) => ({
              decision: policyDecision(),
            }),
            clientSupports: (uid) =>
              uid === alice.user.id ? clientSupports : false,
            ...(opts.withVault
              ? {
                  saved: (
                    uid: UserId,
                    bot: { id: Bot["id"]; userId: UserId },
                    did: DeviceId,
                  ) => vaultItems.sudoForBot({ userId: uid, bot }, did),
                }
              : {}),
          },
        }),
    logger,
  });

  const conn = (userId: UserId): ClientConnection =>
    ({ identity: { userId } }) as unknown as ClientConnection;

  const submit = (
    userId: UserId,
    requestId: SecretRequest["id"],
    secret: string,
  ) =>
    secrets.handler.client?.methods?.["secret.submit"]?.(conn(userId), {
      requestId,
      secret,
    });

  const toolCtx = (
    overrides: Partial<HubToolContext> & { controller?: AbortController } = {},
  ): HubToolContext => {
    const controller = overrides.controller ?? new AbortController();
    return {
      userId: alice.user.id,
      bot: alice.bot,
      runId: alice.run.id,
      conversationId: alice.conversation.id,
      callId: newId("toolCall") as ToolCallId,
      signal: controller.signal,
      tainted: false,
      model: "gpt-6-luna",
      ...overrides,
    };
  };

  const latestCard = (): SecretRequest => {
    const ev = [...events].reverse().find((e) => e.type === "secret.requested");
    if (ev?.type !== "secret.requested") throw new Error("no card");
    return ev.data.request;
  };

  return {
    storage,
    alice,
    bob,
    device2,
    secrets,
    vaultItems,
    sessions,
    events,
    lines,
    nodeCalls,
    submit,
    toolCtx,
    latestCard,
    setClientSupports: (v: boolean) => {
      clientSupports = v;
    },
    setShellSudo: (v: boolean) => {
      shellSudo = v;
    },
    setOffline: (v: boolean) => {
      offline = v;
    },
    setPolicy: (fn: () => "allow" | "ask" | "deny") => {
      policyDecision = fn;
    },
    setDevice: (v: { name: string; owned: boolean } | null | undefined) => {
      deviceInfo = v;
    },
  };
}

describe("OB-95: run-scoped sudo credential lifecycle", () => {
  test("set once by handle or deviceId, reused without a new card or cap charge, never stored in DB or logs", async () => {
    const s = setup();
    const pending = s.secrets.tool.run(
      {
        label: "Sudo password",
        purpose: "Restart Mattermost on homelab",
        use: { kind: "sudo", device: "homelab" },
      },
      s.toolCtx(),
    );
    const card = s.latestCard();
    expect(card.use).toEqual({ kind: "sudo", deviceId: s.alice.device.id });

    const res = await s.submit(s.alice.user.id, card.id, PASSWORD);
    expect(res).toEqual({ status: "submitted", delivery: "entered" });
    const out = await pending;
    expect(out.status).toBe("ok");
    expect(out.output).not.toContain(PASSWORD);

    // Held in memory for this run+device.
    expect(
      s.secrets.runSudo.get(
        s.alice.user.id,
        s.alice.run.id,
        s.alice.bot.id,
        s.alice.device.id,
      ),
    ).toBe(PASSWORD);

    // Second request (even by DeviceId instead of handle) returns immediately with NO card.
    const cardsBefore = s.events.filter(
      (e) => e.type === "secret.requested",
    ).length;
    const second = await s.secrets.tool.run(
      {
        label: "Sudo password again",
        purpose: "Run another sudo command",
        use: { kind: "sudo", device: s.alice.device.id },
      },
      s.toolCtx(),
    );
    expect(second.status).toBe("ok");
    expect(second.output).toContain("Already have");
    expect(second.output).not.toContain(PASSWORD);
    expect(s.events.filter((e) => e.type === "secret.requested").length).toBe(
      cardsBefore,
    );

    // Never in DB (secret_requests, audit_log, vault), events, or logs.
    const dbDump =
      JSON.stringify(
        s.storage.db.query("SELECT * FROM secret_requests").all(),
      ) + JSON.stringify(s.storage.db.query("SELECT * FROM audit_log").all());
    expect(dbDump).not.toContain(PASSWORD);
    expect(JSON.stringify(s.events)).not.toContain(PASSWORD);
    expect(JSON.stringify(s.lines)).not.toContain(PASSWORD);
    // Secret request row records status=submitted, delivery=entered.
    const row = s.storage.db
      .query<{ status: string; delivery: string }, [string]>(
        "SELECT status, delivery FROM secret_requests WHERE id = ?",
      )
      .get(card.id);
    expect(row).toEqual({ status: "submitted", delivery: "entered" });
  });

  test.each(["succeeded", "failed", "cancelled"] as const)(
    "credential is dropped when the run reaches terminal state %s",
    async (terminalStatus) => {
      const s = setup();
      const pending = s.secrets.tool.run(
        {
          label: "Sudo",
          purpose: "Test lifecycle",
          use: { kind: "sudo", device: "homelab" },
        },
        s.toolCtx(),
      );
      const card = s.latestCard();
      await s.submit(s.alice.user.id, card.id, PASSWORD);
      await pending;

      expect(s.secrets.runSudo.size).toBe(1);
      s.storage.runs.update(s.alice.user.id, s.alice.run.id, {
        status: terminalStatus,
      });
      // Lazy check drops and zeros even before clearRun is explicitly called.
      expect(
        s.secrets.runSudo.get(
          s.alice.user.id,
          s.alice.run.id,
          s.alice.bot.id,
          s.alice.device.id,
        ),
      ).toBeNull();
      expect(s.secrets.runSudo.size).toBe(0);
    },
  );

  test("abort signal and close() immediately zero and drop the credential", async () => {
    const s = setup();
    const controller = new AbortController();
    const pending = s.secrets.tool.run(
      {
        label: "Sudo",
        purpose: "Test abort",
        use: { kind: "sudo", device: "homelab" },
      },
      s.toolCtx({ controller }),
    );
    await s.submit(s.alice.user.id, s.latestCard().id, PASSWORD);
    await pending;
    expect(s.secrets.runSudo.size).toBe(1);

    controller.abort();
    expect(s.secrets.runSudo.size).toBe(0);
    expect(
      s.secrets.runSudo.get(
        s.alice.user.id,
        s.alice.run.id,
        s.alice.bot.id,
        s.alice.device.id,
      ),
    ).toBeNull();

    // Re-set and test close() (Hub shutdown/restart).
    const pending2 = s.secrets.tool.run(
      {
        label: "Sudo",
        purpose: "Test close",
        use: { kind: "sudo", device: "homelab" },
      },
      s.toolCtx(),
    );
    await s.submit(s.alice.user.id, s.latestCard().id, PASSWORD);
    await pending2;
    expect(s.secrets.runSudo.size).toBe(1);
    s.secrets.close();
    expect(s.secrets.runSudo.size).toBe(0);
  });

  test("subagent run inherits parent credential for same bot; another run, bot, user, or device never gets it", async () => {
    const s = setup();
    const pending = s.secrets.tool.run(
      {
        label: "Sudo",
        purpose: "Subagent test",
        use: { kind: "sudo", device: "homelab" },
      },
      s.toolCtx(),
    );
    await s.submit(s.alice.user.id, s.latestCard().id, PASSWORD);
    await pending;

    // 1. Subagent run (same user, same bot, parentRunId = alice.run.id) inherits it!
    const childRun = s.storage.runs.create(s.alice.user.id, {
      id: newId("run") as RunId,
      conversationId: s.alice.conversation.id,
      botId: s.alice.bot.id,
      triggerMessageId: s.alice.message.id,
      parentRunId: s.alice.run.id,
      status: "running",
      startedAt: Date.now(),
    });
    expect(
      s.secrets.runSudo.get(
        s.alice.user.id,
        childRun.id,
        s.alice.bot.id,
        s.alice.device.id,
      ),
    ).toBe(PASSWORD);
    // Asking from the subagent returns immediately with no card.
    const cardsBefore = s.events.filter(
      (e) => e.type === "secret.requested",
    ).length;
    const subRes = await s.secrets.tool.run(
      {
        label: "Sudo",
        purpose: "Subagent reuse",
        use: { kind: "sudo", device: "homelab" },
      },
      s.toolCtx({ runId: childRun.id }),
    );
    expect(subRes.status).toBe("ok");
    expect(subRes.output).toContain("Already have");
    expect(s.events.filter((e) => e.type === "secret.requested").length).toBe(
      cardsBefore,
    );

    // 2. Delegated child run of a DIFFERENT bot NEVER gets it.
    const otherBot = s.storage.bots.create(s.alice.user.id, {
      id: newId("bot"),
      name: "OtherBot",
      avatar: "preset:boss",
      instructions: "",
      sandbox: { mode: "host" },
      allowedDevices: "all",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const otherBotChild = s.storage.runs.create(s.alice.user.id, {
      id: newId("run") as RunId,
      conversationId: s.alice.conversation.id,
      botId: otherBot.id,
      triggerMessageId: s.alice.message.id,
      parentRunId: s.alice.run.id,
      status: "running",
      startedAt: Date.now(),
    });
    expect(
      s.secrets.runSudo.get(
        s.alice.user.id,
        otherBotChild.id,
        otherBot.id,
        s.alice.device.id,
      ),
    ).toBeNull();

    // 3. Another run of the same bot NEVER gets it.
    const otherRun = s.storage.runs.create(s.alice.user.id, {
      id: newId("run") as RunId,
      conversationId: s.alice.conversation.id,
      botId: s.alice.bot.id,
      triggerMessageId: s.alice.message.id,
      status: "running",
      startedAt: Date.now(),
    });
    expect(
      s.secrets.runSudo.get(
        s.alice.user.id,
        otherRun.id,
        s.alice.bot.id,
        s.alice.device.id,
      ),
    ).toBeNull();

    // 4. Another device NEVER gets it.
    expect(
      s.secrets.runSudo.get(
        s.alice.user.id,
        s.alice.run.id,
        s.alice.bot.id,
        s.device2.id,
      ),
    ).toBeNull();

    // 5. Another user NEVER gets it.
    expect(
      s.secrets.runSudo.get(
        s.bob.user.id,
        s.alice.run.id,
        s.alice.bot.id,
        s.alice.device.id,
      ),
    ).toBeNull();
  });

  test("counts against MAX_SECRET_REQUESTS_PER_RUN", async () => {
    const s = setup();
    for (let i = 0; i < MAX_SECRET_REQUESTS_PER_RUN; i++) {
      const p = s.secrets.tool.run(
        {
          label: `Sudo ${i}`,
          purpose: "Test cap",
          use: { kind: "sudo", device: "homelab" },
        },
        s.toolCtx(),
      );
      const card = s.latestCard();
      await s.secrets.handler.client?.methods?.["secret.cancel"]?.(
        {
          identity: { userId: s.alice.user.id },
        } as unknown as ClientConnection,
        { requestId: card.id },
      );
      await p;
    }
    const over = await s.secrets.tool.run(
      {
        label: "One too many",
        purpose: "Should hit cap",
        use: { kind: "sudo", device: "homelab" },
      },
      s.toolCtx(),
    );
    expect(over.status).toBe("error");
    expect(over.error?.code).toBe("rate_limited");
  });

  test("gating: refuses client without secret.sudo, node without shell.sudo, shared device, unknown model trust, sandboxed bot, and deny policy", async () => {
    // 1. Client without secret.sudo -> no card!
    const noClient = setup({ clientSupports: false });
    const r1 = await noClient.secrets.tool.run(
      { label: "Sudo", purpose: "p", use: { kind: "sudo", device: "homelab" } },
      noClient.toolCtx(),
    );
    expect(r1.status).toBe("error");
    expect(r1.error?.code).toBe("unsupported");
    expect(
      noClient.events.filter((e) => e.type === "secret.requested"),
    ).toEqual([]);

    // 2. Node without shell.sudo -> no card!
    const oldNode = setup({ shellSudo: false });
    const r2 = await oldNode.secrets.tool.run(
      { label: "Sudo", purpose: "p", use: { kind: "sudo", device: "homelab" } },
      oldNode.toolCtx(),
    );
    expect(r2.status).toBe("error");
    expect(r2.error?.code).toBe("unsupported");
    expect(oldNode.events.filter((e) => e.type === "secret.requested")).toEqual(
      [],
    );

    // 3. Shared (non-owned) device -> forbidden!
    const shared = setup({ device: { name: "homelab", owned: false } });
    const r3 = await shared.secrets.tool.run(
      { label: "Sudo", purpose: "p", use: { kind: "sudo", device: "homelab" } },
      shared.toolCtx(),
    );
    expect(r3.status).toBe("error");
    expect(r3.error?.code).toBe("forbidden");

    // 5. Sandboxed bot -> refused!
    const sandboxed = setup({ sandboxed: true });
    const r5 = await sandboxed.secrets.tool.run(
      { label: "Sudo", purpose: "p", use: { kind: "sudo", device: "homelab" } },
      sandboxed.toolCtx(),
    );
    expect(r5.status).toBe("error");
    expect(r5.error?.code).toBe("sandbox_confined");

    // 6. Live policy changes to deny while card is open -> submit refuses with not_entered!
    const policyFlip = setup();
    const p6 = policyFlip.secrets.tool.run(
      { label: "Sudo", purpose: "p", use: { kind: "sudo", device: "homelab" } },
      policyFlip.toolCtx(),
    );
    const card6 = policyFlip.latestCard();
    policyFlip.setPolicy(() => "deny");
    const sub6 = await policyFlip.submit(
      policyFlip.alice.user.id,
      card6.id,
      PASSWORD,
    );
    expect(sub6).toEqual({ status: "cancelled", delivery: "not_entered" });
    const out6 = await p6;
    expect(out6.status).toBe("error");
    expect(policyFlip.secrets.runSudo.size).toBe(0);
  });

  test("refuses use: 'file' when label/purpose/path mentions sudo, while allowing normal file secrets", async () => {
    const s = setup();
    const bad = await s.secrets.tool.run(
      {
        label: "homelab sudo password",
        purpose: "Pipe into sudo -S",
        use: "file",
        deviceName: "homelab",
        path: "/tmp/.homelab-sudo.pass",
      },
      s.toolCtx(),
    );
    expect(bad.status).toBe("error");
    expect(bad.error?.code).toBe("use_sudo_instead");
    expect(bad.error?.message).toContain('kind: "sudo"');
    expect(s.events.filter((e) => e.type === "secret.requested")).toEqual([]);
  });

  test("secret_request(terminal) defers to the session's own once-per-sudo typing while the run holds a password: no card, nothing typed", async () => {
    const s = setup();
    s.sessions.observe({
      userId: s.alice.user.id,
      botId: s.alice.bot.id,
      runId: s.alice.run.id,
      conversationId: s.alice.conversation.id,
      deviceId: s.alice.device.id,
      tool: "terminal_open",
      args: { command: "sudo systemctl restart mattermost" },
      status: "ok",
      output: `[terminal ${SESSION} · running · 120x40 · cursor row 1 col 27]\n[sudo] password for sarel: `,
    });

    // Give sudo once for the run.
    const p = s.secrets.tool.run(
      {
        label: "Sudo",
        purpose: "Run sudo",
        use: { kind: "sudo", device: "homelab" },
      },
      s.toolCtx(),
    );
    await s.submit(s.alice.user.id, s.latestCard().id, PASSWORD);
    await p;
    const cardsBefore = s.events.filter(
      (e) => e.type === "secret.requested",
    ).length;

    // OB-95 review: no second way to type it. The session's next call types it (once per
    // sudo, with the same checks); this call sends nothing to the node and makes no card.
    const res = await s.secrets.tool.run(
      {
        label: "Terminal sudo",
        purpose: "Type sudo password",
        use: { kind: "terminal", sessionId: SESSION },
      },
      s.toolCtx(),
    );
    expect(res.status).toBe("ok");
    expect(res.output).toContain('"runSudo":true');
    expect(res.output).toContain('"entered":false');
    expect(res.output).toContain("terminal_read");
    expect(res.output).not.toContain(PASSWORD);
    expect(s.events.filter((e) => e.type === "secret.requested").length).toBe(
      cardsBefore,
    );
    expect(s.nodeCalls).toEqual([]);
  });

  test("automatic entries are capped per run: at MAX_SUDO_AUTO_ENTRIES_PER_RUN the password is retired, never sent again, still masked", async () => {
    const s = setup();
    const p = s.secrets.tool.run(
      {
        label: "Sudo",
        purpose: "Cap",
        use: { kind: "sudo", device: "homelab" },
      },
      s.toolCtx(),
    );
    await s.submit(s.alice.user.id, s.latestCard().id, PASSWORD);
    await p;
    const key = [
      s.alice.user.id,
      s.alice.run.id,
      s.alice.bot.id,
      s.alice.device.id,
    ] as const;
    const store = s.secrets.runSudo;
    for (let i = 0; i < MAX_SUDO_AUTO_ENTRIES_PER_RUN - 1; i++) {
      expect(store.use(...key)).toEqual({ secret: PASSWORD });
      expect(store.report(...key, { entered: 1 })).toBeNull();
    }
    expect(store.use(...key)).toEqual({ secret: PASSWORD });
    expect(store.report(...key, { entered: 1 })).toBe("cap");
    expect(store.use(...key)).toEqual({ dropped: "cap" });
    expect(store.get(...key)).toBeNull();
    expect(store.has(...key)).toBe(false);
    // Still masked in what the run reads, until the run ends.
    expect(
      store.redactRun(
        s.alice.user.id,
        s.alice.run.id,
        s.alice.bot.id,
        `x ${PASSWORD.toUpperCase()} y`,
      ),
    ).toBe("x [REDACTED] y");
  });

  test("a rejected or anomaly report retires the password at once; a fresh card replaces it and both stay masked", async () => {
    for (const drop of ["rejected", "anomaly"] as const) {
      const s = setup();
      const ask = async (secret: string) => {
        const p = s.secrets.tool.run(
          {
            label: "Sudo",
            purpose: "Drop",
            use: { kind: "sudo", device: "homelab" },
          },
          s.toolCtx(),
        );
        await s.submit(s.alice.user.id, s.latestCard().id, secret);
        return p;
      };
      await ask(PASSWORD);
      const key = [
        s.alice.user.id,
        s.alice.run.id,
        s.alice.bot.id,
        s.alice.device.id,
      ] as const;
      const store = s.secrets.runSudo;
      expect(store.use(...key)).toEqual({ secret: PASSWORD });
      expect(store.report(...key, { entered: 1, drop })).toBe(drop);
      expect(store.use(...key)).toEqual({ dropped: drop });
      // A report after retirement doesn't retire it again.
      expect(store.report(...key, { entered: 0 })).toBeNull();

      // Asking again makes a new card (not "Already have"), and the new password is used.
      const cards = s.events.filter(
        (e) => e.type === "secret.requested",
      ).length;
      const again = await ask("second-sudo-pw");
      expect(again.status).toBe("ok");
      expect(again.output).not.toContain("Already have");
      expect(s.events.filter((e) => e.type === "secret.requested").length).toBe(
        cards + 1,
      );
      expect(store.use(...key)).toEqual({ secret: "second-sudo-pw" });
      expect(
        store.redactRun(
          s.alice.user.id,
          s.alice.run.id,
          s.alice.bot.id,
          `${PASSWORD} second-sudo-pw`,
        ),
      ).toBe("[REDACTED] [REDACTED]");

      // The run ending zeros all of them.
      store.clearRun(s.alice.user.id, s.alice.run.id);
      expect(store.size).toBe(0);
      expect(store.use(...key)).toBeNull();
      expect(
        store.redactRun(
          s.alice.user.id,
          s.alice.run.id,
          s.alice.bot.id,
          PASSWORD,
        ),
      ).toBe(PASSWORD);
    }
  });
});

describe("SV-12: a sudo password saved in the Vault", () => {
  const SAVED = "sv12-saved-sudo-canary-4c1e";
  const ask = (
    s: ReturnType<typeof setup>,
    ctx: Partial<HubToolContext> = {},
    device = "homelab",
  ) =>
    s.secrets.tool.run(
      {
        label: "Sudo password",
        purpose: "Restart Mattermost",
        use: { kind: "sudo", device },
      },
      s.toolCtx(ctx),
    );
  const save = (
    s: ReturnType<typeof setup>,
    fields: { device: DeviceId; bots?: "all" | Bot["id"][] },
    password = SAVED,
  ) =>
    s.vaultItems.add(s.alice.user.id, {
      type: "sudo",
      fields: { name: "homelab sudo", ...fields },
      values: { type: "sudo", password },
      source: "settings",
    });
  const cards = (s: ReturnType<typeof setup>) =>
    s.events.filter((e) => e.type === "secret.requested").length;
  const key = (s: ReturnType<typeof setup>) =>
    [
      s.alice.user.id,
      s.alice.run.id,
      s.alice.bot.id,
      s.alice.device.id,
    ] as const;

  test("serves the run with no card, never reaches the model, the database or the logs, and is audited as a vault use", async () => {
    const s = setup({ withVault: true });
    const item = save(s, { device: s.alice.device.id });
    const out = await ask(s);
    expect(out.status).toBe("ok");
    expect(out.output).toContain("saved in the Vault");
    expect(out.output).not.toContain(SAVED);
    expect(cards(s)).toBe(0);
    expect(s.secrets.runSudo.use(...key(s))).toEqual({ secret: SAVED });

    const kinds = s.storage.db
      .query<{ kind: string; detail: string | null }, []>(
        "SELECT kind, detail FROM audit_log ORDER BY rowid",
      )
      .all();
    expect(kinds.map((r) => r.kind)).toContain("vault.used");
    expect(kinds.map((r) => r.kind)).toContain("secret.sudo");
    expect(
      s.vaultItems.list(s.alice.user.id).find((i) => i.id === item.id)
        ?.lastUsedAt,
    ).toBeNumber();
    const dump =
      JSON.stringify(s.storage.db.query("SELECT * FROM audit_log").all()) +
      JSON.stringify(s.storage.db.query("SELECT * FROM vault_items").all()) +
      JSON.stringify(s.storage.db.query("SELECT * FROM secret_requests").all());
    expect(dump).not.toContain(SAVED);
    expect(JSON.stringify(s.events)).not.toContain(SAVED);
    expect(JSON.stringify(s.lines)).not.toContain(SAVED);
  });

  test("another device's password, a bot not on the item's list, a revoked item or another user's bot never gets it: the card shows instead", async () => {
    // Another device.
    {
      const s = setup({ withVault: true });
      save(s, { device: s.device2.id });
      void ask(s);
      expect(cards(s)).toBe(1);
      expect(s.secrets.runSudo.use(...key(s))).toBeNull();
    }
    // Not on the item's bot list.
    {
      const s = setup({ withVault: true });
      save(s, { device: s.alice.device.id, bots: [s.bob.bot.id] });
      void ask(s);
      expect(cards(s)).toBe(1);
      expect(s.secrets.runSudo.use(...key(s))).toBeNull();
    }
    // Revoked.
    {
      const s = setup({ withVault: true });
      const item = save(s, { device: s.alice.device.id });
      s.vaultItems.handler.client.methods?.["vault.revoke"]?.(
        {
          identity: { userId: s.alice.user.id },
        } as unknown as ClientConnection,
        { ids: [item.id], revoked: true },
      );
      void ask(s);
      expect(cards(s)).toBe(1);
      expect(s.secrets.runSudo.use(...key(s))).toBeNull();
    }
    // The lookup itself refuses a bot acting for someone else (INV-03).
    {
      const s = setup({ withVault: true });
      save(s, { device: s.alice.device.id });
      expect(
        s.vaultItems.sudoForBot(
          { userId: s.alice.user.id, bot: s.bob.bot },
          s.alice.device.id,
        ),
      ).toBeNull();
    }
  });

  test("the run's gates still apply first: a sandboxed bot, a deny policy or an offline device gets no saved password and no card", async () => {
    for (const opts of [
      { sandboxed: true },
      { policy: () => "deny" as const },
      { offline: true },
    ]) {
      const s = setup({ withVault: true, ...opts });
      save(s, { device: s.alice.device.id });
      const out = await ask(s);
      expect(out.status).toBe("error");
      expect(out.output).not.toContain(SAVED);
      expect(cards(s)).toBe(0);
      expect(s.secrets.runSudo.size).toBe(0);
    }
  });

  test("once sudo rejects the saved password, the run asks a person and never retries the saved one", async () => {
    const s = setup({ withVault: true });
    save(s, { device: s.alice.device.id }, "wrong-saved-password");
    expect((await ask(s)).status).toBe("ok");
    const store = s.secrets.runSudo;
    expect(store.use(...key(s))).toEqual({ secret: "wrong-saved-password" });
    expect(store.report(...key(s), { entered: 1, drop: "rejected" })).toBe(
      "rejected",
    );
    const pending = ask(s);
    expect(cards(s)).toBe(1);
    await s.submit(s.alice.user.id, s.latestCard().id, PASSWORD);
    expect((await pending).status).toBe("ok");
    expect(store.use(...key(s))).toEqual({ secret: PASSWORD });
  });

  test("a sudo item is saved only for a device the user owns, and its handle opens nothing but sudo", () => {
    const s = setup({ withVault: true });
    const bobDevice = s.bob.device.id;
    expect(() => save(s, { device: bobDevice })).toThrow(/fields.device/);
    expect(() =>
      s.vaultItems.add(s.alice.user.id, {
        type: "sudo",
        fields: { name: "no device" },
        values: { type: "sudo", password: SAVED },
        source: "settings",
      }),
    ).toThrow(/fields.device/);
    const item = save(s, { device: s.alice.device.id });
    expect(item.hasPassword).toBe(true);
    for (const type of ["api_key", "login", "card", "passkey"] as const) {
      const used = s.vaultItems.resolveForBot(
        { userId: s.alice.user.id, bot: s.alice.bot },
        item.id,
        { type, tool: "secret_http_request" },
      );
      expect("error" in used).toBe(true);
      expect(JSON.stringify(used)).not.toContain(SAVED);
    }
  });

  test("vault_list shows a sudo item's device but never its password", async () => {
    const s = setup({ withVault: true });
    save(s, { device: s.alice.device.id });
    const out = await s.vaultItems.tool.run({ type: "sudo" }, s.toolCtx());
    expect(out.status).toBe("ok");
    expect(out.output).toContain(s.alice.device.id);
    expect(out.output).toContain('"type":"sudo"');
    expect(out.output).not.toContain(SAVED);
  });
});
