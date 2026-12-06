/**
 * U-41: Project Mode's controls, driven the way the owner does. Each test pins one promise of
 * the card's done-when: every control sends its method once, Stop asks for one confirmation, a
 * secret ask is U-33's masked card and never a plain text field, an approval answers with
 * `approval.respond` and never `card.answer`, and Export sits beside the untrusted-folder note.
 * The last test mounts the controls in the real `App` on the fake hub (P-04), so the wire sees
 * the calls.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { type Card, type Project, RunId } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import {
  approvalCard,
  awaitingProject,
  boardCards,
  decisionCard,
  decisionQuestion,
  htmlCard,
  needsYouCards,
  project,
  secretCard,
} from "../../testing/project-board.ts";
import { App } from "../App.tsx";
import type { AuthApi } from "../settings/auth-api";
import { type ProjectActions, ProjectControls } from "./ProjectControls.tsx";
import { limitsWithTokenCap, parseTokenCap } from "./project-controls.ts";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

const SHA = "0123456789abcdef0123456789abcdef01234567";
const paused: Project = {
  ...project,
  status: "paused",
  limits: { ...project.limits, tokenCap: 250_000 },
};

interface Call {
  method: string;
  params: unknown;
}

/** Records each client call under its wire method and answers as the Hub would. */
function recorder() {
  const calls: Call[] = [];
  const rec =
    (method: string, result: unknown = {}) =>
    (params: unknown) => {
      calls.push({ method, params });
      return Promise.resolve(result);
    };
  const actions = {
    projectApprovePlan: rec("project.approvePlan"),
    projectPause: rec("project.pause"),
    projectResume: rec("project.resume"),
    projectStop: rec("project.stop"),
    projectExport: rec("project.export", {
      path: `export/main-${SHA}.bundle`,
      sha: SHA,
    }),
    projectAddCard: rec("project.addCard"),
    projectSetLimits: rec("project.setLimits"),
    cardSetTier: rec("card.setTier"),
    cardAnswer: rec("card.answer"),
    approvalRespond: rec("approval.respond", { status: "approved" }),
    secretSubmit: rec("secret.submit", { status: "submitted" }),
    secretCancel: (requestId: unknown) =>
      rec("secret.cancel", { status: "cancelled" })({ requestId }),
  } as unknown as ProjectActions;
  return { calls, actions };
}

function setup(p: Project = project, cards: readonly Card[] = boardCards) {
  const { calls, actions } = recorder();
  const view = rtl.render(
    <ProjectControls
      project={p}
      cards={cards}
      approvals={{ [f.approval.id]: f.approval }}
      secretRequests={{ [f.secretRequest.id]: f.secretRequest }}
      actions={actions}
    />,
  );
  const q = rtl.within(view.container);
  const press = (name: string | RegExp) =>
    rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name }));
    });
  const methods = () => calls.map((c) => c.method);
  return { q, calls, methods, press };
}

const projectId = project.id;

