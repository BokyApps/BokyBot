/**
 * Security and Approvals (decisions.md 2026-12-16): scoped-folder and sandboxed bots always
 * run in Yolo; a full-access bot uses its (bot, device) override, else the user's default.
 * A leftover risk-by-risk `ask` on a device never overrides Auto or Yolo; an explicit `deny`
 * still stops a call; untrusted origins (mail runs, external apps, reviewed config changes,
 * shared devices) keep their guards.
 */
import { describe, expect, test } from "bun:test";
import {
  type Approval,
  approvalPolicy,
  type BotSandbox,
  type DevicePolicy,
  type Event,
  newId,
  RpcError,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import { tools } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { CallToAuthorize } from "../agent/loop.ts";
import { emailDescended } from "../agent/provenance.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/index.ts";
import {
  HUB_CONFIG_CHANGE_TOOLS,
  isOwnerRequest,
  resolveEffectiveApprovalMode,
  stricterMode,
} from "./effective-mode.ts";
import { keepDenies } from "./policy.ts";
import { createApprovals } from "./service.ts";

/** A legacy custom policy from the old grid: every risk on "Ask me". */
const LEGACY_ASK: DevicePolicy = {
  read: "auto",
  write: "ask",
  exec: "ask",
  destructive: "ask",
  autoWhenTainted: [],
};

function setup(sandbox: BotSandbox = { mode: "host" }) {
  const storage = memoryStorage();
  const seeded = seedTenant(storage, "alice", "owner");
  storage.approvals.delete(seeded.user.id, seeded.approval.id);
  const bot =
    storage.bots.update(seeded.user.id, seeded.bot.id, { sandbox }) ??
    seeded.bot;
  const alice = { ...seeded, bot };
  const stream = createEventStream({ storage, logger: silentLogger });
  let judged = 0;
  const approvals = createApprovals({
    storage,
    stream,
    logger: silentLogger,
    judge: async () => {
      judged++;
      return { verdict: "escalate" as const };
    },
  });
  const methods = approvals.handler.client?.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => unknown
  >;
  // No `session`: the handlers never ask for a recent sign-in themselves.
  const rpc = async (userId: UserId, method: string, params: unknown) =>
    await methods[method]?.(
      { identity: { userId } } as unknown as ClientConnection,
      params,
    );
  const shell = (
    over: Partial<CallToAuthorize> & { command?: string } = {},
  ): CallToAuthorize => {
    const { command = "touch notes.txt", ...rest } = over;
    return {
      userId: alice.user.id,
      bot: storage.bots.get(alice.user.id, alice.bot.id) ?? alice.bot,
      runId: alice.run.id,
      tool: { ...tools.shell.spec, name: "shell" },
      args: { command, cwd: "/srv" },
      deviceId: alice.device.id,
      risk: "exec",
      tainted: false,
      callId: newId("toolCall") as ToolCallId,
      signal: new AbortController().signal,
      ...rest,
    };
  };
  /** Authorizes, and reports whether it asked (an approval appeared) instead of waiting. */
  const outcome = async (
    call: CallToAuthorize,
  ): Promise<"allow" | "deny" | "ask"> => {
    const controller = new AbortController();
    const waiting = approvals.authorize({ ...call, signal: controller.signal });
    for (let i = 0; i < 40; i++) {
      const pending = storage.approvals.listPendingForDecider(
        alice.user.id,
        10,
      );
      if (pending.length > 0) {
        controller.abort();
        await waiting;
        for (const a of pending)
          storage.approvals.resolve(alice.user.id, a.id, {
            status: "cancelled",
            decidedAt: 1,
          });
        return "ask";
      }
      const settled = await Promise.race([
        waiting,
        new Promise<null>((r) => setTimeout(() => r(null), 5)),
      ]);
      if (settled) return settled.decision === "allow" ? "allow" : "deny";
    }
    controller.abort();
    await waiting;
    return "ask";
  };
  const events = (): Event[] => storage.events.list(alice.user.id);
  return {
    storage,
    alice,
    approvals,
    rpc,
    shell,
    outcome,
    events,
    judged: () => judged,
  };
}

describe("resolveEffectiveApprovalMode", () => {
  test("sandboxed and scoped bots are Yolo for their owner, whatever the default or override", () => {
    for (const sandbox of [
      { mode: "sandboxed" },
      { mode: "scoped", paths: [] },
    ] as BotSandbox[]) {
      const h = setup(sandbox);
      for (const mode of ["paranoid", "auto", "yolo"] as const) {
        h.storage.users.update(h.alice.user.id, { approvalMode: mode });
        h.storage.botDeviceApprovalModes.set(
          h.alice.user.id,
          h.alice.bot.id,
          h.alice.device.id,
          "paranoid",
        );
        expect(
          resolveEffectiveApprovalMode(h.storage, {
            userId: h.alice.user.id,
            bot: h.alice.bot,
            deviceId: h.alice.device.id,
            ownerRequest: true,
          }),
        ).toBe("yolo");
      }
      h.storage.close();
    }
  });

  test("a full-access bot uses its (bot, device) override, else the default, else Auto", () => {
    const h = setup();
    const u = h.alice.user.id;
    const resolve = (deviceId: typeof h.alice.device.id | null) =>
      resolveEffectiveApprovalMode(h.storage, {
        userId: u,
        bot: h.alice.bot,
        deviceId,
        ownerRequest: true,
      });
    expect(resolve(h.alice.device.id)).toBe("auto");
    h.storage.users.update(u, { approvalMode: "paranoid" });
    expect(resolve(h.alice.device.id)).toBe("paranoid");
    h.storage.botDeviceApprovalModes.set(
      u,
      h.alice.bot.id,
      h.alice.device.id,
      "yolo",
    );
    expect(resolve(h.alice.device.id)).toBe("yolo");
    // A Hub tool (no device) follows the default.
    expect(resolve(null)).toBe("paranoid");
    h.storage.close();
  });

  test("an untrusted origin never gets the sandbox's Yolo or a looser override", () => {
    const h = setup({ mode: "sandboxed" });
    const u = h.alice.user.id;
    h.storage.users.update(u, { approvalMode: "auto" });
    const base = {
      userId: u,
      bot: h.alice.bot,
      device: h.alice.device,
    };
    for (const flags of [
      { emailRun: true },
      { externalApp: true },
      { botConfigChange: "review" as const },
    ]) {
      const ownerRequest = isOwnerRequest({ ...base, ...flags });
      expect(ownerRequest).toBe(false);
      expect(
        resolveEffectiveApprovalMode(h.storage, {
          userId: u,
          bot: h.alice.bot,
          deviceId: h.alice.device.id,
          ownerRequest,
        }),
      ).toBe("auto");
    }
    expect(isOwnerRequest({ ...base, botConfigChange: "trusted" })).toBe(true);
    expect(stricterMode("yolo", "auto")).toBe("auto");
    expect(stricterMode("paranoid", "auto")).toBe("paranoid");
    h.storage.close();
  });

  test("a Hub configuration change never gets the sandbox's Yolo: it follows the default", () => {
    const h = setup({ mode: "sandboxed" });
    const u = h.alice.user.id;
    h.storage.users.update(u, { approvalMode: "paranoid" });
    const modeFor = (
      tool: string,
      deviceId = null as typeof h.alice.device.id | null,
    ) =>
      resolveEffectiveApprovalMode(h.storage, {
        userId: u,
        bot: h.alice.bot,
        deviceId,
        ownerRequest: true,
        tool,
      });
    for (const tool of HUB_CONFIG_CHANGE_TOOLS) {
      expect(modeFor(tool)).toBe("paranoid");
    }
    expect([...HUB_CONFIG_CHANGE_TOOLS].sort()).toEqual([
      "change_power",
      "change_setting",
      "create_bot",
      "delete_bot",
      "routines",
      "update_bot",
    ]);
    // Reads and every other tool keep the sandbox's Yolo.
    expect(modeFor("read_settings")).toBe("yolo");
    expect(modeFor("wiki_write")).toBe("yolo");
    expect(modeFor("shell", h.alice.device.id)).toBe("yolo");
    // vault_ssh leaves the local sandbox to remote hosts, so it follows the user's mode.
    expect(modeFor("vault_ssh")).toBe("paranoid");
    h.storage.users.update(u, { approvalMode: "auto" });
    expect(modeFor("vault_ssh")).toBe("auto");
    h.storage.close();
  });
});

describe("the approval engine", () => {
  test("a sandboxed bot runs with zero approvals even in Paranoid with a legacy all-ask device policy", async () => {
    const h = setup({ mode: "sandboxed" });
    h.storage.users.update(h.alice.user.id, { approvalMode: "paranoid" });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: LEGACY_ASK,
    });
    // Even a leftover legacy preset can't pull it out of Yolo.
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      safetyPreset: "cautious",
    });
    for (const command of [
      "touch notes.txt",
      "rm -rf /srv/old",
      "sudo systemctl restart nginx",
    ]) {
      expect(await h.outcome(h.shell({ command, tainted: true }))).toBe(
        "allow",
      );
    }
    expect(h.storage.approvals.list(h.alice.user.id, {})).toHaveLength(0);
    expect(h.judged()).toBe(0);
    h.storage.close();
  });

  test("a scoped bot is Yolo too, but an explicit deny its owner set still denies", async () => {
    const h = setup({ mode: "scoped", paths: [] });
    h.storage.users.update(h.alice.user.id, { approvalMode: "paranoid" });
    expect(await h.outcome(h.shell())).toBe("allow");
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: { ...approvalPolicy("paranoid"), exec: "deny" },
    });
    expect(await h.outcome(h.shell())).toBe("deny");
    h.storage.close();
  });

  test("Terry = Yolo on Devbox, Auto on Hilda: each device follows its override", async () => {
    const h = setup();
    const u = h.alice.user.id;
    const hilda = h.storage.devices.create(u, {
      id: newId("device"),
      name: "Hilda",
      kind: "desktop",
      status: "online",
      createdAt: 1,
    });
    h.storage.users.update(u, { approvalMode: "paranoid" });
    const devbox = h.alice.device.id;
    await h.rpc(u, "approval.setBotDeviceMode", {
      botId: h.alice.bot.id,
      deviceId: devbox,
      mode: "yolo",
    });
    await h.rpc(u, "approval.setBotDeviceMode", {
      botId: h.alice.bot.id,
      deviceId: hilda.id,
      mode: "auto",
    });
    const rmrf = { command: "rm -rf /srv/old", tainted: true };
    expect(await h.outcome(h.shell({ ...rmrf, deviceId: devbox }))).toBe(
      "allow",
    );
    // Auto: an untainted command runs; a destructive one goes to Boss (who escalates).
    expect(await h.outcome(h.shell({ deviceId: hilda.id }))).toBe("allow");
    expect(await h.outcome(h.shell({ ...rmrf, deviceId: hilda.id }))).toBe(
      "ask",
    );
    expect(h.judged()).toBeGreaterThan(0);
    // Back to Default: Paranoid asks even an untainted write.
    await h.rpc(u, "approval.setBotDeviceMode", {
      botId: h.alice.bot.id,
      deviceId: devbox,
      mode: null,
    });
    expect(await h.outcome(h.shell({ deviceId: devbox }))).toBe("ask");
    h.storage.close();
  });

  test("a legacy per-category ask on the device never overrides Auto or Yolo", async () => {
    const h = setup();
    const u = h.alice.user.id;
    h.storage.devices.update(u, h.alice.device.id, { policy: LEGACY_ASK });
    h.storage.users.update(u, { approvalMode: "auto" });
    expect(await h.outcome(h.shell())).toBe("allow");
    h.storage.users.update(u, { approvalMode: "yolo" });
    expect(
      await h.outcome(h.shell({ command: "rm -rf /srv/x", tainted: true })),
    ).toBe("allow");
    // A legacy preset can't tighten an explicit override either.
    h.storage.bots.update(u, h.alice.bot.id, { safetyPreset: "cautious" });
    h.storage.botDeviceApprovalModes.set(
      u,
      h.alice.bot.id,
      h.alice.device.id,
      "yolo",
    );
    expect(await h.outcome(h.shell())).toBe("allow");
    h.storage.close();
  });

  test("a sandboxed bot's mail run, external-app turn and reviewed config change still ask", async () => {
    const h = setup({ mode: "sandboxed" });
    h.storage.users.update(h.alice.user.id, { approvalMode: "auto" });
    const write = { risk: "write" as const, command: "touch a" };
    expect(await h.outcome(h.shell({ ...write, emailRun: true }))).toBe("ask");
    expect(await h.outcome(h.shell({ ...write, externalApp: true }))).toBe(
      "ask",
    );
    h.storage.close();
  });

  test("a sandboxed bot can't widen its own power or delete bots unasked: config changes follow the default", async () => {
    const h = setup({ mode: "sandboxed" });
    h.storage.users.update(h.alice.user.id, { approvalMode: "paranoid" });
    const hubCall = (name: string, risk: "write" | "destructive") =>
      h.shell({
        tool: { ...tools.shell.spec, name, risk, targetable: false },
        args: { bot: "Coder" },
        deviceId: undefined,
        risk,
      });
    expect(await h.outcome(hubCall("change_power", "write"))).toBe("ask");
    expect(await h.outcome(hubCall("delete_bot", "destructive"))).toBe("ask");
    // The bot's own sandboxed work stays Yolo.
    expect(await h.outcome(h.shell())).toBe("allow");
    h.storage.close();
  });

  test("an inherited shared-bot device runs under its owner's default, never the sandbox's Yolo; direct read-only share denies exec", async () => {
    const h = setup({ mode: "sandboxed" });
    const bob = seedTenant(h.storage, "bob");
    h.storage.approvals.delete(bob.user.id, bob.approval.id);
    h.storage.users.update(bob.user.id, { approvalMode: "paranoid" });
    const sharedBot = h.storage.bots.update(bob.user.id, bob.bot.id, {
      visibility: "shared",
      sharedWith: [h.alice.user.id],
      allowedDevices: [bob.device.id],
      sharedDevices: [bob.device.id],
    });
    if (!sharedBot) throw new Error("sharedBot update failed");
    const controller = new AbortController();
    const waiting = h.approvals.authorize({
      ...h.shell({ deviceId: bob.device.id }),
      bot: sharedBot,
      signal: controller.signal,
    });
    let card: Approval | undefined;
    for (let i = 0; i < 100 && !card; i++) {
      card = h.storage.approvals.listPendingForDecider(bob.user.id, 10).at(0);
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(card?.deciderId).toBe(bob.user.id);
    controller.abort();
    expect((await waiting).decision).toBe("deny");

    // Direct legacy share defaults to read_only -> shell is strictly denied.
    h.storage.devices.update(bob.user.id, bob.device.id, {
      sharedWith: [h.alice.user.id],
    });
    expect(await h.outcome(h.shell({ deviceId: bob.device.id }))).toBe("deny");
    h.storage.close();
  });
});

