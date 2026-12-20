/**
 * WhatsApp Multi-Device outbound-only adapter powered by `baileys@7.2.4` (MIT).
 *
 * Security & runtime notes:
 * - Lazy-imports `baileys` only when a WhatsApp gateway connects/tests.
 * - `baileys-core@0.6.1` loads `new URL("./wasm/simd.wasm", import.meta.url)` and
 *   `nosimd.wasm` at import time. In dev this resolves to
 *   `node_modules/baileys-core/dist/wasm`; in the bundled Docker image (`/app/hub.js`)
 *   it resolves to `/app/wasm`. No `node_modules` is needed at runtime.
 * - All Signal credentials and keys (including `message-secret` and `listIds`) are
 *   persisted exclusively through the Vault-rooted AES-256-GCM `GatewayEncryptedKvStore`.
 * - Passes a silent no-op logger so Baileys never logs JIDs, messages, or key material.
 */
import type * as BaileysModule from "baileys";
import type {
  AuthenticationState,
  SignalDataSet,
  SignalDataType,
  SignalDataTypeMap,
  SignalKeyStore,
  WAMessage,
} from "baileys";
import {
  type GatewayAdapter,
  type GatewayApprovalCardUpdate,
  type GatewayEncryptedKvStore,
  type GatewayInboundAttachment,
  type GatewayInboundEvent,
  type GatewayOutboundApprovalPrompt,
  type GatewayOutboundMessage,
  type GatewayRuntimeContext,
  type GatewaySessionHandle,
  MAX_GATEWAY_ATTACHMENT_BYTES,
} from "./contract.ts";
import {
  backoffDelayMs,
  chunkText,
  linkAbortSignals,
  redactErrorMessage,
  sleepAbortable,
} from "./http.ts";

const WA_MAX_TEXT = 4_000;
const WA_QR_TTL_MS = 20_000;
const WA_CREDS_CATEGORY = "creds";
const WA_CREDS_ID = "default";
const MAX_TRACKED_OUTBOUND_IDS = 500;
const WA_VERSION_FETCH_TIMEOUT_MS = 5_000;
const WA_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Silent Pino-compatible logger so Baileys never prints JIDs, phone numbers,
 * payloads, or cryptographic keys to stdout/stderr.
 */
export function createSilentBaileysLogger() {
  const noop = () => {};
  const logger: {
    level: string;
    trace: () => void;
    debug: () => void;
    info: () => void;
    warn: () => void;
    error: () => void;
    fatal: () => void;
    child: () => typeof logger;
  } = {
    level: "silent",
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => logger,
  };
  return logger;
}

export type BaileysLoader = () => Promise<typeof BaileysModule>;

export interface WhatsAppAdapterOptions {
  loadBaileys?: BaileysLoader;
}

function wrapWasmLoadError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (
    msg.includes("WasmAssetReadError") ||
    msg.includes("baileys-core WASM") ||
    (msg.includes("wasm") && msg.includes("ENOENT"))
  ) {
    return new Error(
      `WhatsApp Signal WASM asset could not be loaded. Ensure baileys-core/dist/wasm is copied beside the Hub bundle (/app/wasm in Docker). Original error: ${msg}`,
    );
  }
  return err instanceof Error ? err : new Error(msg);
}

async function defaultLoadBaileys(): Promise<typeof BaileysModule> {
  try {
    return await import("baileys");
  } catch (err) {
    throw wrapWasmLoadError(err);
  }
}

/** Strips multi-device suffix (`12345:12@s.whatsapp.net` -> `12345@s.whatsapp.net`). */
export function normalizeWaJid(jid: string | null | undefined): string {
  if (!jid) return "";
  const at = jid.indexOf("@");
  if (at === -1) return jid;
  const userPart = jid.slice(0, at);
  const server = jid.slice(at + 1).toLowerCase();
  const colon = userPart.indexOf(":");
  const bareUser = colon === -1 ? userPart : userPart.slice(0, colon);
  return `${bareUser}@${server}`;
}

