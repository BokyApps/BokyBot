/**
 * U-39/U-41/U-42/U-40: the Project Mode screens — the board and its empty state, the same
 * screen inside the app shell, the controls with each "needs you" ask and a plan waiting for
 * approval, and a project's own team beside where its work went (RF-17 scenario module).
 */
import {
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import type { CardColumn, Project } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import {
  CardDetail,
  type CardDetailView,
} from "../../src/projects/CardDetail.tsx";
import {
  type ProjectActions,
  ProjectControls,
} from "../../src/projects/ProjectControls.tsx";
import { ProjectsPanel } from "../../src/projects/ProjectsPanel.tsx";
import {
  type ProjectTeamClient,
  ProjectTeamPanel,
  TierUsageBars,
} from "../../src/projects/ProjectTeamPanel.tsx";
import {
  awaitingProject,
  boardCards,
  needsYouCards,
  project as projectFixture,
  note as projectNote,
} from "../project-board.ts";
import {
  inheritedProject,
  overridingProject,
  ownerTeam,
  projectTurns,
  providers as teamProviders,
  tierBoard,
} from "../project-team.ts";
import { devices } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/** U-39: a store seeded with the board fixtures, so the Projects screen renders from the SDK. */
function projectsClient(): HubClient {
  const state: HubState = {
    ...initialState,
    lastSeq: 42,
    devices: Object.fromEntries(devices.map((d) => [d.id as string, d])),
    projects: {
      [projectFixture.id]: projectFixture,
      [awaitingProject.id]: awaitingProject,
    },
    cards: Object.fromEntries(boardCards.map((c) => [c.id as string, c])),
    cardNotes: { [projectNote.id]: projectNote },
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
  } as unknown as HubClient;
}

/** U-41: the Projects panel with its controls; static, so the actions are never called. */
function controlsScreen(
  open: Project,
  limits: Partial<Project["limits"]>,
): string {
  const project = { ...open, limits: { ...open.limits, ...limits } };
  const cards = [...needsYouCards, ...boardCards].map((c) => ({
    ...c,
    projectId: project.id,
  }));
  return renderToStaticMarkup(
    <section className="p-4">
      <ProjectsPanel
        owner
        projects={[projectFixture, awaitingProject]}
        selected={project}
        cards={cards}
        notes={[projectNote]}
        onSelect={() => {}}
        controls={
          <ProjectControls
            project={project}
            cards={cards}
            approvals={{ [f.approval.id]: f.approval }}
            secretRequests={{ [f.secretRequest.id]: f.secretRequest }}
            actions={{} as ProjectActions}
          />
        }
      />
    </section>,
  );
}

/** No socket: the team panel's calls are never made in a static render. */
const noProjectTeam: ProjectTeamClient = {
  providerList: () => new Promise<never>(() => {}),
  providerTest: () => new Promise<never>(() => {}),
  projectSetTeam: () => new Promise<never>(() => {}),
};

/** U-42's two pieces, on the fixtures their tests use, in the shell's padded wrapper. */
function projectTeamScreen(project: typeof overridingProject): string {
  return renderToStaticMarkup(
    <section className="p-4 flex flex-col gap-6">
      <TierUsageBars cards={tierBoard} turnsByTier={projectTurns} />
      <ProjectTeamPanel
        client={noProjectTeam}
        project={project}
        team={ownerTeam}
        initialProviders={teamProviders}
      />
    </section>,
  );
}

/**
 * U-40: the card detail, one screen per board column. Every card carries a diff and review
 * notes; In Progress, For Review and Complete cards also carry a run, while Blocked and Ready
 * ones have not run and show the "not run yet" state. The diff and the review note carry HTML-looking payloads
 * (`proof-check.ts` asserts they reach the page escaped, never as tags).
 */
const CARD_DIFF = [
  "--- a/src/login.ts",
  "+++ b/src/login.ts",
  "@@ -4,6 +4,9 @@ export function login(email, password) {",
  "   const user = findByEmail(email);",
  "-  if (!user) return { ok: false };",
  '+  if (!user) return { ok: false, reason: "no-such-user" };',
  "+  if (!verify(password, user.hash)) {",
  '+    return { ok: false, reason: "wrong-password" };',
  "+  }",
  "   return { ok: true, user };",
].join("\n");

function cardDetailScreen(column: CardColumn): string {
  const reviewed = column === "for_review" || column === "complete";
  const active = column === "in_progress" || reviewed;
  const card: CardDetailView = {
    ...f.card,
    title: "Build the login form",
    description:
      "An email and password form, with the error states spelled out.",
    column,
    tier: "medium",
    doneWhen: "A test proves a wrong password is refused.",
    reviewNotes:
      "One more test needed: the empty-password path. <b>not markup</b>",
    diff: CARD_DIFF,
    ...(reviewed
      ? {
          doneWhenResult: {
            passed: column === "complete",
            // Match the verdict: a passing card is green, a failing one names the gap.
            detail:
              column === "complete"
                ? "12 tests green."
                : "The empty-password path is untested.",
          },
        }
      : {}),
  };
  const trace = active
    ? {
        runId: f.run.id,
        // An In Progress card's run is still going; a reviewed card's has ended.
        run: {
          ...f.run,
          status: column === "in_progress" ? "running" : "succeeded",
        } as const,
        steps: f.traceSteps,
      }
    : undefined;
  return renderToStaticMarkup(
    <CardDetail
      card={card}
      trace={trace}
      devices={[f.pc, f.vm, f.phone]}
      onClose={() => {}}
    />,
  );
}

export const projectScreens: readonly Screen[] = [
  // U-39: the Project Mode screen. The board with all five columns, and the empty state; the
  // same screen inside the app shell so the sixth tab is checked for overflow at 390 px.
  // The bare panels sit in the shell's padded wrapper (`p-4`, as in App.tsx), not flush.
  {
    name: "projects",
    tab: "projects",
    render: () =>
      renderToStaticMarkup(
        <section className="p-4">
          <ProjectsPanel
            owner
            projects={[projectFixture, awaitingProject]}
            selected={projectFixture}
            cards={boardCards}
            notes={[projectNote]}
            onSelect={() => {}}
          />
        </section>,
      ),
  },
  {
    name: "projects-empty",
    tab: "projects",
    render: () =>
      renderToStaticMarkup(
        <section className="p-4">
          <ProjectsPanel
            owner
            projects={[]}
            selected={undefined}
            cards={[]}
            notes={[]}
            onSelect={() => {}}
          />
        </section>,
      ),
  },
  {
    name: "projects-tab",
    tab: "projects",
    render: () =>
      renderToStaticMarkup(
        <App client={projectsClient()} initialTab="projects" />,
      ),
  },
  // U-41: the controls inside the open project's board: a running project with a token cap set
  // and one card for each kind of "needs you" ask, then a plan waiting for approval.
  {
    name: "projects-controls",
    tab: "projects",
    render: () => controlsScreen(projectFixture, { tokenCap: 250_000 }),
  },
  {
    name: "projects-controls-approve",
    tab: "projects",
    render: () => controlsScreen(awaitingProject, {}),
  },
  // U-42: a project's own team beside where its work went. One project differs from the
  // owner's team in two slots ("This project"), the other still matches it ("Your team").
  {
    name: "project-team",
    tab: "projects",
    render: () => projectTeamScreen(overridingProject),
  },
  {
    name: "project-team-inherited",
    tab: "projects",
    render: () => projectTeamScreen(inheritedProject),
  },
];

/** U-40's five card-detail states, one per board column (kept in the proof's old order). */
export const cardDetailScreens: readonly Screen[] = [
  {
    name: "card-detail-blocked",
    tab: "projects",
    render: () => cardDetailScreen("blocked"),
  },
  {
    name: "card-detail-ready",
    tab: "projects",
    render: () => cardDetailScreen("ready"),
  },
  {
    name: "card-detail-in-progress",
    tab: "projects",
    render: () => cardDetailScreen("in_progress"),
  },
  {
    name: "card-detail-for-review",
    tab: "projects",
    render: () => cardDetailScreen("for_review"),
  },
  {
    name: "card-detail-complete",
    tab: "projects",
    render: () => cardDetailScreen("complete"),
  },
];
