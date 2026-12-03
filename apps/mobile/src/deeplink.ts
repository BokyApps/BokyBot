/**
 * Deep links into the mobile app (U-21, SEC-30, threat-model T3.10).
 *
 * Any app or web page can fire a `bokybot://` URL at us, so a deep link is untrusted text
 * exactly like a share sheet (INV-15). Its one power is to *pre-fill* the composer: the user
 * reads what the link says and presses send. A link that could send by itself would let a
 * page talk to the Hub with the user's session, so nothing here can send — the result is a
 * draft, and the chat screen sends it only when the user says so.
 *
 * The app's other `bokybot://` link, the sign-in callback, belongs to `login.ts` and is
 * refused here, so there is one path into a sign-in and it is the state-bound one.
 */
import { LIMITS } from "@bokybot/protocol";
import { type ShareConversation, sanitizeSharedText } from "./share.ts";

/** The scheme the app answers. */
export const DEEP_LINK_SCHEME = "bokybot";

/** The one host a deep link may name. `auth` is the sign-in callback's, not ours. */
const DEEP_LINK_HOST = "chat";

/** What a deep link may ask for: a draft to pre-fill. Never a send. */
export interface DeepLinkDraft {
  kind: "prefill";
  /** The text to show the user: cleaned, capped, and not sent. */
  text: string;
  /** The conversation to open, always one the user already has. */
  conversationId?: string;
}

/**
 * Reads a deep link into a draft, or `null` when the link is not one this app answers.
 *
 * Refused: another scheme, another host, a link with credentials in it, and anything that
 * is not a URL. Unknown query parameters are ignored, so a link cannot smuggle an action
 * past this function. The conversation it names must be one the user already has: a link
 * cannot open someone else's, and one that names a conversation that is gone opens none
 * rather than quietly redirecting the text somewhere else.
 */
export function parseDeepLink(
  link: string,
  conversations: readonly ShareConversation[] = [],
): DeepLinkDraft | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== `${DEEP_LINK_SCHEME}:`) return null;
  if (url.host !== DEEP_LINK_HOST) return null;
  if (url.username !== "" || url.password !== "") return null;
  const text = sanitizeSharedText(url.searchParams.get("text") ?? "").trim();
  const requested = url.searchParams.get("conversation") ?? undefined;
  const conversationId = conversations.find(
    (conversation) => conversation.id === requested,
  )?.id;
  if (text === "" && conversationId === undefined) return null;
  return {
    kind: "prefill",
    text:
      text.length > LIMITS.messageText
        ? text.slice(0, LIMITS.messageText)
        : text,
    ...(conversationId === undefined ? {} : { conversationId }),
  };
}
