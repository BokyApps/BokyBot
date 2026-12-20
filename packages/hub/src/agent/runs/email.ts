/** Email run-origin strategy (BE-01). */

import type {
  Attachment,
  Message,
  MessageEmail,
  Run,
  TrustSource,
} from "@bokybot/protocol";
import type { EmailRunContext, RunOrigin } from "./types.ts";

export const emailOriginOf = (
  origin: RunOrigin | undefined,
): EmailRunContext | undefined =>
  origin !== undefined && "email" in origin ? origin.email : undefined;

/** Verified owner mail becomes a `user` turn; unverified/stranger mail stays `system` so history fences it (INV-10, INV-15). */
export const emailMessageRole = (email: EmailRunContext): "user" | "system" =>
  email.verified ? "user" : "system";

export const emailMessageFields = (
  email: EmailRunContext,
): { attachments?: Attachment[]; email?: MessageEmail } => ({
  ...(email.attachments?.length ? { attachments: email.attachments } : {}),
  ...(email.emailView ? { email: email.emailView } : {}),
});

export const emailRunFields = (
  email: EmailRunContext,
): { trigger: "email"; tainted?: boolean; taintSources?: TrustSource[] } => ({
  trigger: "email",
  ...(email.tainted ? { tainted: true, taintSources: email.taintSources } : {}),
});

export const isEmailRun = (run: Pick<Run, "trigger">): boolean =>
  run.trigger === "email";

export const systemMessageFenceSource = (
  message: Pick<Message, "email">,
): "email" | "model" => (message.email ? "email" : "model");
