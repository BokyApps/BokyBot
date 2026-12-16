/**
 * U-05: the container. `devices-view.test.tsx` covers the view from props; this covers the
 * glue that feeds it — the client SDK's selectors, and what the devices tab says when there is
 * no usable Hub. That is also where the leaked-token warning is user-visible, so it is worth a
 * test of its own.
 */
import { describe, expect, test } from "bun:test";
import {
  applyEvents,
  type ConnectionState,
  createStore,
  fromSnapshot,
  type HubClient,
  type HubState,
  initialState,
  toSnapshot,
} from "@bokybot/client";
import { type Device, type Message, MessageId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import {
  App,
  conversationActivity,
  DevicesTab,
  type HubNoticeReason,
  RegistryTab,
} from "../App.tsx";
import { authApi } from "../settings/auth-api.ts";
import { SettingsPage } from "../settings/SettingsPage.tsx";

/** The real store and the real selectors; only the socket and the clock are absent. */
function clientWith(
  devices: readonly Device[],
  connectionState: ConnectionState = "live",
  user = f.owner,
): HubClient {
  const state: HubState = {
    ...initialState,
    devices: Object.fromEntries(devices.map((d) => [d.id as string, d])),
  };
  return {
    store: createStore(state),
    connection: {
      state: connectionState,
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      user,
      headSeq: 1,
    },
    subscribeConnection: () => () => {},
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),
    taskList: () => Promise.resolve({ tasks: [] }),
  } as unknown as HubClient;
}

const notice = (reason: HubNoticeReason) =>
  renderToStaticMarkup(<App hubReason={reason} initialTab="devices" />);

const proofAuth = {
  api: authApi({ fetch: async () => new Response() }),
  totp: false,
};

/**
 * OB-44: the node `boot.tsx` hands `App` for a Settings section. Devices and Registry have no
 * screen of their own any more; these tests exercise them where people now see them.
 */
const settingsPage = (
  sections: Parameters<typeof SettingsPage>[0]["sections"],
) => <SettingsPage sections={sections} replaceUrl={() => {}} />;

describe("Devices, in Settings", () => {
  test("the owner can approve a joining device from Settings", () => {
    const client = clientWith([]);
    const html = renderToStaticMarkup(
      <App
        client={client}
        initialTab="devices"
        auth={proofAuth}
        settings={settingsPage({
          devices: (
            <DevicesTab auth={proofAuth} initialManageDeviceId={undefined} />
          ),
        })}
      />,
    );
    expect(html).toContain("Pair a device");
    expect(html).toContain(
      "No devices yet. A device appears here after it joins the Hub.",
    );
    expect(html).toContain('aria-label="Device code"');
  });

  test("Devices offers the install one-liners and downloads, not only in Settings (RA-18)", () => {
    const g = globalThis as { location?: unknown };
    const before = Object.getOwnPropertyDescriptor(g, "location");
    Object.defineProperty(g, "location", {
      configurable: true,
      value: { origin: "https://hub.example" },
    });
    try {
      const client = clientWith([]);
      const html = renderToStaticMarkup(
        <App
          client={client}
          initialTab="devices"
          auth={proofAuth}
          settings={settingsPage({
            devices: (
              <DevicesTab auth={proofAuth} initialManageDeviceId={undefined} />
            ),
          })}
        />,
      );
      expect(html).toContain(
        "curl -fsSL https://hub.example/install/node.sh | sh",
      );
      expect(html).toContain("irm https://hub.example/install/node.ps1 | iex");
      expect(html).toContain(
        'href="https://hub.example/install/bokybot-node-windows-x64.exe"',
      );
      // Quick setup is followed by the expandable manual downloads.
      expect(html).toContain("Connect a computer");
      expect(html).toMatch(
        /<summary[^>]*>All downloads &amp; manual setup \(advanced\)<\/summary>/,
      );
      // One installer region, with the pairing code form still available.
      expect(html.match(/aria-label="Add a device"/g)?.length).toBe(1);
      expect(html).toContain('aria-label="Device code"');
    } finally {
      if (before) Object.defineProperty(g, "location", before);
      else delete g.location;
    }
  });

  test("renders the devices the client knows about", () => {
    const client = clientWith([f.vm, f.phone]);
    const html = renderToStaticMarkup(
      <App
        client={client}
        initialTab="devices"
        settings={settingsPage({
          devices: (
            <DevicesTab auth={undefined} initialManageDeviceId={undefined} />
          ),
        })}
      />,
    );
    expect(html).toContain("VM");
    expect(html).toContain("Phone");
    expect(html).toContain("1 of 2 online");
    // The section is marked as the current one, so the tab state really came from `initialTab`.
    expect(html).toContain('aria-current="page"');
  });

  test("carries the connection state down to the view", () => {
    const client = clientWith([f.vm], "reconnecting");
    const html = renderToStaticMarkup(
      <App
        client={client}
        initialTab="devices"
        settings={settingsPage({
          devices: (
            <DevicesTab auth={undefined} initialManageDeviceId={undefined} />
          ),
        })}
      />,
    );
    expect(html).toContain("reconnecting");
  });
});