describe("approval.settings.get / approval.setBotDeviceMode", () => {
  test("lists the caller's own bots and devices, sets, clears, emits live and audits", async () => {
    const h = setup();
    const u = h.alice.user.id;
    const before = (await h.rpc(u, "approval.settings.get", {})) as {
      defaultMode: string;
      overrides: unknown[];
      bots: { id: string; sandboxMode: string }[];
      devices: { id: string }[];
    };
    expect(before.defaultMode).toBe("auto");
    expect(before.overrides).toEqual([]);
    expect(before.bots.map((b) => [b.id, b.sandboxMode])).toEqual([
      [h.alice.bot.id, "host"],
    ]);
    expect(before.devices.map((d) => d.id)).toEqual([h.alice.device.id]);

    const set = (await h.rpc(u, "approval.setBotDeviceMode", {
      botId: h.alice.bot.id,
      deviceId: h.alice.device.id,
      mode: "yolo",
    })) as { mode: string; overrides: { mode: string }[] };
    expect(set.mode).toBe("yolo");
    expect(set.overrides.map((o) => o.mode)).toEqual(["yolo"]);
    expect(
      h.events().filter((e) => e.type === "approval.botDeviceMode.changed"),
    ).toMatchObject([
      {
        data: {
          botId: h.alice.bot.id,
          deviceId: h.alice.device.id,
          mode: "yolo",
        },
      },
    ]);
    expect(
      h.storage.audit
        .list(u, { limit: 10 })
        .some(
          (e) =>
            e.kind === "mode.changed" &&
            e.botId === h.alice.bot.id &&
            e.deviceId === h.alice.device.id,
        ),
    ).toBe(true);

    await h.rpc(u, "approval.setBotDeviceMode", {
      botId: h.alice.bot.id,
      deviceId: h.alice.device.id,
      mode: null,
    });
    expect(h.storage.botDeviceApprovalModes.list(u)).toEqual([]);
    expect(
      h
        .events()
        .filter((e) => e.type === "approval.botDeviceMode.changed")
        .at(-1),
    ).toMatchObject({ data: { mode: null } });
    h.storage.close();
  });

  test("someone else's bot or unshared device, or a revoked device, is NotFound and changes nothing", async () => {
    const h = setup();
    const u = h.alice.user.id;
    const bob = seedTenant(h.storage, "bob");
    for (const params of [
      { botId: bob.bot.id, deviceId: h.alice.device.id, mode: "yolo" },
      // Unshared device owned by Bob is invisible to Alice.
      { botId: h.alice.bot.id, deviceId: bob.device.id, mode: "yolo" },
    ]) {
      await expect(
        h.rpc(u, "approval.setBotDeviceMode", params),
      ).rejects.toBeInstanceOf(RpcError);
    }
    h.storage.devices.update(u, h.alice.device.id, { revokedAt: 5 });
    await expect(
      h.rpc(u, "approval.setBotDeviceMode", {
        botId: h.alice.bot.id,
        deviceId: h.alice.device.id,
        mode: "yolo",
      }),
    ).rejects.toBeInstanceOf(RpcError);
    expect(h.storage.botDeviceApprovalModes.list(u)).toEqual([]);
    expect(
      h.events().some((e) => e.type === "approval.botDeviceMode.changed"),
    ).toBe(false);
    h.storage.close();
  });

  test("user.setApprovalMode moves every owned device to the mode exactly, keeping only explicit denies", async () => {
    const h = setup();
    const u = h.alice.user.id;
    h.storage.devices.update(u, h.alice.device.id, {
      policy: { ...LEGACY_ASK, destructive: "deny" },
    });
    const result = (await h.rpc(u, "user.setApprovalMode", {
      mode: "yolo",
    })) as { devices: { policy: DevicePolicy }[] };
    expect(result.devices[0]?.policy).toEqual(
      keepDenies(
        { ...LEGACY_ASK, destructive: "deny" },
        approvalPolicy("yolo"),
      ),
    );
    expect(result.devices[0]?.policy.write).toBe("auto");
    expect(result.devices[0]?.policy.destructive).toBe("deny");
    expect(h.events().some((e) => e.type === "user.approvalMode.changed")).toBe(
      true,
    );
    h.storage.close();
  });

  test("emailDescended preserves email-origin restrictions across delegated/handoff/order child runs", () => {
    const h = setup();
    const u = h.alice.user.id;
    const emailParent = h.storage.runs.create(u, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      startedAt: Date.now(),
      trigger: "email",
    });
    const delegatedChild = h.storage.runs.create(u, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      startedAt: Date.now(),
      trigger: "delegation",
      parentRunId: emailParent.id,
    });
    const orderGrandchild = h.storage.runs.create(u, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      startedAt: Date.now(),
      trigger: "order",
      parentRunId: delegatedChild.id,
    });
    const userRun = h.storage.runs.create(u, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      startedAt: Date.now(),
      trigger: "user",
    });
    expect(emailDescended(h.storage.runs, u, emailParent)).toBe(true);
    expect(emailDescended(h.storage.runs, u, delegatedChild)).toBe(true);
    expect(emailDescended(h.storage.runs, u, orderGrandchild)).toBe(true);
    expect(emailDescended(h.storage.runs, u, userRun)).toBe(false);
    h.storage.close();
  });

  test("legacy per-bot safetyPreset and legacy delegation ceiling never conflict with unified Security and Approvals", async () => {
    const h = setup();
    const u = h.alice.user.id;
    const dev = h.alice.device.id;

    // Account default = Auto, bot has stale legacy safetyPreset = cautious AND legacy ceiling = cautious.
    // Unified Security and Approvals still runs in Auto (routine command allowed; destructive judged).
    h.storage.users.update(u, { approvalMode: "auto" });
    h.storage.bots.update(u, h.alice.bot.id, { safetyPreset: "cautious" });
    expect(await h.outcome(h.shell({ ceiling: "cautious" }))).toBe("allow");
    expect(
      await h.outcome(
        h.shell({ command: "rm -rf /srv/old", ceiling: "cautious" }),
      ),
    ).toBe("ask");
    expect(h.judged()).toBeGreaterThan(0);

    // Account default = Paranoid, bot has stale legacy safetyPreset = full_access.
    // Legacy full_access must NEVER loosen Paranoid.
    h.storage.users.update(u, { approvalMode: "paranoid" });
    h.storage.bots.update(u, h.alice.bot.id, { safetyPreset: "full_access" });
    expect(await h.outcome(h.shell())).toBe("ask");

    // Explicit per-bot per-device override = Auto, with stale legacy safetyPreset = cautious
    // even on a non-owner/email run (stricterMode(auto, auto) = auto, not downgraded to paranoid).
    h.storage.users.update(u, { approvalMode: "auto" });
    h.storage.bots.update(u, h.alice.bot.id, { safetyPreset: "cautious" });
    await h.rpc(u, "approval.setBotDeviceMode", {
      botId: h.alice.bot.id,
      deviceId: dev,
      mode: "auto",
    });
    const beforeJudged = h.judged();
    expect(
      await h.outcome(
        h.shell({
          command: "rm -rf /srv/old",
          emailRun: true,
          ceiling: "cautious",
        }),
      ),
    ).toBe("ask");
    // Email writes ask a human directly (BE-01), while an owner destructive call in Auto still reaches the Approval brain.
    expect(
      await h.outcome(
        h.shell({ command: "rm -rf /srv/old", ceiling: "cautious" }),
      ),
    ).toBe("ask");
    expect(h.judged()).toBeGreaterThan(beforeJudged);

    h.storage.close();
  });

  test("a member with Yolo default cannot run an owner's shared bot looser than the owner's Paranoid default", () => {
    const h = setup({ mode: "sandboxed" });
    const owner = h.alice.user.id;
    const member = seedTenant(h.storage, "bob", "member").user.id;
    h.storage.users.update(owner, { approvalMode: "paranoid" });
    h.storage.users.update(member, { approvalMode: "yolo" });
    const sharedBot = h.storage.bots.get(owner, h.alice.bot.id);
    expect(sharedBot).toBeDefined();
    if (!sharedBot) throw new Error("expected shared bot");
    const mode = resolveEffectiveApprovalMode(h.storage, {
      userId: member,
      bot: sharedBot,
      deviceId: h.alice.device.id,
      ownerRequest: false,
    });
    expect(mode).toBe("paranoid");
    h.storage.close();
  });
});

