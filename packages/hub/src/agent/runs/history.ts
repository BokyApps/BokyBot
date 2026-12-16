/**
 * RF-11: Conversation history loading, attachment-aware user turn rendering,
 * and image budget trimming (H-44, OB-47, OB-62, BE-01).
 */

import type {
  ConversationExternalApp,
  ConversationId,
  Message,
  MessageId,
  TrustSource,
  UserId,
} from "@bokybot/protocol";
import type { AttachmentStore } from "../../attachments/store.ts";
import type { LlmMessage } from "../../providers/index.ts";
import type { HoldContext } from "../../quarantine/index.ts";
import type { Storage } from "../../storage/index.ts";
import { attachmentSection, loadAttachments } from "../attachments.ts";
import { cleanUntrusted, fenceUntrusted } from "../untrusted.ts";
import { systemMessageFenceSource } from "./email.ts";

export interface HistoryLoaderDeps {
  storage: Pick<Storage, "messages" | "runs">;
  attachments: Pick<AttachmentStore, "read"> | undefined;
  historyLimit: number;
  held: (text: string, found: HoldContext) => string;
  /** OB-63: user messages currently queued in `waiting` for an active run. */
  waitingMessageIds?: (
    conversationId: ConversationId,
  ) => ReadonlySet<MessageId>;
}

/**
 * B7: an external app's message as a model reads it: named for the app it came from (as
 * stored with the message, so a renamed or deleted app still is) and fenced as untrusted
 * content, because another program wrote it, not the owner.
 */
export function externalAppTurn(
  app: ConversationExternalApp,
  text: string,
): string {
  return `Sent by the external app ${JSON.stringify(cleanUntrusted(app.name))} (slug: ${app.slug}), not typed by your owner:\n${fenceUntrusted("model", cleanUntrusted(text))}`;
}

export interface RenderedUserTurn {
  taint: TrustSource[];
  content: string;
  images: {
    mediaType: string;
    bytes: Uint8Array;
    name: string;
  }[];
}

export interface HistoryLoader {
  /**
   * The conversation so far as the model sees it: user messages and final answers only.
   *
   * OB-47: a message with attachments adds `file` taint, always, because the file is
   * content the user chose and the model reads (INV-10). The message that starts this run is
   * expanded by the caller for attachments. Its quote is included here too, and earlier
   * messages name their attachments without resending their content. Images are read for
   * every turn, oldest first, so an API brain keeps seeing the screenshots the conversation
   * referred to.
   */
  loadHistory(
    userId: UserId,
    conversationId: ConversationId,
    triggerMessageId?: MessageId,
    excludeMessageIds?: ReadonlySet<MessageId>,
  ): Promise<{ messages: LlmMessage[]; taint: TrustSource[] }>;
  /**
   * OB-47: the triggering user message as this run's model reads it: the user's text, then
   * each attachment in order with its content — a fenced text file, a note naming anything
   * the model cannot open, and image bytes travelling beside the message.
   */
  renderModelUserTurn(
    userId: UserId,
    message: Message,
    found: HoldContext,
  ): Promise<RenderedUserTurn>;
}