describe("the plan and the run", () => {
  test("Approve plan sends project.approvePlan once, and only while the plan waits for approval", async () => {
    const running = setup();
    expect(
      running.q.queryByRole("button", { name: "Approve plan" }),
    ).toBeNull();
    rtl.cleanup();

    const { calls, press } = setup(awaitingProject);
    await press("Approve plan");
    expect(calls).toEqual([
      {
        method: "project.approvePlan",
        params: { projectId: awaitingProject.id },
      },
    ]);
  });

  test("Pause sends project.pause once, even when tapped twice", async () => {
    const { calls, q } = setup();
    const pause = q.getByRole("button", { name: "Pause" });
    await rtl.act(async () => {
      rtl.fireEvent.click(pause);
      rtl.fireEvent.click(pause);
    });
    expect(calls).toEqual([{ method: "project.pause", params: { projectId } }]);
  });

  test("Resume sends project.resume once for a paused project, which offers no Pause", async () => {
    const { calls, q, press } = setup(paused);
    expect(q.queryByRole("button", { name: "Pause" })).toBeNull();
    await press("Resume");
    expect(calls).toEqual([
      { method: "project.resume", params: { projectId } },
    ]);
  });

  test("Stop asks for one confirmation, then sends project.stop once", async () => {
    const { calls, q, press } = setup();
    await press("Stop");
    expect(calls).toEqual([]);
    expect(
      q.getByRole("alertdialog", { name: "Stop the project?" }),
    ).toBeTruthy();
    await press("Yes, stop everything");
    expect(calls).toEqual([{ method: "project.stop", params: { projectId } }]);
    expect(q.queryByRole("alertdialog")).toBeNull();
  });

  test("cancelling the stop confirmation sends nothing", async () => {
    const { calls, q, press } = setup();
    await press("Stop");
    await press("Cancel");
    expect(calls).toEqual([]);
    expect(q.queryByRole("alertdialog")).toBeNull();
  });

  test("confirming Stop while another control is in flight keeps the dialog open and says so, instead of closing on a no-op", async () => {
    const { q, methods } = setup();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Stop" }));
    });
    const pause = q.getByRole("button", { name: "Pause" });
    const yes = q.getByRole("button", { name: "Yes, stop everything" });
    // Both clicks land before React re-renders, so the Yes button is still enabled when Pause
    // has already taken the single flight slot; the stop must not vanish silently.
    await rtl.act(async () => {
      rtl.fireEvent.click(pause);
      rtl.fireEvent.click(yes);
    });
    expect(methods()).toEqual(["project.pause"]);
    expect(q.queryByRole("alertdialog")).toBeTruthy();
    expect(q.getByRole("alert").textContent).toContain("Still sending");
  });

  test("a Stop that fails shows the failure, not the busy warning, and keeps the dialog open to retry", async () => {
    const { actions } = recorder();
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[]}
        approvals={{}}
        secretRequests={{}}
        actions={{
          ...actions,
          projectStop: () => Promise.reject(new Error("x")),
        }}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Stop" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Yes, stop everything" }),
      );
    });
    expect(q.getByRole("alert").textContent).toBe(
      "That didn't go through. Try again.",
    );
    expect(q.queryByRole("alertdialog")).toBeTruthy();
  });

  test("Cancel drops a failed Stop's message, so closing the dialog leaves no error behind", async () => {
    const { actions } = recorder();
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[]}
        approvals={{}}
        secretRequests={{}}
        actions={{
          ...actions,
          projectStop: () => Promise.reject(new Error("x")),
        }}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Stop" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Yes, stop everything" }),
      );
    });
    expect(q.getByRole("alert")).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    expect(q.queryByRole("alertdialog")).toBeNull();
    expect(q.queryByRole("alert")).toBeNull();
  });

  test("Cancel keeps another control's error, so it doesn't wipe the cap's rule", async () => {
    const { q } = setup();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Stop" }));
    });
    rtl.fireEvent.change(q.getByLabelText("Token cap (empty: none)"), {
      target: { value: "12abc" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save cap" }));
    });
    expect(q.getByRole("alert").textContent).toContain("whole number");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    expect(q.queryByRole("alertdialog")).toBeNull();
    expect(q.getByRole("alert").textContent).toContain("whole number");
  });

  test("a stopped project offers no steering, but its code can still be exported", () => {
    const { q } = setup({ ...project, status: "stopped" });
    for (const name of ["Pause", "Resume", "Stop", "Save cap", "Add card"]) {
      expect(q.queryByRole("button", { name })).toBeNull();
    }
    expect(q.getByRole("button", { name: "Export code" })).toBeTruthy();
  });

  test("a planning project shows no empty Controls box, and Export is disabled until there is code", () => {
    const { q } = setup({ ...project, status: "planning" });
    expect(q.queryByRole("heading", { name: "Controls" })).toBeNull();
    for (const name of ["Approve plan", "Pause", "Resume", "Stop"]) {
      expect(q.queryByRole("button", { name })).toBeNull();
    }
    expect(
      (q.getByRole("button", { name: "Export code" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  test("Export stays disabled while the plan waits for approval, since main holds only H-72's empty first commit", () => {
    const { q } = setup(awaitingProject);
    expect(
      (q.getByRole("button", { name: "Export code" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  test("a refused control shows a fixed sentence, never the Hub's error text", async () => {
    const { actions } = recorder();
    const leaky = "Conflict: sk-or-v1-should-not-show";
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[]}
        approvals={{}}
        secretRequests={{}}
        actions={{
          ...actions,
          projectPause: () => Promise.reject(new Error(leaky)),
        }}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Pause" }));
    });
    expect(q.getByRole("alert").textContent).toBe(
      "That didn't go through. Try again.",
    );
    expect(view.container.innerHTML).not.toContain("sk-or-v1");
  });

  test("a control that rejects with null (or any non-ClientError) still shows the fixed sentence, and does not crash inside its own catch", async () => {
    for (const thrown of [null, undefined, { boom: true }] as unknown[]) {
      const { actions } = recorder();
      const view = rtl.render(
        <ProjectControls
          project={project}
          cards={[]}
          approvals={{}}
          secretRequests={{}}
          actions={{
            ...actions,
            projectPause: () => Promise.reject(thrown),
          }}
        />,
      );
      const q = rtl.within(view.container);
      await rtl.act(async () => {
        rtl.fireEvent.click(q.getByRole("button", { name: "Pause" }));
      });
      expect(q.getByRole("alert").textContent).toBe(
        "That didn't go through. Try again.",
      );
      rtl.cleanup();
    }
  });
});

describe("export", () => {
  test("sits beside the untrusted-folder note, sends project.export once and shows the bundle's path", async () => {
    const { calls, q, press } = setup();
    const exportBox = q
      .getByRole("button", { name: "Export code" })
      .closest("details.rounded-card") as HTMLElement;
    expect(exportBox.textContent).toContain(
      "Card folders are untrusted — don't copy or open one.",
    );
    await press("Export code");
    expect(calls).toEqual([
      { method: "project.export", params: { projectId } },
    ]);
    expect(q.getByRole("status").textContent).toContain(
      `~/bokybot-projects/${projectId}/export/main-${SHA}.bundle`,
    );
  });

  test("a failed re-export drops the earlier notice, so the success line and the failure never show together", async () => {
    const { actions } = recorder();
    let attempt = 0;
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[]}
        approvals={{}}
        secretRequests={{}}
        actions={{
          ...actions,
          projectExport: () => {
            attempt += 1;
            return attempt === 1
              ? Promise.resolve({ path: "export/main.bundle", sha: SHA })
              : Promise.reject(new Error("boom"));
          },
        }}
      />,
    );
    const q = rtl.within(view.container);
    const press = () =>
      rtl.act(async () => {
        rtl.fireEvent.click(q.getByRole("button", { name: "Export code" }));
      });

    await press();
    expect(q.getByRole("status")).toBeTruthy();
    await press();
    expect(q.queryByRole("status")).toBeNull();
    expect(q.getByRole("alert").textContent).toBe(
      "That didn't go through. Try again.",
    );
  });
});

describe("the token cap (H-76)", () => {
  test("is off by default; Save cap sends project.setLimits once with the typed cap and the other limits kept", async () => {
    const { calls, q, press } = setup();
    expect(q.getByText(/^No token cap/)).toBeTruthy();
    rtl.fireEvent.change(q.getByLabelText("Token cap (empty: none)"), {
      target: { value: "5000" },
    });
    await press("Save cap");
    expect(calls).toEqual([
      {
        method: "project.setLimits",
        params: { projectId, limits: { ...project.limits, tokenCap: 5000 } },
      },
    ]);
  });

  test("Clear cap sends project.setLimits once with no tokenCap, which removes it", async () => {
    const { calls, press } = setup(paused);
    await press("Clear cap");
    expect(calls).toEqual([
      {
        method: "project.setLimits",
        params: { projectId, limits: project.limits },
      },
    ]);
    expect(Object.hasOwn(calls[0]?.params as object, "tokenCap")).toBe(false);
  });

  test("a cap that is not a plain whole number is refused with the rule and sends nothing", async () => {
    const { calls, q, press } = setup();
    rtl.fireEvent.change(q.getByLabelText("Token cap (empty: none)"), {
      target: { value: "12abc" },
    });
    await press("Save cap");
    expect(calls).toEqual([]);
    expect(q.getByRole("alert").textContent).toContain("whole number");
  });

  test("a later cap on the project refreshes the field, so Save can't resend the old value", () => {
    const { actions } = recorder();
    const view = rtl.render(
      <ProjectControls
        project={paused}
        cards={[]}
        approvals={{}}
        secretRequests={{}}
        actions={actions}
      />,
    );
    const field = () =>
      rtl
        .within(view.container)
        .getByLabelText("Token cap (empty: none)") as HTMLInputElement;
    expect(field().value).toBe("250000");

    view.rerender(
      <ProjectControls
        project={{ ...paused, limits: { ...paused.limits, tokenCap: 9000 } }}
        cards={[]}
        approvals={{}}
        secretRequests={{}}
        actions={actions}
      />,
    );
    expect(field().value).toBe("9000");
  });

  test("an unrelated re-render with the cap unchanged keeps half-typed input", () => {
    const { actions } = recorder();
    const view = rtl.render(
      <ProjectControls
        project={paused}
        cards={[]}
        approvals={{}}
        secretRequests={{}}
        actions={actions}
      />,
    );
    const field = () =>
      rtl
        .within(view.container)
        .getByLabelText("Token cap (empty: none)") as HTMLInputElement;
    rtl.fireEvent.change(field(), { target: { value: "12" } });
    expect(field().value).toBe("12");
    view.rerender(
      <ProjectControls
        project={paused}
        cards={[]}
        approvals={{}}
        secretRequests={{}}
        actions={actions}
      />,
    );
    expect(field().value).toBe("12");
  });

  test("the parser takes only a whole number within P-11's bounds, and empty means no cap", () => {
    for (const bad of [
      "0",
      "1e9",
      "1.5",
      "0x10",
      "-1",
      "1 2",
      "NaN",
      "9".repeat(14),
    ]) {
      expect(parseTokenCap(bad).ok).toBe(false);
    }
    expect(parseTokenCap(" ")).toEqual({ ok: true });
    expect(parseTokenCap("5000")).toEqual({ ok: true, tokenCap: 5000 });
    expect(parseTokenCap("1000000000000")).toEqual({
      ok: true,
      tokenCap: 1_000_000_000_000,
    });
    expect(limitsWithTokenCap(paused.limits, undefined)).toEqual(
      project.limits,
    );
  });
});

describe('a "needs you" card (H-77)', () => {
  test("a decision sends card.answer once with the trimmed answer", async () => {
    const { calls, q } = setup(project, [decisionCard]);
    const field = q.getByLabelText(decisionQuestion);
    rtl.fireEvent.change(field, { target: { value: "  SQLite  " } });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Answer" }));
    });
    expect(calls).toEqual([
      {
        method: "card.answer",
        params: { cardId: decisionCard.id, answer: "SQLite" },
      },
    ]);
    expect((field as HTMLInputElement).value).toBe("");
  });

  test("an empty decision is refused and sends nothing", async () => {
    const { calls, q } = setup(project, [decisionCard]);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Answer" }));
    });
    expect(calls).toEqual([]);
    expect(q.getByRole("alert").textContent).toContain("short answer");
  });

  test("a for_review decision renders Accept deliverable, Inspect deliverable, and Request changes", async () => {
    const { calls, actions } = recorder();
    const opened: string[] = [];
    const acceptCalls: string[] = [];
    const reviewCard: Card = {
      ...decisionCard,
      column: "for_review",
      needsYou: {
        kind: "decision",
        question: "No distinct reviewer is available. Inspect and accept?",
      },
    };
    const withAccept: ProjectActions = {
      ...actions,
      cardAccept: async (cardId: string) => {
        acceptCalls.push(cardId);
        return { card: { ...reviewCard, column: "complete" } };
      },
    };
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[reviewCard]}
        approvals={{}}
        secretRequests={{}}
        actions={withAccept}
        onOpenCard={(id) => opened.push(id)}
      />,
    );
    const q = rtl.within(view.container);
    expect(q.queryByRole("button", { name: "Answer" })).toBeNull();

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Inspect deliverable" }),
      );
    });
    expect(opened).toEqual([reviewCard.id]);

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Accept deliverable" }),
      );
    });
    expect(acceptCalls).toEqual([reviewCard.id]);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Request changes" }));
    });
    expect(q.getByRole("alert").textContent).toContain(
      "Describe what to change",
    );

    const feedback = q.getByLabelText("Request changes") as HTMLInputElement;
    rtl.fireEvent.change(feedback, {
      target: { value: "Add   Enter key support   and clear button" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Request changes" }));
    });
    expect(calls).toEqual([
      {
        method: "card.answer",
        params: {
          cardId: reviewCard.id,
          answer: "Add Enter key support and clear button",
        },
      },
    ]);
    expect(feedback.value).toBe("");
  });

  test("a secret ask opens U-33's masked card and never renders a plain text input", () => {
    const { q } = setup(project, [secretCard]);
    const card = q.getByRole("region", { name: "Secret requested" });
    const field = rtl.within(card).getByLabelText(f.secretRequest.label);
    expect((field as HTMLInputElement).type).toBe("password");
    expect(card.querySelector('input[type="text"]')).toBeNull();
    // Nor does the needs-you list offer a decision field for it.
    expect(q.queryByRole("button", { name: "Answer" })).toBeNull();
  });

  test("a secret goes out in secret.submit once and in nothing else", async () => {
    const { calls, q } = setup(project, [secretCard]);
    const card = q.getByRole("region", { name: "Secret requested" });
    const field = rtl.within(card).getByLabelText(f.secretRequest.label);
    rtl.fireEvent.input(field, { target: { value: "sk-or-v1-canary" } });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(card).getByRole("button", { name: "Submit" }),
      );
    });
    expect(calls).toEqual([
      {
        method: "secret.submit",
        params: { requestId: f.secretRequest.id, secret: "sk-or-v1-canary" },
      },
    ]);
  });

  test("a secret request that hasn't arrived yet shows no field at all", () => {
    const { calls, actions } = recorder();
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[secretCard]}
        approvals={{}}
        secretRequests={{}}
        actions={actions}
      />,
    );
    const ask = rtl
      .within(view.container)
      .getByText("Waiting for the request to reach this device.")
      .closest("li") as HTMLElement;
    expect(ask.querySelector("input, textarea")).toBeNull();
    expect(calls).toEqual([]);
  });

  test("an approval shows U-14's card and sends approval.respond once with its own argsHash, never card.answer", async () => {
    const { calls, methods, q } = setup(project, [approvalCard]);
    const card = q.getByRole("region", { name: "Approval needed" });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(card).getByRole("button", { name: "Approve" }),
      );
    });
    expect(methods()).toEqual(["approval.respond"]);
    expect(calls[0]?.params).toEqual({
      approvalId: f.approval.id,
      decision: "approve",
      argsHash: f.approval.argsHash,
      scope: "once",
    });
  });

  test("a destructive approval on the board asks the person to confirm it's them before it goes out", async () => {
    // SEC-30 (T3.09): the board is a second way to answer an approval, so it asks the same
    // question the chat asks before a destructive call goes out.
    const { calls, actions } = recorder();
    const destructive = { ...f.approval, risk: "destructive" as const };
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[approvalCard]}
        approvals={{ [destructive.id]: destructive }}
        secretRequests={{}}
        actions={actions}
        auth={{
          api: {
            passkeysAvailable: true,
            reauthWithPasskey: () => Promise.resolve({ ok: true }),
          } as unknown as AuthApi,
          totp: false,
        }}
      />,
    );
    const q = rtl.within(view.container);
    const card = q.getByRole("region", { name: "Approval needed" });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(card).getByRole("button", { name: "Approve" }),
      );
    });
    // Nothing went out: the question is open.
    expect(calls).toEqual([]);
    expect(q.getByText("Confirm it's you")).toBeTruthy();

    // The person confirms it's them: the decision goes out, once.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Use a passkey instead" }),
      );
    });
    expect(calls.map((c) => c.method)).toEqual(["approval.respond"]);
  });

  test("a card that goes away while the person is confirming sends nothing and leaves the board usable", async () => {
    // SEC-30 (T3.09): the board runs one action at a time. A question left open by a card
    // that unmounted (the approval expired, the run moved on) used to keep that lock for
    // good, so every other control on the board silently did nothing.
    const { calls, actions } = recorder();
    const destructive = { ...f.approval, risk: "destructive" as const };
    const auth = {
      api: { passkeysAvailable: true } as unknown as AuthApi,
      totp: false,
    };
    const board = (cards: Card[]) => (
      <ProjectControls
        project={project}
        cards={cards}
        approvals={{ [destructive.id]: destructive }}
        secretRequests={{}}
        actions={actions}
        auth={auth}
      />
    );
    const view = rtl.render(board([approvalCard]));
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Approve" }));
    });
    expect(q.getByText("Confirm it's you")).toBeTruthy();

    await rtl.act(async () => {
      view.rerender(board([]));
    });
    expect(q.queryByText("Confirm it's you")).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Pause" }));
    });
    expect(calls).toEqual([{ method: "project.pause", params: { projectId } }]);
  });

  test("an approval that rejects with null shows the fixed sentence instead of crashing inside its catch", async () => {
    const { actions } = recorder();
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[approvalCard]}
        approvals={{ [f.approval.id]: f.approval }}
        secretRequests={{}}
        actions={{ ...actions, approvalRespond: () => Promise.reject(null) }}
      />,
    );
    const q = rtl.within(view.container);
    const card = q.getByRole("region", { name: "Approval needed" });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(card).getByRole("button", { name: "Approve" }),
      );
    });
    expect(rtl.within(card).getByRole("alert").textContent).toBe(
      "Your decision wasn't sent. Try again.",
    );
  });

  test("a secret submit that rejects with undefined shows the fixed sentence instead of crashing inside its catch", async () => {
    const { actions } = recorder();
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[secretCard]}
        approvals={{}}
        secretRequests={{ [f.secretRequest.id]: f.secretRequest }}
        actions={{ ...actions, secretSubmit: () => Promise.reject(undefined) }}
      />,
    );
    const q = rtl.within(view.container);
    const card = q.getByRole("region", { name: "Secret requested" });
    const field = rtl.within(card).getByLabelText(f.secretRequest.label);
    rtl.fireEvent.input(field, { target: { value: "sk-or-v1-canary" } });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(card).getByRole("button", { name: "Submit" }),
      );
    });
    expect(rtl.within(card).getByRole("alert").textContent).toBe(
      "That didn't go through. Type the value again to retry.",
    );
  });

  test("a secret request that isn't this card's run is not shown, so a renamed card can't route a key to another run", () => {
    const { calls, actions } = recorder();
    const otherRun = {
      ...f.secretRequest,
      runId: RunId.parse("run_other0001"),
    };
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[secretCard]}
        approvals={{}}
        secretRequests={{ [otherRun.id]: otherRun }}
        actions={actions}
      />,
    );
    const q = rtl.within(view.container);
    expect(q.queryByRole("region", { name: "Secret requested" })).toBeNull();
    expect(
      q.getByText("Waiting for the request to reach this device."),
    ).toBeTruthy();
    expect(calls).toEqual([]);
  });

  test("an approval that isn't this card's run is not shown, so a renamed card can't borrow another run's call", () => {
    const { calls, actions } = recorder();
    const otherRun = { ...f.approval, runId: RunId.parse("run_other0001") };
    const view = rtl.render(
      <ProjectControls
        project={project}
        cards={[approvalCard]}
        approvals={{ [otherRun.id]: otherRun }}
        secretRequests={{}}
        actions={actions}
      />,
    );
    const q = rtl.within(view.container);
    expect(q.queryByRole("region", { name: "Approval needed" })).toBeNull();
    expect(
      q.getByText("Waiting for the request to reach this device."),
    ).toBeTruthy();
    expect(calls).toEqual([]);
  });

  test("a stopped or complete project's stale needs-you card is hidden, since the Hub would refuse its answer", () => {
    for (const status of ["stopped", "complete"] as const) {
      const { q } = setup({ ...project, status }, needsYouCards);
      expect(q.queryByRole("heading", { name: "Needs you" })).toBeNull();
      expect(q.queryByRole("button", { name: "Answer" })).toBeNull();
      expect(q.queryByRole("region", { name: "Secret requested" })).toBeNull();
      expect(q.queryByRole("region", { name: "Approval needed" })).toBeNull();
      rtl.cleanup();
    }
  });
});

