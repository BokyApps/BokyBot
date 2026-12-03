/**
 * U-36: the Start project card — a bot recognises a project request in chat (H-68) and the
 * Hub offers to start one. The card shows the goal as the Hub understood it, with Start and
 * Cancel; nothing runs and no tokens are spent until the user taps Start (PLAN.md §6).
 *
 * Presentational, like `ApprovalCard` and `SecretCard`: the call lives in the container, so
 * this renders and tests without a Hub. What it must hold:
 *
 * - **the goal is untrusted text** (INV-21). It renders as a text child with hidden
 *   characters made visible (`visible`), never as HTML, and the model never supplies a
 *   button label — so a steered run can't dress the card up as an approval or a message;
 * - **Start is the one thing that spends** (P-11). It fires only on a click; a resolved
 *   offer shows its outcome and no buttons, and an expired or cancelled one starts nothing;
 * - once started, a link to the project's screen (U-34), built from its id.
 *
 * `ProjectOfferView` is a container view model, not a wire type: a P-11 `ProjectProposal`
 * has no `status`, so the container derives it from the proposal and `project.create`'s
 * reply, and passes the project id it got back.
 */

import type { Device, DeviceId } from "@bokybot/protocol";
import { ErrorCode, PROJECT_GOAL_MAX } from "@bokybot/protocol";
import { type ReactElement, useRef } from "react";
import { visible } from "../shared/text.ts";

/**
 * The Hub caps the goal (P-11's `ProjectGoal`); the card re-exports the contract's number
 * so callers and its tests read one value rather than a copy that can drift.
 */
export { PROJECT_GOAL_MAX };

/** `pending` until the user starts or cancels it, or it expires (H-68). */
export type ProjectOfferStatus =
  | "pending"
  | "started"
  | "cancelled"
  | "expired";

/** What the card reads, resolved by the container from a P-11 `ProjectProposal`. */
export interface ProjectOfferView {
  id: string;
  /** The goal, as understood from the user's message. Untrusted text. */
  goal: string;
  status: ProjectOfferStatus;
  /**
   * The project this offer created, once `status` is `started`. Not on the wire (P-11):
   * the container takes it from `project.create`'s `{ project }` reply.
   */
  projectId?: string | undefined;
  /**
   * The device whose sandbox runs the project, when the owner picked one (H-72). Absent:
   * the Hub's own host. The container owns the pick, so the card only shows it.
   */
  deviceId?: DeviceId | undefined;
}

/** The URL of a project's screen (U-34), keyed by its id. Pure, so it is testable. */
export function projectHref(projectId: string): string {
  return `#project/${encodeURIComponent(projectId)}`;
}

/** The one-line outcome of an offer that is no longer waiting. */
export function offerOutcome(
  status: Exclude<ProjectOfferStatus, "pending">,
): string {
  switch (status) {
    case "started":
      return "Project started.";
    case "cancelled":
      return "Cancelled. Nothing was created.";
    case "expired":
      return "This offer expired. Nothing was created.";
  }
}

/**
 * What to tell the user after a failed Start or Cancel. Fixed sentences on purpose: an RPC
 * error's message is not shown (AGENTS.md §4).
 */
export function startProjectErrorText(error: unknown): string {
  switch ((error as { code?: unknown } | null)?.code) {
    // `project.create` refuses with InvalidParams when there is no dev team or no
    // sandbox yet (docs/protocol.md): retrying can't help, so say what to set up.
    case ErrorCode.InvalidParams:
      return "Set up your dev team in Settings → Project Mode first.";
    case ErrorCode.Forbidden:
    case ErrorCode.Unauthenticated:
      return "You cannot start this project.";
    default:
      return "That didn't go through. Try again.";
  }
}

export interface StartProjectCardProps {
  offer: ProjectOfferView;
  /** A Start or Cancel of this card is in flight: every button waits. */
  busy?: boolean;
  /** Why the last action failed, already safe to show. */
  error?: string | undefined;
  /**
   * Starts the project. Called once per Start; this is the only call that spends. The
   * card waits for a returned promise to settle before it accepts another tap.
   */
  onStart?: ((offer: ProjectOfferView) => void | Promise<void>) | undefined;
  onCancel?: ((offer: ProjectOfferView) => void | Promise<void>) | undefined;
  /** Opens the project's screen (U-34) once it exists. */
  onOpenProject?: ((projectId: string) => void) | undefined;
  /**
   * The devices the project's sandbox could run on (H-72): the owner's own. The Hub
   * refuses anything else, so the list is the container's to narrow.
   */
  devices?: readonly Device[] | undefined;
  /**
   * Picks the device the sandbox runs on. `undefined` means the Hub's own host, which is
   * what `project.create` gets when no device was picked.
   */
  onPickDevice?:
    | ((offer: ProjectOfferView, deviceId: DeviceId | undefined) => void)
    | undefined;
}

