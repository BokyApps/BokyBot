/**
 * U-43: the project status strip, the update and digest history, the watchdog's alerts
 * and heals, and H-81's needs-you order. Pure markup tests over the fixtures; the live
 * project-updated path is pinned by the store's own suite.
 */
import { describe, expect, test } from "bun:test";
import type {
  Card,
  CardNote,
  Project,
  ProjectUpdateNote,
} from "@bokybot/protocol";
import { CardId, NeedsYouBatchId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import {
  approvalCard,
  boardCards,
  decisionCard,
  project,
  secretCard,
} from "../../testing/project-board.ts";
import { ProjectControls } from "./ProjectControls.tsx";
import { ProjectDigest, ProjectStatusStrip } from "./ProjectStatus.tsx";

const NOW = Date.UTC(2026, 9, 24, 3, 0);

function status(overrides: {
  project?: Project;
  cards?: readonly Card[];
  notes?: readonly CardNote[];
  hubStatus?: Parameters<typeof ProjectStatusStrip>[0]["hubStatus"];
}): string {
  return renderToStaticMarkup(
    <ProjectStatusStrip
      project={overrides.project ?? project}
      cards={overrides.cards ?? boardCards}
      notes={overrides.notes ?? []}
      hubStatus={overrides.hubStatus}
      now={NOW}
    />,
  );
}

const update = (
  kind: ProjectUpdateNote["kind"],
  createdAt: number,
  text: string,
): ProjectUpdateNote => ({
  kind,
  createdAt,
  text,
  counts: {
    blocked: 1,
    ready: 2,
    in_progress: 1,
    for_review: 1,
    complete: 3,
  },
  moved: 2,
  merged: 1,
  waitingOnYou: 1,
  limits: 0,
  stuck: [],
});

const watchdog = (text: string, reason: string): CardNote => ({
  ...f.cardNote,
  id: `cnt_${reason.length}` as CardNote["id"],
  text,
  reason,
  createdAt: f.cardNote.createdAt + 1,
});

describe("the status strip", () => {
  test("running is a project with a card in progress, idle is one without", () => {
    expect(status({})).toContain("running");
    const readyOnly = boardCards.filter((c) => c.column !== "in_progress");
    expect(status({ cards: readyOnly })).toContain("idle");
  });

  test("a paused project reads paused rather than idle", () => {
    expect(status({ project: { ...project, status: "paused" } })).toContain(
      "paused",
    );
  });

  test("shows the newest limit note as the limited-until line", () => {
    const html = status({
      notes: [
        watchdog("old model is rate limited", "the model is rate limited"),
        {
          ...watchdog(
            "glm-5.3 is rate limited; it is not used until its reset at 12:00",
            "the model is rate limited",
          ),
          createdAt: f.cardNote.createdAt + 2,
        },
      ],
    });
    expect(html).toContain("Limited until");
    expect(html).toContain("glm-5.3 is rate limited");
    expect(html).not.toContain("old model");
  });

  test("quiet hours show the window and whether it is active now", () => {
    const quiet = {
      ...project,
      updates: { intervalMs: 0, digestTime: "08:00", timezone: "UTC" },
      quietHours: { start: "00:00", end: "08:00" },
    };
    expect(status({ project: quiet })).toContain("00:00–08:00, active");
    const later = { ...quiet, quietHours: { start: "09:00", end: "17:00" } };
    expect(status({ project: later })).toContain("09:00–17:00, outside");
    expect(status({})).toContain("not set");
  });

  test("shows the Hub's downtime gap when there was one", () => {
    const hubStatus = {
      startedAt: NOW,
      lastBeatAt: NOW,
      intervalMs: 60_000,
      downtime: { from: NOW - 3_600_000, to: NOW, ms: 3_600_000 },
    };
    const html = status({ hubStatus });
    expect(html).toContain("was down from");
    expect(html).toContain("1 h");
    expect(status({})).toContain("not checked");
  });
});

describe("the digest view", () => {
  test("lists updates and digests newest first, with their counts, as text", () => {
    const html = renderToStaticMarkup(
      <ProjectDigest
        updates={[
          update("digest", 2_000, "Morning digest: 3 complete."),
          update("progress", 1_000, '<img src=x onerror="alert(1)">'),
        ]}
        notes={[]}
      />,
    );
    expect(html).toContain("Updates and digests");
    expect(html).toContain("Morning digest");
    expect(html).toContain("3 complete, 1 waiting on you");
    expect(html.indexOf("Morning digest: 3 complete.")).toBeLessThan(
      html.indexOf("&lt;img"),
    );
    // Model text is escaped, never markup (INV-21).
    expect(html).not.toContain("<img src=x");
  });

  test("shows the watchdog's alerts and heals with their reasons", () => {
    const html = renderToStaticMarkup(
      <ProjectDigest
        updates={[]}
        notes={[
          watchdog(
            "watchdog: stuck",
            "the run had no output for 15 min; restarted once",
          ),
        ]}
      />,
    );
    expect(html).toContain("Alerts and heals");
    expect(html).toContain("watchdog: stuck");
    expect(html).toContain("restarted once");
  });

  test("says so when there is no history yet", () => {
    const html = renderToStaticMarkup(
      <ProjectDigest updates={[]} notes={[]} />,
    );
    expect(html).toContain("No updates yet.");
    expect(html).toContain("No alerts or heals yet.");
  });
});

describe("the needs-you queue (H-81)", () => {
  test("shows security, then approval, then decision, then question, item by item", () => {
    const question: Card = {
      ...decisionCard,
      id: CardId.parse("crd_ask00002"),
      title: "Which layout?",
      needsYou: {
        kind: "question",
        question: "Sidebar or top bar?",
        batchId: NeedsYouBatchId.parse("nyb_0123456789ab"),
      },
    };
    const cards = [question, decisionCard, approvalCard, secretCard];
    const html = renderToStaticMarkup(
      <ProjectControls
        project={{ ...project, status: "running" }}
        cards={cards}
        approvals={{ [f.approval.id]: f.approval }}
        secretRequests={{ [f.secretRequest.id]: f.secretRequest }}
        actions={{} as Parameters<typeof ProjectControls>[0]["actions"]}
      />,
    );
    const order = [
      "Connect the email API",
      "Run the migration",
      "Which database?",
      "Which layout?",
    ].map((title) => html.indexOf(title));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every((i) => i >= 0)).toBe(true);
  });
});
