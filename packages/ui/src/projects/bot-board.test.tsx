/**
 * Bot-collaborative Kanban in the UI: the pure rules (what the owner may move, edit, delete
 * and accept), the board's badges and drag targets, New Project's `project.create` payload,
 * the card detail's hydration and controls, and the Bot Team panel's calls. Model text is
 * checked to render as text, never markup (INV-21).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { SubagentActivity } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type {
  Bot,
  BotId,
  Card,
  CardId,
  CardNote,
  Project,
  ProjectBoardExport,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import {
  boardExportMarkdown,
  canAccept,
  canDelete,
  canEdit,
  canMove,
  eligibleBots,
} from "./bot-board.ts";
import {
  CardDetail,
  type CardDetailActions,
  parseTags,
} from "./CardDetail.tsx";
import {
  botTeamOf,
  type CreateProjectDialog,
  createParams,
} from "./CreateProjectDialog.tsx";
import { KanbanBoard } from "./KanbanBoard.tsx";
import { ProjectBotTeamPanel } from "./ProjectBotTeamPanel.tsx";
import { ProjectsPanel } from "./ProjectsPanel.tsx";

withDom();

afterEach(async () => {
  await rtl.act(() => new Promise((r) => setTimeout(r, 0)));
  rtl.cleanup();
});

const writer: Bot = {
  ...f.boss,
  id: "bot_writer0001" as BotId,
  name: "Writer",
  primary: undefined,
  brain: { kind: "api", providerId: f.ids.provider, model: "glm-5.3" },
  specialties: ["writing", "research"],
  projectRole: "worker",
  description: "Writes clear summaries.",
} as Bot;
const harness: Bot = {
  ...f.boss,
  id: "bot_harness001" as BotId,
  name: "Coder",
  primary: undefined,
  brain: { kind: "harness", runtimeId: "claude-code" },
} as unknown as Bot;
const bots = [writer, harness];

const base: Card = {
  ...f.card,
  id: "crd_kanban0001" as CardId,
  title: "Research sources",
  column: "ready",
  attempts: 0,
  deps: [],
  tags: ["research"],
  runId: undefined,
  diff: undefined,
};
const card = (over: Partial<Card> = {}): Card => {
  const c = { ...base, ...over };
  for (const k of Object.keys(c) as (keyof Card)[]) {
    if (c[k] === undefined) delete c[k];
  }
  return c;
};

const project: Project = {
  ...f.project,
  mode: "bots",
  botTeam: { leadBotId: writer.id, workerBotIds: [], autoMatch: true },
  workspace: { kind: "board" },
} as Project;
const { team: _drop, ...noTeam } = project;
const botsProject = noTeam as Project;

describe("the owner's rules", () => {
  test("park a ready card, unpark only a parked one, never a held or live card", () => {
    expect(canMove(card(), "blocked")).toBe(true);
    expect(canMove(card(), "ready")).toBe(false);
    expect(canMove(card({ column: "blocked", parked: true }), "ready")).toBe(
      true,
    );
    // Blocked on its deps (not parked): the scheduler frees it, not a drag.
    expect(canMove(card({ column: "blocked" }), "ready")).toBe(false);
    expect(canMove(card({ held: true }), "blocked")).toBe(false);
    expect(canMove(card({ column: "in_progress" }), "blocked")).toBe(false);
    expect(
      canMove(card({ runId: f.run.id }), "blocked", {
        ...f.run,
        status: "running",
      }),
    ).toBe(false);
  });

  test("edit and delete only a never-started card; delete refuses one others depend on", () => {
    expect(canEdit(card())).toBe(true);
    expect(canEdit(card({ attempts: 1 }))).toBe(false);
    const dependent = card({ id: "crd_kanban0002" as CardId, deps: [base.id] });
    expect(canDelete(card(), [card(), dependent])).toBe(false);
    expect(canDelete(card(), [card()])).toBe(true);
  });

  test("accept only an idle For Review card", () => {
    expect(canAccept(card({ column: "for_review" }))).toBe(true);
    expect(canAccept(card())).toBe(false);
  });

  test("only API-brain, unarchived bots can work cards", () => {
    expect(eligibleBots(bots).map((b) => b.name)).toEqual(["Writer"]);
  });

  test("tags parse as slugs, and anything else is refused", () => {
    expect(parseTags("Research, writing ,research")).toEqual([
      "research",
      "writing",
    ]);
    expect(parseTags("<b>x</b>")).toBeUndefined();
  });
});

describe("the board", () => {
  const subagents: SubagentActivity[] = [
    {
      callId: "c1",
      label: undefined,
      task: "Find sources",
      status: "running",
      output: undefined,
      startedAt: 1,
      endedAt: undefined,
    },
  ];

  test("shows the bot, pin, parked, tags, deps, subagents and a deliverable preview", () => {
    const html = renderToStaticMarkup(
      <KanbanBoard
        bots={bots}
        cards={[
          card({
            assigneeBotId: writer.id,
            pinnedBotId: writer.id,
            runId: f.run.id,
          }),
          card({
            id: "crd_kanban0003" as CardId,
            column: "blocked",
            parked: true,
            deps: [base.id],
            preferredBotId: writer.id,
          }),
          card({
            id: "crd_kanban0004" as CardId,
            column: "for_review",
            outputPreview: "<img src=x onerror=alert(1)> summary",
          }),
        ]}
        subagentsOf={() => subagents}
      />,
    );
    expect(html).toContain("Writer");
    expect(html).toContain("Pinned by you");
    expect(html).toContain("Parked");
    expect(html).toContain("Unassigned · suggested Writer");
    expect(html).toContain("1 dep");
    expect(html).toContain("1 subagent working");
    expect(html).toContain("research");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; summary");
    expect(html).not.toContain("<img src=x");
  });

  test("drag highlights only Blocked/Ready as targets and moves through card.move", async () => {
    const moves: [string, string][] = [];
    const view = rtl.render(
      <KanbanBoard
        bots={bots}
        cards={[card()]}
        onMove={(id, col) => {
          moves.push([id, col]);
        }}
      />,
    );
    const q = rtl.within(view.container);
    const li = view.container.querySelector(`[data-card-id="${base.id}"]`);
    if (!li) throw new Error("no card");
    const data = new Map<string, string>();
    const dataTransfer = {
      setData: (k: string, v: string) => data.set(k, v),
      getData: (k: string) => data.get(k) ?? "",
      effectAllowed: "",
      dropEffect: "",
    };
    await rtl.act(async () => {
      rtl.fireEvent.dragStart(li, { dataTransfer });
    });
    const blocked = q.getByRole("region", { name: "Blocked" });
    const done = q.getByRole("region", { name: "Complete" });
    expect(blocked.getAttribute("data-drop-target")).toBe("true");
    expect(done.getAttribute("data-drop-target")).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.drop(blocked, { dataTransfer });
    });
    expect(moves).toEqual([[base.id, "blocked"]]);

    // The keyboard fallback does the same.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Park" }));
    });
    expect(moves).toHaveLength(2);
  });
});

describe("New Project", () => {
  test("a Bot Board needs no workspace and sends the team the owner picked", () => {
    const team = botTeamOf({
      plannerBotId: writer.id,
      leadBotId: "",
      workerBotIds: [],
      autoMatch: true,
    });
    expect(team).toEqual({
      plannerBotId: writer.id,
      workerBotIds: [],
      autoMatch: true,
    });
    expect(
      createParams({
        goal: " Write\n a plan ",
        mode: "board",
        deviceId: undefined,
        useDevTeam: false,
        botTeam: team,
      }),
    ).toEqual({
      goal: "Write a plan",
      workspace: { kind: "board" },
      mode: "bots",
      botTeam: team,
    });
    expect(
      createParams({
        goal: "Code it",
        mode: "sandbox",
        deviceId: undefined,
        useDevTeam: true,
        botTeam: team,
      }),
    ).toEqual({ goal: "Code it", workspace: { kind: "sandbox" } });
  });

  test("the empty state offers + New Project, and Start sends project.create", async () => {
    const sent: unknown[] = [];
    let created = "";
    const client = {
      projectCreate: async (p: unknown) => {
        sent.push(p);
        return { project: botsProject };
      },
    } as unknown as Parameters<typeof CreateProjectDialog>[0]["client"];
    const view = rtl.render(
      <ProjectsPanel
        owner
        projects={[]}
        selected={undefined}
        cards={[]}
        notes={[]}
        bots={bots}
        createClient={client}
        onSelect={(id) => {
          created = id;
        }}
      />,
    );
    const q = rtl.within(view.container);
    const buttons = q.getAllByRole("button", { name: "+ New Project" });
    expect(buttons.length).toBe(2);
    await rtl.act(async () => {
      rtl.fireEvent.click(buttons[1] as HTMLElement);
    });
    const dialog = rtl.within(q.getByRole("dialog"));
    await rtl.act(async () => {
      rtl.fireEvent.change(dialog.getByLabelText("Goal"), {
        target: { value: "Plan a launch" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        dialog.getByRole("button", { name: "Start project" }),
      );
    });
    expect(sent).toEqual([
      {
        goal: "Plan a launch",
        workspace: { kind: "board" },
        mode: "bots",
        botTeam: { workerBotIds: [], autoMatch: true },
      },
    ]);
    expect(created).toBe(botsProject.id);
  });

  test("a Bot Board project with no dev team renders without the team panel", () => {
    const html = renderToStaticMarkup(
      <ProjectsPanel
        owner
        projects={[botsProject]}
        selected={botsProject}
        cards={[card()]}
        notes={[]}
        bots={bots}
        onSelect={() => undefined}
        teamClient={
          {} as unknown as Parameters<typeof ProjectsPanel>[0]["teamClient"]
        }
      />,
    );
    expect(html).not.toContain("This project&#x27;s team");
    expect(html).toContain("A Bot Board: no workspace");
  });
});

function stubActions() {
  const calls: [string, unknown][] = [];
  const full: Card = card({
    column: "for_review",
    output: "Line one\n<script>alert(1)</script>",
    outputDigest: "a".repeat(64),
    boardReview: { digest: "a".repeat(64) },
  });
  const note: CardNote = {
    ...f.cardNote,
    id: "cnt_kanban0001" as CardNote["id"],
    cardId: base.id,
    author: "lead",
    botId: writer.id,
    text: "Gave it to Writer",
    reason: "research specialty",
  };
  const actions: CardDetailActions = {
    cardGet: async (cardId) => {
      calls.push(["card.get", cardId]);
      return { card: full };
    },
    cardNotes: async (p) => {
      calls.push(["card.notes", p]);
      return { notes: [note] };
    },
    cardAssignBot: async (p) => {
      calls.push(["card.assignBot", p]);
      return { card: full };
    },
    cardMove: async (cardId, column) => {
      calls.push(["card.move", { cardId, column }]);
      return { card: full };
    },
    cardAccept: async (cardId, notes) => {
      calls.push(["card.accept", { cardId, notes }]);
      return { card: full };
    },
    cardUpdate: async (p) => {
      calls.push(["card.update", p]);
      return { card: full };
    },
    cardDelete: async (cardId) => {
      calls.push(["card.delete", cardId]);
      return { ok: true, projectId: base.projectId, cardId: base.id };
    },
  } as CardDetailActions;
  return { calls, actions };
}

describe("the card detail", () => {
  test("hydrates the full card and notes, shows the deliverable as text, and accepts it", async () => {
    const { calls, actions } = stubActions();
    const view = rtl.render(
      <CardDetail
        card={card({ column: "for_review", outputPreview: "Line one" })}
        devices={[]}
        bots={bots}
        actions={actions}
        onClose={() => undefined}
      />,
    );
    await rtl.act(() => new Promise((r) => setTimeout(r, 0)));
    expect(calls.slice(0, 2)).toEqual([
      ["card.get", base.id],
      ["card.notes", { projectId: base.projectId, cardId: base.id }],
    ]);
    const q = rtl.within(view.container.ownerDocument.body);
    const deliverable = q.getByRole("region", { name: "Deliverable" });
    expect(deliverable.textContent).toContain("<script>alert(1)</script>");
    expect(deliverable.querySelector("script")).toBeNull();
    expect(q.getByText("Reviewed: matches this deliverable")).toBeTruthy();
    expect(q.getByText("Gave it to Writer")).toBeTruthy();
    expect(q.getByText("Lead")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Accept deliverable" }),
      );
    });
    expect(calls.at(-1)).toEqual([
      "card.accept",
      { cardId: base.id, notes: undefined },
    ]);
  });

  test("assigns a pinned bot, and deletes a never-started card after confirming", async () => {
    const { calls, actions } = stubActions();
    // A ready, never-started card: `card.get` answers an older copy so the prop wins.
    actions.cardGet = async () => ({ card: card({ updatedAt: 0 }) });
    let closed = false;
    const view = rtl.render(
      <CardDetail
        card={card()}
        cards={[card()]}
        devices={[]}
        bots={bots}
        actions={actions}
        onClose={() => {
          closed = true;
        }}
      />,
    );
    await rtl.act(() => new Promise((r) => setTimeout(r, 0)));
    const q = rtl.within(view.container.ownerDocument.body);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Worker Bot"), {
        target: { value: writer.id },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Assign" }));
    });
    expect(calls.find((c) => c[0] === "card.assignBot")?.[1]).toEqual({
      cardId: base.id,
      botId: writer.id,
      pin: true,
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Delete card" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Delete" }));
    });
    expect(calls.at(-1)).toEqual(["card.delete", base.id]);
    expect(closed).toBe(true);
  });
});

describe("the Bot Team panel", () => {
  test("asks the Lead, re-plans and exports through their calls", async () => {
    const calls: [string, unknown][] = [];
    const exported: ProjectBoardExport = {
      kind: "board",
      projectId: project.id,
      goal: project.goal,
      exportedAt: 0,
      completedCount: 1,
      totalCount: 2,
      cards: [
        {
          id: base.id,
          title: "Research",
          column: "complete",
          doneWhen: "three sources",
          output: "Has ``` fences",
        },
      ],
    };
    const client = {
      projectSetBotTeam: async (id: string, team: unknown) => {
        calls.push(["setBotTeam", { id, team }]);
        return { project };
      },
      projectReplan: async (id: string, instruction?: string) => {
        calls.push(["replan", { id, instruction }]);
        return { project };
      },
      projectLeadAct: async (id: string, instruction: string) => {
        calls.push(["leadAct", { id, instruction }]);
        return { runId: f.run.id };
      },
      projectExportBoard: async (id: string) => {
        calls.push(["exportBoard", id]);
        return { export: exported };
      },
    } as unknown as Parameters<typeof ProjectBotTeamPanel>[0]["client"];
    const view = rtl.render(
      <ProjectBotTeamPanel client={client} project={project} bots={bots} />,
    );
    const q = rtl.within(view.container);
    expect(q.getByText("All eligible bots")).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Ask the Project Lead"), {
        target: { value: "split the research card" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Ask Lead" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Re-plan Board" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Export Board" }));
    });
    expect(calls).toEqual([
      ["leadAct", { id: project.id, instruction: "split the research card" }],
      ["replan", { id: project.id, instruction: undefined }],
      ["exportBoard", project.id],
    ]);
    expect(
      q.getByRole("region", { name: "Board export" }).textContent,
    ).toContain("## Research");
  });

  test("the Markdown export fences a deliverable so its own fences can't break out", () => {
    const md = boardExportMarkdown({
      kind: "board",
      projectId: project.id,
      goal: "G",
      exportedAt: 0,
      completedCount: 0,
      totalCount: 1,
      cards: [
        {
          id: base.id,
          title: "T",
          column: "for_review",
          doneWhen: "d",
          output: "a ``` b",
        },
      ],
    });
    expect(md).toContain("````text\na ``` b\n````");
  });
});
