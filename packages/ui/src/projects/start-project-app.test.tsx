/**
 * U-36: the Start project card, end to end through the real `App`. The card's own tests
 * pin the view; this proves the glue the card needs — a proposal the Hub sent becomes an
 * offer in the open conversation, Start sends `project.create` once (with the device only
 * when one was picked), Cancel sends nothing at all, and the goal stays text.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { ProjectProposal } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  // OB-81: a fresh entry per test, not the previous test's pushed Projects screen.
  window.history.replaceState(null, "", "/");
});

/** What the container sent to `project.create`, in order. */
interface CreateCall {
  goal: string;
  workspace?: { deviceId: string };
}

/** The store the real client holds after the Hub's `project.proposed` event. */
function state(proposal: ProjectProposal = f.proposal): HubState {
  return {
    ...initialState,
    conversations: { [f.conversation.id]: f.conversation },
    messages: {
      [f.conversation.id]: { all: [f.userMessage], final: [f.userMessage] },
    },
    devices: { [f.pc.id]: f.pc, [f.vm.id]: f.vm },
    projectProposals: { [proposal.id]: proposal },
  };
}

/** The real store and selectors; only the socket, the clock and `project.create` are stubbed. */
function clientWith(
  calls: CreateCall[],
  proposal: ProjectProposal = f.proposal,
): HubClient {
  const store = createStore(state(proposal));
  return {
    store,
    connection: {
      state: "live",
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      user: f.owner,
      headSeq: 1,
    },
    subscribeConnection: () => () => {},
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),
    projectCreate: async (input: CreateCall) => {
      calls.push(input);
      const project = {
        ...f.project,
        status: "planning" as const,
        goal: input.goal,
      };
      // The Hub announces the new project, so the store knows it too.
      store.applyEvents([
        {
          seq: 1,
          ts: f.project.updatedAt,
          type: "project.updated" as const,
          data: { project },
        },
      ]);
      return { project };
    },
    // The Projects screen reads the owner's dev team; the hand-rolled client has none.
    // H-90: the project screen also lists lessons; none in this fixture.
    devTeamGet: async () => ({ team: null }),
    providerList: async () => ({ providers: [] }),
    lessonList: async () => ({ lessons: [] }),
  } as unknown as HubClient;
}

function app(calls: CreateCall[], proposal: ProjectProposal = f.proposal) {
  return rtl.render(
    <App
      client={clientWith(calls, proposal)}
      initialTab="chats"
      initialConversationId={f.conversation.id}
      initialBots={[]}
    />,
  );
}

describe("U-36: the Start project card in the chat", () => {
  test("a proposal the Hub sent shows the card, with the goal as understood", () => {
    const view = app([]);
    expect(view.getByRole("region", { name: "Start a project" })).toBeTruthy();
    expect(view.container.textContent).toContain(f.proposal.goal);
    // Nothing was created: only a proposal arrived.
    expect(view.container.textContent).toContain(
      "Nothing runs until you tap Start.",
    );
  });

  test("Start sends project.create once, with the goal and no device", async () => {
    const calls: CreateCall[] = [];
    const view = app(calls);
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Start" }));
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.goal).toBe(f.proposal.goal);
    // No device was picked, so the call names none: the Hub's own host runs it (H-72).
    expect(calls[0]?.workspace).toBeUndefined();
  });

  test("a picked device is sent with the call", async () => {
    const calls: CreateCall[] = [];
    const view = app(calls);
    await rtl.act(async () => {
      rtl.fireEvent.change(view.getByLabelText("Run it on"), {
        target: { value: f.pc.id },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Start" }));
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.workspace).toEqual({ deviceId: f.pc.id });
  });

  test("Cancel sends nothing, and the card says so", async () => {
    const calls: CreateCall[] = [];
    const view = app(calls);
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    });
    expect(calls).toHaveLength(0);
    expect(view.container.textContent).toContain(
      "Cancelled. Nothing was created.",
    );
    expect(view.queryByRole("button", { name: "Start" })).toBeNull();
  });

  test("a started project offers a way to its screen", async () => {
    const calls: CreateCall[] = [];
    const view = app(calls);
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Start" }));
    });
    expect(view.container.textContent).toContain("Project started.");
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Open project" }));
    });
    // The Projects screen is open, and it shows the project that was just started.
    expect(
      view
        .getByRole("button", { name: /Projects/ })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(view.container.textContent).toContain(f.proposal.goal);
  });

  test("the goal stays text: markup in it is not parsed", () => {
    const hostile: ProjectProposal = {
      ...f.proposal,
      goal: '<img src=x onerror="alert(1)"> make it',
    };
    const view = app([], hostile);
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.textContent).toContain("<img src=x");
  });
});
