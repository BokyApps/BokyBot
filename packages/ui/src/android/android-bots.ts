/**
 * AA-02: the bot list native caches for its widget picker and launcher shortcuts.
 *
 * Native accepts at most 64 bots, an 80-character name and a 96×96 PNG avatar of
 * at most 48 KiB, and drops the whole message if any field is outside its caps
 * (`Bridge.kt`). The page therefore sends only well-formed entries, adds avatars
 * in most-recently-used order until the encoded message would pass 60 KiB, and
 * stops adding them for the bots after that.
 */
import type { Bot, Conversation } from "@bokybot/protocol";
import { avatarParts, frameUrl } from "../bots/pixel-avatar.ts";
import {
  type AndroidBridge,
  type AndroidNativeBot,
  type BridgeTimer,
  REAL_BRIDGE_TIMER,
} from "./android-bridge.ts";

export const MAX_NATIVE_BOTS = 64;
export const MAX_NATIVE_NAME = 80;
export const MAX_AVATAR_PNG_BYTES = 48 * 1024;
/** Native caps every non-share message at 64 KiB; 60 leaves the shell some room. */
export const MAX_BOTS_MESSAGE_BYTES = 60 * 1024;
export const AVATAR_SIZE = 96;
const BOTS_SYNC_DELAY_MS = 1000;

const HUB_ID = /^[a-z]{3}_[A-Za-z0-9_-]{1,64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** Every PNG data URL starts with these eight bytes. */
const PNG_BASE64_PREFIX = "iVBORw0KGgo";
const FRAME_PREFIX = 'url("data:image/svg+xml,';

/** UTF-8 size, which is what native's 64 KiB check counts. */
export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Bytes a base64 string decodes to, without allocating them. */
export function base64Bytes(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.floor((value.length * 3) / 4) - padding;
}

function controlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    )
      return true;
  }
  return false;
}

/**
 * A bot's name as native will accept it: no ISO controls (native drops the whole
 * message for one), at most 80 UTF-16 units, and never empty.
 */
export function nativeBotName(name: string): string {
  let cut = "";
  for (const char of name) {
    if (controlChars(char)) continue;
    if (cut.length + char.length > MAX_NATIVE_NAME) break;
    cut += char;
  }
  const trimmed = cut.trim();
  return trimmed === "" ? "Bot" : trimmed;
}

function nativeAvatar(value: string | null): string | undefined {
  if (value === null || !BASE64.test(value)) return undefined;
  if (!value.startsWith(PNG_BASE64_PREFIX)) return undefined;
  if (base64Bytes(value) > MAX_AVATAR_PNG_BYTES) return undefined;
  return value;
}

/** The SVG inside the CSS `url()` `frameUrl` produces, or null for an unknown frame. */
export function frameSvg(frame: string): string | null {
  if (!frame.startsWith(FRAME_PREFIX) || !frame.endsWith('")')) return null;
  try {
    return decodeURIComponent(frame.slice(FRAME_PREFIX.length, -2));
  } catch {
    return null;
  }
}

/**
 * The bot avatar's idle key frame as a 96 px PNG, base64 without the data-URL
 * prefix. Drawn through an `<img>` from the same SVG the avatar sprite uses, with
 * smoothing off, so the pixels stay square. Any failure (no canvas, a tainted
 * image, a browser that cannot decode SVG in an image) is simply no avatar.
 */
export async function renderAvatarPng(
  avatar: string | undefined,
  doc: Document | undefined = typeof document === "undefined"
    ? undefined
    : document,
): Promise<string | null> {
  if (!doc) return null;
  try {
    const svg = frameSvg(frameUrl(avatarParts(avatar), "idle", 0, true));
    if (svg === null) return null;
    const image = doc.createElement("img");
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("avatar image failed"));
    });
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    if (typeof image.decode === "function") {
      try {
        await image.decode();
      } catch {
        await loaded;
      }
    } else {
      await loaded;
    }

    const canvas = doc.createElement("canvas");
    canvas.width = AVATAR_SIZE;
    canvas.height = AVATAR_SIZE;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.imageSmoothingEnabled = false;
    context.drawImage(image, 0, 0, AVATAR_SIZE, AVATAR_SIZE);
    const data = canvas.toDataURL("image/png");
    const marker = "data:image/png;base64,";
    return data.startsWith(marker) ? data.slice(marker.length) : null;
  } catch {
    return null;
  }
}

const AVATAR_CACHE = new Map<string, string | null>();

