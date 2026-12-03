/**
 * A Project Mode board built from the fake hub's fixtures (P-11), for U-39's tests and the
 * visual proof.
 *
 * `@bokybot/protocol/testing` ships one project, one card and one note so the protocol
 * round-trips; a board needs a card in every column, so these derive more from those fixtures
 * rather than inventing a parallel shape. Nothing here is shipped.
 */
import type { Card, CardNote, Project } from "@bokybot/protocol";
import { CardId, ProjectId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";

const cardId = (body: string) => CardId.parse(`crd_${body}`);

/** A card on the fixture project, with everything but the listed fields from `f.card`. */
function card(
  id: string,
  title: string,
  column: Card["column"],
  tier: Card["tier"],
  extra: Partial<Card> = {},
): Card {
  return {
    ...f.card,
    id: cardId(id),
    title,
    column,
    tier,
    ...extra,
  };
}

/** The open project: running on the Hub's own host (no `workspace.deviceId`). */
export const project: Project = f.project;

/** A second project still waiting for the owner's approval, so the list has two rows. */
export const awaitingProject: Project = {
  ...f.project,
  id: ProjectId.parse("prj_budget01"),
  goal: "Track the household budget month by month.",
  status: "awaiting_approval",
  createdAt: f.project.createdAt + 1_000,
  updatedAt: f.project.createdAt + 1_000,
};

/** The board's ready card; P-11's live event is what moves it to In Progress. */
export const readyCard: Card = card(
  "list0001",
  "Task list view",
  "ready",
  "medium",
  {
    description: "The single page that lists tasks.",
    doneWhen: "The page lists every task in the database.",
  },
);

/** One card per column, plus a second Complete card: 2 of 6 Complete, 33%. */
export const boardCards: readonly Card[] = [
  card("db0001", "Set up the database", "blocked", "low", {
    description: "A SQLite file with a tasks table.",
    doneWhen: "A migration creates the tasks table.",
  }),
  readyCard,
  card("add0001", "Add a task", "in_progress", "medium", {
    description: "A form and an endpoint to add a task.",
    doneWhen: "A new task appears at the end of the list.",
  }),
  card("delete01", "Delete a task", "for_review", "low", {
    description: "Remove a task by id.",
    doneWhen: "A deleted task no longer appears after a reload.",
  }),
  card("stack001", "Choose the stack", "complete", "low", {
    description: "Pick the language, framework and database.",
    doneWhen: "The choice is written in the README.",
  }),
  card("goal0001", "Write the goal down", "complete", "trivial", {
    description: "A short statement of what the project is.",
    doneWhen: "The goal is in the project notes.",
  }),
];

/** The fixture note: an orchestrator decision with its reason. */
export const note: CardNote = f.cardNote;

/** One card with an HTML-looking title: model output must never become markup (INV-21). */
export const htmlCard: Card = card(
  "html0001",
  '<img src=x onerror="alert(1)">',
  "ready",
  "low",
  {
    description: "A hostile title.",
    doneWhen: "It never runs.",
  },
);

/** The ready card after `card.updated` moved it to In Progress (P-11's live event). */
export const movedCard: Card = { ...readyCard, column: "in_progress" };

export const movedCardEvent = {
  type: "card.updated",
  data: { card: movedCard },
} as const;

/** U-41: the decision a card waits on, so a test can find its field by its label. */
export const decisionQuestion = "SQLite or Postgres for a one-page app?";

/**
 * U-41: one card per kind of "needs you" ask (H-77). The secret and the approval point at the
 * fixtures' pending `secretRequest` and `approval` by id, as P-11's `needsYou` does.
 */
export const decisionCard: Card = card(
  "ask00001",
  "Which database?",
  "blocked",
  "low",
  {
    needsYou: { kind: "decision", question: decisionQuestion },
  },
);
export const secretCard: Card = card(
  "key00001",
  "Connect the email API",
  "blocked",
  "medium",
  {
    needsYou: { kind: "secret", requestId: f.secretRequest.id },
  },
);
export const approvalCard: Card = card(
  "run00001",
  "Run the migration",
  "in_progress",
  "medium",
  {
    needsYou: { kind: "approval", approvalId: f.approval.id },
  },
);
export const needsYouCards: readonly Card[] = [
  decisionCard,
  secretCard,
  approvalCard,
];