export function StartProjectCard({
  offer,
  busy = false,
  error,
  onStart,
  onCancel,
  onOpenProject,
  devices = [],
  onPickDevice,
}: StartProjectCardProps): ReactElement {
  // Start spends (P-11), and a container usually sets `busy` only after an await, so two
  // fast taps would both read `busy` as false and create two projects. The latch holds
  // from the first tap until the action itself settles, so it can't stick on a container
  // that never sets `busy` or repeats the same error.
  const acting = useRef(false);

  if (offer.status !== "pending") {
    const projectId = offer.status === "started" ? offer.projectId : undefined;
    return (
      <section
        aria-label="Project offer"
        className="min-w-0 rounded-card border border-border bg-surface px-3 py-2"
      >
        <p className="text-sm text-muted">{offerOutcome(offer.status)}</p>
        {projectId !== undefined ? (
          // With a handler the link is a button, not an anchor: an `<a href>` would
          // still navigate on a middle-click or "open in new tab", and the project's
          // screen is not a URL this SPA serves. The anchor is only the fallback, where
          // a fragment can only ever land on this app's own route.
          onOpenProject ? (
            <button
              type="button"
              onClick={() => onOpenProject(projectId)}
              className="mt-1 inline-flex min-h-11 items-center text-sm text-accent underline"
            >
              Open project
            </button>
          ) : (
            <a
              href={projectHref(projectId)}
              className="mt-1 inline-flex min-h-11 items-center text-sm text-accent underline"
            >
              Open project
            </a>
          )
        ) : null}
      </section>
    );
  }

  const act = (
    run: ((offer: ProjectOfferView) => void | Promise<void>) | undefined,
  ) => {
    if (busy || acting.current || !run) return;
    acting.current = true;
    Promise.resolve(run(offer)).finally(() => {
      acting.current = false;
    });
  };

  // The device the owner picked, if it is still one the card knows: a device that was
  // revoked while the offer waited falls back to the Hub's own host.
  const picked = devices.find((d) => d.id === offer.deviceId);

  return (
    <section
      aria-label="Start a project"
      aria-busy={busy ? true : undefined}
      className="min-w-0 rounded-card border border-accent bg-surface px-3 py-2"
    >
      <h2 className="text-sm font-semibold">Start a project?</h2>
      {/* The card leads with its own heading; the goal is untrusted text below it, so a
          model-written goal can never supply the card's headline or a button label. */}
      <p className="mt-1 text-xs text-muted">The goal I understood:</p>
      {/* No `dir="auto"`. The card's own heading, this label and the
          buttons are fixed strings in their own blocks, so the goal cannot reorder them
          or lend them a direction; a hub-written goal that begins with an RTL character
          therefore flips nothing but its own line. `visible()` has already turned every
          bidi control into an escape, so what is left to reorder is ordinary RTL text. */}
      <p className="break-words text-sm text-fg">{visible(offer.goal)}</p>
      <p className="mt-1 text-xs text-muted">
        Nothing runs until you tap Start.
      </p>

      {/* H-72: where the project's sandbox runs. The Hub's own host unless the owner
          picks another device, so the pick is a choice the card shows rather than one it
          makes. The device's name is untrusted text, like the goal. */}
      <p className="mt-1 text-xs text-muted">
        {picked
          ? `The sandbox runs on ${visible(picked.name)}.`
          : "The sandbox runs on the Hub's own machine."}
      </p>
      <label
        className="mt-1 block text-xs text-muted"
        htmlFor={`start-project-device-${offer.id}`}
      >
        Run it on
      </label>
      <select
        id={`start-project-device-${offer.id}`}
        value={offer.deviceId ?? ""}
        disabled={busy}
        onChange={(e) => {
          const device = devices.find((d) => d.id === e.target.value);
          onPickDevice?.(offer, device?.id);
        }}
        className="mt-1 min-h-11 w-full rounded-card border border-border bg-surface px-2 text-sm text-fg disabled:opacity-50"
      >
        <option value="">The Hub (this machine)</option>
        {devices.map((d) => (
          <option key={d.id} value={d.id}>
            {visible(d.name)}
          </option>
        ))}
      </select>

      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy || !onCancel}
          onClick={() => act(onCancel)}
          className="min-h-11 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !onStart}
          onClick={() => act(onStart)}
          className="min-h-11 rounded-card bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50"
        >
          Start
        </button>
      </div>
      {busy ? (
        <p role="status" className="mt-2 text-xs text-muted">
          Starting…
        </p>
      ) : null}
    </section>
  );
}