async function cachedAvatar(bot: Bot): Promise<string | null> {
  const key = bot.avatar ?? "";
  const hit = AVATAR_CACHE.get(key);
  if (hit !== undefined) return hit;
  const value = await renderAvatarPng(bot.avatar);
  if (AVATAR_CACHE.size >= 256) AVATAR_CACHE.clear();
  AVATAR_CACHE.set(key, value);
  return value;
}

/**
 * The bots in the order native should show them: the latest conversation's bot
 * first, and the list's own order for bots with no chat yet (a stable sort).
 */
export function orderBotsForNative(
  bots: readonly Bot[],
  conversations: readonly Conversation[],
): Bot[] {
  const latest = new Map<string, number>();
  for (const conversation of conversations) {
    const previous = latest.get(conversation.botId);
    if (previous === undefined || conversation.updatedAt > previous)
      latest.set(conversation.botId, conversation.updatedAt);
  }
  return bots
    .map((bot, index) => ({ bot, index }))
    .sort((a, b) => {
      const at = latest.get(a.bot.id);
      const bt = latest.get(b.bot.id);
      if (at === undefined && bt === undefined) return a.index - b.index;
      if (at === undefined) return 1;
      if (bt === undefined) return -1;
      return bt - at || a.index - b.index;
    })
    .map(({ bot }) => bot);
}

export interface BotsMessageOptions {
  /** Tests replace the canvas; the app draws the real avatar. */
  renderAvatar?: (bot: Bot) => Promise<string | null>;
  maxBots?: number;
  maxBytes?: number;
}

export interface AndroidBotsMessage {
  type: "bots";
  bots: AndroidNativeBot[];
}

/**
 * One `bots` message, already inside native's caps: at most 64 entries, names cut
 * to 80, avatars only until the whole JSON would pass `maxBytes`.
 */
export async function buildBotsMessage(
  bots: readonly Bot[],
  conversations: readonly Conversation[],
  options: BotsMessageOptions = {},
): Promise<AndroidBotsMessage> {
  const maxBots = Math.min(options.maxBots ?? MAX_NATIVE_BOTS, MAX_NATIVE_BOTS);
  const maxBytes = options.maxBytes ?? MAX_BOTS_MESSAGE_BYTES;
  const render = options.renderAvatar ?? cachedAvatar;
  const seen = new Set<string>();
  const ordered = orderBotsForNative(bots, conversations)
    .filter((bot) => {
      if (!HUB_ID.test(bot.id) || seen.has(bot.id)) return false;
      seen.add(bot.id);
      return true;
    })
    .slice(0, maxBots);

  let entries: AndroidNativeBot[] = ordered.map((bot) => ({
    id: bot.id,
    name: nativeBotName(bot.name),
  }));

  // Avatars are added in order. Once one would push the message over the cap,
  // every later bot goes without one: native's limit is per message, not per bot.
  for (let index = 0; index < ordered.length; index++) {
    const bot = ordered[index];
    if (!bot) break;
    let png: string | null;
    try {
      png = await render(bot);
    } catch {
      png = null;
    }
    const avatarPng = nativeAvatar(png);
    if (avatarPng === undefined) continue;
    const candidate = entries.map((entry, at) =>
      at === index ? { ...entry, avatarPng } : entry,
    );
    const encoded = JSON.stringify({ type: "bots", bots: candidate });
    if (utf8Bytes(encoded) > maxBytes) break;
    entries = candidate;
  }

  return { type: "bots", bots: entries };
}

export interface BotsSyncOptions extends BotsMessageOptions {
  delayMs?: number;
  timer?: BridgeTimer;
}

/**
 * Posts the bot cache after the list settles. The caller cancels on every change,
 * so the one-second debounce never sends a half-loaded list; native caches bots
 * after any successful `hello`, with or without the `widget` feature.
 */
export function scheduleBotsToNative(
  bridge: Pick<AndroidBridge, "post" | "helloed">,
  bots: readonly Bot[],
  conversations: readonly Conversation[],
  options: BotsSyncOptions = {},
): () => void {
  if (!bridge.helloed) return () => {};
  const timer = options.timer ?? REAL_BRIDGE_TIMER;
  let cancelled = false;
  const handle = timer.setTimeout(() => {
    void buildBotsMessage(bots, conversations, options).then((message) => {
      if (!cancelled) bridge.post(message);
    });
  }, options.delayMs ?? BOTS_SYNC_DELAY_MS);
  return () => {
    cancelled = true;
    timer.clearTimeout(handle);
  };
}
