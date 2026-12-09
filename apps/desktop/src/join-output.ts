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

const FINGERPRINT = /^sha256:[0-9a-f]{64}$/;
const MAX_LINK_CHARS = 2048;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function hasWhitespaceOrControl(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function validateJsonLink(
  raw: unknown,
): { ok: true; link: string | null } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, link: null };
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_LINK_CHARS
  ) {
    return { ok: false };
  }
  if (hasWhitespaceOrControl(raw)) return { ok: false };
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false };
    }
    return { ok: true, link: raw };
  } catch {
    return { ok: false };
  }
}

function parseJsonPromptLine(obj: Record<string, unknown>): JoinPrompt | null {
  if (
    typeof obj.fingerprint !== "string" ||
    !FINGERPRINT.test(obj.fingerprint)
  ) {
    return null;
  }
  if (typeof obj.userCode !== "string") return null;
  const userCode = normalizeUserCode(obj.userCode);
  if (!userCode) return null;

  if (typeof obj.checkCode !== "string") return null;
  const checkCode = normalizeCheckCode(obj.checkCode);
  if (!checkCode) return null;

  const linkResult = validateJsonLink(obj.link);
  if (!linkResult.ok) return null;

  return {
    userCode,
    checkCode,
    fingerprint: obj.fingerprint,
    link: linkResult.link,
  };
}

/**
 * The fields of `text`, or `null` if it isn't a complete join prompt. `text` may be an
 * accumulation of stdout chunks; pass the whole buffer.
 */
export function parseJoinPrompt(text: string): JoinPrompt | null {
  if (typeof text !== "string" || text.length > 64 * 1024) return null;

  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line?.startsWith("{") || !line.endsWith("}")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;
    if (parsed.ok !== undefined) continue;
    if (parsed.event !== undefined && parsed.event !== "prompt") continue;
    if (
      parsed.event === "prompt" ||
      Object.hasOwn(parsed, "userCode") ||
      Object.hasOwn(parsed, "checkCode") ||
      Object.hasOwn(parsed, "fingerprint")
    ) {
      return parseJsonPromptLine(parsed);
    }
  }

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
