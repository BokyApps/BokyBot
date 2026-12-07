/**
 * SEC-30 (T3.09): the app asks the person to confirm it's them before a destructive call
 * is approved.
 *
 * A phone that is lost but unlocked shows the approval card, and one thumb on "Approve" is
 * enough to run `rm -rf ~` on the owner's machine. The app is the only place that can ask
 * the operating system whether the person in front of it is the owner: the Hub's own
 * "confirm it's you" screen, whose passkey path asks the OS (`userVerification:
 * "required"` — a biometric on a phone) and whose password is the fallback.
 *
 * The rule — which decisions need this — is in the client package
 * (`needsUserConfirmation`), so every app asks the same way. This is the UI's part: the
 * question, and the answer.
 */
import { type HubClient, needsUserConfirmation } from "@bokybot/client";
import {
  type Approval,
  type ApprovalScope,
  ErrorCode,
} from "@bokybot/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type ApprovalDecision,
  approvalRespondParams,
  decisionErrorText,
  REAUTH_UNAVAILABLE,
} from "./ApprovalCard";

/** Why the person is being asked, for a destructive call. */
export const DESTRUCTIVE_REASON =
  "This one destroys something, so confirm it's you before it runs.";

/** Shown when the app has no way to ask (no session to confirm with). */
export const CONFIRM_UNAVAILABLE =
  "This app can't confirm it's you, so nothing was sent.";

/** Shown when the person backed out of the confirmation. */
export const CONFIRM_CANCELLED =
  "Nothing was sent: you didn't confirm it was you.";

export interface ApprovalConfirm {
  /** True while the question is open. */
  asking: boolean;
  /** Why the person is being asked, when the caller gave a reason. */
  reason: string | undefined;
  /**
   * Asks the question and waits for the answer: true when the person confirmed it's them.
   * A question that is never answered resolves to false, so the decision is not sent.
   */
  ask: (reason?: string) => Promise<boolean>;
  /** The answer to the open question. */
  done: (ok: boolean) => void;
}

/**
 * The question, and the answer, for one screen.
 *
 * The caller asks and waits; the screen that shows the question answers it. A question
 * asked again replaces the one that was open, and the old one is answered "no": a decision
 * waits for nothing, and nothing is sent on the old question's behalf. A screen that goes
 * away with the question open answers it "no" too, so a caller that holds a lock while it
 * waits (the board's one-action-at-a-time guard) gets it back.
 */
export function useApprovalConfirm(): ApprovalConfirm {
  const [pending, setPending] = useState<{ reason?: string }>();
  const answer = useRef<((ok: boolean) => void) | undefined>(undefined);
  const ask = useCallback(
    (reason?: string) =>
      new Promise<boolean>((resolve) => {
        answer.current?.(false);
        answer.current = resolve;
        setPending({ ...(reason !== undefined ? { reason } : {}) });
      }),
    [],
  );
  useEffect(() => () => answer.current?.(false), []);
  const done = useCallback((ok: boolean) => {
    const resolve = answer.current;
    answer.current = undefined;
    setPending(undefined);
    resolve?.(ok);
  }, []);
  return {
    asking: pending !== undefined,
    reason: pending?.reason,
    ask,
    done,
  };
}

export interface ApprovalResponder {
  busyApprovalId: Approval["id"] | undefined;
  approvalError: { id: Approval["id"]; message: string } | undefined;
  respond: (
    approval: Approval,
    decision: ApprovalDecision,
    scope: ApprovalScope,
  ) => Promise<void>;
}

/**
 * Single SEC-30 approval decision sender shared by Chats and Tasks.
 * Enforces destructive-action re-confirmation via `needsUserConfirmation`,
 * forwards `approval.respond`, and handles one-shot step-up retry on `ReauthRequired`.
 */
export function useApprovalResponder({
  client,
  hasSession,
  confirm,
}: {
  client: Pick<HubClient, "approvalRespond">;
  hasSession: boolean;
  confirm: ApprovalConfirm;
}): ApprovalResponder {
  const [busyApprovalId, setBusyApprovalId] = useState<Approval["id"]>();
  const [approvalError, setApprovalError] = useState<
    { id: Approval["id"]; message: string } | undefined
  >();

  const send = useCallback(
    async (
      approval: Approval,
      decision: ApprovalDecision,
      scope: ApprovalScope,
    ) => {
      setBusyApprovalId(approval.id);
      setApprovalError(undefined);
      try {
        await client.approvalRespond(
          approvalRespondParams(approval, decision, scope),
        );
      } catch (e) {
        if (
          (e as { code?: number }).code === ErrorCode.ReauthRequired &&
          hasSession
        ) {
          const ok = await confirm.ask();
          if (ok) await send(approval, decision, scope);
        } else {
          const message = decisionErrorText(e) ?? REAUTH_UNAVAILABLE;
          setApprovalError({ id: approval.id, message });
        }
      } finally {
        setBusyApprovalId((busy) => (busy === approval.id ? undefined : busy));
      }
    },
    [client, confirm, hasSession],
  );

  const respond = useCallback(
    async (
      approval: Approval,
      decision: ApprovalDecision,
      scope: ApprovalScope,
    ) => {
      if (needsUserConfirmation(approval, decision)) {
        if (!hasSession) {
          setApprovalError({ id: approval.id, message: CONFIRM_UNAVAILABLE });
          return;
        }
        const ok = await confirm.ask(DESTRUCTIVE_REASON);
        if (!ok) {
          setApprovalError({ id: approval.id, message: CONFIRM_CANCELLED });
          return;
        }
      }
      await send(approval, decision, scope);
    },
    [confirm, hasSession, send],
  );

  return { busyApprovalId, approvalError, respond };
}