/**
 * Prefers a phone-number JID (`@s.whatsapp.net`) from either `alt` or `primary`
 * (Baileys v7 LID addressing puts the phone JID in `remoteJidAlt` / `participantAlt`),
 * falling back to the LID when no phone JID is present.
 */
function preferPhoneJid(
  primary: string | null | undefined,
  alt: string | null | undefined,
): string {
  const normAlt = normalizeWaJid(alt);
  if (normAlt.endsWith("@s.whatsapp.net")) return normAlt;
  const normPrimary = normalizeWaJid(primary);
  if (normPrimary.endsWith("@s.whatsapp.net")) return normPrimary;
  return normPrimary || normAlt;
}

/** Reads a Node Readable stream with a hard byte cap and immediate abort destruction. */
async function readStreamBounded(
  stream: AsyncIterable<Uint8Array | Buffer> & {
    destroy?: (err?: Error) => void;
  },
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (signal.aborted) {
    stream.destroy?.(new Error("download aborted"));
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("download aborted");
  }
  const onAbort = () => {
    stream.destroy?.(new Error("download aborted"));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const raw of stream) {
      if (signal.aborted) {
        stream.destroy?.(new Error("download aborted"));
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("download aborted");
      }
      const chunk =
        raw instanceof Uint8Array
          ? raw
          : new Uint8Array(raw as ArrayBufferLike);
      if (chunk.byteLength === 0) continue;
      total += chunk.byteLength;
      if (total > maxBytes) {
        stream.destroy?.(
          new Error(`Attachment exceeds maximum size of ${maxBytes} bytes`),
        );
        throw new Error(`Attachment exceeds maximum size of ${maxBytes} bytes`);
      }
      chunks.push(chunk);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Adapts BokyBot's encrypted `GatewayEncryptedKvStore` into a full Baileys v7
 * `AuthenticationState` (`creds` + `SignalKeyStore` supporting all
 * `SignalDataTypeMap` keys including `message-secret`, `identity-key`, `clear`,
 * `list`, and `listIds`).
 */
export function createKvSignalAuthState(
  authKv: GatewayEncryptedKvStore,
  baileys: Pick<typeof BaileysModule, "BufferJSON" | "initAuthCreds" | "proto">,
): {
  state: AuthenticationState;
  saveCreds: () => void;
  clearAll: () => void;
} {
  const { BufferJSON, initAuthCreds, proto } = baileys;

  const readJson = (category: string, id: string): unknown => {
    const map = authKv.get(category, [id]);
    const raw = map[id];
    if (raw === undefined) return undefined;
    return JSON.parse(raw, BufferJSON.reviver);
  };

  const writeJson = (category: string, id: string, value: unknown): void => {
    authKv.set([
      {
        category,
        id,
        value:
          value === null ? null : JSON.stringify(value, BufferJSON.replacer),
      },
    ]);
  };

  const reviveValue = <T extends SignalDataType>(
    type: T,
    raw: string,
  ): SignalDataTypeMap[T] => {
    let parsed = JSON.parse(raw, BufferJSON.reviver) as unknown;
    if (type === "app-state-sync-key" && parsed && typeof parsed === "object") {
      parsed = proto.Message.AppStateSyncKeyData.fromObject(
        parsed as Record<string, unknown>,
      );
    }
    return parsed as SignalDataTypeMap[T];
  };

  const storedCreds = readJson(WA_CREDS_CATEGORY, WA_CREDS_ID);
  const creds = (storedCreds ??
    initAuthCreds()) as AuthenticationState["creds"];

  const keys: SignalKeyStore = {
    get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
      const out: { [id: string]: SignalDataTypeMap[T] } = {};
      if (ids.length === 0) return out;
      const rows = authKv.get(type, ids);
      for (const id of ids) {
        const raw = rows[id];
        if (raw === undefined) continue;
        out[id] = reviveValue(type, raw);
      }
      return out;
    },

    set(data: SignalDataSet) {
      const entries: Array<{
        category: string;
        id: string;
        value: string | null;
      }> = [];
      for (const [category, bucket] of Object.entries(data)) {
        if (!bucket) continue;
        for (const [id, value] of Object.entries(bucket)) {
          entries.push({
            category,
            id,
            value:
              value === null || value === undefined
                ? null
                : JSON.stringify(value, BufferJSON.replacer),
          });
        }
      }
      if (entries.length > 0) {
        authKv.set(entries);
      }
    },

    clear() {
      authKv.clear();
    },

    async *listIds<T extends keyof SignalDataTypeMap>(type: T) {
      for (const id of authKv.listIds(type)) {
        yield id;
      }
    },

    async *list<T extends keyof SignalDataTypeMap>(type: T) {
      for (const id of authKv.listIds(type)) {
        const rows = authKv.get(type, [id]);
        const raw = rows[id];
        if (raw === undefined) continue;
        yield [id, reviveValue(type, raw)] as const;
      }
    },
  };

  return {
    state: { creds, keys },
    saveCreds: () => {
      writeJson(WA_CREDS_CATEGORY, WA_CREDS_ID, creds);
    },
    clearAll: () => {
      authKv.clear();
    },
  };
}

function unwrapMessageContent(
  message: WAMessage["message"],
): NonNullable<WAMessage["message"]> | null {
  if (!message) return null;
  if (message.ephemeralMessage?.message) {
    return unwrapMessageContent(message.ephemeralMessage.message);
  }
  if (message.viewOnceMessage?.message) {
    return unwrapMessageContent(message.viewOnceMessage.message);
  }
  if (message.viewOnceMessageV2?.message) {
    return unwrapMessageContent(message.viewOnceMessageV2.message);
  }
  if (message.documentWithCaptionMessage?.message) {
    return unwrapMessageContent(message.documentWithCaptionMessage.message);
  }
  return message;
}

function extractTextAndContext(content: NonNullable<WAMessage["message"]>): {
  text: string;
  mentionedJids: string[];
  quotedParticipant: string;
  quotedStanzaId: string | undefined;
} {
  const ext = content.extendedTextMessage;
  const img = content.imageMessage;
  const vid = content.videoMessage;
  const doc = content.documentMessage;
  const aud = content.audioMessage;

  const text = (
    content.conversation ??
    ext?.text ??
    img?.caption ??
    vid?.caption ??
    doc?.caption ??
    ""
  ).trim();

  const ctxInfo =
    ext?.contextInfo ??
    img?.contextInfo ??
    vid?.contextInfo ??
    doc?.contextInfo ??
    aud?.contextInfo;

  return {
    text,
    mentionedJids: (ctxInfo?.mentionedJid ?? []).map(normalizeWaJid),
    quotedParticipant: normalizeWaJid(ctxInfo?.participant),
    quotedStanzaId: ctxInfo?.stanzaId ?? undefined,
  };
}

function extractTimestampMs(raw: WAMessage["messageTimestamp"]): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (raw && typeof raw === "object" && "toNumber" in raw) {
    const n = (raw as { toNumber: () => number }).toNumber();
    if (Number.isFinite(n)) return n > 1e12 ? n : n * 1000;
  }
  return Date.now();
}