describe("steering the cards", () => {
  // The per-card tier select moved to the board card itself (U-40, from U-41's review), so
  // the controls no longer repeat the board; `projects-panel.test.tsx` covers the select.
  test("adding a card sends project.addCard once, with line breaks flattened", async () => {
    const { calls, q, press } = setup();
    rtl.fireEvent.change(q.getByLabelText("Title"), {
      target: { value: " New card " },
    });
    rtl.fireEvent.change(q.getByLabelText("Description"), {
      target: { value: "Two\nlines" },
    });
    rtl.fireEvent.change(q.getByLabelText("Done when"), {
      target: { value: "It works." },
    });
    await press("Add card");
    expect(calls).toEqual([
      {
        method: "project.addCard",
        params: {
          projectId,
          title: "New card",
          description: "Two lines",
          doneWhen: "It works.",
          deps: [],
          tier: "low",
          tags: [],
        },
      },
    ]);
  });

  test("a card without a title is refused and sends nothing", async () => {
    const { calls, q, press } = setup();
    rtl.fireEvent.change(q.getByLabelText("Done when"), {
      target: { value: "It works." },
    });
    await press("Add card");
    expect(calls).toEqual([]);
    expect(q.getByRole("alert").textContent).toContain("title and a done-when");
  });
});

describe("model-written text (INV-21)", () => {
  test("a hostile card title and question render as text, never as markup", () => {
    const hostile: Card = {
      ...decisionCard,
      title: htmlCard.title,
      needsYou: { kind: "decision", question: "<script>alert(1)</script>" },
    };
    const { q } = setup(project, [hostile]);
    const region = q.getByRole("region", { name: "Project controls" });
    expect(region.querySelector("img, script")).toBeNull();
    expect(region.textContent).toContain(htmlCard.title);
    expect(region.textContent).toContain("<script>alert(1)</script>");
  });
});

