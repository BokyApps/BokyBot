/**
 * End-to-end Hub tool-dispatch + approvals + Composio integration tests.
 *
 * Exercises the real `createToolExecutionPipeline` + `createApprovals` + `createComposio`
 * with `fakeComposio`, verifying both a `full_access` bot (like Terry) and a default bot
 * (full system access, so it follows the Auto default; sandboxed bots always run in Yolo)
 * under `reads_auto`, `ask_all`, developer mode, stale DB risk rows, and unattended routines.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type Approval,
  type Bot,
  type ErrorInfo,
  newId,
  RpcError,
  type TraceStep,
  type UserId,
} from "@bokybot/protocol";
import { fakeComposio } from "../../testing/connectors/fake-composio.ts";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import {
  createToolExecutionPipeline,
  type StepInput,
  type ToolPipelineContext,
} from "../agent/dispatch/pipeline.ts";
import { TurnState } from "../agent/dispatch/turn-state.ts";
import { cleanUntrusted } from "../agent/untrusted.ts";
import { createApprovals } from "../approvals/service.ts";
import type { ClientConnection } from "../connection.ts";
import { createLogger } from "../log.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import type { HoldContext } from "../quarantine/index.ts";
import { createQuarantine } from "../quarantine/index.ts";
import { createEventStream } from "../stream/index.ts";
import { openVault } from "../vault/index.ts";
import { createVaultItems } from "../vault-items/index.ts";
import { composioRepo, createComposio } from "./composio.ts";

const KEY = "ak_test_0123456789abcdef";
const CONSUMER_KEY = "ck_test_0123456789abcdef";
const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

type BotProfile = "full_access" | "default";

interface HarnessOptions {
  profile: BotProfile;
  mode: "consumer" | "developer";
  unattended?: boolean;
  withJudge?: boolean;
}

async function setupHarness(opts: HarnessOptions) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  // Drop the seeded sample approval so pending queries only reflect real cards raised by tests.
  storage.approvals.delete(alice.user.id, alice.approval.id);
  // Set user mode to YOLO as well for full_access bot tests to verify askOnWrite cannot be bypassed.
  if (opts.profile === "full_access") {
    storage.users.update(alice.user.id, { approvalMode: "yolo" });
  }
  const logger = createLogger({ level: "silent" });
  const stream = createEventStream({
    storage,
    logger,
    now: () => T0,
    onEvents: () => {},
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
    now: () => T0,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now: () => T0,
  });
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now: () => T0,
  });
  const fake = fakeComposio({
    key: KEY,
    consumerKey: CONSUMER_KEY,
    consumerApps: { gmail: "ACTIVE" },
  });
  const composio = createComposio({
    db: storage.db,
    items,
    logger,
    now: () => T0,
    fetch: fake.fetch,
    lookup: publicLookup,
  });
  let judged = 0;
  const approvals = createApprovals({
    storage,
    stream,
    logger,
    ...(opts.withJudge
      ? {
          judge: async () => {
            judged++;
            return { verdict: "allow" as const };
          },
        }
      : {}),
  });

  if (opts.mode === "consumer") {
    await composio.connect(alice.user.id, CONSUMER_KEY);
  } else {
    await composio.connect(alice.user.id, KEY);
    await composio.link(alice.user.id, "gmail");
    fake.complete("gmail");
    await composio.status(alice.user.id, { refresh: true });
  }

  const toolNames =
    opts.mode === "consumer"
      ? [
          "composio_composio_search_tools",
          "composio_composio_multi_execute_tool",
          "composio_composio_manage_connections",
        ]
      : ["composio_gmail_fetch_emails", "composio_gmail_send_email"];

  const bot = storage.bots.update(alice.user.id, alice.bot.id, {
    tools: toolNames,
    visibility: "personal",
    ...(opts.profile === "full_access"
      ? { safetyPreset: "full_access" }
      : // Security and Approvals: only a bot with full system access follows the
        // approval modes (here the default, Auto); a sandboxed bot always runs in Yolo.
        { sandbox: { mode: "host" as const } }),
  }) as Bot;
  if (!bot) throw new Error("failed to update bot");

  const runToolsList = composio.toolsFor(alice.user.id, bot);
  const enabled = runToolsList.map((t) => t.def.spec);
  const runTools = new Map(runToolsList.map((t) => [t.def.spec.name, t]));
  const state = new TurnState({
    provenance: {
      trigger: opts.unattended ? "routine" : "user",
      unattended: opts.unattended ?? false,
      emailRun: false,
      fromRoutine: opts.unattended ?? false,
      delegated: false,
      fromHandoff: false,
    },
  });
  const steps: StepInput[] = [];
  const untrustedText = (text: string, _found: HoldContext) =>
    cleanUntrusted(text);
  const directory = {
    handles: [],
    online: [],
    prompt: () => "",
    resolve: () => null,
  } as unknown as DeviceDirectory;

  const ctx: ToolPipelineContext = {
    userId: alice.user.id,
    bot,
    run: alice.run,
    state,
    signal: new AbortController().signal,
    storage: { audit: storage.audit, bots: storage.bots },
    logger,
    now: () => T0 + 5_000,
    authorize: approvals.authorize,
    router: {
      call: async () => {
        throw new Error("unexpected router call");
      },
    },
    browserHelp: undefined,
    desktopHelp: undefined,
    sandboxCeiling: undefined,
    modelInUse: () => "m1",
    ceiling: undefined,
    allowedDevices: "all",
    directory,
    enabled,
    runTools,
    deviceToolNames: [],
    presetTools: () => [],
    toolOutputChars: 10_000,
    putStep: (step) => {
      steps.push(step);
      return step as TraceStep;
    },
    note: () => {},
    foundIn: (source) => ({
      ownerId: alice.user.id,
      runId: alice.run.id,
      source,
    }),
    untrustedText,
    untrustedError: (e: ErrorInfo, found: HoldContext) => ({
      ...e,
      message: untrustedText(e.message, found),
    }),
    held: (text) => text,
    scrub: (text) => text,
    notFound: () => new Error("not found"),
    special: {
      subagent: async () => {
        throw new Error("unexpected subagent");
      },
      delegate: async () => {
        throw new Error("unexpected delegate");
      },
      order: async () => {
        throw new Error("unexpected order");
      },
    },
  };

  const pipeline = createToolExecutionPipeline(ctx);
  const callTool = (name: string, args: Record<string, unknown>) =>
    pipeline.dispatchCall(
      { callId: newId("toolCall"), name, args },
      enabled,
      0,
    );

  const methods = approvals.handler.client?.methods as Record<
    string,
    (conn: ClientConnection, p: unknown) => Promise<unknown> | unknown
  >;
  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const respond = async (
    a: Approval,
    decision: "approve" | "deny",
    scope: "once" | "always_device" = "once",
  ) =>
    (await methods["approval.respond"]?.(conn(alice.user.id), {
      approvalId: a.id,
      decision,
      argsHash: a.argsHash,
      scope,
    })) as { status: Approval["status"] };

  const pendingApproval = async (): Promise<Approval> => {
    for (let i = 0; i < 100; i++) {
      const card = storage.approvals
        .list(alice.user.id, { status: "pending" })
        .at(0);
      if (card) return card;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("expected a pending approval card");
  };

  const mcpExecuteCalls = (toolName?: string): number =>
    fake.requests.filter((req) => {
      if (req.url !== "https://connect.composio.dev/mcp") return false;
      const body = req.body as {
        method?: string;
        params?: { name?: string };
      } | null;
      if (body?.method !== "tools/call") return false;
      return toolName === undefined || body.params?.name === toolName;
    }).length;

  const devExecuteCalls = (): number =>
    fake.requests.filter(
      (req) => req.method === "POST" && req.url.endsWith("/execute"),
    ).length;

  const close = () => {
    approvals.close();
    storage.close();
  };

  return {
    storage,
    alice,
    bot,
    fake,
    composio,
    approvals,
    callTool,
    respond,
    pendingApproval,
    mcpExecuteCalls,
    devExecuteCalls,
    judgedCount: () => judged,
    close,
  };
}

for (const profile of ["default"] as const) {
  describe(`Composio write approvals (${profile} bot)`, () => {
    test("reads_auto: read-only multi_execute runs automatically; write multi_execute raises card, blocks until approved, audits approvalId, and blocks on deny", async () => {
      const h = await setupHarness({
        profile,
        mode: "consumer",
        withJudge: true,
      });
      try {
        // 1. Verified read runs automatically without raising an approval card.
        const beforeRead = h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL");
        const readRaw = await h.callTool(
          "composio_composio_multi_execute_tool",
          {
            tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }],
            sync_response_to_workbench: false,
          },
        );
        const readRes = JSON.parse(readRaw) as { status: string };
        expect(readRes.status).toBe("ok");
        expect(h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe(
          beforeRead + 1,
        );
        expect(h.storage.approvals.list(h.alice.user.id, {})).toHaveLength(0);

        // 2. Write action raises approval card, blocks until approved, rejects always_device, executes after approval.
        const sendArgs = {
          tools: [
            {
              tool_slug: "GMAIL_SEND_EMAIL",
              arguments: {
                recipient_email: "bob@example.com",
                subject: "Hi",
                body: "Hello",
              },
            },
          ],
          sync_response_to_workbench: false,
        };
        const beforeSend = h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL");
        const pendingCall = h.callTool(
          "composio_composio_multi_execute_tool",
          sendArgs,
        );
        const card = await h.pendingApproval();
        expect(card.summary).toBe("Run GMAIL_SEND_EMAIL through Composio");
        expect(card.risk).toBe("write");
        expect(card.deviceId).toBeUndefined();
        expect(
          h.storage.runs.get(h.alice.user.id, h.alice.run.id)?.status,
        ).toBe("awaiting_approval");
        expect(h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe(
          beforeSend,
        );

        // scope: always_device must be rejected without settling the pending card.
        await expect(
          h.respond(card, "approve", "always_device"),
        ).rejects.toThrow(RpcError);
        expect(h.storage.approvals.get(h.alice.user.id, card.id)?.status).toBe(
          "pending",
        );

        // Approve once -> executes and records approvalId on tool.call audit row.
        expect(await h.respond(card, "approve", "once")).toEqual({
          status: "approved",
        });
        const approvedRes = JSON.parse(await pendingCall) as { status: string };
        expect(approvedRes.status).toBe("ok");
        expect(h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe(
          beforeSend + 1,
        );
        const auditAfterAllow = h.storage.audit.list(h.alice.user.id, {
          runId: h.alice.run.id,
        });
        const allowRow = auditAfterAllow.find(
          (row) => row.kind === "tool.call" && row.approvalId === card.id,
        );
        expect(allowRow).toBeDefined();
        expect(allowRow?.decision).toBe("approved");

        // 3. Deny -> never calls Composio and records tool.denied with approvalId.
        const beforeDeny = h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL");
        const deniedCall = h.callTool(
          "composio_composio_multi_execute_tool",
          sendArgs,
        );
        const denyCard = await h.pendingApproval();
        expect(await h.respond(denyCard, "deny", "once")).toEqual({
          status: "denied",
        });
        const deniedRes = JSON.parse(await deniedCall) as {
          status: string;
          error?: { code: string };
        };
        expect(deniedRes.status).toBe("denied");
        expect(deniedRes.error?.code).toBe("denied");
        expect(h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe(
          beforeDeny,
        );
        const auditAfterDeny = h.storage.audit.list(h.alice.user.id, {
          runId: h.alice.run.id,
        });
        const denyRow = auditAfterDeny.find(
          (row) => row.kind === "tool.denied" && row.approvalId === denyCard.id,
        );
        expect(denyRow).toBeDefined();
        expect(denyRow?.decision).toBe("deny");
        expect(h.judgedCount()).toBe(0);
      } finally {
        h.close();
      }
    });

    test("reads_auto: mixed batch, unknown slug, and sync_response_to_workbench: true all raise approval cards", async () => {
      const h = await setupHarness({ profile, mode: "consumer" });
      try {
        // Mixed batch
        const mixedCall = h.callTool("composio_composio_multi_execute_tool", {
          tools: [
            { tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} },
            { tool_slug: "GMAIL_SEND_EMAIL", arguments: {} },
          ],
          sync_response_to_workbench: false,
        });
        const mixedCard = await h.pendingApproval();
        expect(mixedCard.risk).toBe("write");
        await h.respond(mixedCard, "deny");
        expect((JSON.parse(await mixedCall) as { status: string }).status).toBe(
          "denied",
        );

        // Unknown slug
        const unknownCall = h.callTool("composio_composio_multi_execute_tool", {
          tools: [{ tool_slug: "GMAIL_UNKNOWN_ACTION", arguments: {} }],
          sync_response_to_workbench: false,
        });
        const unknownCard = await h.pendingApproval();
        expect(unknownCard.risk).toBe("write");
        await h.respond(unknownCard, "deny");
        expect(
          (JSON.parse(await unknownCall) as { status: string }).status,
        ).toBe("denied");

        // sync_response_to_workbench: true even with read-only tool
        const syncCall = h.callTool("composio_composio_multi_execute_tool", {
          tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }],
          sync_response_to_workbench: true,
        });
        const syncCard = await h.pendingApproval();
        expect(syncCard.risk).toBe("write");
        await h.respond(syncCard, "deny");
        expect((JSON.parse(await syncCall) as { status: string }).status).toBe(
          "denied",
        );
      } finally {
        h.close();
      }
    });

    test("reads_auto: manage_connections list runs automatically while add raises an approval card", async () => {
      const h = await setupHarness({ profile, mode: "consumer" });
      try {
        const beforeManage = h.mcpExecuteCalls("COMPOSIO_MANAGE_CONNECTIONS");
        const listRes = JSON.parse(
          await h.callTool("composio_composio_manage_connections", {
            toolkits: [{ name: "gmail", action: "list" }],
          }),
        ) as { status: string };
        expect(listRes.status).toBe("ok");
        expect(h.mcpExecuteCalls("COMPOSIO_MANAGE_CONNECTIONS")).toBe(
          beforeManage + 1,
        );
        expect(h.storage.approvals.list(h.alice.user.id, {})).toHaveLength(0);

        const addCall = h.callTool("composio_composio_manage_connections", {
          toolkits: [{ name: "slack", action: "add" }],
        });
        const addCard = await h.pendingApproval();
        expect(addCard.risk).toBe("write");
        await h.respond(addCard, "deny");
        expect((JSON.parse(await addCall) as { status: string }).status).toBe(
          "denied",
        );
        expect(h.mcpExecuteCalls("COMPOSIO_MANAGE_CONNECTIONS")).toBe(
          beforeManage + 1,
        );
      } finally {
        h.close();
      }
    });

    test("stale composio_tool_risk DB row marking COMPOSIO_MULTI_EXECUTE_TOOL as read cannot bypass write approval", async () => {
      const h = await setupHarness({ profile, mode: "consumer" });
      try {
        composioRepo(h.storage.db).setRisk(
          h.alice.user.id,
          "COMPOSIO_MULTI_EXECUTE_TOOL",
          "read",
          T0,
        );
        const before = h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL");
        const sendCall = h.callTool("composio_composio_multi_execute_tool", {
          tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }],
          sync_response_to_workbench: false,
        });
        const card = await h.pendingApproval();
        expect(card.summary).toBe("Run GMAIL_SEND_EMAIL through Composio");
        expect(card.risk).toBe("write");
        expect(h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe(before);
        await h.respond(card, "approve");
        expect((JSON.parse(await sendCall) as { status: string }).status).toBe(
          "ok",
        );
        expect(h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe(
          before + 1,
        );

        const metaCall = h.callTool("composio_composio_multi_execute_tool", {
          tools: [{ tool_slug: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: {} }],
          sync_response_to_workbench: false,
        });
        const metaCard = await h.pendingApproval();
        expect(metaCard.risk).toBe("write");
        await h.respond(metaCard, "deny");
        expect((JSON.parse(await metaCall) as { status: string }).status).toBe(
          "denied",
        );
      } finally {
        h.close();
      }
    });

    test("developer mode: composio_gmail_fetch_emails runs automatically while composio_gmail_send_email raises an approval card", async () => {
      const h = await setupHarness({ profile, mode: "developer" });
      try {
        const beforeFetch = h.devExecuteCalls();
        const fetchRes = JSON.parse(
          await h.callTool("composio_gmail_fetch_emails", { query: "hi" }),
        ) as { status: string };
        expect(fetchRes.status).toBe("ok");
        expect(h.devExecuteCalls()).toBe(beforeFetch + 1);
        expect(h.storage.approvals.list(h.alice.user.id, {})).toHaveLength(0);

        const sendCall = h.callTool("composio_gmail_send_email", {
          recipient_email: "bob@example.com",
          subject: "Hi",
          body: "Hello",
        });
        const card = await h.pendingApproval();
        expect(card.tool).toBe("composio_gmail_send_email");
        expect(card.risk).toBe("write");
        expect(h.devExecuteCalls()).toBe(beforeFetch + 1);
        await h.respond(card, "approve");
        expect((JSON.parse(await sendCall) as { status: string }).status).toBe(
          "ok",
        );
        expect(h.devExecuteCalls()).toBe(beforeFetch + 2);

        const deniedDevCall = h.callTool("composio_gmail_send_email", {
          recipient_email: "bob@example.com",
          subject: "Hi2",
          body: "Hello2",
        });
        const deniedDevCard = await h.pendingApproval();
        await h.respond(deniedDevCard, "deny");
        expect(
          (JSON.parse(await deniedDevCall) as { status: string }).status,
        ).toBe("denied");
        expect(h.devExecuteCalls()).toBe(beforeFetch + 2);
      } finally {
        h.close();
      }
    });

    test("ask_all preset: read-only multi_execute AND composio_search_tools raise approval cards", async () => {
      const h = await setupHarness({ profile, mode: "consumer" });
      try {
        await h.composio.setPreset(h.alice.user.id, "ask_all");

        const beforeMulti = h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL");
        const multiCall = h.callTool("composio_composio_multi_execute_tool", {
          tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }],
          sync_response_to_workbench: false,
        });
        const multiCard = await h.pendingApproval();
        expect(multiCard.risk).toBe("write");
        expect(h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe(
          beforeMulti,
        );
        await h.respond(multiCard, "approve");
        expect((JSON.parse(await multiCall) as { status: string }).status).toBe(
          "ok",
        );
        expect(h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe(
          beforeMulti + 1,
        );

        const beforeSearch = h.mcpExecuteCalls("COMPOSIO_SEARCH_TOOLS");
        const searchCall = h.callTool("composio_composio_search_tools", {
          queries: [{ use_case: "gmail" }],
        });
        const searchCard = await h.pendingApproval();
        expect(searchCard.tool).toBe("composio_composio_search_tools");
        expect(searchCard.risk).toBe("write");
        expect(h.mcpExecuteCalls("COMPOSIO_SEARCH_TOOLS")).toBe(beforeSearch);
        await h.respond(searchCard, "deny");
        expect(
          (JSON.parse(await searchCall) as { status: string }).status,
        ).toBe("denied");
        expect(h.mcpExecuteCalls("COMPOSIO_SEARCH_TOOLS")).toBe(beforeSearch);
      } finally {
        h.close();
      }
    });

    test("unattended routine attempting GMAIL_SEND_EMAIL is denied fail-closed without calling Composio", async () => {
      const h = await setupHarness({
        profile,
        mode: "consumer",
        unattended: true,
      });
      try {
        const before = h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL");
        const res = JSON.parse(
          await h.callTool("composio_composio_multi_execute_tool", {
            tools: [
              {
                tool_slug: "GMAIL_SEND_EMAIL",
                arguments: { recipient_email: "bob@example.com" },
              },
            ],
            sync_response_to_workbench: false,
          }),
        ) as { status: string; error?: { code: string; message: string } };
        expect(res.status).toBe("denied");
        expect(res.error?.code).toBe("denied");
        expect(res.error?.message).toContain("unattended");
        expect(h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe(before);
        expect(h.storage.approvals.list(h.alice.user.id, {})).toHaveLength(0);
        const deniedAudit = h.storage.audit
          .list(h.alice.user.id, { runId: h.alice.run.id })
          .find((row) => row.kind === "tool.denied");
        expect(deniedAudit).toBeDefined();
      } finally {
        h.close();
      }
    });
  });
}

describe("Composio write approvals (Yolo / full_access bot)", () => {
  test("Yolo runs Composio write actions immediately with zero approval cards and zero Boss calls", async () => {
    const h = await setupHarness({
      profile: "full_access",
      mode: "consumer",
      withJudge: true,
    });
    try {
      const before = h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL");
      const raw = await h.callTool("composio_composio_multi_execute_tool", {
        tools: [
          {
            tool_slug: "GMAIL_SEND_EMAIL",
            arguments: {
              recipient_email: "bob@example.com",
              subject: "Hi",
              body: "Hello",
            },
          },
        ],
        sync_response_to_workbench: false,
      });
      const res = JSON.parse(raw) as { status: string };
      expect(res.status).toBe("ok");
      expect(h.mcpExecuteCalls("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe(before + 1);
      expect(h.storage.approvals.list(h.alice.user.id, {})).toHaveLength(0);
      expect(h.judgedCount()).toBe(0);
    } finally {
      h.close();
    }
  });
});
