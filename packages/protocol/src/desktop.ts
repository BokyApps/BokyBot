import { z } from "zod";
import { LIMITS, Timestamp, UntrustedLabel } from "./common.ts";
import { type BotId, DesktopBoxId, DeviceId, type UserId } from "./ids.ts";
import { sha256Hex } from "./signing.ts";

/*
 * RD-02: a desktop box a person can open, and that a bot can drive.
 *
 * The node runs a LinuxServer Webtop container and streams it to the Hub over the node
 * link. Two boundaries shape these types:
 *
 * - **The port never crosses the wire.** Only the node knows which loopback port its box
 *   listens on; the Hub names a box id and the node resolves the port itself, so a Hub (or
 *   anything that talks to it as one) can never point the tunnel at another service.
 * - **The image is pinned by digest** (docs/design/connectors.md §4, spikes/RD-02). The
 *   tag alone is mutable: whoever can push `debian-xfce` would otherwise choose what runs
 *   on a node.
 */

/**
 * The one image a desktop box runs: LinuxServer Webtop (Selkies, WebSocket streaming),
 * Debian XFCE, pinned to the multi-arch manifest digest current on 2026-11-15. Updating it
 * is a deliberate change (a 3.75 GB pull on every node that starts a box).
 */
export const DESKTOP_IMAGE =
  "lscr.io/linuxserver/webtop:debian-xfce@sha256:4ec1d3cfb8df2e6e1c9d73c25bc1c8b42947e6861c3ef6a22e68b2f4cc94699f";

/** The port Selkies listens on inside the container (the image's own). */
export const DESKTOP_INNER_PORT = 3000;
/** The X display the box's desktop runs on (XFCE on :1 in the image). */
export const DESKTOP_DISPLAY = ":1";
/** How many boxes one device may hold at once. */
export const DESKTOP_MAX_BOXES = 4;
/** Maximum per-(userId, botId) sandbox desktop boxes one node may hold at once. */
export const DESKTOP_MAX_SANDBOX_BOXES = 16;
/** Prefix distinguishing per-(userId, botId) isolated sandbox desktop boxes from host device boxes. */
export const SANDBOX_DESKTOP_BOX_PREFIX = "dsb_sb";

/** True when `boxId` is a deterministic per-(userId, botId) sandbox desktop box id. */
export function isSandboxDesktopBoxId(boxId: string): boolean {
  return /^dsb_sb[0-9a-f]{20}$/.test(boxId);
}

/**
 * Deterministic, collision-resistant `DesktopBoxId` strictly scoped to `(userId, botId)`.
 * Keeps every user's sandboxed bot desktop container, volume, network, and browser profile
 * isolated from host device desktops and from every other user or bot.
 */
export async function sandboxDesktopBoxId(
  botId: BotId,
  userId?: UserId,
): Promise<DesktopBoxId> {
  const input = new TextEncoder().encode(
    `bokybot-sandbox-desktop-v1:${userId ?? ""}:${botId}`,
  );
  const hex = await sha256Hex(input);
  return `${SANDBOX_DESKTOP_BOX_PREFIX}${hex.slice(0, 20)}` as DesktopBoxId;
}
/** How long a box may sit with no viewer and no bot action before it stops (volume kept). */
export const DESKTOP_IDLE_STOP_MS = 30 * 60_000;
/** The desktop cookie's life; it is renewed while a viewer keeps using the box. */
export const DESKTOP_COOKIE_TTL_MS = 15 * 60_000;
/** How long the signed ticket a client redeems for that cookie may live. */
export const DESKTOP_TICKET_TTL_MS = 60_000;
/** Live tunnels (HTTP requests and WebSocket viewers) one node may carry for a box. */
export const DESKTOP_MAX_TUNNELS = 8;
/** Largest request body the Hub forwards (forms only; file transfer is off by default). */
export const DESKTOP_REQUEST_BODY_MAX = 512 * 1024;
/** Largest response body the Hub buffers from a box (a JS/wasm bundle, not a video). */
export const DESKTOP_RESPONSE_BODY_MAX = 32 * 1024 * 1024;
/** Bytes per tunnel frame before base64: keeps a frame well inside `LIMITS.frameBytes`. */
export const DESKTOP_TUNNEL_CHUNK_BYTES = 48 * 1024;
/** Base64 characters in one full tunnel chunk: `ceil(chunkBytes / 3) * 4`. */
export const DESKTOP_TUNNEL_CHUNK_CHARS =
  Math.ceil(DESKTOP_TUNNEL_CHUNK_BYTES / 3) * 4;
/** The first-start pull (3.75 GB), said plainly before anyone presses Start. */
export const DESKTOP_FIRST_PULL_MB = 3_750;

/** A tunnel id the Hub mints for one browser request or viewer. */
export const DesktopTunnelId = z
  .string()
  .regex(/^dtl_[a-z0-9]{16,40}$/, "expected a desktop tunnel id (dtl_…)");
export type DesktopTunnelId = z.infer<typeof DesktopTunnelId>;

/** The container runtime a node found. `null` on a device that has neither. */
export const DesktopRuntime = z.enum(["podman", "docker"]);
export type DesktopRuntime = z.infer<typeof DesktopRuntime>;

/**
 * Where a box is in its life. `pulling` is the image download (the only long one);
 * `starting` is the container boot; `stopped` keeps its volume, so a login inside the box
 * survives a stop.
 */