describe("in the app, against the fake hub", () => {
  test("the Projects tab mounts the controls: Approve plan and an approval card reach the wire once each", async () => {
    const waiting: Project = { ...f.project, status: "awaiting_approval" };
    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      bots: [f.boss],
      now: () => f.project.updatedAt + 1_000,
      initialEvents: [
        { type: "project.updated", data: { project: waiting } },
        { type: "card.updated", data: { card: approvalCard } },
        { type: "approval.requested", data: { approval: f.approval } },
      ],
    });
    hubs.push(hub);
    // The fake hub doesn't answer project.* (H-60 is the Hub's), so keep its wait short.
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 300,
    });
    clients.push(client);

    const view = rtl.render(<App client={client} initialTab="projects" />);
    const q = rtl.within(view.container);
    const approve = await rtl.waitFor(() =>
      q.getByRole("button", { name: "Approve plan" }),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(approve);
    });
    await hub.waitForCall("project.approvePlan");

    // Wait for the board's call to settle (unanswered: it times out) before the next one.
    await rtl.waitFor(() => {
      if (
        q.getByRole("button", { name: "Approve plan" }).hasAttribute("disabled")
      )
        throw new Error("still busy");
    });
    const card = q.getByRole("region", { name: "Approval needed" });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(card).getByRole("button", { name: "Approve" }),
      );
    });
    await hub.waitForCall("approval.respond");

    const sent = hub.received
      .filter((c) => c.role === "client")
      .map((c) => c.method);
    expect(sent.filter((m) => m === "project.approvePlan")).toHaveLength(1);
    expect(sent.filter((m) => m === "approval.respond")).toHaveLength(1);
    expect(sent).not.toContain("card.answer");
  });
});

