/**
 * RD-06: which broker a hand-over call belongs to, and the card it shows.
 *
 * A `browser` `ask_person` with `desktop: true` hands over the desktop box (RD-05's
 * card), not RD-01's page screencast: the pipeline must register it with the *desktop*
 * broker — the node's `desktophelp.open` looks there — give it the desktop's transport
 * deadline, and the card must actually appear when the node asks. Without `desktop`, the
 * call stays exactly RD-01's: the browser broker, the browser deadline, and the desktop
 * broker never hears of it.
 *
 * The harness mirrors `pipeline.test.ts`'s (the same `ToolPipelineContext` over the seeded
 * tenant), with the two help brokers injected and a router that can play the node's half
 * of a hand-off. The card test wires the real `createDesktopHelp` over the same storage,
 * so the registration the pipeline makes is the one its `desktophelp.open` checks.
 */
import { describe, expect, test } from "bun:test";
import { browserTool, desktopTool } from "@bokybot/node/tools";
import {
  BROWSER_HELP_CALL_TIMEOUT_MS,
  type BrowserHelpCall,
  DESKTOP_HELP_CALL_TIMEOUT_MS,
  type DesktopBoxId,
  type DesktopHelp,
  type DesktopHelpCall,
  type DeviceId,
  newId,
  type ToolCallId,
  type ToolSpec,
  type TraceStep,
  type UserId,
} from "@bokybot/protocol";
import { createDesktopHelp } from "../../desktop/help.ts";
import { silentLogger } from "../../log.ts";
import type { DeviceDirectory } from "../../nodes/index.ts";
import type { ToolCallRequest, ToolResult } from "../../nodes/router.ts";
import type { HoldContext } from "../../quarantine/index.ts";
import { memoryStorage, seedTenant, T0 } from "../../storage/testing.ts";
import type { EventInput } from "../../stream/index.ts";
import type { Authorization, CallToAuthorize } from "../loop.ts";
import { cleanUntrusted } from "../untrusted.ts";
import {
  createToolExecutionPipeline,
  type StepInput,
  type ToolPipelineContext,
} from "./pipeline.ts";
import { TurnState } from "./turn-state.ts";

const BOX = "dsb_rd06box00001" as DesktopBoxId;

/** One help broker's interface, as the loop's options see it (both kinds share a shape). */
type HelpBroker = ToolPipelineContext["browserHelp"] &
  ToolPipelineContext["desktopHelp"];

/** A recording stand-in for one help broker: what registered, and what ended. */
interface Broker {
  registered: (BrowserHelpCall | DesktopHelpCall)[];
  ended: ToolCallId[];
}
type RecordingBroker = HelpBroker & Broker;

const broker = (): RecordingBroker => {
  const b: Broker = { registered: [], ended: [] };
  return {
    registered: b.registered,
    ended: b.ended,
    registerCall: (call) => {
      b.registered.push(call);
    },
    endCall: (callId) => {
      b.ended.push(callId);
    },
  };
};

interface HandoffsHarness {
  call(name: string, args: Record<string, unknown>): Promise<string>;
  routed: ToolCallRequest[];
  browser: Broker;
  desktop: Broker;
}