function getDisconnectStatusCode(lastDisconnect: unknown): number | undefined {
  if (!lastDisconnect || typeof lastDisconnect !== "object") return undefined;
  const err = (lastDisconnect as { error?: unknown }).error;
  if (!err || typeof err !== "object") return undefined;
  const output = (err as { output?: { statusCode?: unknown } }).output;
  if (typeof output?.statusCode === "number") return output.statusCode;
  const code = (err as { statusCode?: unknown }).statusCode;
  return typeof code === "number" ? code : undefined;
}

export function createWhatsAppAdapter(
  options: WhatsAppAdapterOptions = {},
): GatewayAdapter {
  const loadBaileys = options.loadBaileys ?? defaultLoadBaileys;
  let cachedVersion:
    | { version: [number, number, number]; fetchedAt: number }
    | undefined;

  const resolveBaileysVersion = async (
    baileys: typeof BaileysModule,
    now: () => number,
    signal: AbortSignal,
  ): Promise<[number, number, number] | undefined> => {
    if (
      cachedVersion &&
      now() - cachedVersion.fetchedAt < WA_VERSION_CACHE_TTL_MS
    ) {
      return cachedVersion.version;
    }
    if (signal.aborted) return cachedVersion?.version;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const fetched = await Promise.race([
        baileys.fetchLatestBaileysVersion(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), WA_VERSION_FETCH_TIMEOUT_MS);
        }),
      ]);
      if (fetched?.version) {
        cachedVersion = { version: fetched.version, fetchedAt: now() };
        return fetched.version;
      }
    } catch {
      // Fallback to Baileys default bundled version when version lookup fails.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return cachedVersion?.version;
  };

  return {
    platform: "whatsapp",

    async testConnection({ config, authKv }) {
      if (config.platform !== "whatsapp") {
        throw new Error("Invalid config platform for WhatsApp adapter");
      }
      const baileys = await loadBaileys();
      let label: string | null = "WhatsApp (ready to pair via QR)";
      if (authKv) {
        const { state } = createKvSignalAuthState(authKv, baileys);
        if (state.creds.me?.id) {
          const jid = normalizeWaJid(state.creds.me.id);
          label = state.creds.me.name ? `${state.creds.me.name} (${jid})` : jid;
        }
      }
      return { accountLabel: label };
    },

    async connect(ctx: GatewayRuntimeContext): Promise<GatewaySessionHandle> {
      if (ctx.config.platform !== "whatsapp") {
        throw new Error("Invalid config platform for WhatsApp adapter");
      }
      const baileys = await loadBaileys();
      const sendReadReceipts = ctx.config.sendReadReceipts === true;
      const silentLogger = createSilentBaileysLogger();
      const stopController = new AbortController();
      const linked = linkAbortSignals([ctx.signal, stopController.signal]);

      const { state, saveCreds, clearAll } = createKvSignalAuthState(
        ctx.authKv,
        baileys,
      );
      const cachedKeys = baileys.makeCacheableSignalKeyStore(
        state.keys,
        silentLogger as never,
      );

      const waVersion = await resolveBaileysVersion(
        baileys,
        ctx.now,
        linked.signal,
      );

      let activeSock: ReturnType<typeof baileys.makeWASocket> | null = null;
      let accountLabel: string | null = state.creds.me?.id
        ? normalizeWaJid(state.creds.me.id)
        : null;
      let selfJid = normalizeWaJid(state.creds.me?.id);
      let selfLid = normalizeWaJid(
        (state.creds.me as { lid?: string } | undefined)?.lid,
      );
      let closed = false;
      let attempt = 0;
      const sentIds = new Set<string>();
      const trackSentId = (id: string | null | undefined) => {
        if (!id) return;
        sentIds.add(id);
        if (sentIds.size > MAX_TRACKED_OUTBOUND_IDS) {
          const oldest = sentIds.values().next().value;
          if (oldest) sentIds.delete(oldest);
        }
      };

      const makeMediaDownloader =
        (msg: WAMessage, sock: ReturnType<typeof baileys.makeWASocket>) =>
        async (dlSignal: AbortSignal): Promise<Uint8Array> => {
          if (dlSignal.aborted) throw new Error("download aborted");
          const stream = await baileys.downloadMediaMessage(
            msg,
            "stream",
            {},
            {
              logger: silentLogger as never,
              reuploadRequest: sock.updateMediaMessage,
            },
          );
          return await readStreamBounded(
            stream as AsyncIterable<Uint8Array | Buffer> & {
              destroy?: (err?: Error) => void;
            },
            MAX_GATEWAY_ATTACHMENT_BYTES,
            dlSignal,
          );
        };

      const handleUpsert = async (
        sock: ReturnType<typeof baileys.makeWASocket>,
        upsert: { type?: string; messages?: WAMessage[] },
      ) => {
        if (upsert.type !== "notify") return;
        for (const msg of upsert.messages ?? []) {
          if (!msg.key?.remoteJid || msg.key.fromMe) continue;
          const remoteJid = msg.key.remoteJid;
          if (
            remoteJid === "status@broadcast" ||
            remoteJid.endsWith("@newsletter")
          ) {
            continue;
          }
          const content = unwrapMessageContent(msg.message);
          if (!content) continue;

          const { text, mentionedJids, quotedParticipant, quotedStanzaId } =
            extractTextAndContext(content);
          const isGroup = remoteJid.endsWith("@g.us");
          const keyWithAlt = msg.key as typeof msg.key & {
            remoteJidAlt?: string | null;
            participantAlt?: string | null;
          };
          const senderJid = isGroup
            ? preferPhoneJid(
                keyWithAlt.participant,
                keyWithAlt.participantAlt,
              ) || preferPhoneJid(remoteJid, keyWithAlt.remoteJidAlt)
            : preferPhoneJid(remoteJid, keyWithAlt.remoteJidAlt);
          const chatId = isGroup
            ? normalizeWaJid(remoteJid)
            : preferPhoneJid(remoteJid, keyWithAlt.remoteJidAlt);

          const attachments: GatewayInboundAttachment[] = [];
          if (content.imageMessage) {
            attachments.push({
              name: "image.jpg",
              declaredMimeType: content.imageMessage.mimetype ?? "image/jpeg",
              sizeHint:
                Number(content.imageMessage.fileLength ?? 0) || undefined,
              download: makeMediaDownloader(msg, sock),
            });
          } else if (content.documentMessage) {
            attachments.push({
              name: content.documentMessage.fileName ?? "document",
              declaredMimeType:
                content.documentMessage.mimetype ?? "application/octet-stream",
              sizeHint:
                Number(content.documentMessage.fileLength ?? 0) || undefined,
              download: makeMediaDownloader(msg, sock),
            });
          } else if (content.audioMessage) {
            const isPtt = content.audioMessage.ptt === true;
            attachments.push({
              name: isPtt ? "voice.ogg" : "audio",
              declaredMimeType: content.audioMessage.mimetype ?? "audio/ogg",
              isVoiceNote: isPtt,
              sizeHint:
                Number(content.audioMessage.fileLength ?? 0) || undefined,
              download: makeMediaDownloader(msg, sock),
            });
          } else if (content.videoMessage) {
            attachments.push({
              name: "video.mp4",
              declaredMimeType: content.videoMessage.mimetype ?? "video/mp4",
              sizeHint:
                Number(content.videoMessage.fileLength ?? 0) || undefined,
              download: makeMediaDownloader(msg, sock),
            });
          }

          if (!text && attachments.length === 0) continue;

          const mentionedBot =
            (selfJid !== "" && mentionedJids.includes(selfJid)) ||
            (selfLid !== "" && mentionedJids.includes(selfLid));
          const repliedToBot =
            (quotedStanzaId !== undefined && sentIds.has(quotedStanzaId)) ||
            (selfJid !== "" && quotedParticipant === selfJid) ||
            (selfLid !== "" && quotedParticipant === selfLid);

          if (sendReadReceipts) {
            void sock.readMessages([msg.key]).catch(() => {});
          }

          const event: GatewayInboundEvent = {
            kind: "message",
            externalEventId: `wa_msg:${msg.key.id ?? `${chatId}:${extractTimestampMs(msg.messageTimestamp)}`}`,
            externalMessageId: msg.key.id ?? "",
            externalChatId: chatId,
            externalThreadId: "",
            chatKind: isGroup ? "group" : "dm",
            senderId: senderJid,
            senderLabel: msg.pushName ?? senderJid,
            text,
            mentionedBot,
            repliedToBot,
            replyToExternalMessageId: quotedStanzaId,
            attachments: attachments.length > 0 ? attachments : undefined,
            timestampMs: extractTimestampMs(msg.messageTimestamp),
          };
          await ctx.onInbound(event);
        }
      };

      const startSocket = () =>
        new Promise<{ restartNow: boolean }>((resolve) => {
          if (closed || linked.signal.aborted) {
            resolve({ restartNow: false });
            return;
          }
          ctx.onStatus({ status: "connecting", accountLabel });

          const sock = baileys.makeWASocket({
            ...(waVersion ? { version: waVersion } : {}),
            auth: { creds: state.creds, keys: cachedKeys },
            logger: silentLogger as never,
            printQRInTerminal: false,
            markOnlineOnConnect: false,
            syncFullHistory: false,
          });
          activeSock = sock;

          let settled = false;
          const onAbort = () => finish(false);
          const finish = (restartNow: boolean) => {
            if (settled) return;
            settled = true;
            linked.signal.removeEventListener("abort", onAbort);
            const evAny = sock.ev as unknown as {
              removeAllListeners?: (event?: string) => void;
            };
            if (typeof evAny.removeAllListeners === "function") {
              evAny.removeAllListeners();
            }
            if (activeSock === sock) activeSock = null;
            resolve({ restartNow });
          };
          linked.signal.addEventListener("abort", onAbort, { once: true });

          sock.ev.on("creds.update", () => {
            if (closed) return;
            try {
              saveCreds();
            } catch (err) {
              ctx.logger.warn("whatsapp creds save failed", {
                gatewayId: ctx.gatewayId,
                error: redactErrorMessage(err, []),
              });
            }
          });

          sock.ev.on("connection.update", (update) => {
            if (closed) {
              if (update.connection === "close") finish(false);
              return;
            }
            if (update.qr) {
              ctx.onQr(update.qr, WA_QR_TTL_MS);
              ctx.onStatus({
                status: "qr_ready",
                accountLabel,
                error: null,
              });
            }
            if (update.connection === "open") {
              attempt = 0;
              selfJid = normalizeWaJid(sock.user?.id);
              selfLid = normalizeWaJid(
                (sock.user as { lid?: string } | undefined)?.lid,
              );
              const name = sock.user?.name?.trim();
              accountLabel = name ? `${name} (${selfJid})` : selfJid || null;
              ctx.onQr(null);
              ctx.onStatus({ status: "connected", accountLabel, error: null });
            }
            if (update.connection === "close") {
              const code = getDisconnectStatusCode(update.lastDisconnect);
              if (code === baileys.DisconnectReason.loggedOut) {
                closed = true;
                clearAll();
                ctx.onQr(null);
                ctx.onStatus({
                  status: "disconnected",
                  accountLabel: null,
                  error: "WhatsApp device logged out; scan QR to pair again.",
                });
                finish(false);
                return;
              }
              if (code === baileys.DisconnectReason.connectionReplaced) {
                closed = true;
                ctx.onQr(null);
                ctx.onStatus({
                  status: "error",
                  accountLabel,
                  error: "WhatsApp session was replaced by another connection.",
                });
                finish(false);
                return;
              }
              if (code === baileys.DisconnectReason.restartRequired) {
                finish(true);
                return;
              }
              finish(false);
            }
          });

          sock.ev.on("messages.upsert", (upsert) => {
            if (closed) return;
            void handleUpsert(sock, upsert).catch((err) => {
              ctx.logger.warn("whatsapp message handler error", {
                gatewayId: ctx.gatewayId,
                error: redactErrorMessage(err, []),
              });
            });
          });
        });

      const supervisor = (async () => {
        while (!closed && !linked.signal.aborted) {
          const { restartNow } = await startSocket();
          if (closed || linked.signal.aborted) break;
          if (restartNow) continue;
          ctx.onStatus({ status: "reconnecting", accountLabel });
          await sleepAbortable(backoffDelayMs(attempt++), linked.signal);
        }
      })();

      const requireSock = () => {
        if (!activeSock) {
          throw new Error("WhatsApp socket is not connected");
        }
        return activeSock;
      };

      return {
        async sendMessage(msg: GatewayOutboundMessage, signal: AbortSignal) {
          if (signal.aborted) throw new Error("send aborted");
          const sock = requireSock();
          const jid = normalizeWaJid(msg.externalChatId);
          let lastId: string | undefined;

          try {
            await sock.sendPresenceUpdate("composing", jid);
          } catch {
            // Presence updates are best-effort.
          }

          if (msg.text.trim().length > 0) {
            const chunks = chunkText(msg.text, WA_MAX_TEXT);
            for (let i = 0; i < chunks.length; i++) {
              const sent = await sock.sendMessage(jid, {
                text: chunks[i] ?? "",
              });
              const id = sent?.key?.id ?? undefined;
              trackSentId(id);
              lastId = id ?? lastId;
              if (i < chunks.length - 1) {
                await sleepAbortable(350, signal);
              }
            }
          }

          for (const att of msg.attachments ?? []) {
            const buf = Buffer.from(att.bytes);
            let sent: { key?: { id?: string | null } } | undefined;
            if (att.mediaType.startsWith("image/")) {
              sent = await sock.sendMessage(jid, {
                image: buf,
                mimetype: att.mediaType,
              });
            } else if (att.mediaType.startsWith("audio/")) {
              sent = await sock.sendMessage(jid, {
                audio: buf,
                mimetype: att.mediaType,
                ptt: att.mediaType === "audio/ogg",
              });
            } else if (att.mediaType.startsWith("video/")) {
              sent = await sock.sendMessage(jid, {
                video: buf,
                mimetype: att.mediaType,
              });
            } else {
              sent = await sock.sendMessage(jid, {
                document: buf,
                mimetype: att.mediaType || "application/octet-stream",
                fileName: att.name,
              });
            }
            const id = sent?.key?.id ?? undefined;
            trackSentId(id);
            lastId = id ?? lastId;
          }

          try {
            await sock.sendPresenceUpdate("paused", jid);
          } catch {
            // ignore
          }
          return lastId ? { externalMessageId: lastId } : {};
        },

        async sendTyping(chatId, _threadId, signal) {
          if (signal.aborted || !activeSock) return;
          try {
            await activeSock.sendPresenceUpdate(
              "composing",
              normalizeWaJid(chatId),
            );
          } catch {
            // best-effort
          }
        },

        async sendApprovalPrompt(
          prompt: GatewayOutboundApprovalPrompt,
          signal: AbortSignal,
        ) {
          if (signal.aborted) throw new Error("send aborted");
          const sock = requireSock();
          const sent = await sock.sendMessage(
            normalizeWaJid(prompt.externalChatId),
            { text: prompt.text.slice(0, WA_MAX_TEXT) },
          );
          const id = sent?.key?.id ?? undefined;
          trackSentId(id);
          return id ? { externalMessageId: id } : {};
        },

        async updateApprovalPrompt(
          update: GatewayApprovalCardUpdate,
          signal: AbortSignal,
        ) {
          if (signal.aborted || !activeSock) return;
          const sent = await activeSock.sendMessage(
            normalizeWaJid(update.externalChatId),
            { text: update.text.slice(0, WA_MAX_TEXT) },
          );
          trackSentId(sent?.key?.id);
        },

        async close() {
          closed = true;
          const sock = activeSock;
          activeSock = null;
          if (sock) {
            try {
              sock.end(undefined);
            } catch {
              // ignore
            }
          }
          stopController.abort();
          linked.dispose();
          await supervisor.catch(() => {});
        },
      };
    },
  };
}
