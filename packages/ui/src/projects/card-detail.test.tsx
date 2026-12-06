/**
 * U-40: what the card detail shows when a card is tapped — its run (the U-04 trace), the
 * diff, the review notes and the done-when result. Rendered with `react-dom/server`, like
 * the other view tests: the sheet is a plain function of its props, and what it must not do
 * (render model output as markup) is exactly what these tests pin down. The DOM test at the
 * end taps a card in each column through the real `App` against the fake hub (P-04, P-11).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { type CardColumn, CardId } from "@bokybot/protocol";
import {
  FakeHub,
  fixtures as f,
  type NewEvent,
} from "@bokybot/protocol/testing";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../App.tsx";
import type { TraceView } from "../chat/TracePanel.tsx";
import {
  CardDetail,
  type CardDetailView,
  diffLines,
  doneWhenResultText,
} from "./CardDetail.tsx";
import { COLUMN_LABEL } from "./projects.ts";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await rtl.act(() => new Promise((r) => setTimeout(r, 0)));
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

const card = (over: Partial<CardDetailView> = {}): CardDetailView => ({
  ...f.card,
  title: "Build the login form",
  description: "A form with an email and a password field.",
  column: "in_progress",
  tier: "medium",
  doneWhen: "A test proves a wrong password is refused.",
  ...over,
});

const trace: TraceView = {
  runId: f.run.id,
  run: { ...f.run, status: "succeeded" },
  steps: f.traceSteps,
};

function render(c: CardDetailView, t?: TraceView): string {
  return renderToStaticMarkup(
    <CardDetail
      card={c}
      trace={t}
      devices={[f.pc, f.vm, f.phone]}
      onClose={() => {}}
    />,
  );
}

describe("a card in each column", () => {
  test("opens with its column and tier named", () => {
    for (const column of [
      "blocked",
      "ready",
      "in_progress",
      "for_review",
      "complete",
    ] as const) {
      const html = render(card({ column }));
      expect(html).toContain(COLUMN_LABEL[column]);
    }
    // The raw tier, as the board's chip shows it, so the two cannot drift.
    expect(render(card())).toContain("medium tier");
  });
});

describe("the done-when result", () => {
  test("shows the acceptance line and, once reviewed, the verdict", () => {
    const html = render(
      card({
        doneWhenResult: { passed: true, detail: "12 tests green." },
      }),
    );
    expect(html).toContain("A test proves a wrong password is refused.");
    expect(html).toContain("Passed.");
    expect(html).toContain("12 tests green.");
  });

  test("a card not yet reviewed says so rather than implying a result", () => {
    const html = render(card());
    expect(html).toContain("Not reviewed yet.");
    expect(html).not.toContain("Passed.");
  });

  test("a failed result is stated plainly", () => {
    expect(doneWhenResultText({ passed: false })).toBe("Not passed.");
    expect(doneWhenResultText({ passed: true })).toBe("Passed.");
    expect(doneWhenResultText(undefined)).toBeUndefined();
  });
});

describe("the run", () => {
  test("shows the thinking thread and the tool calls", () => {
    const html = render(card(), trace);
    expect(html).toContain("Run succeeded");
    expect(html).toContain("Reasoning");
    expect(html).toContain("Two devices are involved");
    expect(html).toContain("Tool call");
    expect(html).toContain("files_list");
  });

  test("a card with no run says so instead of an empty trace", () => {
    const html = render(card());
    expect(html).toContain("This card has not run yet.");
    expect(html).not.toContain('aria-label="Trace steps"');
  });
});

describe("the diff", () => {
  const diff = [
    "--- a/src/form.ts",
    "+++ b/src/form.ts",
    "@@ -1,2 +1,2 @@",
    "-  return false;",
    "+  return verify(password);",
  ].join("\n");

  test("is split into toned lines, with headers and hunks labelled apart", () => {
    expect(diffLines(diff).map((l) => l.kind)).toEqual([
      "meta",
      "meta",
      "hunk",
      "remove",
      "add",
    ]);
  });

  test("renders as plain lines and never as markup", () => {
    const html = render(
      card({
        diff: "+  const x = '<img src=x onerror=alert(1)>';",
      }),
    );
    expect(html).toContain("const x =");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  test("a Windows patch with CRLF line endings leaves no stray carriage return", () => {
    const lines = diffLines(diff.replace(/\n/g, "\r\n"));
    expect(lines.some((l) => l.text.includes("\r"))).toBe(false);
    expect(lines.map((l) => l.kind)).toEqual([
      "meta",
      "meta",
      "hunk",
      "remove",
      "add",
    ]);
  });

  test("a bidi override or zero-width character in a diff line shows as an escape", () => {
    const html = render(card({ diff: "+ok\u202Eevil\n+a\u200Bb" }));
    expect(html).not.toContain("\u202E");
    expect(html).not.toContain("\u200B");
    expect(html).toContain("+ok\\u{202e}evil");
    expect(html).toContain("+a\\u{200b}b");
  });

  test("tabs in a diff line stay tabs, so indentation survives", () => {
    const html = render(card({ diff: "+\tif (ok) {" }));
    expect(html).toContain("+\tif (ok) {");
    expect(html).not.toContain("\\u{0009}");
  });

  test("a card with no diff says so", () => {
    const html = render(card({ diff: undefined }));
    expect(html).toContain("No diff recorded for this card yet.");
  });

  test("an empty diff reads the same as no diff, not a blank line", () => {
    const html = render(card({ diff: "" }));
    expect(html).toContain("No diff recorded for this card yet.");
  });
});

describe("untrusted text on the card", () => {
  test("a title, review note or done-when line with HTML stays text", () => {
    const html = render(
      card({
        title: "</h2><script>alert(1)</script>",
        reviewNotes: "<img src=x onerror=alert(2)>",
        doneWhen: "<b>bold</b>",
      }),
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;");
  });

  test("review notes are shown when the card carries them", () => {
    const html = render(card({ reviewNotes: "The edge case is untested." }));
    expect(html).toContain("Review notes");
    expect(html).toContain("The edge case is untested.");
  });

  test("hidden characters in a title show as escapes, not invisibly", () => {
    const html = render(card({ title: "ok\u202Eexe.txt" }));
    expect(html).not.toContain("\u202E");
    expect(html).toContain("\\u{202e}exe.txt");
  });
});

describe("multi-line text", () => {
  // The contract refuses newlines today (P-11), but a description or note that ever carries
  // one must read as separate lines, not as one line with `\u{000a}` in it.
  const lines = (text: string) =>
    text.split("\n").map((l) => `<span class="block">${l}</span>`);

  test("a three-line description renders as three lines, with no escaped newline", () => {
    const description = "First line.\nSecond line.\nThird line.";
    const html = render(card({ description }));
    for (const line of lines(description)) expect(html).toContain(line);
    expect(html).not.toContain("\\u{000a}");
    expect(html).not.toContain("First line.\n");
  });

  test("three-line review notes render as three lines, with no escaped newline", () => {
    const reviewNotes = "Looks right.\nOne test missing.\nSee the empty path.";
    const html = render(card({ reviewNotes }));
    for (const line of lines(reviewNotes)) expect(html).toContain(line);
    expect(html).not.toContain("\\u{000a}");
  });

  test("each line still shows its hidden characters", () => {
    const html = render(card({ description: "ok\nok\u202eevil\nend" }));
    expect(html).toContain("\\u{202e}");
    expect(html).not.toContain("\u202e");
  });
});

describe("closing the sheet", () => {
  test("Escape restores focus to the card that opened it", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open card
          </button>
          {open ? (
            <CardDetail
              card={card()}
              devices={[f.pc]}
              onClose={() => setOpen(false)}
            />
          ) : null}
        </div>
      );
    }

    const view = rtl.render(<Harness />);
    const opener = rtl
      .within(view.container)
      .getByRole("button", { name: "Open card" });
    opener.focus();
    rtl.fireEvent.click(opener);
    rtl.fireEvent.keyDown(document.body, { key: "Escape" });

    expect(document.activeElement).toBe(opener);
  });
});

/** Polls until `check` holds; bounded tightly so a broken flow fails fast. */
async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}`);
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

describe("tapping a card on the board, against the fake hub", () => {
  const columns: CardColumn[] = [
    "blocked",
    "ready",
    "in_progress",
    "for_review",
    "complete",
  ];

  test("a card in each column opens with its trace, diff and notes, and closes", async () => {
    // One card per column, each `f.card` with its column overridden; all share the fixture
    // run, whose trace steps the hub replays first.
    const cards = columns.map((column) => ({
      ...f.card,
      id: CardId.parse(`crd_${column.replace("_", "")}01`),
      title: `Card in ${column}`,
      column,
      reviewNotes: `Notes for ${column}.`,
    }));
    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      bots: [f.boss],
      now: () => f.project.updatedAt + 1_000,
      initialEvents: [
        { type: "project.updated", data: { project: f.project } },
        { type: "run.started", data: { run: f.run } },
        ...f.traceSteps.map(
          (step): NewEvent => ({ type: "trace.step", data: { step } }),
        ),
        ...cards.map(
          (c): NewEvent => ({ type: "card.updated", data: { card: c } }),
        ),
      ],
    });
    hubs.push(hub);
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 2000,
    });
    clients.push(client);
    // U-42: the team panel asks the fake hub for these two, which it does not serve yet, so
    // answer them here; this test is about the card detail.
    client.providerList = async () => ({ providers: [] });
    client.devTeamGet = async () => ({ team: f.devTeam });

    const view = rtl.render(<App client={client} initialTab="projects" />);
    const q = rtl.within(view.container);

    for (const c of cards) {
      const open = await until(
        () => q.queryByRole("button", { name: c.title }),
        `the ${c.column} card to render`,
      );
      rtl.fireEvent.click(open);

      const dialog = q.getByRole("dialog", { name: c.title });
      const text = dialog.textContent ?? "";
      expect(text).toContain(COLUMN_LABEL[c.column]);
      // The trace: the thinking thread and a tool call from the fixture run.
      expect(text).toContain("Two devices are involved");
      expect(text).toContain("files_list");
      // The diff the card carries (P-11's `Card.diff`, H-72/H-75).
      expect(text).toContain("+++ b/src/tasks.ts");
      expect(text).toContain("+  return db.tasks.all();");
      expect(text).not.toContain("No diff recorded for this card yet.");
      expect(text).toContain(`Notes for ${c.column}.`);

      rtl.fireEvent.click(
        rtl.within(dialog).getByRole("button", { name: "Close" }),
      );
      expect(q.queryByRole("dialog")).toBeNull();
    }
  });

  test("CardDetail allows direct card comments and requesting changes beside Accept deliverable", async () => {
    const c = card({
      column: "for_review",
      outputPreview: "# Todo App",
      needsYou: { kind: "decision", question: "Review deliverable" },
    });
    const commented: Array<{ cardId: string; text: string }> = [];
    const answered: Array<{ cardId: string; answer: string }> = [];
    const actions = {
      cardGet: async () => ({ card: c }),
      cardNotes: async () => ({ notes: [] }),
      cardAssignBot: async () => ({ card: c }),
      cardMove: async () => ({ card: c }),
      cardAccept: async () => ({ card: { ...c, column: "complete" as const } }),
      cardUpdate: async () => ({ card: c }),
      cardDelete: async () => ({
        ok: true,
        projectId: c.projectId,
        cardId: c.id,
      }),
      cardComment: async (cardId: string, text: string) => {
        commented.push({ cardId, text });
        return { note: f.cardNote };
      },
      cardAnswer: async (p: { cardId: string; answer: string }) => {
        answered.push(p);
        return { card: { ...c, column: "ready" as const } };
      },
    };
    const view = rtl.render(
      <CardDetail
        card={c}
        devices={[]}
        bots={[f.boss]}
        actions={
          actions as unknown as Parameters<typeof CardDetail>[0]["actions"]
        }
        onClose={() => undefined}
      />,
    );
    await rtl.act(() => new Promise((r) => setTimeout(r, 0)));
    const q = rtl.within(view.container.ownerDocument.body);
    rtl.fireEvent.change(q.getByLabelText("Comment / redirect"), {
      target: { value: "Use localStorage only" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Comment" }));
    });
    expect(commented).toEqual([
      { cardId: c.id, text: "Use localStorage only" },
    ]);

    rtl.fireEvent.change(q.getByLabelText("Request changes"), {
      target: { value: "Support Enter key" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Request changes" }));
    });
    expect(answered).toEqual([{ cardId: c.id, answer: "Support Enter key" }]);
  });
});