function harness(
  o: {
    browserHelp?: RecordingBroker;
    desktopHelp?: HelpBroker;
    /**
     * Builds the desktop broker over the harness's own storage (the card test: the real
     * RD-05 service, which must see the same users, bots and devices the pipeline does).
     */
    makeDesktopHelp?: (parts: {
      storage: ReturnType<typeof memoryStorage>;
      deviceId: DeviceId;
      userId: UserId;
    }) => HelpBroker;
    /** Called after `beforeDispatch`, playing the node's half of a hand-off. */
    afterDispatch?: (info: {
      callId: ToolCallId;
      deviceId: DeviceId;
    }) => Promise<void>;
    authorize?: (call: CallToAuthorize) => Authorization;
  } = {},
): HandoffsHarness {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  // A full-access bot: a browser or desktop call runs on the host, not confined, so the
  // hand-off registration is the one a real ask gets.
  const bot = storage.bots.update(alice.user.id, alice.bot.id, {
    tools: ["browser", "desktop"],
    sandbox: { mode: "host" },
  });
  if (!bot) throw new Error("no bot");
  const steps: StepInput[] = [];
  const routed: ToolCallRequest[] = [];
  const state = new TurnState({
    provenance: {
      trigger: "user",
      unattended: false,
      emailRun: false,
      fromRoutine: false,
      delegated: false,
      fromHandoff: false,
      cardRun: false,
    },
  });
  const directory = {
    handles: [{ handle: "pc", device: alice.device }],
    online: [{ handle: "pc", device: alice.device }],
    prompt: () => "",
    resolve: (h: string) => (h === "pc" ? alice.device.id : null),
  } as unknown as DeviceDirectory;
  const enabled: ToolSpec[] = [browserTool.spec, desktopTool.spec];
  const untrustedText = (text: string, _found: HoldContext) =>
    cleanUntrusted(text);
  const desktopHelp = o.makeDesktopHelp?.({
    storage,
    deviceId: alice.device.id as DeviceId,
    userId: alice.user.id,
  });
  const ctx: ToolPipelineContext = {
    userId: alice.user.id,
    bot,
    run: alice.run,
    state,
    signal: new AbortController().signal,
    storage: { audit: storage.audit, bots: storage.bots },
    logger: silentLogger,
    now: () => T0 + 5_000,
    authorize: (call) => {
      return (
        o.authorize?.(call) ?? ({ decision: "allow" } satisfies Authorization)
      );
    },
    router: {
      call: async (req) => {
        routed.push(req);
        const callId = (req.callId ?? newId("toolCall")) as ToolCallId;
        await req.beforeDispatch?.({
          callId,
          deviceId: alice.device.id as DeviceId,
          ownerId: req.userId,
          tool: req.tool,
          risk: req.risk,
          issuedAt: T0,
          expiresAt: T0 + 60_000,
          timeoutMs: 1_000,
        });
        await o.afterDispatch?.({
          callId,
          deviceId: alice.device.id as DeviceId,
        });
        return {
          callId,
          deviceId: alice.device.id as DeviceId,
          status: "ok",
          output: "ok",
          truncated: false,
          durationMs: 1,
        } satisfies ToolResult;
      },
    },
    browserHelp: o.browserHelp ?? undefined,
    desktopHelp: desktopHelp ?? o.desktopHelp ?? undefined,
    sandboxCeiling: undefined,
    modelInUse: () => "m1",
    cardId: undefined,
    ceiling: undefined,
    allowedDevices: "all",
    directory,
    enabled,
    runTools: new Map(),
    deviceToolNames: ["browser", "desktop"],
    presetTools: (b) => b.tools,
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
    untrustedError: (e, found) => ({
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
  const call = (name: string, args: Record<string, unknown>) =>
    pipeline
      .dispatchCall({ callId: newId("toolCall"), name, args }, enabled, 0)
      .then((fenced) => JSON.stringify(fenced));
  const empty: Broker = { registered: [], ended: [] };
  return {
    call,
    routed,
    browser: o.browserHelp ?? empty,
    desktop: ((desktopHelp ?? o.desktopHelp) as Broker | undefined) ?? empty,
  };
}

describe("RD-06: a browser ask_person in the box belongs to the desktop broker", () => {
  test("with desktop: true it registers with the desktop broker, takes the desktop's deadline, and ends with its call", async () => {
    const browser = broker();
    const desktop = broker();
    const h = harness({ browserHelp: browser, desktopHelp: desktop });
    await h.call("browser", {
      action: "ask_person",
      reason: "card details",
      desktop: true,
      device: "pc",
    });
    expect(h.routed[0]?.timeoutMs).toBe(DESKTOP_HELP_CALL_TIMEOUT_MS);
    // The desktop broker heard the call; the browser broker never did.
    expect(desktop.registered).toHaveLength(1);
    expect(browser.registered).toHaveLength(0);
    expect(desktop.registered[0]).toMatchObject({
      runId: expect.any(String),
      deviceId: expect.any(String),
      unattended: false,
    });
    // Whatever ended the call, its card may not stay open under it.
    expect(desktop.ended).toHaveLength(1);
  });

  test("without desktop it stays RD-01's: the browser broker, the browser deadline, and the desktop broker untouched", async () => {
    const browser = broker();
    const desktop = broker();
    const h = harness({ browserHelp: browser, desktopHelp: desktop });
    await h.call("browser", {
      action: "ask_person",
      reason: "a CAPTCHA is in the way",
      url: "https://example.test/login",
      device: "pc",
    });
    expect(h.routed[0]?.timeoutMs).toBe(BROWSER_HELP_CALL_TIMEOUT_MS);
    expect(browser.registered).toHaveLength(1);
    expect(desktop.registered).toHaveLength(0);
    expect(desktop.ended).toHaveLength(0);
  });

  test("a desktop ask_person still registers with the desktop broker, as RD-05 built it", async () => {
    const browser = broker();
    const desktop = broker();
    const h = harness({ browserHelp: browser, desktopHelp: desktop });
    await h.call("desktop", {
      action: "ask_person",
      reason: "the site wants a 2FA code",
      device: "pc",
    });
    expect(h.routed[0]?.timeoutMs).toBe(DESKTOP_HELP_CALL_TIMEOUT_MS);
    expect(desktop.registered).toHaveLength(1);
    expect(browser.registered).toHaveLength(0);
  });

  test("an ordinary browser call registers with no broker at all and takes the router's default deadline", async () => {
    const browser = broker();
    const desktop = broker();
    const h = harness({ browserHelp: browser, desktopHelp: desktop });
    await h.call("browser", {
      action: "navigate",
      url: "https://example.test/",
      desktop: true,
      device: "pc",
    });
    expect(h.routed[0]?.timeoutMs).toBeUndefined();
    expect(browser.registered).toHaveLength(0);
    expect(desktop.registered).toHaveLength(0);
  });

  test("the desktop card opens for a browser call in the box, published to the run's user", async () => {
    const helps: { userId: string; event: EventInput }[] = [];
    let service: ReturnType<typeof createDesktopHelp> | undefined;
    // The node's connection, as the registry sees it: this device's live link.
    let nodeConn: unknown;
    const h = harness({
      // The real broker (RD-05's service) over the harness's own storage: the
      // registration the pipeline makes is the one its `desktophelp.open` checks.
      makeDesktopHelp: ({ storage, deviceId, userId }) => {
        nodeConn = { identity: { role: "node", userId, deviceId } };
        service = createDesktopHelp({
          storage,
          stream: {
            publish: (to: string, event: EventInput) => {
              helps.push({ userId: to, event });
            },
          } as unknown as Parameters<typeof createDesktopHelp>[0]["stream"],
          router: { isPendingCall: () => true },
          registry: {
            get: (id: DeviceId) =>
              id === deviceId ? { conn: nodeConn } : undefined,
          } as unknown as Parameters<typeof createDesktopHelp>[0]["registry"],
          logger: silentLogger,
        });
        return service;
      },
      // The node's half: the call has started, so it asks the Hub for its owner, naming
      // the box its browser is in — exactly where RD-06 sends it.
      afterDispatch: async (info) => {
        const methods = service?.handler.node?.methods as Record<
          string,
          (conn: unknown, params: unknown) => Promise<unknown>
        >;
        const open = methods["desktophelp.open"];
        if (!open) throw new Error("no desktophelp.open");
        await open(nodeConn, {
          callId: info.callId,
          boxId: BOX,
          reason: "card details",
        });
      },
    });
    await h.call("browser", {
      action: "ask_person",
      reason: "card details",
      desktop: true,
      device: "pc",
    });
    const card = helps.find((x) => x.event.type === "desktop.help")?.event
      .data as unknown as { help: DesktopHelp } | undefined;
    expect(card?.help).toMatchObject({
      deviceId: expect.any(String),
      boxId: BOX,
      reason: "card details",
      status: "waiting",
    });
    // The card went to the run's user, the only person who may answer it — and it ended
    // with the call, as RD-05's rule says no card outlives its own tool call.
    expect(helps).toHaveLength(2);
    const last = helps[1]?.event.data as unknown as { help: DesktopHelp };
    expect(last.help.status).toBe("cancelled");
    service?.close();
  });
});