describe("the devices tab without a usable Hub", () => {
  test("says how to configure it", () => {
    expect(notice("no-token")).toContain("No Hub token for this tab yet");
  });

  test("explains an origin it cannot reach", () => {
    // No apostrophe in the needle: React escapes it, and that is not what this test is about.
    expect(notice("bad-origin")).toContain("cannot work out the Hub");
  });

  test("treats a token in the query string as a leak to rotate, not a credential to use", () => {
    const html = notice("token-in-query");
    expect(html).toContain("already leaked");
    expect(html).toContain("should be rotated");
    expect(html).toContain("#token=");
    // It must not invite the user to keep using the query string.
    expect(html).not.toContain("?token=");
  });

  test("does not render a device list it has no data for", () => {
    const html = notice("no-token");
    expect(html).not.toContain("Online");
    expect(html).not.toContain("never seen");
  });
});

describe("the registry, in Settings", () => {
  test("loads its entries through the client once mounted", () => {
    // Effects do not run in static markup, so this is the loading state; the loaded
    // layout is covered by `registry-panel.test.tsx` and the proof screens.
    const client = clientWith([f.vm]);
    const html = renderToStaticMarkup(
      <App
        client={client}
        initialTab="registry"
        settings={settingsPage({
          registry: <RegistryTab auth={proofAuth} />,
        })}
      />,
    );
    expect(html).toContain("Registry");
    expect(html).toContain("Loading the registry…");
    expect(html).toContain('aria-current="page"');
  });

  test("without a usable Hub explains why instead of rendering entries", () => {
    const html = renderToStaticMarkup(<App initialTab="registry" />);
    expect(html).toContain("No Hub token for this tab yet");
    expect(html).toContain("Settings");
  });
});

describe("the routines tab", () => {
  test("asks the Hub for the caller's routines once it is on screen", () => {
    // Effects do not run in static markup, so this is the loading state; the panel's own
    // behaviour is covered by `routines-panel.test.tsx` and the proof screens.
    const html = renderToStaticMarkup(
      <App client={clientWith([f.vm])} initialTab="routines" />,
    );
    expect(html).toContain("Routines");
    expect(html).toContain("Reading routines…");
    expect(html).toContain('aria-current="page"');
  });

  test("without a usable Hub explains why instead of rendering an empty list", () => {
    const html = renderToStaticMarkup(<App initialTab="routines" />);
    expect(html).toContain("Routines");
    expect(html).toContain("No Hub token for this tab yet");
    expect(html).not.toContain("No routines yet.");
  });
});

describe("OB-55 the wiki tab", () => {
  test("every signed-in user has the Wiki button, and the tab is marked current", () => {
    const html = renderToStaticMarkup(
      <App client={clientWith([], "live", f.member)} initialTab="wiki" />,
    );
    expect(html).toContain('aria-label="Wiki"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("Wiki folders");
    expect(html).toContain("Reading the wiki…");
  });

  test("without a usable Hub it says why instead of drawing an empty tree", () => {
    const html = renderToStaticMarkup(<App initialTab="wiki" />);
    expect(html).toContain("No Hub token for this tab yet");
    expect(html).not.toContain("No pages yet.");
  });
});

describe("the other tabs", () => {
  test("a token-only Settings tab says an account is needed, never a blank screen", () => {
    const html = renderToStaticMarkup(
      <App client={clientWith([])} initialTab="settings" />,
    );
    expect(html).toContain("Settings belongs to a signed-in account");
    expect(html).not.toContain("No devices yet");
    // OB-77: the notice is inside the Settings dialog, with its × to get back to the chat.
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-label="Close settings"');
    expect(html).toContain('aria-labelledby="');
    expect(html).toContain('aria-label="Settings"');
  });

  test("chats without a Hub explains why instead of rendering a list", () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain("No Hub token for this tab yet");
    expect(html).not.toContain("Conversations");
  });
});

