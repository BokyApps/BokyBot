/**
 * U-41: Project Mode's controls — approve the plan, pause, resume, stop (one confirm), answer a
 * "needs you" card, change a card's tier, add a card, set or clear the token cap, and export
 * the code beside the warning that card folders are untrusted (H-72).
 *
 * A view over P-11's `Project` and `Card`: the Projects tab mounts it inside U-39's board with
 * the client as `actions`, and tests pass a recorder. A card's `needsYou` names a secret request
 * or an approval by id, so the store's records of both come in too: a secret ask opens U-33's
 * masked card (never a plain field) and a tool-call ask U-14's approval card, which answers with
 * `approval.respond` and the call's own `argsHash` (never `card.answer`). Every model string is a
 * React text child, never markup (INV-21), and a failure shows a fixed sentence, never the Hub's
 * error text (AGENTS.md §4).
 */
import {
  ClientError,
  type HubClient,
  needsUserConfirmation,
} from "@bokybot/client";
import {
  type Approval,
  CARD_ANSWER_MAX,
  CARD_TEXT_MAX,
  type Card,
  DevTier,
  LIMITS,
  needsYouQueue,
  type Project,
  type SecretRequest,
} from "@bokybot/protocol";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import {
  ApprovalCard,
  approvalRespondParams,
  decisionErrorText,
  REAUTH_UNAVAILABLE,
} from "../chat/ApprovalCard.tsx";
import {
  CONFIRM_CANCELLED,
  CONFIRM_UNAVAILABLE,
  DESTRUCTIVE_REASON,
  useApprovalConfirm,
} from "../chat/approval-confirm.ts";
import { Reauth } from "../settings/AccountPanel.tsx";
import type { AuthApi } from "../settings/auth-api.ts";
import { visible } from "../shared/text.ts";
import {
  SecretCard,
  secretAnswerText,
  secretErrorText,
} from "../vault/SecretCard.tsx";
import { limitsWithTokenCap, parseTokenCap } from "./project-controls.ts";
import {
  CARD_FOLDERS_UNTRUSTED,
  CONTROL_FAILED,
  projectFolder,
} from "./projects.ts";

/** The client calls the controls make; the real `HubClient` is one. */
export type ProjectActions = Pick<
  HubClient,
  | "projectApprovePlan"
  | "projectPause"
  | "projectResume"
  | "projectStop"
  | "projectExport"
  | "projectAddCard"
  | "projectSetLimits"
  | "cardSetTier"
  | "cardAnswer"
  | "approvalRespond"
  | "secretSubmit"
  | "secretCancel"
> &
  Partial<Pick<HubClient, "cardAccept">>;

export interface ProjectControlsProps {
  project: Project;
  /** The project's cards, oldest first. */
  cards: readonly Card[];
  /** The store's approvals and secret requests by id: what a "needs you" card points at. */
  approvals: Readonly<Record<string, Approval>>;
  secretRequests: Readonly<Record<string, SecretRequest>>;
  actions: ProjectActions;
  /**
   * The session's sign-in actions, so a destructive approval on the board asks the person
   * to confirm it's them, like the one in the chat (SEC-30, T3.09). Without it the card
   * cannot approve a destructive call.
   */
  auth?: { api: AuthApi; totp: boolean } | undefined;
  /** Render the slim inline bar, only Needs you, only secondary settings, or everything (default). */
  section?: "bar" | "needsYou" | "advanced" | "all" | undefined;
  /** Opens a card's detail drawer (for inspecting a deliverable awaiting owner sign-off). */
  onOpenCard?: ((cardId: string) => void) | undefined;
}

const STILL_SENDING = "Still sending the last control. Try again.";
const INVALID_TEXT =
  "The Hub won't take that text: keep it plain and within the length limit.";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const danger =
  "min-h-11 rounded-card bg-danger px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const barPrimary =
  "min-h-8 rounded-card bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-60";
const barSecondary =
  "min-h-8 rounded-card border border-border px-2.5 py-1 text-xs text-fg disabled:opacity-60";
const barDanger =
  "min-h-8 rounded-card bg-danger px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-60";
const box =
  "flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-3 text-sm";
const select =
  "min-h-11 rounded-card border border-border bg-bg px-2 py-1 text-sm text-fg";
