/**
 * RF-11: Email run-origin strategy (BE-01).
 *
 * Incoming mail wakes a bot in that mail thread's topic. The Hub's mail service decides
 * `verified` (verified owner address + DMARC pass + aligned SPF/DKIM) and `tainted`;
 * this strategy enforces how an email origin translates into message role, attachments,
 * run trigger/taint fields, and history fencing source.
 */

import type {
  Attachment,
  Message,
  MessageEmail,
  Run,
  TrustSource,
} from "@bokybot/protocol";
import type { EmailRunContext, RunOrigin } from "./types.ts";

/** Extracts the `EmailRunContext` from a `RunOrigin`, or `undefined` if not an email origin. */
export function emailOriginOf(
  origin: RunOrigin | undefined,
): EmailRunContext | undefined {
  return origin !== undefined && "email" in origin ? origin.email : undefined;
}

/**
 * BE-01: verified owner mail is stored as a `user` turn; any unverified / stranger mail
 * is stored as a `system` message so `loadHistory` fences it as untrusted email content
 * in a user turn and taints the run (INV-10, INV-15).
 */
export function emailMessageRole(email: EmailRunContext): "user" | "system" {
  return email.verified ? "user" : "system";
}

/** Message fields specific to an incoming email trigger. */
export function emailMessageFields(email: EmailRunContext): {
  attachments?: Attachment[];
  email?: MessageEmail;
} {
  return {
    ...(email.attachments && email.attachments.length > 0
      ? { attachments: email.attachments }
      : {}),
    ...(email.emailView ? { email: email.emailView } : {}),
  };
}

/** Run creation fields specific to an email-triggered run (BE-01). */
export function emailRunFields(email: EmailRunContext): {
  trigger: "email";
  tainted?: boolean;
  taintSources?: TrustSource[];
} {
  return {
    trigger: "email",
    ...(email.tainted
      ? {
          tainted: true,
          taintSources: email.taintSources,
        }
      : {}),
  };
}

/**
 * BE-01: whether a stored run is an email run, whose writes ask on a card rather than
 * being refused as SEC-33's routines are.
 */
export function isEmailRun(run: Pick<Run, "trigger">): boolean {
  return run.trigger === "email";
}

/**
 * Source label used when fencing a `system`-role message during history replay:
 * stranger mail carries `m.email` and is fenced as `"email"`; handoff/order tasks as `"model"`.
 */
export function systemMessageFenceSource(
  message: Pick<Message, "email">,
): "email" | "model" {
  return message.email ? "email" : "model";
}