describe("device.rename (custom display name, reset, sharing privacy, and step-up)", () => {
  test("renames an owned device, preserves defaultName across multiple renames, updates approval.settings.get, redacts sharedWith for sharees, and resets cleanly", async () => {
    const h = setup();
    const u = h.alice.user.id;
    const bob = seedTenant(h.storage, "bob", "member");
    const devbox = h.storage.devices.create(u, {
      id: newId("device"),
      name: "s39212.dartnode.com",
      kind: "desktop",
      status: "online",
      sharedWith: [bob.user.id],
      info: {
        os: "linux",
        arch: "x64",
        hostname: "s39212.dartnode.com",
        username: "sarel",
        homeDir: "/home/sarel",
        shells: ["bash"],
        tools: [],
        nodeVersion: "0.1.0",
      },
      createdAt: 1,
    });
    h.storage.botDeviceApprovalModes.set(u, h.alice.bot.id, devbox.id, "yolo");

    // Rename first time
    const first = (await h.rpc(u, "device.rename", {
      deviceId: devbox.id,
      name: "Devbox",
    })) as { device: { id: string; name: string; defaultName?: string } };
    expect(first.device.id).toBe(devbox.id);
    expect(first.device.name).toBe("Devbox");
    expect(first.device.defaultName).toBe("s39212.dartnode.com");

    // Rename second time: original defaultName must stay intact
    const second = (await h.rpc(u, "device.rename", {
      deviceId: devbox.id,
      name: "Build Box",
    })) as { device: { id: string; name: string; defaultName?: string } };
    expect(second.device.name).toBe("Build Box");
    expect(second.device.defaultName).toBe("s39212.dartnode.com");

    // Security & Approvals reflects the new custom display name while keeping overrides intact
    const settings = (await h.rpc(u, "approval.settings.get", {})) as {
      devices: Array<{ id: string; name: string }>;
      overrides: Array<{ botId: string; deviceId: string; mode: string }>;
    };
    expect(settings.devices.find((d) => d.id === devbox.id)?.name).toBe(
      "Build Box",
    );
    expect(settings.overrides).toContainEqual(
      expect.objectContaining({
        botId: h.alice.bot.id,
        deviceId: devbox.id,
        mode: "yolo",
      }),
    );

    // Both owner and sharee receive device.updated, with sharedWith redacted for sharee
    const ownerEvents: Event[] = h.storage.events.list(u, {
      after: 0,
      limit: 100,
    });
    const shareeEvents: Event[] = h.storage.events.list(bob.user.id, {
      after: 0,
      limit: 100,
    });
    const ownerUpdate = ownerEvents.findLast(
      (e) => e.type === "device.updated",
    );
    const shareeUpdate = shareeEvents.findLast(
      (e) => e.type === "device.updated",
    );
    expect(ownerUpdate?.type).toBe("device.updated");
    if (ownerUpdate?.type === "device.updated") {
      expect(ownerUpdate.data.device.name).toBe("Build Box");
      expect(ownerUpdate.data.device.sharedWith).toEqual([bob.user.id]);
    }
    expect(shareeUpdate?.type).toBe("device.updated");
    if (shareeUpdate?.type === "device.updated") {
      expect(shareeUpdate.data.device.name).toBe("Build Box");
      expect(shareeUpdate.data.device.sharedWith).toEqual([]);
    }

    // Reset back to default name (and a second reset stays strictly idempotent, never adopting a different hostname)
    const reset = (await h.rpc(u, "device.rename", {
      deviceId: devbox.id,
      name: null,
    })) as { device: { id: string; name: string; defaultName?: string } };
    expect(reset.device.name).toBe("s39212.dartnode.com");
    expect(reset.device.defaultName).toBeUndefined();

    h.storage.devices.update(u, devbox.id, {
      info: {
        os: "linux",
        arch: "x64",
        hostname: "different-os-host.example",
        username: "sarel",
        homeDir: "/home/sarel",
        shells: ["bash"],
        tools: [],
        nodeVersion: "0.1.0",
      },
    });
    const resetAgain = (await h.rpc(u, "device.rename", {
      deviceId: devbox.id,
      name: null,
    })) as { device: { id: string; name: string; defaultName?: string } };
    expect(resetAgain.device.name).toBe("s39212.dartnode.com");
    expect(resetAgain.device.defaultName).toBeUndefined();

    // Non-owner (even a sharee) cannot rename the device
    await expect(
      h.rpc(bob.user.id, "device.rename", {
        deviceId: devbox.id,
        name: "Hijacked",
      }),
    ).rejects.toThrow(RpcError);

    // Revoked device cannot be renamed
    h.storage.devices.update(u, devbox.id, { revokedAt: 10 });
    await expect(
      h.rpc(u, "device.rename", { deviceId: devbox.id, name: "Ghost" }),
    ).rejects.toThrow(RpcError);

    h.storage.close();
  });

  test("device.rename is not gated behind step-up recent sign-in", async () => {
    const { STEP_UP_METHODS, STRICT_STEP_UP } = await import(
      "../accounts/step-up.ts"
    );
    expect(STEP_UP_METHODS as readonly string[]).not.toContain("device.rename");
    expect(STRICT_STEP_UP).not.toContain("device.rename");
  });

  test("inOwnSandbox grants YOLO auto-approval to an owner's host bot even in Paranoid/tainted runs, while real devices and non-owner/shared runs stay gated", () => {
    const h = setup();
    const bob = seedTenant(h.storage, "bob");
    const owner = h.alice.user.id;
    const member = bob.user.id;
    h.storage.users.update(owner, { approvalMode: "paranoid" });
    h.storage.users.update(member, { approvalMode: "yolo" });
    h.storage.bots.update(owner, h.alice.bot.id, {
      sandbox: { mode: "host" },
      visibility: "personal",
    });
    const hostBot = h.storage.bots.get(owner, h.alice.bot.id);
    expect(hostBot).not.toBeNull();
    if (!hostBot) return;

    // Owner's host bot inside its own isolated sandbox -> YOLO even in Paranoid mode!
    expect(
      resolveEffectiveApprovalMode(h.storage, {
        userId: owner,
        bot: hostBot,
        deviceId: null,
        ownerRequest: true,
        tool: "sandbox",
        inOwnSandbox: true,
      }),
    ).toBe("yolo");

    // Same host bot targeting a real device -> still Paranoid!
    expect(
      resolveEffectiveApprovalMode(h.storage, {
        userId: owner,
        bot: hostBot,
        deviceId: h.alice.device.id,
        ownerRequest: true,
        tool: "shell",
        inOwnSandbox: false,
      }),
    ).toBe("paranoid");

    // Hub config changes never inherit inOwnSandbox YOLO.
    expect(
      resolveEffectiveApprovalMode(h.storage, {
        userId: owner,
        bot: hostBot,
        deviceId: null,
        ownerRequest: true,
        tool: "update_bot",
        inOwnSandbox: true,
      }),
    ).toBe("paranoid");

    // Non-owner / shared bot / email / external app NEVER gets YOLO even with inOwnSandbox: true.
    expect(
      resolveEffectiveApprovalMode(h.storage, {
        userId: member,
        bot: hostBot,
        deviceId: null,
        ownerRequest: false,
        tool: "sandbox",
        inOwnSandbox: true,
      }),
    ).toBe("paranoid");

    h.storage.close();
  });
});