/** Text that may be one long word wraps rather than widening the page (390 px). */
const wraps = "min-w-0 wrap-anywhere";

/** A model's line breaks are refused by P-11, so the owner's are flattened before sending. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * A fixed sentence for a failed control; a client-side refusal says what to change. A
 * non-`ClientError` rejection (including `null`/`undefined`) must not be read as a
 * refusal: reading `.kind` off it would throw inside this catch and leave the control
 * stuck with no message (U-41 review).
 */
function failed(e: unknown): string {
  return e instanceof ClientError && e.kind === "invalid"
    ? INVALID_TEXT
    : CONTROL_FAILED;
}

export function ProjectControls({
  project,
  cards,
  approvals,
  secretRequests,
  actions,
  auth,
  section = "all",
  onOpenCard,
}: ProjectControlsProps) {
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ at: string; message: string }>();
  const [stopping, setStopping] = useState(false);
  // The cap field mirrors the project's cap, but a later `project.updated` (another device,
  // or H-76 pausing at the cap) must refresh it, or Save would resend the stale value
  // (U-41 review). Reset only when the server value changes, so half-typed input survives an
  // unrelated update. Derived state in a render, not a ref: a ref written here would keep the
  // new server cap even if React threw this render away, leaving the field stale.
  const serverCap = String(project.limits.tokenCap ?? "");
  const [cap, setCap] = useState(serverCap);
  const [prevServerCap, setPrevServerCap] = useState(serverCap);
  if (prevServerCap !== serverCap) {
    setPrevServerCap(serverCap);
    setCap(serverCap);
  }
  const [exported, setExported] = useState<{ path: string; sha: string }>();

  /**
   * Runs one control. One at a time, so a double tap still sends its method once; a returned
   * string is a refusal to show where the control is (`at`).
   */
  const run = async (
    at: string,
    act: () => Promise<string | undefined>,
    explain: (e: unknown) => string = failed,
  ): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const refused = await act();
      if (refused) setError({ at, message: refused });
      return refused === undefined;
    } catch (e) {
      setError({ at, message: explain(e) });
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const done = async (p: Promise<unknown>) => {
    await p;
    return undefined;
  };
  const alert = (at: string) =>
    error?.at === at ? (
      <p role="alert" className="text-sm text-danger">
        {error.message}
      </p>
    ) : null;

  const projectId = project.id;
  const { status } = project;
  // A stopped or complete project takes no more steering; its code can still be exported.
  const live = status !== "stopped" && status !== "complete";
  // H-81's order: security, then approval, then decision, then question. Answering
  // one item sends one call, so a batch is worked through item by item (U-43).
  const waiting = needsYouQueue(cards).filter(
    (c): c is Card & { needsYou: NonNullable<Card["needsYou"]> } =>
      c.needsYou !== undefined,
  );

  const saveCap = (tokenCap: number | undefined) =>
    run("cap", () =>
      done(
        actions.projectSetLimits({
          projectId,
          limits: limitsWithTokenCap(project.limits, tokenCap),
        }),
      ),
    );

  const isBar = section === "bar";
  const isNeedsYou = section === "needsYou";
  const btnPrimary = isBar ? barPrimary : primary;
  const btnSecondary = isBar ? barSecondary : secondary;
  const btnDanger = isBar ? barDanger : danger;
  const showBar = section === "all" || section === "bar";
  const showNeedsYou = section === "all" || section === "needsYou";
  const showAdvanced = section === "all" || section === "advanced";

  const stopConfirm = stopping ? (
    <div
      role="alertdialog"
      aria-label="Stop the project?"
      className="flex flex-col gap-2 rounded-card border border-danger bg-bg p-3 text-sm"
    >
      <p>
        Stop the project? Every run in it is cancelled and nothing starts after.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={danger}
          disabled={busy}
          onClick={() => {
            if (inFlight.current) {
              setError({ at: "run", message: STILL_SENDING });
              return;
            }
            void run("run", () =>
              done(actions.projectStop({ projectId })),
            ).then((sent) => {
              if (sent) setStopping(false);
            });
          }}
        >
          Yes, stop everything
        </button>
        <button
          type="button"
          className={secondary}
          onClick={() => {
            setStopping(false);
            setError((e) => (e?.at === "run" ? undefined : e));
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  ) : null;

  const lifecycleButtons =
    live && status !== "planning" ? (
      <div className="flex flex-wrap items-center gap-2">
        {status === "awaiting_approval" ||
        cards.some((c) => c.held === true) ? (
          <button
            type="button"
            className={btnPrimary}
            disabled={busy}
            onClick={() =>
              run("run", () => done(actions.projectApprovePlan({ projectId })))
            }
          >
            Approve plan
          </button>
        ) : null}
        {status === "running" ? (
          <button
            type="button"
            className={btnSecondary}
            disabled={busy}
            onClick={() =>
              run("run", () => done(actions.projectPause({ projectId })))
            }
          >
            Pause
          </button>
        ) : null}
        {status === "paused" ? (
          <button
            type="button"
            className={btnSecondary}
            disabled={busy}
            onClick={() =>
              run("run", () => done(actions.projectResume({ projectId })))
            }
          >
            Resume
          </button>
        ) : null}
        {status === "running" || status === "paused" ? (
          <button
            type="button"
            className={btnDanger}
            disabled={busy || stopping}
            onClick={() => setStopping(true)}
          >
            Stop
          </button>
        ) : null}
      </div>
    ) : null;

  const needsYouSection =
    live && waiting.length > 0 ? (
      <div className={box}>
        <h3 className="font-medium">Needs you</h3>
        <ul className="flex flex-col gap-3">
          {waiting.map((card) => (
            <li key={card.id} className="flex min-w-0 flex-col gap-2">
              <p className={`font-medium ${wraps}`} dir="auto">
                {card.title}
              </p>
              <NeedsYouControl
                card={card}
                approval={
                  card.needsYou.kind === "approval"
                    ? approvals[card.needsYou.approvalId]
                    : undefined
                }
                request={
                  card.needsYou.kind === "secret"
                    ? secretRequests[card.needsYou.requestId]
                    : undefined
                }
                busy={busy}
                error={error?.at === card.id ? error.message : undefined}
                run={run}
                actions={actions}
                auth={auth}
                onOpenCard={onOpenCard}
              />
            </li>
          ))}
        </ul>
      </div>
    ) : null;

  if (isBar) {
    if (!lifecycleButtons && !stopConfirm && error?.at !== "run") return null;
    return (
      <div className="flex min-w-0 flex-col items-end gap-2">
        {lifecycleButtons}
        {stopConfirm}
        {alert("run")}
      </div>
    );
  }
  if (isNeedsYou) return needsYouSection;

  return (
    <section
      aria-label={
        section === "advanced"
          ? "Project advanced controls"
          : "Project controls"
      }
      className="flex min-w-0 flex-col gap-3"
    >
      {/* No control matches `planning`, so the box would show only its heading; hide it until
          the plan is written and there is something to steer (U-41 review). */}
      {showBar && lifecycleButtons ? (
        <div className={box}>
          <h3 className="font-medium">Controls</h3>
          {lifecycleButtons}
          {stopConfirm}
          {alert("run")}
        </div>
      ) : null}

      {/* A stopped or complete project's left-over `needsYou` card is stale: the Hub refuses
          its answer with the generic failure, so hide it rather than offer a dead control
          (U-41 review). */}
      {showNeedsYou ? needsYouSection : null}

      {/* Export is the only way the code leaves; keep it under an Advanced disclosure for simplicity. */}
      {showAdvanced &&
      (section === "all" || project.workspace.kind !== "board") ? (
        <details className={box}>
          <summary className="cursor-pointer font-medium">
            Advanced: Export the code
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            <p className={`text-muted ${wraps}`}>{CARD_FOLDERS_UNTRUSTED}</p>
            <div>
              <button
                type="button"
                className={primary}
                // Until the plan is written, main holds only H-72's empty first commit: nothing to
                // export. It stays empty while the plan waits for approval, so disable it then too
                // (U-41 review).
                disabled={
                  busy ||
                  status === "planning" ||
                  status === "awaiting_approval"
                }
                onClick={() =>
                  run("export", async () => {
                    // Clear the previous notice first: a failed re-export must not leave the old
                    // path and SHA beside the failure alert (U-41 review).
                    setExported(undefined);
                    const result = await actions.projectExport({ projectId });
                    setExported(result);
                    return undefined;
                  })
                }
              >
                Export code
              </button>
            </div>
            {exported ? (
              <p role="status" className={wraps}>
                Exported <code>main</code> at{" "}
                <code>{exported.sha.slice(0, 12)}</code> to{" "}
                <code className="break-all">
                  {projectFolder(projectId)}/{exported.path}
                </code>
                . Copy that file out and <code>git clone</code> it.
              </p>
            ) : null}
            {alert("export")}
          </div>
        </details>
      ) : null}

      {showAdvanced && live ? (
        <>
          {/* Off by default; reaching it pauses the project (H-76). Empty means no cap. */}
          <form
            className={box}
            onSubmit={(e) => {
              e.preventDefault();
              const parsed = parseTokenCap(cap);
              if (parsed.ok) void saveCap(parsed.tokenCap);
              else setError({ at: "cap", message: parsed.error });
            }}
          >
            <h3 className="font-medium">Token cap</h3>
            <p className="text-muted">
              {project.limits.tokenCap === undefined
                ? "No token cap: the project runs until its run budget is spent."
                : `Pauses at ${project.limits.tokenCap.toLocaleString("en")} tokens.`}
            </p>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-muted">
                Token cap (empty: none)
              </span>
              {/* Text, not `type="number"`: a number field hands back "" for "12abc", which
                  would read as clearing the cap. The parser sees exactly what was typed. */}
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                className={input}
                value={cap}
                onChange={(e) => setCap(e.target.value)}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className={primary} disabled={busy}>
                Save cap
              </button>
              {project.limits.tokenCap !== undefined ? (
                <button
                  type="button"
                  className={secondary}
                  disabled={busy}
                  onClick={async () => {
                    if (await saveCap(undefined)) setCap("");
                  }}
                >
                  Clear cap
                </button>
              ) : null}
            </div>
            {alert("cap")}
          </form>

          {/* The owner adds to the plan (H-60, H-74). The cards themselves are on the
              board above, where each one carries its tier (U-40), so this box does not
              repeat the board. */}
          <div className={box}>
            <h3 className="font-medium">Add a card</h3>
            <AddCard
              projectId={projectId}
              busy={busy}
              run={run}
              actions={actions}
            />
            {alert("cards")}
          </div>
        </>
      ) : null}
    </section>
  );
}

type Run = (
  at: string,
  act: () => Promise<string | undefined>,
  explain?: (e: unknown) => string,
) => Promise<boolean>;

/** The control a "needs you" card calls for, one per kind of ask (H-77). */
function NeedsYouControl({
  card,
  approval,
  request,
  busy,
  error,
  run,
  actions,
  auth,
  onOpenCard,
}: {
  card: Card & { needsYou: NonNullable<Card["needsYou"]> };
  approval: Approval | undefined;
  request: SecretRequest | undefined;
  busy: boolean;
  error: string | undefined;
  run: Run;
  actions: ProjectActions;
  auth?: { api: AuthApi; totp: boolean } | undefined;
  onOpenCard?: ((cardId: string) => void) | undefined;
}): ReactNode {
  const ask = card.needsYou;
  // SEC-30 (T3.09): a destructive approval asks the person to confirm it's them before it
  // goes out, on the board as much as in the chat.
  const confirm = useApprovalConfirm();
  const notYet = (
    <p className="text-muted">Waiting for the request to reach this device.</p>
  );
  switch (ask.kind) {
    // H-81: a planning pass's clarifying question is answered the same way.
    case "decision":
      return card.column === "for_review" ? (
        <OwnerReviewControl
          card={card}
          question={ask.question}
          busy={busy}
          error={error}
          run={run}
          actions={actions}
          onOpenCard={onOpenCard}
        />
      ) : (
        <DecisionControl
          card={card}
          question={ask.question}
          busy={busy}
          error={error}
          run={run}
          actions={actions}
        />
      );
    case "question":
      return (
        <DecisionControl
          card={card}
          question={ask.question}
          recommended={ask.recommended}
          busy={busy}
          error={error}
          run={run}
          actions={actions}
        />
      );
    case "secret":
      // U-33's masked card: the value goes into `secret.submit` and nowhere else. Like an
      // approval, show the store's request only when it belongs to this card's own run, so a
      // model-written title can't route a key to another run's ask (U-41 review).
      return request !== undefined && request.runId === card.runId ? (
        <SecretCard
          request={request}
          busy={busy}
          error={error}
          onSubmit={(r, answer) =>
            run(
              card.id,
              async () => {
                const result = await actions.secretSubmit(
                  "secret" in answer
                    ? { requestId: r.id, secret: answer.secret }
                    : {
                        requestId: r.id,
                        values: answer.values,
                        ...(answer.expiresIn !== undefined
                          ? { expiresIn: answer.expiresIn }
                          : {}),
                      },
                );
                return secretAnswerText(r, "submit", result);
              },
              secretErrorText,
            )
          }
          onCancel={(r) =>
            run(
              card.id,
              async () => {
                return secretAnswerText(
                  r,
                  "cancel",
                  await actions.secretCancel(r.id),
                );
              },
              secretErrorText,
            )
          }
        />
      ) : (
        notYet
      );
    case "approval":
      // U-14's card: `approval.respond` with the call's own argsHash, never `card.answer`.
      // A card names its approval by id, but the approval is the store's record: show it only
      // when it belongs to this card's own run, so a model-written title can never point at
      // another run's call (U-41 review).
      if (approval === undefined || approval.runId !== card.runId)
        return notYet;
      if (confirm.asking && auth) {
        // The app's "confirm it's you": a passkey asks the operating system (a biometric
        // on a phone), a password is the fallback.
        return (
          <Reauth
            api={auth.api}
            totp={auth.totp}
            reason={DESTRUCTIVE_REASON}
            onDone={confirm.done}
          />
        );
      }
      return (
        <ApprovalCard
          approval={approval}
          busy={busy}
          error={error}
          onRespond={(a, decision, scope) =>
            run(
              card.id,
              async () => {
                // SEC-30 (T3.09): a destructive call is approved only after the person
                // confirmed it's them. A denial is never held back.
                if (needsUserConfirmation(a, decision)) {
                  if (!auth) return CONFIRM_UNAVAILABLE;
                  const ok = await confirm.ask(DESTRUCTIVE_REASON);
                  if (!ok) return CONFIRM_CANCELLED;
                }
                await actions.approvalRespond(
                  approvalRespondParams(a, decision, scope),
                );
                return undefined;
              },
              // No step-up for the "always" scope here: an "Always" that needs a fresh
              // sign-in says so in the failure below. The destructive question is another
              // thing: it asks before the call goes out.
              (e) => decisionErrorText(e) ?? REAUTH_UNAVAILABLE,
            )
          }
        />
      );
  }
}

/** A short, non-secret decision (`card.answer`): it never approves a call (H-77). */
function DecisionControl({
  card,
  question,
  recommended,
  busy,
  error,
  run,
  actions,
}: {
  card: Card;
  question: string;
  recommended?: string | undefined;
  busy: boolean;
  error: string | undefined;
  run: Run;
  actions: ProjectActions;
}) {
  const [answer, setAnswer] = useState("");
  const rec = recommended ? flat(recommended).slice(0, CARD_ANSWER_MAX) : "";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const text = flat(answer);
    const sent = await run(card.id, async () => {
      if (text === "") return "Type a short answer first.";
      await actions.cardAnswer({ cardId: card.id, answer: text });
      return undefined;
    });
    if (sent) setAnswer("");
  };
  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <label className="flex flex-col gap-1">
        <span className={wraps} dir="auto">
          {visible(question)}
        </span>
        <input
          type="text"
          className={input}
          value={answer}
          maxLength={CARD_ANSWER_MAX}
          onChange={(e) => setAnswer(e.target.value)}
        />
      </label>
      {rec !== "" ? (
        <p
          className={`rounded-card border border-border bg-bg px-2.5 py-1.5 text-xs text-muted ${wraps}`}
          dir="auto"
        >
          <span className="font-medium text-fg">Recommended:</span>{" "}
          {visible(recommended ?? "")}
        </p>
      ) : null}
      <p className="text-xs text-muted">
        A short answer only. A key or password is asked for on its own card.
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primary} disabled={busy}>
          Answer
        </button>
        {rec !== "" ? (
          <button
            type="button"
            className={secondary}
            disabled={busy}
            onClick={() =>
              void run(card.id, async () => {
                await actions.cardAnswer({ cardId: card.id, answer: rec });
                return undefined;
              })
            }
          >
            Use recommended
          </button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** Board deliverable awaiting owner sign-off (Accept, Inspect, or Request changes). */
function OwnerReviewControl({
  card,
  question,
  busy,
  error,
  run,
  actions,
  onOpenCard,
}: {
  card: Card;
  question: string;
  busy: boolean;
  error: string | undefined;
  run: Run;
  actions: ProjectActions;
  onOpenCard?: ((cardId: string) => void) | undefined;
}) {
  const [feedback, setFeedback] = useState("");
  const submitChanges = async (e: FormEvent) => {
    e.preventDefault();
    const text = flat(feedback);
    const sent = await run(card.id, async () => {
      if (text === "") return "Describe what to change first.";
      await actions.cardAnswer({ cardId: card.id, answer: text });
      return undefined;
    });
    if (sent) setFeedback("");
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className={wraps} dir="auto">
        {visible(question)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {actions.cardAccept ? (
          <button
            type="button"
            className={primary}
            disabled={busy}
            onClick={() =>
              void run(card.id, async () => {
                await actions.cardAccept?.(card.id);
                return undefined;
              })
            }
          >
            Accept deliverable
          </button>
        ) : null}
        {onOpenCard ? (
          <button
            type="button"
            className={secondary}
            onClick={() => onOpenCard(card.id)}
          >
            Inspect deliverable
          </button>
        ) : null}
      </div>
      <form className="flex flex-col gap-2" onSubmit={submitChanges}>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted">Request changes</span>
          <input
            type="text"
            aria-label="Request changes"
            placeholder="Describe what to revise…"
            className={input}
            value={feedback}
            maxLength={CARD_ANSWER_MAX}
            onChange={(e) => setFeedback(e.target.value)}
          />
        </label>
        <div>
          <button type="submit" className={secondary} disabled={busy}>
            Request changes
          </button>
        </div>
      </form>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The owner adds a card to the plan; the Hub checks every field again (H-60). */
function AddCard({
  projectId,
  busy,
  run,
  actions,
}: {
  projectId: Project["id"];
  busy: boolean;
  run: Run;
  actions: ProjectActions;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [doneWhen, setDoneWhen] = useState("");
  const [tier, setTier] = useState<DevTier>("low");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const sent = await run("cards", async () => {
      if (flat(title) === "" || flat(doneWhen) === "") {
        return "A card needs a title and a done-when line.";
      }
      await actions.projectAddCard({
        projectId,
        title: flat(title),
        description: flat(description),
        doneWhen: flat(doneWhen),
        deps: [],
        tier,
        tags: [],
      });
      return undefined;
    });
    if (sent) {
      setTitle("");
      setDescription("");
      setDoneWhen("");
      setTier("low");
    }
  };

  return (
    <details className="rounded-card border border-border bg-bg p-2">
      <summary className="min-h-11 cursor-pointer content-center">
        New card
      </summary>
      <form className="mt-2 flex flex-col gap-2" onSubmit={submit}>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted">Title</span>
          <input
            type="text"
            className={input}
            value={title}
            maxLength={LIMITS.name}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted">Description</span>
          <textarea
            className={input}
            rows={2}
            value={description}
            maxLength={CARD_TEXT_MAX}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted">Done when</span>
          <input
            type="text"
            className={input}
            value={doneWhen}
            maxLength={CARD_TEXT_MAX}
            onChange={(e) => setDoneWhen(e.target.value)}
          />
        </label>
        <label className="flex items-center gap-2 text-xs text-muted">
          Tier
          <select
            className={select}
            value={tier}
            onChange={(e) => setTier(DevTier.parse(e.target.value))}
          >
            {DevTier.options.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <div>
          <button type="submit" className={primary} disabled={busy}>
            Add card
          </button>
        </div>
      </form>
    </details>
  );
}