// D-08: the measured proof is `testing/layout-e2e.ts` in a real browser; this keeps the classes
// it depends on from quietly going away in the default suite.
describe("the app shell", () => {
  test("is pinned to the viewport and clips, and has one scrolling bar, the bot bar", () => {
    const client = clientWith([]);
    const html = renderToStaticMarkup(
      <App
        client={client}
        initialTab="devices"
        settings={settingsPage({
          devices: (
            <DevicesTab auth={undefined} initialManageDeviceId={undefined} />
          ),
        })}
      />,
    );
    const shell = html.match(/^<div class="([^"]*)"/)?.[1]?.split(" ") ?? [];
    // DF-14: pinned to the window, not sized in `dvh`, which a phone's address bar skews.
    expect(shell).toContain("fixed");
    expect(shell).toContain("inset-0");
    expect(shell).not.toContain("h-dvh");
    expect(shell).toContain("overflow-hidden");
    // OB-44: the old Primary nav and its tab bar are gone.
    expect(html).not.toContain('aria-label="Primary"');
    // The bot bar is the only sidebar: it scrolls its list and its footer stays put.
    const bar =
      html.match(/<aside [^>]*class="([^"]*)"/)?.[1]?.split(" ") ?? [];
    // OB-71: its width is the remembered value, drawn through a CSS variable.
    expect(bar).toContain("md:w-[var(--col-w)]");
    expect(bar).toContain("md:border-r");
    expect(bar).not.toContain("overflow-y-auto");
    expect(html).toMatch(/class="min-h-0 flex-1 overflow-y-auto"/);
    // Its foot carries Settings, the way the old sidebar's tab did.
    expect(html).toContain('aria-label="Settings"');
  });
});

describe("the tasks tab", () => {
  test("an owner gets the Tasks tab and the board's empty state", () => {
    const html = renderToStaticMarkup(
      <App client={clientWith([f.vm])} initialTab="tasks" />,
    );
    expect(html).toContain("Tasks");
    expect(html).toContain("No tasks yet.");
    expect(html).toContain('aria-current="page"');
  });

  test("a member gets no Tasks entry, and a hand-typed #tasks stays owner-only", () => {
    const html = renderToStaticMarkup(
      <App client={clientWith([f.vm], "live", f.member)} initialTab="tasks" />,
    );
    // No Tasks tab was drawn, even though the fragment asked for that screen, so no tab is
    // marked current.
    expect(html).not.toContain('aria-current="page"');
    // And reaching it anyway shows the owner-only notice, never a list.
    expect(html).toContain("Tasks are available to the Hub owner.");
    expect(html).not.toContain("No tasks yet.");
  });
});

describe("the chats tab", () => {
  test("with no conversations in the SDK's store, says so and opens on nothing", () => {
    const html = renderToStaticMarkup(
      <App client={clientWith([f.vm])} initialTab="chats" />,
    );
    expect(html).toContain("No conversations yet.");
    expect(html).toContain("Choose a conversation to read it.");
    expect(html).toContain('aria-label="Message"');
    expect(html).not.toContain("No devices yet");
    expect(html).not.toContain("Placeholder");
  });
});

describe("F1: a failed run in the chats tab", () => {
  test("a failed run restored after a reload says why under the user's message", () => {
    const failed = {
      ...f.run,
      status: "failed" as const,
      error: {
        code: "provider_error",
        message: "the provider answered HTTP 401",
      },
    };
    // What a reload sees: the replayed events, through the cache's snapshot round trip.
    const replayed = applyEvents(initialState, [
      {
        seq: 2,
        ts: f.conversation.createdAt,
        type: "conversation.created",
        data: { conversation: f.conversation },
      },
      {
        seq: 3,
        ts: f.userMessage.createdAt,
        type: "message.created",
        data: { message: f.userMessage },
      },
      {
        seq: 4,
        ts: f.run.startedAt + 1,
        type: "run.finished",
        data: { run: failed },
      },
    ]);
    const client = {
      ...clientWith([]),
      store: createStore(fromSnapshot(toSnapshot(replayed))),
    } as HubClient;
    const html = renderToStaticMarkup(
      <App
        client={client}
        initialTab="chats"
        initialConversationId={f.conversation.id}
      />,
    );
    expect(html).toContain("The run failed");
    expect(html).toContain("the provider answered HTTP 401");
    expect(html).toContain("Check the provider key in Settings &gt; Brains.");
  });
});

