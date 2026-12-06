/**
 * U-39: the Project Mode screen. The markup tests pin what the board promises (five columns,
 * progress, the notes and the untrusted-folder warning) and that model text renders as text.
 * The DOM test proves a live `card.updated` moves a card against the fake hub's fixtures (P-04,
 * P-11), through the real `App`, the real `HubClient` and the real store.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Card, DevTier } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import {
  awaitingProject,
  boardCards,
  htmlCard,
  movedCard,
  movedCardEvent,
  note,
  project,
  readyCard,
} from "../../testing/project-board.ts";
import {
  inheritedProject,
  overridingProject,
  ownerTeam,
  providers,
} from "../../testing/project-team.ts";
import { App } from "../App.tsx";
import { ProjectsPanel } from "./ProjectsPanel.tsx";
import type { ProjectTeamClient } from "./ProjectTeamPanel.tsx";
import {
  CARD_FOLDERS_UNTRUSTED,
  CONTROL_FAILED,
  projectFolder,
} from "./projects.ts";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

const panel = (
  props: Partial<Parameters<typeof ProjectsPanel>[0]> = {},
): string =>
  renderToStaticMarkup(
    <ProjectsPanel
      owner
      projects={[project, awaitingProject]}
      selected={project}
      cards={boardCards}
      notes={[note]}
      onSelect={() => {}}
      {...props}
    />,
  );

describe("the board", () => {
  test("renders the five columns, each with its count", () => {
    const html = panel();
    for (const label of [
      "Blocked",
      "Ready",
      "In Progress",
      "For Review",
      "Complete",
    ]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).toContain("Add a task");
  });

  test("shows overall progress bar and compact inline per-column counts", () => {
    const html = panel();
    // The overall bar is Complete out of all cards: 2 of 6, 33%.
    expect(html).toContain("Overall progress");
    expect(html).toContain("2 of 6 (33%)");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="33"');
    expect(html.match(/role="progressbar"/g)).toHaveLength(1);
    for (const label of [
      "Blocked",
      "Ready",
      "In Progress",
      "For Review",
      "Complete",
    ]) {
      expect(html).toContain(label);
    }
    expect(html).toContain("Project settings &amp; details");
    expect(html).not.toContain("<details open");
  });

  test("lists the projects and shows the open one's status", () => {
    const html = panel();
    expect(html).toContain(project.goal);
    expect(html).toContain(awaitingProject.goal);
    expect(html).toContain("running");
    expect(html).toContain("waiting for you to approve the plan");
  });

  test("shows the goal and the orchestrator's decisions with their reasons", () => {
    const html = panel();
    expect(html).toContain("Goal");
    expect(html).toContain("Orchestrator&#x27;s decisions");
    expect(html).toContain(note.text);
    expect(html).toContain(`Because: ${note.reason}`);
  });

  test("says a member has no Project Mode entry, instead of an empty board", () => {
    const html = panel({ owner: false });
    expect(html).toContain("Project Mode is the Hub owner&#x27;s");
    expect(html).not.toContain("Board");
    expect(html).not.toContain('aria-label="Blocked"');
  });

  test("says so when there are no projects yet", () => {
    const html = panel({
      projects: [],
      selected: undefined,
      cards: [],
      notes: [],
    });
    expect(html).toContain("No projects yet.");
  });
});

describe("the card's own tier (U-40)", () => {
  const open = boardCards.find((c) => c.column === "ready") as Card;
  const done = boardCards.find((c) => c.column === "complete") as Card;

  const board = (
    onSetTier: (cardId: string, tier: DevTier) => void | Promise<void>,
  ) =>
    rtl.render(
      <ProjectsPanel
        owner
        projects={[project]}
        selected={project}
        cards={boardCards}
        notes={[]}
        onSelect={() => {}}
        onSetTier={onSetTier}
      />,
    );

  test("the board card carries its tier, and changing it sends one tier change", async () => {
    const sent: { cardId: string; tier: DevTier }[] = [];
    const view = board((cardId, tier) => {
      sent.push({ cardId, tier });
    });
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText(`Tier of ${open.title}`), {
        target: { value: "high" },
      });
    });
    expect(sent).toEqual([{ cardId: open.id, tier: "high" }]);
  });

  test("a Complete card offers no tier change, which the Hub would refuse, while an open card still does", () => {
    const html = panel({ onSetTier: () => {} });
    expect(html).not.toContain(`aria-label="Tier of ${done.title}"`);
    expect(html).toContain(`aria-label="Tier of ${open.title}"`);
  });

  test("a refused tier change says so in a fixed sentence, never the Hub's own error", async () => {
    const view = board(() => Promise.reject(new Error("the hub said no")));
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText(`Tier of ${open.title}`), {
        target: { value: "high" },
      });
    });
    const alert = q.getByRole("alert");
    expect(alert.textContent).toBe(CONTROL_FAILED);
    expect(alert.textContent).not.toContain("the hub said no");
  });

  test("while a tier change is in flight the control is busy and a second change sends nothing", async () => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent: string[] = [];
    const view = board((cardId) => {
      sent.push(cardId);
      return pending;
    });
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText(`Tier of ${open.title}`), {
        target: { value: "high" },
      });
    });
    const select = q.getByLabelText(
      `Tier of ${open.title}`,
    ) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    await rtl.act(async () => {
      rtl.fireEvent.change(select, { target: { value: "trivial" } });
    });
    expect(sent).toEqual([open.id]);
    await rtl.act(async () => {
      release();
    });
  });
});

describe("the untrusted folder", () => {
  test("names the id-derived folder and says card folders are untrusted and exported", () => {
    const html = panel();
    expect(html).toContain(projectFolder(project.id));
    expect(html).toContain("untrusted");
    expect(html).toContain("Export");
    expect(html).toContain(CARD_FOLDERS_UNTRUSTED.slice(0, 20));
  });
});

describe("model-written text", () => {
  test("a card title containing HTML renders as text, never as markup (INV-21)", () => {
    const html = panel({ cards: [htmlCard] });
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<img");
  });

  test("a hostile goal renders as text too", () => {
    const html = panel({
      selected: { ...project, goal: "<script>alert(1)</script>" },
    });
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  test("a card title's hidden characters show, on the button that opens the card too (INV-21, U-40)", () => {
    const spoofed = { ...htmlCard, title: "Fix login‮txt.exe" };
    for (const onOpenCard of [undefined, () => {}]) {
      const html = panel({ cards: [spoofed], onOpenCard });
      expect(html).toContain("Fix login\\u{202e}txt.exe");
      expect(html).not.toContain("‮");
    }
  });
});

describe("the project's team and tiers (U-42)", () => {
  test("each tier's share of the open project's cards is shown, counted from the board", () => {
    // `boardCards`: three low, two medium and one trivial card of six.
    const html = panel();
    expect(html).toContain("Where the work went");
    expect(html).toContain("3 cards (50%)");
    expect(html).toContain("2 cards (33%)");
    expect(html).toContain("1 card (17%)");
  });

  test("with no client that can save a team, the team panel is not offered", () => {
    // `HubClient` has no `project.setTeam` yet: a Save that can only fail is worse than none.
    expect(panel()).not.toContain("This project&#x27;s team");
  });

  test("switching projects shows the new project's team, not the last one's unsaved edit", async () => {
    const teamClient: ProjectTeamClient = {
      providerList: () => new Promise<never>(() => {}),
      providerTest: async () => ({ ok: true, models: [] }),
      projectSetTeam: () => new Promise<never>(() => {}),
    };
    const first = { ...project, ...overridingProject };
    const second = { ...awaitingProject, ...inheritedProject };
    const props = {
      owner: true,
      projects: [first, second],
      cards: [],
      notes: [],
      onSelect: () => {},
      teamClient,
      devTeam: ownerTeam,
    };
    const view = rtl.render(<ProjectsPanel {...props} selected={first} />);
    const q = rtl.within(view.container);
    expect(q.getAllByText("This project")).toHaveLength(2);

    // An unsaved edit on the first project: its medium tier back to the owner's model.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByLabelText("Use your team's model for the medium tier"),
      );
    });
    expect(q.getAllByText("This project")).toHaveLength(1);

    // The second project's rows are its own, from a fresh panel: without the key the first
    // project's draft (orchestrator still Anthropic) would stay on screen.
    view.rerender(<ProjectsPanel {...props} selected={second} />);
    expect(q.queryByText("This project")).toBeNull();
    expect(q.queryByText(`${providers[1]?.name} · claude-opus-4-1`)).toBeNull();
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

describe("live events against the fake hub", () => {
  test("a card.updated event moves a card to its new column without a re-read", async () => {
    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      bots: [f.boss],
      now: () => f.project.updatedAt + 1_000,
      initialEvents: [
        { type: "project.updated", data: { project } },
        // The board starts with the ready card in Ready.
        { type: "card.updated", data: { card: readyCard } },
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
    // answer them here; this test is about a card moving between columns.
    client.providerList = async () => ({ providers: [] });
    client.devTeamGet = async () => ({ team: f.devTeam });

    const view = rtl.render(<App client={client} initialTab="projects" />);
    const q = rtl.within(view.container);

    await until(() => {
      const region = q.queryByRole("region", { name: "Ready" });
      return region?.querySelector("li") ? true : undefined;
    }, "the ready card to render");

    // The Hub moves it: one `card.updated`, the way H-60 does.
    await rtl.act(async () => {
      hub.emit(movedCardEvent);
    });

    await until(() => {
      const inProgress = q.queryByRole("region", { name: "In Progress" });
      return inProgress?.textContent?.includes(movedCard.title)
        ? true
        : undefined;
    }, "the card to move to In Progress");

    const ready = q.getByRole("region", { name: "Ready" });
    expect(ready.textContent).not.toContain(movedCard.title);
  });
});

describe("proposed plan review and card descriptions", () => {
  test("shows Proposed plan with numbered steps, descriptions, Done when, deps, and hides it after approval", async () => {
    const first: Card = {
      ...(boardCards[0] as Card),
      id: "crd_step1000" as Card["id"],
      title: "Build Pomodoro timer UI",
      description: "Implement timer.js and index.html.",
      doneWhen: "25:00 countdown starts, pauses, and resets cleanly.",
      held: true,
      deps: [],
      needsYou: {
        kind: "question",
        question: "Browser app or CLI?",
        recommended: "Browser web app",
        batchId: "nyb_1" as NonNullable<
          Extract<Card["needsYou"], { kind: "question" }>["batchId"]
        >,
      },
    };
    const second: Card = {
      ...(boardCards[1] as Card),
      id: "crd_step2000" as Card["id"],
      title: "Write timer unit tests <img src=x onerror=alert(1)>",
      description: "Cover transitions and zero floor.",
      doneWhen: "node --test passes cleanly.",
      held: true,
      deps: [first.id],
    };
    const opened: string[] = [];
    const view = rtl.render(
      <ProjectsPanel
        owner
        projects={[awaitingProject]}
        selected={awaitingProject}
        cards={[first, second]}
        notes={[]}
        onSelect={() => {}}
        onOpenCard={(id) => opened.push(id)}
      />,
    );
    const q = rtl.within(view.container);
    const plan = q.getByRole("region", { name: "Proposed plan" });
    expect(plan.textContent).toContain("Proposed plan");
    expect(plan.textContent).toContain("2 steps");
    expect(plan.textContent).toContain("1.");
    expect(plan.textContent).toContain("Implement timer.js and index.html.");
    expect(plan.textContent).toContain("Done when:");
    expect(plan.textContent).toContain(
      "25:00 countdown starts, pauses, and resets cleanly.",
    );
    expect(plan.textContent).toContain("Needs answer");
    expect(plan.textContent).toContain("2.");
    expect(plan.textContent).toContain("after #1");
    expect(plan.textContent).toContain("Cover transitions and zero floor.");
    expect(plan.querySelector("img")).toBeNull();
    expect(plan.textContent).toContain("<img src=x onerror=alert(1)>");

    // Clicking a step opens its card detail.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(plan).getByRole("button", {
          name: "Build Pomodoro timer UI",
        }),
      );
    });
    expect(opened).toEqual([first.id]);

    // Kanban cards in the board also surface descriptions and held Done when criteria.
    const blocked = q.getByRole("region", { name: "Blocked" });
    expect(blocked.textContent).toContain("Implement timer.js and index.html.");
    expect(blocked.textContent).toContain(
      "25:00 countdown starts, pauses, and resets cleanly.",
    );

    // Once approved (running project with no held cards), Proposed plan disappears.
    view.rerender(
      <ProjectsPanel
        owner
        projects={[project]}
        selected={project}
        cards={[
          { ...first, held: undefined, column: "ready", needsYou: undefined },
          { ...second, held: undefined },
        ]}
        notes={[]}
        onSelect={() => {}}
      />,
    );
    expect(q.queryByRole("region", { name: "Proposed plan" })).toBeNull();
  });
});
