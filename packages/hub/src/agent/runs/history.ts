/** History loading, attachment-aware user turn rendering, and image budget trimming (H-44, OB-47, OB-62, BE-01). */

import type {
  Attachment,
  ConversationExternalApp,
  ConversationId,
  Message,
  MessageId,
  Run,
  TrustSource,
  UserId,
} from "@bokybot/protocol";
import type { AttachmentStore } from "../../attachments/store.ts";
import type { LlmMessage } from "../../providers/index.ts";
import type { HoldContext } from "../../quarantine/index.ts";
import type { Storage } from "../../storage/index.ts";
import {
  attachmentSection,
  type LoadedAttachment,
  loadAttachments,
} from "../attachments.ts";
import { cleanUntrusted, fenceUntrusted } from "../untrusted.ts";
import { systemMessageFenceSource } from "./email.ts";

export interface HistoryLoaderDeps {
  storage: Pick<Storage, "messages" | "runs">;
  attachments: Pick<AttachmentStore, "read"> | undefined;
  historyLimit: number;
  held: (text: string, found: HoldContext) => string;
  waitingMessageIds?: (
    conversationId: ConversationId,
  ) => ReadonlySet<MessageId>;
}

/** B7: fence external app messages so they never read as owner input. */
export const externalAppTurn = (
  app: ConversationExternalApp,
  text: string,
): string =>
  `Sent by the external app ${JSON.stringify(cleanUntrusted(app.name))} (slug: ${app.slug}), not typed by your owner:\n${fenceUntrusted("model", cleanUntrusted(text))}`;

export interface RenderedUserTurn {
  taint: TrustSource[];
  content: string;
  images: { mediaType: string; bytes: Uint8Array; name: string }[];
}

export interface HistoryLoader {
  loadHistory(
    userId: UserId,
    conversationId: ConversationId,
    triggerMessageId?: MessageId,
    excludeMessageIds?: ReadonlySet<MessageId>,
  ): Promise<{ messages: LlmMessage[]; taint: TrustSource[] }>;
  renderModelUserTurn(
    userId: UserId,
    message: Message,
    found: HoldContext,
  ): Promise<RenderedUserTurn>;
}

const addRunTaint = (
  taint: Set<TrustSource>,
  source: Run | null,
  failClosedMissing: boolean,
): void => {
  if (!source) {
    if (failClosedMissing) taint.add("model");
    return;
  }
  if (!source.tainted) return;
  for (const t of source.taintSources) taint.add(t);
  if (source.taintSources.length === 0) taint.add("model");
};

const imagePartsOf = (loaded: readonly LoadedAttachment[]) =>
  loaded.flatMap((one) =>
    one.kind === "image" && one.bytes
      ? [{ mediaType: one.meta.mediaType, data: one.bytes }]
      : [],
  );

export function createHistoryLoader(deps: HistoryLoaderDeps): HistoryLoader {
  const { storage, attachments, historyLimit, held, waitingMessageIds } = deps;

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
    const mail = target?.email?.verified === false || quote.role === "system";
    const unknown = !target || (quote.role === "assistant" && !source);
    if (mail) taint.add("email");
    if (app || unknown) taint.add("model");
    addRunTaint(taint, source, false);
    if (quote.hasAttachments) taint.add("file");

    const safeQuote = held(
      quote.text,
      found ?? { ownerId: userId, source: { kind: "message" }, exposed: true },
    );
    const text = cleanUntrusted(safeQuote);
    const excerpt = app
      ? externalAppTurn(app, text)
      : mail || unknown || source?.tainted
        ? fenceUntrusted(mail ? "email" : "model", text)
        : JSON.stringify(text);
    const label = `[Replying to ${quote.role} message ${quote.messageId}${quote.hasAttachments ? " with attachments" : ""}]`;
    return `${label}\n${excerpt}\n\n${message.text}`;
  }

  const loadImages = async (
    userId: UserId,
    items: readonly Attachment[] | undefined,
  ) => imagePartsOf(await loadAttachments(attachments, userId, items));

  async function loadHistory(
    userId: UserId,
    conversationId: ConversationId,
    triggerMessageId?: MessageId,
    excludeMessageIds?: ReadonlySet<MessageId>,
  ): Promise<{ messages: LlmMessage[]; taint: TrustSource[] }> {
    const all = storage.messages.historySince(userId, conversationId, {
      limit: historyLimit,
    });
    // OB-63: omit only user messages still queued in `waiting` to avoid duplicating fast steers.
    const excluded = excludeMessageIds ?? waitingMessageIds?.(conversationId);
    const taint = new Set<TrustSource>();
    const messages: LlmMessage[] = [];
    const userIds: MessageId[] = [];
    for (const m of all) if (m.role === "user") userIds.push(m.id);
    const fromApps = storage.messages.externalAppsFor(userId, userIds);

    for (const m of all) {
      if (m.boundary) continue;
      if (m.role === "user" && excluded?.has(m.id)) continue;
      if (m.role === "system") {
        // Unlabelled/missing source run fails closed as `model` taint (INV-15).
        const source = m.runId ? storage.runs.get(userId, m.runId) : null;
        addRunTaint(taint, source, true);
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
        const images = carriesFiles ? imagePartsOf(loaded) : [];
        messages.push({
          role: "user",
          content: section ? `${text}\n\n${section}` : text,
          ...(images.length > 0 ? { images } : {}),
        });
        continue;
      }
      if (m.role === "assistant" && m.final) {
        const source = m.runId ? storage.runs.get(userId, m.runId) : null;
        addRunTaint(taint, source, false);
        const images = carriesFiles
          ? await loadImages(userId, m.attachments)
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
    if (fromApp) {
      return {
        content: externalAppTurn(fromApp, message.text),
        images: [],
        taint: ["model"],
      };
    }
    const taint = new Set<TrustSource>();
    const text = userText(userId, message, taint, found);
    if (!message.attachments?.length) {
      return { content: text, images: [], taint: [...taint] };
    }
    taint.add("file");
    const loaded = await loadAttachments(
      attachments,
      userId,
      message.attachments,
    );
    // H-64/SEC-23: hold & scrub uploaded text before fencing.
    for (const one of loaded) {
      if (one.kind === "text" && one.text !== undefined) {
        one.text = held(one.text, found);
      }
    }
    const section = attachmentSection(loaded, { full: true });
    const images = loaded.flatMap((one) =>
      one.kind === "image" && one.bytes
        ? [
            {
              mediaType: one.meta.mediaType,
              bytes: one.bytes,
              name: one.meta.name ?? "image",
            },
          ]
        : [],
    );
    return {
      taint: [...taint],
      content: section ? `${text}\n\n${section}` : text,
      images,
    };
  }

  return { loadHistory, renderModelUserTurn };
}

/** H-44/OB-47: keep at most `max` images, dropping oldest first. */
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
