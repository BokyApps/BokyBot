/**
 * Bot-collaborative Kanban in the UI: the pure rules (what the owner may move, edit, delete
 * and accept), the board's badges and drag targets, New Project's `project.create` payload,
 * the card detail's hydration and controls, and the Bot Team panel's calls. Model text is
 * checked to render as text, never markup (INV-21).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ErrorCode, RpcError, type SubagentActivity } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type {
  Bot,
  BotId,
  Card,
  CardId,
  CardNote,
  Project,
  ProjectBoardExport,
  ProjectUpdateNote,
  Run,
  TraceStep,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { BotCallRoom } from "./BotCallRoom.tsx";
import {
  boardExportMarkdown,
  botBrainLabel,
  botIneligibleReason,
  canAccept,
  canDelete,
  canEdit,
  canMove,
  defaultBotTeam,
  eligibleBots,
  isEligibleProjectBot,
} from "./bot-board.ts";
import { participantActivity, roomParticipants } from "./bot-room.ts";
import {
  CardDetail,
  type CardDetailActions,
  parseTags,
} from "./CardDetail.tsx";
import {
  botHint,
  botTeamOf,
  CreateProjectDialog,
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

  test("API and subscription (harness) bots both work cards; archived ones don't", () => {
    expect(eligibleBots(bots).map((b) => b.name)).toEqual(["Writer", "Coder"]);
    expect(
      eligibleBots([...bots, { ...writer, archivedAt: 1 } as Bot]),
    ).toHaveLength(2);
    expect(isEligibleProjectBot(harness)).toBe(true);
    expect(botIneligibleReason(harness)).toBeUndefined();
  });

  test("brain labels, and why a bot can't join a project", () => {
    const withBrain = (brain: unknown, over: Partial<Bot> = {}) =>
      ({ ...writer, ...over, brain }) as unknown as Bot;
    const brainless = {
      ...writer,
      brain: undefined,
      model: undefined,
      modelPresetId: undefined,
    } as unknown as Bot;
    expect(botBrainLabel(writer)).toBe("API");
    expect(botBrainLabel(harness)).toBe("Claude Code");
    expect(
      botBrainLabel(withBrain({ kind: "runtime", runtimeId: "codex" })),
    ).toBe("Codex");
    expect(
      botBrainLabel(withBrain({ kind: "harness", runtimeId: "acp:opencode" })),
    ).toBe("OpenCode");
    expect(
      botBrainLabel(withBrain({ kind: "harness", runtimeId: "commandcode" })),
    ).toBe("Command Code");
    expect(
      botBrainLabel(withBrain({ kind: "harness", runtimeId: "grok" })),
    ).toBe("Grok");
    expect(
      botBrainLabel({
        ...brainless,
        modelPresetId: f.ids.modelPreset,
      } as unknown as Bot),
    ).toBe("API");
    expect(botBrainLabel(brainless)).toBeUndefined();
    expect(botIneligibleReason(brainless)).toBe("needs a brain in Settings");
    expect(isEligibleProjectBot(brainless)).toBe(false);

    const agy = withBrain({ kind: "harness", runtimeId: "antigravity" });
    expect(botBrainLabel(agy)).toBe("Antigravity");
    expect(botIneligibleReason(agy)).toBeUndefined();
    for (const shared of [
      { visibility: "shared" as const },
      { sharedWith: [f.ids.member] },
    ]) {
      const s = withBrain(
        { kind: "harness", runtimeId: "antigravity" },
        shared as Partial<Bot>,
      );
      expect(botIneligibleReason(s)).toBe("unshare to use Antigravity");
      expect(isEligibleProjectBot(s)).toBe(false);
    }
    // A shared Claude Code bot is fine: only Antigravity is owner-only.
    expect(
      botIneligibleReason(
        withBrain(
          { kind: "harness", runtimeId: "claude-code" },
          { visibility: "shared" },
        ),
      ),
    ).toBeUndefined();
  });

  test("the hint names the brain, role and specialties, and a reason only when ineligible", () => {
    expect(botHint(writer)).toBe("API · Worker · writing, research");
    expect(botHint(harness)).toBe("Claude Code");
    const brainless = {
      ...writer,
      brain: undefined,
      model: undefined,
    } as unknown as Bot;
    expect(botHint(brainless)).toBe(
      "Worker · writing, research · needs a brain in Settings",
    );
    for (const b of [writer, harness, brainless]) {
      expect(botHint(b)).not.toContain("not eligible");
      expect(botHint(b)).not.toContain("needs an API brain");
    }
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
        // Smart default: no bot is a Planner or Lead, so the first eligible bot plans.
        botTeam: { plannerBotId: writer.id, workerBotIds: [], autoMatch: true },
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

describe("New Project's smart defaults", () => {
  const planner = {
    ...writer,
    id: "bot_planner001" as BotId,
    name: "Plato",
    projectRole: "planner",
  } as Bot;
  const lead = {
    ...harness,
    id: "bot_lead000001" as BotId,
    name: "Leda",
    projectRole: "lead",
  } as Bot;

  test("picks the first Planner (else Lead, else any eligible bot) and the first Lead", () => {
    expect(defaultBotTeam([writer, planner, lead])).toEqual({
      plannerBotId: planner.id,
      leadBotId: lead.id,
    });
    expect(defaultBotTeam([writer, lead])).toEqual({
      plannerBotId: lead.id,
      leadBotId: lead.id,
    });
    expect(defaultBotTeam([harness])).toEqual({
      plannerBotId: harness.id,
      leadBotId: "",
    });
    expect(defaultBotTeam([])).toEqual({ plannerBotId: "", leadBotId: "" });
  });

  test("the dialog opens preselected (harness Lead enabled), so a goal and Start just works", async () => {
    const sent: unknown[] = [];
    const client = {
      projectCreate: async (p: unknown) => {
        sent.push(p);
        return { project: botsProject };
      },
    } as unknown as Parameters<typeof CreateProjectDialog>[0]["client"];
    const view = rtl.render(
      <CreateProjectDialog
        client={client}
        bots={[writer, planner, lead]}
        onCreated={() => undefined}
        onClose={() => undefined}
      />,
    );
    const q = rtl.within(view.container);
    const plannerSelect = q.getByLabelText(
      /^Planning Bot/,
    ) as HTMLSelectElement;
    const leadSelect = q.getByLabelText(
      /^Project Lead Bot/,
    ) as HTMLSelectElement;
    expect(plannerSelect.value).toBe(planner.id);
    expect(leadSelect.value).toBe(lead.id);
    const leadOption = leadSelect.querySelector(
      `option[value="${lead.id}"]`,
    ) as HTMLOptionElement;
    expect(leadOption.disabled).toBe(false);
    expect(leadOption.textContent).toBe("Leda — Claude Code · Lead");
    expect(view.container.textContent).not.toContain("not eligible");
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Goal"), {
        target: { value: "Ship it" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Start project" }));
    });
    expect(sent).toEqual([
      {
        goal: "Ship it",
        workspace: { kind: "board" },
        mode: "bots",
        botTeam: {
          plannerBotId: planner.id,
          leadBotId: lead.id,
          workerBotIds: [],
          autoMatch: true,
        },
      },
    ]);
  });

  test("a roster that loads late fills the defaults, but never overrides the owner's pick", async () => {
    const client = {
      projectCreate: async () => ({ project: botsProject }),
    } as unknown as Parameters<typeof CreateProjectDialog>[0]["client"];
    const props = {
      client,
      onCreated: () => undefined,
      onClose: () => undefined,
    };
    const view = rtl.render(<CreateProjectDialog {...props} bots={[]} />);
    const q = rtl.within(view.container);
    const leadSelect = () =>
      q.getByLabelText(/^Project Lead Bot/) as HTMLSelectElement;
    const plannerSelect = () =>
      q.getByLabelText(/^Planning Bot/) as HTMLSelectElement;
    expect(plannerSelect().value).toBe("");
    await rtl.act(async () => {
      view.rerender(
        <CreateProjectDialog {...props} bots={[writer, planner, lead]} />,
      );
    });
    expect(plannerSelect().value).toBe(planner.id);
    expect(leadSelect().value).toBe(lead.id);
    await rtl.act(async () => {
      rtl.fireEvent.change(leadSelect(), { target: { value: "" } });
    });
    await rtl.act(async () => {
      view.rerender(
        <CreateProjectDialog {...props} bots={[writer, planner, lead]} />,
      );
    });
    expect(leadSelect().value).toBe("");
  });
});

describe("the Live Room", () => {
  const lead = {
    ...harness,
    id: "bot_lead000001" as BotId,
    name: "Leda",
    projectRole: "lead",
  } as Bot;
  const planner = {
    ...writer,
    id: "bot_planner001" as BotId,
    name: "Plato",
    projectRole: "planner",
  } as Bot;
  const roomBots = [lead, planner, writer];
  const roomProject: Project = {
    ...project,
    status: "running",
    botTeam: {
      leadBotId: lead.id,
      plannerBotId: planner.id,
      workerBotIds: [writer.id],
      autoMatch: true,
    },
  } as Project;
  const leadRunId = "run_leadrun001";
  const cardRunId = "run_cardrun001";
  const runOfStatus =
    (statuses: Record<string, Run["status"]>) => (id: string) =>
      Object.hasOwn(statuses, id)
        ? ({ ...f.run, id, status: statuses[id] } as Run)
        : undefined;
  const step = (
    runId: string,
    index: number,
    over: Record<string, unknown>,
  ): TraceStep =>
    ({
      id: `stp_${runId}_${index}`,
      userId: f.ids.owner,
      runId,
      conversationId: f.ids.conversation,
      index,
      startedAt: 1000 + index,
      ...over,
    }) as unknown as TraceStep;
  const thought = step(cardRunId, 0, {
    kind: "reasoning",
    text: "Compare the three sources first",
  });
  const call = step(cardRunId, 1, {
    kind: "tool_call",
    callId: "call_web00001",
    tool: "web_search",
    args: { query: "launch checklist" },
    risk: "low",
  });
  const result = step(cardRunId, 2, {
    kind: "tool_result",
    callId: "call_web00001",
    status: "ok",
    output: "Found 3 sources",
    truncated: false,
    trust: "untrusted",
  });
  const said = step(cardRunId, 3, {
    kind: "note",
    level: "info",
    text: "Handing the summary to review",
  });
  const swarm: SubagentActivity[] = [
    {
      callId: "call_sub00001",
      label: "fact-check",
      task: "Verify every quoted figure",
      status: "running",
      output: undefined,
      startedAt: 1500,
      endedAt: undefined,
    },
  ];
  const working = card({
    id: "crd_room000001" as CardId,
    title: "Research sources",
    column: "in_progress",
    assigneeBotId: writer.id,
    runId: cardRunId as Card["runId"],
    attempts: 1,
  });

  type RoomProps = Parameters<typeof BotCallRoom>[0];
  const room = (over: Partial<RoomProps> = {}) => (
    <BotCallRoom
      project={roomProject}
      cards={[]}
      notes={[]}
      bots={roomBots}
      now={10_000}
      {...over}
    />
  );
  const tile = (container: HTMLElement, id: string) => {
    const el = container.querySelector(`[data-participant="${id}"]`);
    if (!el) throw new Error(`no tile for ${id}`);
    return el as HTMLElement;
  };
  const avatarState = (el: HTMLElement) =>
    el.querySelector("[data-avatar]")?.getAttribute("data-state");

  test("participants: Lead, Planner and the Worker roster; all eligible bots when none picked", () => {
    expect(
      roomParticipants(roomProject, [], roomBots).map((p) => [
        p.name,
        p.roles,
        p.brain,
      ]),
    ).toEqual([
      ["Leda", ["Lead"], "Claude Code"],
      ["Plato", ["Planner"], "API"],
      ["Writer", ["Worker"], "API"],
    ]);
    const open = {
      ...roomProject,
      botTeam: { leadBotId: lead.id, workerBotIds: [], autoMatch: true },
    } as Project;
    expect(
      roomParticipants(open, [], [...roomBots, harness]).map((p) => p.name),
    ).toEqual(["Leda", "Plato", "Writer", "Coder"]);
    // A dev-team project with no bots: the Hub's tiers stand in.
    const devTeam = { ...f.project, mode: undefined } as unknown as Project;
    const tiers = roomParticipants(
      devTeam,
      [card({ tier: "high" }), card({ id: "crd_x2" as CardId, tier: "low" })],
      [],
    );
    expect(tiers.map((p) => p.name)).toEqual(["High tier", "Low tier"]);
  });

  test("a tile's state follows the work: idle, thinking, working, talking, review, done, error", () => {
    const p = roomParticipants(roomProject, [working], roomBots);
    const writerP = p.find((x) => x.key === writer.id);
    const plannerP = p.find((x) => x.key === planner.id);
    const leadP = p.find((x) => x.key === lead.id);
    if (!writerP || !plannerP || !leadP) throw new Error("missing");
    const base = {
      project: roomProject,
      cards: [working],
      runOf: runOfStatus({ [cardRunId]: "running" }),
      now: 10_000,
    };
    const at = (steps: TraceStep[]) =>
      participantActivity(writerP, { ...base, traceOf: () => steps });
    expect(at([]).state).toBe("working");
    expect(at([thought]).state).toBe("thinking");
    expect(at([thought, call])).toMatchObject({
      state: "working",
      summary: "Working: Research sources · web_search",
      live: true,
    });
    expect(at([thought, call, result]).state).toBe("thinking");
    expect(at([thought, call, result, said]).state).toBe("talking");

    const asked = card({
      ...working,
      column: "for_review",
      needsYou: { kind: "decision", question: "Which?" },
    });
    expect(
      participantActivity(writerP, {
        ...base,
        cards: [asked],
        runOf: undefined,
      }),
    ).toMatchObject({ state: "review", summary: "Waiting on you" });
    const done = card({ ...working, column: "complete", updatedAt: 9_000 });
    expect(
      participantActivity(writerP, {
        ...base,
        cards: [done],
        runOf: runOfStatus({ [cardRunId]: "succeeded" }),
      }),
    ).toMatchObject({ state: "done", summary: "Done: Research sources" });
    const failed = card({ ...working, column: "ready" });
    expect(
      participantActivity(writerP, {
        ...base,
        cards: [failed],
        runOf: runOfStatus({ [cardRunId]: "failed" }),
      }).state,
    ).toBe("error");
    expect(
      participantActivity(plannerP, {
        ...base,
        project: { ...roomProject, status: "planning" } as Project,
      }),
    ).toMatchObject({ state: "thinking", live: true });
    expect(participantActivity(leadP, { ...base, typing: true }).state).toBe(
      "listening",
    );
    expect(participantActivity(leadP, base)).toMatchObject({
      state: "idle",
      summary: "Standing by",
    });
  });

  test("Zoom tiles with Compact by default; Detailed adds the latest thought", async () => {
    const view = rtl.render(
      room({
        cards: [working],
        runOf: runOfStatus({ [cardRunId]: "running" }),
        traceOf: (id) => (id === cardRunId ? [thought, call] : []),
        subagentsOf: (id) => (id === cardRunId ? swarm : []),
      }),
    );
    const q = rtl.within(view.container);
    expect(q.getByRole("region", { name: "Live room" })).toBeTruthy();
    expect(
      q.getByRole("button", { name: "Compact" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      q.getByRole("button", { name: "Detailed" }).getAttribute("aria-pressed"),
    ).toBe("false");
    expect(
      view.container.querySelector("[data-call-status]")?.textContent,
    ).toContain("Live · 1 active");
    expect(
      view.container.querySelector("[data-call-status]")?.textContent,
    ).toContain("⚡ 1 swarm");

    const w = tile(view.container, writer.id);
    expect(w.getAttribute("data-state")).toBe("working");
    expect(avatarState(w)).toBe("working");
    expect(w.className).toContain("bot-tile-live");
    expect(w.querySelector(".bot-speaking-bars")).not.toBeNull();
    expect(w.textContent).toContain("Working: Research sources · web_search");
    expect(w.textContent).toContain("Worker");
    expect(w.textContent).toContain("⚡ fact-check");
    expect(w.textContent).not.toContain(
      "Thought: Compare the three sources first",
    );

    const l = tile(view.container, lead.id);
    expect(l.getAttribute("data-state")).toBe("idle");
    expect(l.textContent).toContain("Leda");
    expect(l.textContent).toContain("Lead");
    expect(l.textContent).toContain("Claude Code");
    expect(l.textContent).toContain("Standing by");
    expect(l.querySelector(".bot-speaking-bars")).toBeNull();

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Detailed" }));
    });
    expect(tile(view.container, writer.id).textContent).toContain(
      "Thought: Compare the three sources first",
    );
  });

  test("an idle room says Standing by", () => {
    const view = rtl.render(room());
    expect(
      view.container.querySelector("[data-call-status]")?.textContent,
    ).toBe("Standing by");
  });

  test("tapping a tile opens the Spotlight: thinking, tools and swarm, each step expandable", async () => {
    const opened: string[] = [];
    const view = rtl.render(
      room({
        cards: [working],
        runOf: runOfStatus({ [cardRunId]: "running" }),
        traceOf: (id) =>
          id === cardRunId ? [thought, call, result, said] : [],
        subagentsOf: (id) => (id === cardRunId ? swarm : []),
        onOpenCard: (id) => opened.push(id),
      }),
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Spotlight Writer" }));
    });
    const spot = rtl.within(
      q.getByRole("region", { name: "Spotlight: Writer" }),
    );
    expect(
      spot
        .getByRole("tab", { name: "Thinking & Speech" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      spot.getByText("Thought: Compare the three sources first"),
    ).toBeTruthy();
    expect(spot.getByText("Said: Handing the summary to review")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(spot.getByRole("tab", { name: "Tools" }));
    });
    const toolItem = spot.getByRole("button", { name: /web_search · ok/ });
    expect(toolItem.getAttribute("aria-expanded")).toBe("false");
    expect(toolItem.textContent).not.toContain("launch checklist");
    await rtl.act(async () => {
      rtl.fireEvent.click(toolItem);
    });
    expect(toolItem.getAttribute("aria-expanded")).toBe("true");
    expect(toolItem.textContent).toContain('"query": "launch checklist"');
    expect(toolItem.textContent).toContain("Found 3 sources");

    await rtl.act(async () => {
      rtl.fireEvent.click(spot.getByRole("tab", { name: "Swarm" }));
    });
    expect(spot.getByText("⚡ fact-check · running")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(spot.getByRole("button", { name: "Open card" }));
    });
    expect(opened).toEqual([working.id]);

    // Tapping the same tile again collapses the Spotlight.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Spotlight Writer" }));
    });
    expect(q.queryByRole("region", { name: "Spotlight: Writer" })).toBeNull();

    // A subagent pill opens the swarm view with that subagent expanded.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: /⚡ fact-check/ }));
    });
    const again = rtl.within(
      q.getByRole("region", { name: "Spotlight: Writer" }),
    );
    expect(
      again.getByRole("tab", { name: "Swarm" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(again.getByText(/Task: Verify every quoted figure/)).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(
        again.getByRole("button", { name: "Close spotlight" }),
      );
    });
    expect(q.queryByRole("region", { name: "Spotlight: Writer" })).toBeNull();
  });

  test("room chatter merges notes, what bots say, swarm launches and milestones", async () => {
    const note: CardNote = {
      ...f.cardNote,
      id: "cnt_room000001" as CardNote["id"],
      cardId: working.id,
      author: "lead",
      botId: lead.id,
      text: "Gave research to Writer",
      reason: "research specialty",
      createdAt: 900,
    };
    const update = {
      kind: "progress",
      createdAt: 2000,
      text: "2 of 5 cards done",
      counts: {
        blocked: 0,
        ready: 1,
        in_progress: 1,
        for_review: 1,
        complete: 2,
      },
      moved: 1,
      merged: 0,
      waitingOnYou: 0,
      limits: 0,
      stuck: [],
    } as unknown as ProjectUpdateNote;
    const view = rtl.render(
      room({
        cards: [working],
        notes: [note],
        updates: [update],
        runOf: runOfStatus({ [cardRunId]: "running" }),
        traceOf: (id) => (id === cardRunId ? [thought, said] : []),
        subagentsOf: (id) => (id === cardRunId ? swarm : []),
      }),
    );
    const q = rtl.within(view.container);
    const feed = q.getByRole("region", { name: "Room chatter" });
    const lines = [...feed.querySelectorAll("[data-chatter]")].map((li) => [
      li.getAttribute("data-chatter"),
      li.textContent,
    ]);
    expect(lines.map((l) => l[0])).toEqual([
      "note",
      "thought",
      "say",
      "swarm",
      "milestone",
    ]);
    expect(lines[0]?.[1]).toContain("LedaGave research to Writer");
    expect(lines[1]?.[1]).toContain("WriterCompare the three sources first");
    expect(lines[2]?.[1]).toContain("WriterHanding the summary to review");
    expect(lines[3]?.[1]).toContain("Writer⚡ launched fact-check");
    expect(lines[4]?.[1]).toContain("2 of 5 cards done");
    // Compact: one line each, the why only on a tap.
    expect(feed.textContent).not.toContain("Because: research specialty");
    const first = feed.querySelector("[data-chatter] button") as HTMLElement;
    await rtl.act(async () => {
      rtl.fireEvent.click(first);
    });
    expect(feed.textContent).toContain("Because: research specialty");
    await rtl.act(async () => {
      rtl.fireEvent.click(first);
    });
    expect(feed.textContent).not.toContain("Because: research specialty");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Detailed" }));
    });
    expect(feed.textContent).toContain("Because: research specialty");
    expect(feed.textContent).toContain("Because: Verify every quoted figure");
  });

  test("the composer: typing makes the Lead listen; Ask starts its run and lights its tile live", async () => {
    const calls: [string, unknown][] = [];
    const client = {
      projectSetBotTeam: async () => ({ project: roomProject }),
      projectReplan: async (id: string, instruction?: string) => {
        calls.push(["replan", { id, instruction }]);
        return { project: roomProject };
      },
      projectLeadAct: async (id: string, instruction: string) => {
        calls.push(["leadAct", { id, instruction }]);
        return { runId: leadRunId };
      },
      projectExportBoard: async (id: string) => {
        calls.push(["exportBoard", id]);
        return {
          export: {
            kind: "board",
            projectId: id,
            goal: "G",
            exportedAt: 0,
            completedCount: 1,
            totalCount: 3,
            cards: [],
          },
        };
      },
    } as unknown as Parameters<typeof BotCallRoom>[0]["client"];
    const lifted: string[] = [];
    const leadTrace = [
      step(leadRunId, 0, {
        kind: "tool_call",
        callId: "call_lead0001",
        tool: "card_assign",
        args: {},
        risk: "low",
      }),
    ];
    const view = rtl.render(
      room({
        client,
        onLeadRun: (id) => lifted.push(id),
        runOf: runOfStatus({ [leadRunId]: "running" }),
        traceOf: (id) => (id === leadRunId ? leadTrace : []),
      }),
    );
    const q = rtl.within(view.container);
    const input = q.getByLabelText("Talk to the room") as HTMLInputElement;
    expect(input.placeholder).toBe("Ask Leda to steer the board…");
    expect(tile(view.container, lead.id).getAttribute("data-state")).toBe(
      "idle",
    );
    await rtl.act(async () => {
      rtl.fireEvent.change(input, {
        target: { value: "Give writing to Writer" },
      });
    });
    expect(tile(view.container, lead.id).getAttribute("data-state")).toBe(
      "listening",
    );
    expect(avatarState(tile(view.container, lead.id))).toBe("listening");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Ask" }));
    });
    expect(calls[0]).toEqual([
      "leadAct",
      { id: roomProject.id, instruction: "Give writing to Writer" },
    ]);
    expect(lifted).toEqual([leadRunId]);
    const l = tile(view.container, lead.id);
    expect(l.getAttribute("data-state")).toBe("working");
    expect(l.className).toContain("bot-tile-live");
    expect(l.textContent).toContain("Working · card_assign");
    // The Lead is busy: Ask waits for its turn to end.
    expect(
      (q.getByRole("button", { name: "Ask" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Re-plan" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Export" }));
    });
    expect(calls.slice(1)).toEqual([
      ["replan", { id: roomProject.id, instruction: undefined }],
      ["exportBoard", roomProject.id],
    ]);
    expect(view.container.textContent).toContain("1 of 3 cards complete");
  });

  test("the split workspace: board left, Live Room right, and a Lead ask from the Bot Team lights the room", async () => {
    const client = {
      projectSetBotTeam: async () => ({ project: roomProject }),
      projectReplan: async () => ({ project: roomProject }),
      projectLeadAct: async () => ({ runId: leadRunId }),
      projectExportBoard: async () => ({ export: {} }),
    } as unknown as Parameters<typeof ProjectsPanel>[0]["botTeamClient"];
    const view = rtl.render(
      <ProjectsPanel
        owner
        projects={[roomProject]}
        selected={roomProject}
        cards={[working]}
        notes={[]}
        bots={roomBots}
        onSelect={() => undefined}
        botTeamClient={client}
        runOf={runOfStatus({ [leadRunId]: "running", [cardRunId]: "running" })}
        traceOf={() => []}
        controls={<p>Approve plan</p>}
      />,
    );
    const q = rtl.within(view.container);
    for (const label of [
      "Blocked",
      "Ready",
      "In Progress",
      "For Review",
      "Complete",
    ]) {
      expect(q.getByRole("region", { name: label })).toBeTruthy();
    }
    expect(q.getByRole("region", { name: "Live room" })).toBeTruthy();
    expect(q.getByRole("region", { name: "Bot team" })).toBeTruthy();
    // Controls sit above the split, so plan approval is the first thing under the status.
    const controls = q.getByText("Approve plan");
    const board = view.container.querySelector('[data-workspace-pane="board"]');
    expect(
      controls.compareDocumentPosition(board as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The live card pulses on the board.
    expect(
      view.container.querySelector(`[data-card-id="${working.id}"]`)?.className,
    ).toContain("kanban-card-live");

    // A narrow screen picks a view; Both is the default.
    expect(
      q.getByRole("button", { name: "Both" }).getAttribute("aria-pressed"),
    ).toBe("true");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Board" }));
    });
    const roomPane = view.container.querySelector(
      '[data-workspace-pane="room"]',
    );
    expect(roomPane?.className).toContain("hidden lg:flex");

    expect(tile(view.container, lead.id).getAttribute("data-state")).toBe(
      "idle",
    );
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Ask the Project Lead"), {
        target: { value: "split the card" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Ask Lead" }));
    });
    expect(tile(view.container, lead.id).getAttribute("data-state")).toBe(
      "thinking",
    );
  });

  test("hostile names, titles, thoughts and notes render as plain text, never markup (INV-21)", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const spoofBot = {
      ...writer,
      name: `Writer${evil}‮`,
    } as Bot;
    const hostileCard = card({
      ...working,
      title: `<script>alert(1)</script>`,
    });
    const html = renderToStaticMarkup(
      room({
        bots: [lead, planner, spoofBot],
        cards: [hostileCard],
        notes: [
          {
            ...f.cardNote,
            id: "cnt_room000002" as CardNote["id"],
            cardId: working.id,
            author: "reviewer",
            text: `<svg onload=alert(1)>`,
            reason: evil,
          },
        ],
        runOf: runOfStatus({ [cardRunId]: "running" }),
        traceOf: (id) =>
          id === cardRunId
            ? [
                step(cardRunId, 0, { kind: "reasoning", text: evil }),
                step(cardRunId, 1, { kind: "note", level: "info", text: evil }),
              ]
            : [],
        subagentsOf: () => [{ ...swarm[0], label: evil } as SubagentActivity],
      }),
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<svg");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("\\u{202e}");
    expect(html).not.toContain("‮");
  });

  test("Planning Bot streams live thinking via planRunId, auto-expands Spotlight, and keeps history after planning", async () => {
    const planRunId = "run_plan00001" as Project["planRunId"];
    const planningProject = {
      ...roomProject,
      status: "planning" as const,
      planRunId,
    };
    const planSteps = [
      step(planRunId as string, 0, {
        kind: "note",
        level: "info",
        text: "Planning the board…",
      }),
      step(planRunId as string, 1, {
        kind: "reasoning",
        text: "Step 1: Have every bot sound off clearly.\nStep 2: Keep cards independent.",
      }),
    ];

    // Before the first reasoning step arrives, a live planning tile says starting up, never standing by.
    const bootingView = rtl.render(
      room({
        project: planningProject,
        runOf: runOfStatus({ [planRunId as string]: "running" }),
        traceOf: () => [],
      }),
    );
    const qb = rtl.within(bootingView.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(qb.getByRole("button", { name: "Spotlight Plato" }));
    });
    expect(bootingView.container.textContent).toContain(
      "Starting up — waiting for first thoughts…",
    );
    expect(bootingView.container.textContent).not.toContain(
      "Nothing live yet: this bot is standing by.",
    );

    // Once reasoning arrives, Spotlight opens with the latest thought already expanded.
    rtl.cleanup();
    const view = rtl.render(
      room({
        project: planningProject,
        runOf: runOfStatus({ [planRunId as string]: "running" }),
        traceOf: (id) => (id === planRunId ? planSteps : []),
      }),
    );
    const q = rtl.within(view.container);
    const pTile = tile(view.container, planner.id);
    expect(pTile.getAttribute("data-state")).toBe("thinking");
    expect(pTile.className).toContain("bot-tile-live");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Spotlight Plato" }));
    });
    const spot = rtl.within(
      q.getByRole("region", { name: "Spotlight: Plato" }),
    );
    const expandedThought = spot
      .getByText(/Thought: Step 1: Have every bot sound off clearly/)
      .closest("button") as HTMLButtonElement;
    expect(expandedThought.getAttribute("aria-expanded")).toBe("true");
    expect(
      spot.getByText(/Step 2: Keep cards independent\./, { selector: "pre" }),
    ).toBeTruthy();

    // Tapping the expanded thought collapses it cleanly.
    await rtl.act(async () => {
      rtl.fireEvent.click(expandedThought);
    });
    expect(expandedThought.getAttribute("aria-expanded")).toBe("false");

    // Live thought also appears in Room chatter.
    const feed = q.getByRole("region", { name: "Room chatter" });
    expect(
      feed.querySelector('[data-chatter="thought"]')?.textContent,
    ).toContain("Step 1: Have every bot sound off clearly");

    // After planning finishes (awaiting_approval), Plato still holds its planning trace in Spotlight.
    view.rerender(
      room({
        project: { ...planningProject, status: "awaiting_approval" },
        runOf: runOfStatus({ [planRunId as string]: "succeeded" }),
        traceOf: (id) => (id === planRunId ? planSteps : []),
      }),
    );
    expect(
      rtl
        .within(q.getByRole("region", { name: "Spotlight: Plato" }))
        .getByText(/Thought: Step 1: Have every bot sound off clearly/),
    ).toBeTruthy();
  });

  test("Room chatter surfaces finished card deliverables attributed to the worker bot", () => {
    const done = card({
      id: "crd_done000001" as CardId,
      title: "Boss sound off",
      column: "complete",
      assigneeBotId: writer.id,
      outputPreview: "Hi! Writer reporting in cleanly.",
      updatedAt: 5000,
    });
    const view = rtl.render(room({ cards: [done] }));
    const feed = rtl.within(view.container).getByRole("region", {
      name: "Room chatter",
    });
    expect(feed.textContent).toContain("Writer");
    expect(feed.textContent).toContain("Hi! Writer reporting in cleanly.");
  });

  test("Room chatter renders owner/Lead chat untruncated without Because clutter and deduplicates matching trace notes", async () => {
    const ownerChat: CardNote = {
      id: "nte_owner00001" as CardNote["id"],
      projectId: roomProject.id,
      userId: f.cardNote.userId,
      author: "owner",
      text: "Please keep the todo list app self-contained with localStorage",
      reason: "Room message",
      createdAt: 4000,
    };
    const leadChat: CardNote = {
      id: "nte_lead000001" as CardNote["id"],
      projectId: roomProject.id,
      userId: f.cardNote.userId,
      author: "lead",
      botId: lead.id,
      text: "Updated the build card with localStorage guidance.",
      reason: "Lead reply",
      createdAt: 4100,
    };
    const assignNote: CardNote = {
      id: "nte_assign0001" as CardNote["id"],
      projectId: roomProject.id,
      cardId: "crd_room000001" as CardId,
      userId: f.cardNote.userId,
      author: "orchestrator",
      botId: lead.id,
      text: "Routed to Writer",
      reason: "research specialty",
      createdAt: 4200,
    };
    const dupStep = step(leadRunId as string, 0, {
      kind: "note",
      level: "info",
      text: "Updated the build card with localStorage guidance.",
    });
    const view = rtl.render(
      room({
        leadRunId,
        runOf: runOfStatus({ [leadRunId as string]: "succeeded" }),
        traceOf: (id) => (id === leadRunId ? [dupStep] : []),
        notes: [ownerChat, leadChat, assignNote],
      }),
    );
    const q = rtl.within(view.container);
    const feed = q.getByRole("region", { name: "Room chatter" });
    const items = [...feed.querySelectorAll("[data-chatter]")];
    // Duplicate trace `note` matching Lead reply is dropped; 3 distinct note rows remain.
    expect(items).toHaveLength(3);
    expect(feed.textContent).toContain("You");
    expect(feed.textContent).toContain(ownerChat.text);
    expect(feed.textContent).toContain(leadChat.text);
    // Untruncated chat lines stay wrapped (not `truncate`) even in Compact mode.
    expect(items[0]?.innerHTML).not.toContain("truncate");
    expect(items[1]?.innerHTML).not.toContain("truncate");

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Detailed" }));
    });
    expect(feed.textContent).not.toContain("Because: Room message");
    expect(feed.textContent).not.toContain("Because: Lead reply");
    expect(feed.textContent).toContain("Because: research specialty");
  });

  test("Planner-as-Lead fallback enables Talk to the room when leadBotId is unset and surfaces mapped errors", async () => {
    const noLeadProject: Project = {
      ...roomProject,
      botTeam: {
        plannerBotId: planner.id,
        workerBotIds: [writer.id],
        autoMatch: true,
      },
    };
    let mode: "invalid" | "conflict" | "ok" = "invalid";
    const client = {
      projectSetBotTeam: async () => ({ project: noLeadProject }),
      projectReplan: async () => ({ project: noLeadProject }),
      projectLeadAct: async () => {
        if (mode === "invalid") {
          throw new RpcError(ErrorCode.InvalidParams, "bad input");
        }
        if (mode === "conflict") {
          throw new RpcError(ErrorCode.Conflict, "no lead");
        }
        return { runId: leadRunId };
      },
      projectExportBoard: async () => ({ export: {} }),
    } as unknown as Parameters<typeof BotCallRoom>[0]["client"];

    // Even when a previous leadRunId is passed with no run record in store, the room stays interactive.
    const view = rtl.render(
      room({
        project: noLeadProject,
        client,
        leadRunId,
        runOf: () => undefined,
      }),
    );
    const q = rtl.within(view.container);
    const input = q.getByLabelText("Talk to the room") as HTMLInputElement;
    expect(input.disabled).toBe(false);
    expect(input.placeholder).toBe(`Ask ${planner.name} to steer the board…`);

    rtl.fireEvent.change(input, { target: { value: "Keep it tiny" } });
    const ask = q.getByRole("button", { name: "Ask" }) as HTMLButtonElement;
    expect(ask.disabled).toBe(false);

    await rtl.act(async () => {
      rtl.fireEvent.click(ask);
    });
    expect(view.container.textContent).toContain(
      "Keep your message plain text and under 1,000 characters.",
    );

    mode = "conflict";
    await rtl.act(async () => {
      rtl.fireEvent.click(ask);
    });
    expect(view.container.textContent).toContain(
      "No eligible Project Lead Bot is available for this project.",
    );

    mode = "ok";
    await rtl.act(async () => {
      rtl.fireEvent.click(ask);
    });
    expect(view.container.textContent).toContain(
      `${planner.name} is replying…`,
    );
  });

  test("CreateProjectDialog warns when no device is online in sandbox mode", async () => {
    const client = {
      projectCreate: async () => ({ project: roomProject }),
    } as unknown as Parameters<typeof CreateProjectDialog>[0]["client"];
    const view = rtl.render(
      <CreateProjectDialog
        client={client}
        bots={[planner, writer]}
        devices={[]}
        onCreated={() => undefined}
        onClose={() => undefined}
      />,
    );
    const sandboxRadio = view.container.querySelector(
      'input[value="sandbox"]',
    ) as HTMLInputElement;
    await rtl.act(async () => {
      rtl.fireEvent.click(sandboxRadio);
    });
    expect(view.container.textContent).toContain(
      "No device is online right now.",
    );
    expect(view.container.textContent).toContain("Bot Board");
  });

  test("Compact Room chatter hides watchdog and Worker matched noise until Detailed is toggled", async () => {
    const watchdogNote: CardNote = {
      id: "nte_watch00001" as CardNote["id"],
      projectId: roomProject.id,
      userId: f.cardNote.userId,
      author: "orchestrator",
      text: "watchdog: idle",
      reason: "scheduler tick",
      createdAt: 4100,
    };
    const matchedNote: CardNote = {
      id: "nte_match00001" as CardNote["id"],
      projectId: roomProject.id,
      userId: f.cardNote.userId,
      author: "orchestrator",
      botId: writer.id,
      text: "Worker matched",
      reason: "research specialty",
      createdAt: 4200,
    };
    const botReplyNote: CardNote = {
      id: "nte_reply00001" as CardNote["id"],
      projectId: roomProject.id,
      userId: f.cardNote.userId,
      author: "lead",
      botId: lead.id,
      text: "Hello from Leda!",
      reason: "Bot reply",
      createdAt: 4300,
    };
    const view = rtl.render(
      room({ notes: [watchdogNote, matchedNote, botReplyNote] }),
    );
    const q = rtl.within(view.container);
    const feed = q.getByRole("region", { name: "Room chatter" });
    expect(feed.textContent).toContain("Hello from Leda!");
    expect(feed.textContent).not.toContain("watchdog: idle");
    expect(feed.textContent).not.toContain("Worker matched");

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Detailed" }));
    });
    expect(feed.textContent).toContain("watchdog: idle");
    expect(feed.textContent).toContain("Worker matched");
  });

  test("ParticipantTile renders the bot name on its own element separate from the role/brain row", () => {
    const view = rtl.render(room());
    const l = tile(view.container, lead.id);
    const nameEl = rtl.within(l).getByText("Leda");
    expect(nameEl.textContent).toBe("Leda");
    expect(nameEl.nextElementSibling?.textContent).toContain("Lead");
    expect(nameEl.nextElementSibling?.textContent).toContain("Claude Code");
  });

  test("RoomComposer target selector and Spotlight Message button route directly to a chosen bot and light its tile", async () => {
    const calls: unknown[] = [];
    const targetedRunId = "run_writer_direct";
    const client = {
      projectSetBotTeam: async () => ({ project: roomProject }),
      projectReplan: async () => ({ project: roomProject }),
      projectLeadAct: async (
        id: string,
        instruction: string,
        botId?: string,
      ) => {
        calls.push({ id, instruction, botId });
        return { runId: targetedRunId };
      },
      projectExportBoard: async () => ({ export: {} }),
    } as unknown as Parameters<typeof BotCallRoom>[0]["client"];

    const view = rtl.render(
      room({
        client,
        runOf: runOfStatus({ [targetedRunId]: "running" }),
        traceOf: () => [],
      }),
    );
    const q = rtl.within(view.container);

    // Open Spotlight on Writer and click Message -> targets Writer cleanly
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Spotlight Writer" }));
    });
    const spot = rtl.within(
      q.getByRole("region", { name: "Spotlight: Writer" }),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(spot.getByRole("button", { name: "Message" }));
    });
    const select = q.getByLabelText("Message target") as HTMLSelectElement;
    expect(select.value).toBe(writer.id);
    const input = q.getByLabelText("Talk to the room") as HTMLInputElement;
    expect(input.placeholder).toBe(`Message ${writer.name}…`);

    await rtl.act(async () => {
      rtl.fireEvent.change(input, { target: { value: "Sound off please" } });
    });
    expect(tile(view.container, writer.id).getAttribute("data-state")).toBe(
      "listening",
    );
    expect(tile(view.container, lead.id).getAttribute("data-state")).toBe(
      "idle",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Ask" }));
    });
    expect(calls).toEqual([
      {
        id: roomProject.id,
        instruction: "Sound off please",
        botId: writer.id,
      },
    ]);
    expect(tile(view.container, writer.id).getAttribute("data-state")).toBe(
      "thinking",
    );
    expect(tile(view.container, writer.id).className).toContain(
      "bot-tile-live",
    );
    expect(tile(view.container, lead.id).getAttribute("data-state")).toBe(
      "idle",
    );
    expect(view.container.textContent).toContain(`${writer.name} is replying…`);
  });

  test("CreateProjectDialog and ProjectBotTeamPanel toggle peerReview opt-in", async () => {
    const sentCreate: unknown[] = [];
    const createClient = {
      projectCreate: async (p: unknown) => {
        sentCreate.push(p);
        return { project: roomProject };
      },
    } as unknown as Parameters<typeof CreateProjectDialog>[0]["client"];

    const dialog = rtl.render(
      <CreateProjectDialog
        client={createClient}
        bots={[planner, writer]}
        onCreated={() => undefined}
        onClose={() => undefined}
      />,
    );
    const dq = rtl.within(dialog.container);
    const peerToggle = dq.getByLabelText(
      "Require peer review before cards complete",
    ) as HTMLInputElement;
    expect(peerToggle.checked).toBe(false);
    await rtl.act(async () => {
      rtl.fireEvent.change(dq.getByLabelText("Goal"), {
        target: { value: "Say hi" },
      });
      rtl.fireEvent.click(peerToggle);
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(dq.getByRole("button", { name: "Start project" }));
    });
    expect(sentCreate).toMatchObject([
      {
        botTeam: { peerReview: true },
      },
    ]);

    rtl.cleanup();
    const sentTeam: unknown[] = [];
    const panelClient = {
      projectSetBotTeam: async (_id: string, team: unknown) => {
        sentTeam.push(team);
        return { project: roomProject };
      },
      projectReplan: async () => ({ project: roomProject }),
      projectLeadAct: async () => ({ runId: leadRunId }),
      projectExportBoard: async () => ({ export: {} }),
    } as unknown as Parameters<typeof ProjectBotTeamPanel>[0]["client"];
    const panel = rtl.render(
      <ProjectBotTeamPanel
        client={panelClient}
        project={roomProject}
        bots={roomBots}
      />,
    );
    const pq = rtl.within(panel.container);
    expect(panel.container.textContent).toContain("Peer review");
    expect(panel.container.textContent).toContain("Off");
    await rtl.act(async () => {
      rtl.fireEvent.click(pq.getByRole("button", { name: "Edit team" }));
    });
    const panelToggle = pq.getByLabelText(
      "Require peer review before cards complete",
    ) as HTMLInputElement;
    expect(panelToggle.checked).toBe(false);
    await rtl.act(async () => {
      rtl.fireEvent.click(panelToggle);
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(pq.getByRole("button", { name: "Save team" }));
    });
    expect(sentTeam[0]).toMatchObject({ peerReview: true });
  });

  test("CreateProjectDialog shows Hub (this server) in Device Folder mode, auto-selects sole online device, and submits it", async () => {
    const sent: unknown[] = [];
    const client = {
      projectCreate: async (p: unknown) => {
        sent.push(p);
        return { project: botsProject };
      },
    } as unknown as Parameters<typeof CreateProjectDialog>[0]["client"];
    const hubDevice = {
      ...f.pc,
      id: "dev_hubserver1" as typeof f.pc.id,
      name: "Hub (this server)",
      status: "online" as const,
    };
    const offlineLaptop = {
      ...f.vm,
      id: "dev_offlinelap1" as typeof f.vm.id,
      name: "Laptop",
      status: "offline" as const,
    };
    const view = rtl.render(
      <CreateProjectDialog
        client={client}
        bots={[planner, writer]}
        devices={[hubDevice, offlineLaptop]}
        onCreated={() => undefined}
        onClose={() => undefined}
      />,
    );
    const q = rtl.within(view.container);
    const folderRadio = view.container.querySelector(
      'input[value="device-folder"]',
    ) as HTMLInputElement;
    await rtl.act(async () => {
      rtl.fireEvent.click(folderRadio);
    });
    const deviceSelect = q.getByLabelText(
      "Device that holds the folder",
    ) as HTMLSelectElement;
    expect(deviceSelect.value).toBe(hubDevice.id);
    expect(deviceSelect.textContent).toContain("Hub (this server)");
    expect(deviceSelect.textContent).toContain("Laptop (offline)");
    expect(view.container.textContent).not.toContain(
      "No device is online right now.",
    );

    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Goal"), {
        target: { value: "Minimalist todoist app" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Start project" }));
    });
    expect(sent).toMatchObject([
      {
        goal: "Minimalist todoist app",
        workspace: { kind: "device-folder", deviceId: hubDevice.id },
        mode: "bots",
      },
    ]);
  });

  test("Live Room renders Plan ready planner note untruncated in Compact mode without Because clutter", () => {
    const planNote: CardNote = {
      id: "nte_plan0001" as CardNote["id"],
      projectId: roomProject.id,
      userId: f.cardNote.userId,
      author: "planner",
      botId: planner.id,
      text: "Proposed plan (2 steps): 1. Build timer UI (Writer) · 2. Add tests (Writer)",
      reason: "Plan ready",
      createdAt: 4_500,
    };
    const view = rtl.render(room({ notes: [planNote] }));
    const q = rtl.within(view.container);
    const feed = q.getByRole("region", { name: "Room chatter" });
    const items = [...feed.querySelectorAll("[data-chatter]")];
    expect(items).toHaveLength(1);
    expect(feed.textContent).toContain(planner.name);
    expect(feed.textContent).toContain(planNote.text);
    expect(feed.textContent).not.toContain("Because: Plan ready");
    expect(items[0]?.innerHTML).not.toContain("truncate");
  });
});