export function createHistoryLoader(deps: HistoryLoaderDeps): HistoryLoader {
  const { storage, attachments, historyLimit, held, waitingMessageIds } = deps;

  // Resolve provenance even when the original is outside the history window.
  // Only the stored excerpt is quoted. Never expand a reply chain or reread a file.
  function userText(
    userId: UserId,
    message: Message,
    taint: Set<TrustSource>,
    found?: HoldContext,
  ): string {
    const quote = message.replyTo;
    if (!quote) return message.text;
    const original = storage.messages.get(userId, quote.messageId);
    const target =
      original?.conversationId === message.conversationId ? original : null;
    const app =
      target?.role === "user"
        ? storage.messages.externalAppsFor(userId, [target.id]).get(target.id)
        : undefined;
    const source = target?.runId
      ? storage.runs.get(userId, target.runId)
      : null;
    // Verified owner email (`role: "user"`, `email.verified === true`) is trusted like a
    // user turn in `loadHistory`; only unverified or stranger/system mail taints as `email`.
    const mail = target?.email?.verified === false || quote.role === "system";
    const unknown = !target || (quote.role === "assistant" && !source);
    if (mail) taint.add("email");
    if (app || unknown || (source?.tainted && !source.taintSources.length))
      taint.add("model");
    if (source?.tainted) for (const t of source.taintSources) taint.add(t);
    if (quote.hasAttachments) taint.add("file");

    // Defense in depth (H-64): quarantine any raw credential that may still sit in a
    // stored `reply_to` excerpt before passing it to a model.
    const safeQuote = held(
      quote.text,
      found ?? {
        ownerId: userId,
        source: { kind: "message" },
        exposed: true,
      },
    );
    const text = cleanUntrusted(safeQuote);
    const excerpt = app
      ? externalAppTurn(app, text)
      : mail || unknown || source?.tainted
        ? fenceUntrusted(mail ? "email" : "model", text)
        : JSON.stringify(text);
    const label = `[Replying to ${quote.role} message ${quote.messageId}${quote.hasAttachments ? " with attachments" : ""}]`;
    return [label, excerpt, "", message.text].join("\n");
  }

  async function loadHistory(
    userId: UserId,
    conversationId: ConversationId,
    triggerMessageId?: MessageId,
    excludeMessageIds?: ReadonlySet<MessageId>,
  ): Promise<{ messages: LlmMessage[]; taint: TrustSource[] }> {
    // OB-62: a restart divider is where this bot's context starts fresh: everything above
    // the newest one is shown in the transcript but never reaches a model again (the query
    // also keeps dividers out of the limit).
    const all = storage.messages.historySince(userId, conversationId, {
      limit: historyLimit,
    });
    // OB-63: exclude only user messages currently queued in `waiting` for an active run,
    // so a fast steer turn is not duplicated between `loadHistory` and `takeSteering` while
    // follow-up runs keep preceding assistant replies and sticky taint (INV-10).
    const excluded = excludeMessageIds ?? waitingMessageIds?.(conversationId);
    const taint = new Set<TrustSource>();
    const messages: LlmMessage[] = [];
    // B7: which user turns an external app wrote comes from what was stored with each.
    const fromApps = storage.messages.externalAppsFor(
      userId,
      all.filter((m) => m.role === "user").map((m) => m.id),
    );
    for (const m of all) {
      if (m.boundary) continue;
      if (m.role === "user" && excluded?.has(m.id)) continue;
      // A handoff's task is another model's words, not the Hub's instruction: it must
      // never reach a later run's system prompt, or a prompt injection would spread to
      // every bot in the conversation (INV-10, INV-11, INV-15). It is fenced as untrusted
      // content in a user turn, and the run that wrote it taints this one.
      if (m.role === "system") {
        const source = m.runId ? storage.runs.get(userId, m.runId) : null;
        // Mirror the assistant branch below: a handoff from a clean run carries no taint
        // (review 90 #4). The task is still fenced as untrusted content in a user turn, so
        // it can never become a later run's system prompt.
        // A task whose source run is missing (no `runId`, or the run was deleted) must fail
        // closed and taint: unlabelled content counts as untrusted (INV-15, review 90 #5).
        if (!source || source.tainted) {
          for (const t of source?.taintSources ?? []) taint.add(t);
          if (!source || source.taintSources.length === 0) taint.add("model");
        }
        messages.push({
          role: "user",
          content: fenceUntrusted(
            systemMessageFenceSource(m),
            cleanUntrusted(m.text),
          ),
        });
        continue;
      }
      const carriesFiles = (m.attachments?.length ?? 0) > 0;
      if (m.role === "user") {
        // OB-47: a file the user attached is content the model reads (INV-10), so every
        // later run that sees this message is tainted too; it is their file (`file`), not a
        // new trust source a deployed client would refuse.
        if (carriesFiles) taint.add("file");
        const fromApp = fromApps.get(m.id);
        if (fromApp) {
          taint.add("model");
          messages.push({
            role: "user",
            content: externalAppTurn(fromApp, m.text),
          });
          continue;
        }
        const text = userText(userId, m, taint);
        // Only attachment turns are replaced by renderModelUserTurn in the API loop.
        if (m.id === triggerMessageId) {
          messages.push({ role: "user", content: text });
          continue;
        }
        const loaded = carriesFiles
          ? await loadAttachments(attachments, userId, m.attachments)
          : [];
        const section = carriesFiles
          ? attachmentSection(loaded, { full: false })
          : "";
        const images = loaded.flatMap((one) =>
          one.kind === "image" && one.bytes
            ? [{ mediaType: one.meta.mediaType, data: one.bytes }]
            : [],
        );
        messages.push({
          role: "user",
          content: [text, section].filter((s) => s !== "").join("\n\n"),
          ...(images.length > 0 ? { images } : {}),
        });
        continue;
      }
      if (m.role === "assistant" && m.final) {
        const source = m.runId ? storage.runs.get(userId, m.runId) : null;
        if (source?.tainted) {
          for (const t of source.taintSources) taint.add(t);
          // A tainted run with no recorded source still taints: say where it came from.
          if (source.taintSources.length === 0) taint.add("model");
        }
        const images = carriesFiles
          ? (await loadAttachments(attachments, userId, m.attachments)).flatMap(
              (one) =>
                one.kind === "image" && one.bytes
                  ? [{ mediaType: one.meta.mediaType, data: one.bytes }]
                  : [],
            )
          : [];
        messages.push({
          role: "assistant",
          content: m.text,
          ...(images.length > 0 ? { images } : {}),
        });
      }
    }
    return { messages, taint: [...taint] };
  }

  async function renderModelUserTurn(
    userId: UserId,
    message: Message,
    found: HoldContext,
  ): Promise<RenderedUserTurn> {
    const fromApp = storage.messages
      .externalAppsFor(userId, [message.id])
      .get(message.id);
    // B7: an app's words are fenced (its bridge messages carry no attachments).
    if (fromApp)
      return {
        content: externalAppTurn(fromApp, message.text),
        images: [],
        taint: ["model"],
      };
    const taint = new Set<TrustSource>();
    const text = userText(userId, message, taint, found);
    if ((message.attachments?.length ?? 0) === 0)
      return { content: text, images: [], taint: [...taint] };
    taint.add("file");
    const loaded = await loadAttachments(
      attachments,
      userId,
      message.attachments,
    );
    // H-64/SEC-23: a file's words are untrusted text the user chose, so a credential in it
    // is held and the rest scrubbed exactly as if they had typed it. This runs before the
    // text is fenced, so neither an API request body nor a runtime input ever carries the
    // value (OB-47 fix round).
    for (const one of loaded) {
      if (one.kind === "text" && one.text !== undefined)
        one.text = held(one.text, found);
    }
    const section = attachmentSection(loaded, { full: true });
    const images = loaded.flatMap((one) => {
      if (one.kind !== "image" || !one.bytes) return [];
      return [
        {
          mediaType: one.meta.mediaType,
          bytes: one.bytes,
          name: one.meta.name ?? "image",
        },
      ];
    });
    return {
      taint: [...taint],
      content: [text, section].filter((s) => s !== "").join("\n\n"),
      images,
    };
  }

  return { loadHistory, renderModelUserTurn };
}

/**
 * H-44/OB-47: keeps at most `max` images in one request, dropping the oldest messages'
 * images first. The message that starts this run is the newest, so it is always kept.
 */
export function trimImages(messages: LlmMessage[], max: number): void {
  let kept = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || (m.role !== "user" && m.role !== "assistant") || !m.images)
      continue;
    if (kept >= max) {
      messages[i] = { ...m, images: [] };
      continue;
    }
    const room = Math.max(0, max - kept);
    kept += Math.min(m.images.length, room);
    if (m.images.length > room)
      messages[i] = { ...m, images: m.images.slice(-room) };
  }
}
