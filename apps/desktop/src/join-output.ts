/**
 * U-20 auto-pairing, step 1: read the pieces out of `bokybot-node login`'s console output.
 *
 * The desktop app bundles the node as a sidecar it did not write, and `login` (N-05) is the
 * only channel that node offers. So the shell captures the child's stdout and hands each
 * chunk to `parseJoinPrompt`; the webview — which already holds the signed-in session — then
 * approves the request (`pairing.ts`), which is what "auto-pairing because you're already
 * signed in" means.
 *
 * Parsing is deliberately strict: every field is re-validated with the protocol's own
 * normalizers, and a chunk that doesn't carry all of them returns `null` rather than a guess
 * (INV-09, defaults deny). The check code is a local secret of the joining key; it must never
 * leave this process except in `device.approve`.
 */
import {
  type KeyCheckCode,
  normalizeCheckCode,
  normalizeUserCode,
  parseVerificationLinkParts,
  type UserCode,
} from "@bokybot/protocol";

/** `enter the code BDFG-HJKL.` — a fallback when the printer didn't emit a link. */
const CODE_IN_TEXT = /enter the code\s+([0-9A-Za-z-]{8,9})/;
/** The line right after "check code ..."; the printer leaves a blank line, hence `\s*`. */
const CHECK_CODE = /check code[^\n]*\n\s*\n\s*([0-9A-Za-z-]{8,10})/;
/** Its own key line. */
const OWN_KEY = /This device's key:\s*(sha256:[0-9a-f]{64})/;
/**
 * The verification link, on a line of its own. Sol's review of #570: a bare URL match took
 * the first URL anywhere, and the Hub's (untrusted) name is printed on the line before, so
 * a name holding a URL could supply the codes. The node prints its own link alone on a line.
 */
const LINK_LINE = /^[ \t]*(https?:\/\/\S+)[ \t]*$/m;

export interface JoinPrompt {
  /** Points at the pending join request. Not a credential (docs/protocol.md). */
  userCode: UserCode;
  /** Proves the approver looked at this device; only this process holds it. */
  checkCode: KeyCheckCode;
  /** `sha256:…` of the node's public key, to bind the approval to *this* node. */
  fingerprint: string;
  /** The verification link the node printed, if the output carried one. */
  link: string | null;
}

/**
 * The fields of `text`, or `null` if it isn't a complete join prompt. `text` may be an
 * accumulation of stdout chunks; pass the whole buffer.
 */
export function parseJoinPrompt(text: string): JoinPrompt | null {
  if (typeof text !== "string" || text.length > 64 * 1024) return null;

  const fingerprint = OWN_KEY.exec(text)?.[1];
  if (!fingerprint) return null;

  const link = LINK_LINE.exec(text)?.[1] ?? null;
  // OB-104: the link also carries the check code; the node's own standalone check-code line
  // still wins, and the link is only a fallback for output that lacks it.
  const fromLink = link ? parseVerificationLinkParts(link) : null;
  const userCode =
    fromLink?.userCode ?? normalizeUserCode(CODE_IN_TEXT.exec(text)?.[1] ?? "");
  if (!userCode) return null;

  const checkCode =
    normalizeCheckCode(CHECK_CODE.exec(text)?.[1] ?? "") ?? fromLink?.checkCode;
  if (!checkCode) return null;

  return { userCode, checkCode, fingerprint, link };
}

/**
 * What the shell should log or show about a prompt: never the check code. Used so a log line
 * can name the pending request without carrying a value only this device knows.
 */
export function describeJoinPrompt(prompt: JoinPrompt): string {
  return `join request ${prompt.userCode} for key ${prompt.fingerprint}`;
}