export const DesktopBoxState = z.enum([
  "pulling",
  "starting",
  "running",
  "stopped",
  "error",
]);
export type DesktopBoxState = z.infer<typeof DesktopBoxState>;

/** One desktop box, as Devices and a bot see it. Never a port, a volume path or an argv. */
export const DesktopBoxView = z.object({
  id: DesktopBoxId,
  deviceId: DeviceId,
  /** A person-facing label ("Desktop"). */
  name: z.string().min(1).max(LIMITS.name),
  state: DesktopBoxState,
  /** Percent complete while `pulling`; absent otherwise. */
  progress: z.number().int().min(0).max(100).optional(),
  /**
   * One fixed plain-words line when `state` is `error` ("The desktop stopped: the
   * container runtime refused it"). Never the runtime's own stderr.
   */
  detail: z.string().min(1).max(300).optional(),
  /** True when this box is an isolated per-(userId, botId) sandbox desktop. */
  sandbox: z.boolean().optional(),
  createdAt: Timestamp,
  /** The last time a viewer or a bot used it (the idle timer's anchor). */
  lastUsedAt: Timestamp.optional(),
});
export type DesktopBoxView = z.infer<typeof DesktopBoxView>;

/** A device's desktop side, as Settings → Devices shows it. */
export const DesktopDeviceView = z.object({
  deviceId: DeviceId,
  /** False when the node is away: the boxes are the last known state, not live. */
  online: z.boolean(),
  /** The runtime the node found, or null when it has neither podman nor Docker. */
  runtime: DesktopRuntime.nullable(),
  boxes: z.array(DesktopBoxView).max(DESKTOP_MAX_BOXES),
  /**
   * RD-03: false when the node's build has no desktop box at all (it answers
   * `MethodNotFound`), so Devices says "update this device" instead of "no podman or
   * Docker". Absent means the device supports one.
   */
  supported: z.boolean().optional(),
});
export type DesktopDeviceView = z.infer<typeof DesktopDeviceView>;

/**
 * RD-03: the origin a browser reaches the Hub at (`https://hub.example.com`), as the Hub
 * itself declares it. The node puts it in the box's `SELKIES_ALLOWED_ORIGINS`, because
 * Selkies checks the page's Origin against it and the node's own Hub URL is only the
 * loopback address behind the proxy. Validated again by the node; never a path or a query.
 */
export const DesktopOrigin = z
  .string()
  .max(300)
  .regex(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing controls is the point
    /^https?:\/\/[^\s/?#@\\\u0000-\u001f\u007f]+$/i,
    "expected an http(s) origin",
  );

/** A forwarded HTTP header. Names and values are ASCII and carry no controls. */
export const DesktopHeader = z.tuple([
  z.string().regex(/^[A-Za-z0-9-]{1,64}$/, "expected an HTTP header name"),
  z.string().regex(/^[\t\x20-\x7e]{0,2048}$/, "expected an HTTP header value"),
]);
export type DesktopHeader = z.infer<typeof DesktopHeader>;

/** A path inside the box, with its query string. Always absolute; never a URL or a host. */
export const DesktopTunnelPath = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^\/[^\s]*$/, "expected an absolute path")
  .refine((p) => !/[\r\n\0]/.test(p), "a path carries no control characters");
export type DesktopTunnelPath = z.infer<typeof DesktopTunnelPath>;

/** What one tunnel is: a single HTTP exchange, or a WebSocket viewer. */
export const DesktopTunnelKind = z.enum(["http", "ws"]);
export type DesktopTunnelKind = z.infer<typeof DesktopTunnelKind>;

/** Why a tunnel ended. Only `done` is ordinary; the rest are reported to the viewer. */
export const DesktopTunnelEndReason = z.enum([
  "done",
  "box_stopped",
  "box_closed",
  "error",
  "busy",
  "timeout",
]);
export type DesktopTunnelEndReason = z.infer<typeof DesktopTunnelEndReason>;

/** Base64 of at most one tunnel chunk. */
export const DesktopChunk = z
  .string()
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64")
  .max(DESKTOP_TUNNEL_CHUNK_CHARS);
export type DesktopChunk = z.infer<typeof DesktopChunk>;

/** Maximum inline Open Desktop links attached to one chat message. */
export const MAX_MESSAGE_DESKTOPS = 4;

/**
 * Direct one-tap link to a desktop box started or opened during a run,
 * rendered as an inline action card right in chat (including delivered
 * background task reports). Opening still mints an owner-scoped cookie via
 * `POST /desktop/session` so device ownership and box state are enforced.
 */
export const MessageDesktop = z.object({
  /** Host device id; omitted for sandbox-linked desktops so non-owners never see the Sandbox Host id. */
  deviceId: DeviceId.optional(),
  boxId: DesktopBoxId,
  /** True when this desktop is the bot's own isolated sandbox desktop box. */
  sandbox: z.boolean().optional(),
  /** Human-readable device label captured when the reply was created. */
  deviceName: UntrustedLabel.min(1).optional(),
});
export type MessageDesktop = z.infer<typeof MessageDesktop>;

export const MessageDesktops = z
  .array(MessageDesktop)
  .max(MAX_MESSAGE_DESKTOPS);
export type MessageDesktops = z.infer<typeof MessageDesktops>;