describe("U-12 what each conversation is doing", () => {
  const id = f.conversation.id as string;
  const runId = f.run.id as string;
  const streaming: Message = {
    ...f.answer,
    id: MessageId.parse("msg_stream0001"),
    final: false,
  };
  const state = (over: Partial<HubState> = {}): HubState => ({
    ...initialState,
    conversations: { [id]: f.conversation },
    runs: { [runId]: f.run },
    runIds: { [id]: [runId] },
    steps: { [runId]: f.traceSteps },
    messages: {
      [id]: {
        all: [f.userMessage, f.answer],
        final: [f.userMessage, f.answer],
      },
    },
    ...over,
  });
  const finished = f.run.finishedAt ?? 0;

  test("the latest run, its trace and the last final message, for the avatar and the row", () => {
    const a = conversationActivity(state(), finished + 1, {})[id];
    expect(a?.run?.id).toBe(f.run.id);
    expect(a?.steps).toBe(f.traceSteps);
    expect(a?.streaming).toBe(false);
    expect(a?.asking).toBe(false);
    expect(a?.preview).toBe(f.answer.text);
  });

  test("an unfinished answer of that run is streaming; a pending secret request is asking", () => {
    const all = [f.userMessage, streaming];
    const a = conversationActivity(
      state({
        messages: { [id]: { all, final: [f.userMessage] } },
        secretRequests: {
          [f.secretRequest.id as string]: {
            ...f.secretRequest,
            conversationId: f.conversation.id,
            status: "pending",
          },
        },
      }),
      0,
      {},
    )[id];
    expect(a?.streaming).toBe(true);
    expect(a?.asking).toBe(true);
  });

  test("a run that ended before the page opened is seen; one that ended after is not, until the chat is left", () => {
    expect(conversationActivity(state(), finished + 1, {})[id]?.seen).toBe(
      true,
    );
    expect(conversationActivity(state(), finished - 1, {})[id]?.seen).toBe(
      false,
    );
    expect(
      conversationActivity(state(), finished - 1, { [id]: runId })[id]?.seen,
    ).toBe(true);
  });

  test("marks asking=true on target chats for routed task approvals, browser/desktop helps, secrets, and quarantines while ignoring OQ-01", () => {
    const taskConvId = f.taskWorking.conversationId as string;
    const taskRunId = "run_taskact01";
    const baseTask = {
      ...f.taskWorking,
      sourceConversationId: f.conversation.id,
    };
    const baseState = state({
      conversations: {
        [id]: f.conversation,
        [taskConvId]: {
          ...f.conversation,
          id: f.taskWorking.conversationId,
          kind: "topic",
          title: f.taskWorking.title,
        },
      },
      tasks: { [baseTask.id]: baseTask },
      runs: {
        [runId]: f.run,
        [taskRunId]: {
          ...f.run,
          id: taskRunId as typeof f.run.id,
          conversationId: f.taskWorking.conversationId,
          trigger: "task",
          status: "running",
        },
      },
    });
    const NOW = f.quarantine.createdAt + 1_000;

    // 1. Routed approval
    expect(
      conversationActivity(
        {
          ...baseState,
          approvals: {
            [f.approval.id]: {
              ...f.approval,
              conversationId: f.taskWorking.conversationId,
              status: "pending",
            },
          },
        },
        finished + 1,
        {},
        NOW,
      )[id]?.asking,
    ).toBe(true);

    // 2. OQ-01 cross-user approval does NOT mark target chat asking
    expect(
      conversationActivity(
        {
          ...baseState,
          approvals: {
            [f.approval.id]: {
              ...f.approval,
              userId: f.ids.member,
              deciderId: f.ids.owner,
              conversationId: f.taskWorking.conversationId,
              status: "pending",
            },
          },
        },
        finished + 1,
        {},
        NOW,
      )[id]?.asking,
    ).toBe(false);

    // 3. Routed browser help
    expect(
      conversationActivity(
        {
          ...baseState,
          browserHelps: {
            [f.browserHelp.id]: {
              ...f.browserHelp,
              conversationId: f.taskWorking.conversationId,
              status: "waiting",
              expiresAt: NOW + 60_000,
            },
          },
        },
        finished + 1,
        {},
        NOW,
      )[id]?.asking,
    ).toBe(true);

    // 4. Routed desktop help
    expect(
      conversationActivity(
        {
          ...baseState,
          desktopHelps: {
            [f.desktopHelp.id]: {
              ...f.desktopHelp,
              conversationId: f.taskWorking.conversationId,
              status: "waiting",
              expiresAt: NOW + 60_000,
            },
          },
        },
        finished + 1,
        {},
        NOW,
      )[id]?.asking,
    ).toBe(true);

    // 5. Routed quarantine
    expect(
      conversationActivity(
        {
          ...baseState,
          quarantines: {
            [f.quarantine.id]: {
              ...f.quarantine,
              runId: taskRunId as typeof f.run.id,
              status: "pending",
              expiresAt: NOW + 60_000,
            },
          },
        },
        finished + 1,
        {},
        NOW,
      )[id]?.asking,
    ).toBe(true);
  });
});
