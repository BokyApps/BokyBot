/**
 * The proof's shared stub clients (RF-17, split out of `proof.tsx`): the real `HubStore`
 * and the real client selectors, with only the socket and the clock absent. The devices and
 * projects screens ask `client()` for a store seeded with devices; the chat screens ask
 * `chatClient()` for one conversation, its messages, runs and asks.
 */
import {
  type ConnectionState,
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import {
  type Approval,
  type Conversation,
  ConversationId,
  type DesktopDeviceView,
  type Device,
  type DeviceId,
  type Message,
  MessageId,
  type Risk,
  type SecretRequest,
  type TraceStep,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import type { AppProps } from "../../src/App.tsx";
import { DevicesTab } from "../../src/App.tsx";
import { SettingsPage } from "../../src/settings/SettingsPage.tsx";
import { proofBots } from "./fixtures.ts";

/** The real `HubStore` and the real selectors; only the socket and the clock are absent. */
export function client(
  withDevices: readonly Device[],
  connectionState: ConnectionState,
  /** SEC-30: a Hub whose key is not the one the app pinned (T3.01). */
  hubKeyMismatch?: { pinned: string; offered: string | undefined },
  /** RD-02: the device's desktop side, seeded; Devices shows it in the settings panel. */
  withDesktop?: DesktopDeviceView,
): HubClient {
  const state: HubState = {
    ...initialState,
    lastSeq: 42,
    devices: Object.fromEntries(withDevices.map((d) => [d.id as string, d])),
    desktops: withDesktop
      ? { [withDesktop.deviceId as string]: withDesktop }
      : {},
  };
  return {
    store: createStore(state),
    connection: {
      state: connectionState,
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      // The devices tab only opens a device's settings for its owner, so the stub has to be
      // signed in as the fixture owner the devices belong to.
      user: f.owner,
      headSeq: 42,
      hubKeyMismatch,
    },
    subscribeConnection: () => () => {},
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),
    url: "wss://hub.example.com/ws/client",
  } as unknown as HubClient;
}

/**
 * OB-44: the Settings node `boot.tsx` hands `App`. The devices screens are a section of it now,
 * so the proof renders the real section rather than a tab that no longer exists.
 */
export function deviceSettings(
  _client: HubClient,
  options: { manage?: DeviceId; auth?: AppProps["auth"] } = {},
) {
  return (
    <SettingsPage
      replaceUrl={() => {}}
      sections={{
        devices: (
          <DevicesTab
            auth={options.auth}
            initialManageDeviceId={options.manage}
          />
        ),
      }}
    />
  );
}

/**
 * U-30: a live browser session's trace — a `browser` call and a screenshot result — so the
 * trace panel shows its newest frame and a Stop button while the run is still going.
 */
function liveSessionSteps(): TraceStep[] {
  const base = {
    userId: f.ids.owner,
    runId: f.ids.run,
    conversationId: f.ids.conversation,
  };
  return [
    {
      ...base,
      id: f.ids.step(0),
      index: 0,
      kind: "tool_call",
      callId: f.ids.call1,
      tool: "browser",
      args: { action: "screenshot" },
      deviceId: f.ids.vm,
      risk: "read",
      startedAt: f.run.startedAt,
    },
    {
      ...base,
      id: f.ids.step(1),
      index: 1,
      kind: "tool_result",
      callId: f.ids.call1,
      deviceId: f.ids.vm,
      status: "ok",
      output: "screenshot saved",
      truncated: false,
      trust: "untrusted",
      source: "screen",
      startedAt: f.run.startedAt + 100,
      endedAt: f.run.startedAt + 150,
    },
  ];
}

/**
 * The chat screens' data: one conversation with a user question and a final answer that has a
 * list, a code block and a link, plus a streaming answer that the view must not show. Without
 * `withData` the store is empty, the state a new user sees.
 */
export function chatClient(
  withData: boolean,
  withTrace = false,
  activeRun = false,
  approval: "pending" | "decided" | undefined = undefined,
  secret: SecretRequest | undefined = undefined,
  liveSession = false,
  approvalRisk: Risk = "write",
  /**
   * RD-06: fields the caller patches onto the approval fixture (a payment card's own
   * tool, summary and arguments), so a scenario can show the card that offers three
   * choices.
   */
  approvalOver: Partial<Approval> = {},
): HubClient {
  // OB-61: the bot's topical chats, one older and one with a month's expiry.
  const other: Conversation = {
    ...f.conversation,
    id: ConversationId.parse("cnv_notes0001"),
    title: "Build notes",
    kind: "topic",
    expiryDays: 7,
    updatedAt: f.conversation.updatedAt + 5_000,
  };
  const tax: Conversation = {
    ...f.conversation,
    id: ConversationId.parse("cnv_tax00001"),
    title: "Tax question",
    kind: "topic",
    expiryDays: 30,
    updatedAt: f.conversation.updatedAt - 2 * 60 * 60 * 1000,
  };
  const streaming: Message = {
    ...f.answer,
    id: MessageId.parse("msg_stream0001"),
    text: "Still writing this answer",
    final: false,
    createdAt: f.answer.createdAt + 1_000,
  };
  const answer: Message = {
    ...f.answer,
    // U-23: the answer's run took a screenshot, shown inline as a typed attachment.
    attachments: [f.attachment],
    text: "Here are the steps:\n\n1. Install with `bun install`.\n2. Run the checks:\n\n```sh\nbun run check && bun test\n```\n\n- The UI is served from `packages/ui/dist`.\n- Read [the docs](https://example.com/docs) first.",
  };
  const all = [f.userMessage, answer, streaming];
  const trace = withData && withTrace;
  // The bubble shows while the latest run is still going: a run with no end time and one
  // reasoning step, the state the bubble is built for (U-04). The fixture run has ended.
  // DF-12: the run reports the level it ran at, which the chat header shows.
  const { finishedAt: _, ...liveRun } = {
    ...f.run,
    reasoningEffort: "high" as const,
  };
  const run = activeRun
    ? { ...liveRun, status: "running" as const }
    : { ...f.run, reasoningEffort: "high" as const };
  const state: HubState = {
    ...initialState,
    lastSeq: 42,
    runs: trace ? { [f.run.id as string]: run } : {},
    runIds: trace
      ? { [f.conversation.id as string]: [f.run.id as string] }
      : {},
    steps: trace
      ? {
          // U-23: the trace's browser screenshot step carries an attachment to show inline.
          // U-30: a live session's steps, so the panel shows its newest frame and Stop.
          [f.run.id as string]: (liveSession
            ? liveSessionSteps()
            : activeRun
              ? f.traceSteps.slice(0, 1)
              : f.traceSteps
          ).map((s) =>
            s.kind === "tool_result"
              ? { ...s, attachments: [f.attachment] }
              : s,
          ),
        }
      : {},
    devices: {
      ...(trace
        ? {
            [f.vm.id as string]: f.vm,
            [f.pc.id as string]: f.pc,
            [f.phone.id as string]: f.phone,
          }
        : {}),
      // The card names the device it would run on, so it is in the set either way.
      ...(withData && (approval || secret)
        ? { [f.pc.id as string]: f.pc }
        : {}),
    },
    // U-33: a secret request in the flow.
    secretRequests: withData && secret ? { [secret.id as string]: secret } : {},
    conversations: withData
      ? {
          [f.conversation.id as string]: f.conversation,
          [other.id as string]: other,
          [tax.id as string]: tax,
        }
      : {},
    messages: withData
      ? {
          [f.conversation.id as string]: {
            all,
            final: all.filter((m) => m.final),
          },
        }
      : {},
    // U-14: an ask in the flow ("pending"), and the same card after a decision
    // ("decided"), which stays as its outcome instead of vanishing.
    approvals:
      withData && approval
        ? {
            [f.approval.id as string]: {
              ...f.approval,
              risk: approvalRisk,
              summary: "Write `~/notes.md` with the plan on Sarel's PC",
              // A policy ask: the one card that offers all three buttons (U-14,
              // `canAlways`), so the proof shows the full set.
              reason: "policy" as const,
              args: {
                path: "~/notes.md",
                content: "# Plan\n\n1. Do the thing.\n",
              },
              ...approvalOver,
              ...(approval === "decided"
                ? {
                    status: "approved" as const,
                    decidedBy: f.owner.id,
                    decidedAt: f.approval.createdAt + 2_000,
                    scope: "once" as const,
                  }
                : {}),
            },
          }
        : {},
  };
  return {
    store: createStore(state),
    connection: {
      state: "live",
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      user: f.owner,
      headSeq: 42,
    },
    subscribeConnection: () => () => {},
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),
    // U-11: two bots, so the chat's switcher has something to switch.
    botList: () => Promise.resolve({ bots: proofBots }),
  } as unknown as HubClient;
}