// Keep the fixtures honest: the needs-you set covers every kind P-11 has.
test("the needs-you fixtures cover a decision, a secret and an approval", () => {
  expect(needsYouCards.map((c) => c.needsYou?.kind)).toEqual([
    "decision",
    "secret",
    "approval",
  ]);
});

describe("planner question recommendations and held additions", () => {
  test("planner question displays recommended answer and submits it on Use recommended", async () => {
    const qCard: Card = {
      ...decisionCard,
      held: true,
      needsYou: {
        kind: "question",
        question: "Browser app or CLI tool?",
        recommended:
          "Build a zero-dependency browser\n  web app with index.html and timer.js.",
        batchId: "nyb_rec1" as NonNullable<
          Extract<Card["needsYou"], { kind: "question" }>["batchId"]
        >,
      },
    };
    const { q, calls, press } = setup(awaitingProject, [qCard]);
    const controls = q.getByRole("region", { name: "Project controls" });
    expect(controls.textContent).toContain("Recommended:");
    expect(controls.textContent).toContain("zero-dependency browser");
    await press("Use recommended");
    expect(calls).toEqual([
      {
        method: "card.answer",
        params: {
          cardId: qCard.id,
          answer:
            "Build a zero-dependency browser web app with index.html and timer.js.",
        },
      },
    ]);
  });

  test("hostile recommendation renders as text and running project with held card offers Approve plan", () => {
    const qCard: Card = {
      ...decisionCard,
      held: true,
      needsYou: {
        kind: "question",
        question: "Stack?",
        recommended: '<img src=x onerror="alert(1)"> Plain HTML',
        batchId: "nyb_rec2" as NonNullable<
          Extract<Card["needsYou"], { kind: "question" }>["batchId"]
        >,
      },
    };
    const { q } = setup(project, [qCard]);
    const controls = q.getByRole("region", { name: "Project controls" });
    expect(controls.querySelector("img")).toBeNull();
    expect(controls.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(q.getByRole("button", { name: "Approve plan" })).toBeDefined();
  });
});
