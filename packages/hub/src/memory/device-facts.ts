/**
 * Device facts (M-03): what the Hub knows about one of a user's devices, stored as ordinary
 * memory rows with scope `device` (M-01). There is no table of its own: the rows, their
 * uniqueness and the owner-only trigger all come from `memories`, and ownership is checked here
 * against `devices` before any row is touched.
 *
 * Two kinds of fact share the scope and are told apart by key prefix:
 *   - `auto:*`    reported by the node on hello (N-04). Source `node_info`, so untrusted. A
 *                 report replaces them wholesale: the rows it no longer names are deleted.
 *   - `learned:*` written by the user or the model ("repos live in D:\Code"). A report never
 *                 touches them, and the key is derived from the text so the same fact written
 *                 twice is one row.
 *
 * Every string a node reports is untrusted (INV-04 / SEC-21): it is cleaned of control and
 * format characters and capped before it is stored, so a hostname cannot carry a newline or a
 * bidi override into a prompt, and an oversized one cannot bloat it.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  type Device,
  type DeviceId,
  type DeviceInfo,
  defineTool,
  ErrorCode,
  RpcError,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import { devicesRepo } from "../storage/devices.ts";
import { StorageError } from "../storage/errors.ts";
import { atomically, type Clock } from "../storage/util.ts";
import type { HubTool } from "../tools/types.ts";
import { memoriesRepo } from "./repo.ts";
import type { MemoryEntry } from "./schema.ts";

/** Each node-supplied label (a shell, a tool, a hostname) is at most this long. */
const LABEL_MAX = 128;
/** A fact's whole text, and a learned fact's text, is at most this long. */
const FACT_MAX = 512;
/** The node's own list caps (`DeviceInfo`); we also stop at them, so a long list is cut. */
const MAX_ITEMS = 64;
/** Learned facts per device. Each one is injected into a prompt, so the count is bounded. */
export const MAX_LEARNED = 50;
/** Enough for every auto fact and every learned fact on one device. */
const MAX_ROWS = 200;

const AUTO = "auto:";
const LEARNED = "learned:";

export interface DeviceFact {
  key: string;
  kind: "auto" | "learned";
  text: string;
  source: TrustSource;
  updatedAt: number;
}

/**
 * Control and format characters, surrogates, and the Unicode line and paragraph separators.
 * They become spaces, not nothing, so "host\nname" reads as two words rather than one.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

/** Removes unsafe characters, collapses whitespace, and caps the result at `max` characters. */
export function cleanText(input: string, max: number): string {
  const spaced = input.replace(UNSAFE, " ").replace(/\s+/g, " ").trim();
  return clip(spaced, max);
}

/** Caps a string at `max` code points, ending with an ellipsis when it had to cut. */
function clip(s: string, max: number): string {
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  return `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * Joins as many whole items as fit in `max`, and says how many were left out. Dropping whole
 * items (rather than cutting mid-name) keeps every name the model sees intact.
 */
function joinWithin(
  items: readonly string[],
  max: number,
  omitted = 0,
): string {
  for (let kept = items.length; kept > 0; kept--) {
    const more = items.length - kept + omitted;
    const body = items.slice(0, kept).join(", ");
    const text = more > 0 ? `${body} (+${more} more)` : body;
    if (Array.from(text).length <= max) return text;
  }
  return `(+${items.length + omitted} more)`;
}

/**
 * A list fact: `Label: a, b, c`, capped at FACT_MAX. Items past MAX_ITEMS are counted in the
 * "(+N more)" marker rather than dropped silently, so the model never thinks a list is complete
 * when it was cut. Nothing to list, no fact.
 */
function listFact(label: string, items: readonly string[]): string | null {
  const distinct = [...new Set(items.filter((s) => s !== ""))];
  if (distinct.length === 0) return null;
  const head = distinct.slice(0, MAX_ITEMS);
  const prefix = `${label}: `;
  return (
    prefix +
    joinWithin(
      head,
      FACT_MAX - Array.from(prefix).length,
      distinct.length - head.length,
    )
  );
}

/** A single-value fact: `Label: value`, truncated (not dropped) at FACT_MAX. */
function valueFact(label: string, value: string): string | null {
  return value === "" ? null : clip(`${label}: ${value}`, FACT_MAX);
}

/** The auto facts a report implies, keyed by their row key. Empty values are left out. */
function autoFacts(info: DeviceInfo): Map<string, string> {
  const platform = [info.os, info.arch, info.osVersion ?? ""]
    .map((s) => cleanText(s, LABEL_MAX))
    .filter((s) => s !== "")
    .join(", ");
  const tools = info.tools.map((t) => {
    const name = cleanText(t.name, LABEL_MAX);
    const version = cleanText(t.version ?? "", LABEL_MAX);
    if (name === "") return "";
    return version === "" ? name : `${name} ${version}`;
  });
  const shells = info.shells.map((s) => cleanText(s, LABEL_MAX));

  const candidates: [string, string | null][] = [
    ["platform", valueFact("Operating system", platform)],
    ["hostname", valueFact("Hostname", cleanText(info.hostname, LABEL_MAX))],
    [
      "home_dir",
      valueFact("Home directory", cleanText(info.homeDir, FACT_MAX)),
    ],
    ["shells", listFact("Shells", shells)],
    ["tools", listFact("Tools", tools)],
  ];
  const facts = new Map<string, string>();
  for (const [key, text] of candidates) {
    if (text !== null) facts.set(`${AUTO}${key}`, text);
  }
  return facts;
}

/** A learned fact's key: the hash of its cleaned text, so the same fact is the same row. */
function learnedKey(text: string): string {
  return `${LEARNED}${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/**
 * The device-facts store. Every method takes the user as its first argument, and a device the
 * user does not own is treated exactly like one that does not exist: `null` or `false`, never
 * an error that says which it was.
 */
export function deviceFactsRepo(db: Database, now: Clock) {
  const memories = memoriesRepo(db, now);
  const devices = devicesRepo(db);

  const owns = (userId: UserId, deviceId: DeviceId): boolean =>
    devices.get(userId, deviceId) !== null;

  const toFact = (e: MemoryEntry): DeviceFact => ({
    key: e.key,
    kind: e.key.startsWith(AUTO) ? "auto" : "learned",
    text: e.content,
    source: e.source,
    updatedAt: e.updatedAt,
  });

  const rows = (userId: UserId, deviceId: DeviceId): DeviceFact[] =>
    memories
      .list(userId, { scope: "device", deviceId, limit: MAX_ROWS })
      .map(toFact);

  return {
    /** The devices this user owns, for resolving a name or id. */
    devicesOf(userId: UserId): Device[] {
      return devices.list(userId);
    },

    /**
     * Replaces the device's auto facts with the ones this report implies, in one transaction.
     * Learned facts are left as they are. Returns the device's facts afterwards.
     */
    recordDeviceReport(
      userId: UserId,
      deviceId: DeviceId,
      info: DeviceInfo,
    ): DeviceFact[] | null {
      return atomically(db, () => {
        if (!owns(userId, deviceId)) return null;
        const next = autoFacts(info);
        for (const [key, content] of next) {
          memories.write(userId, {
            scope: "device",
            key,
            deviceId,
            content,
            source: "node_info",
          });
        }
        for (const row of rows(userId, deviceId)) {
          if (row.kind === "auto" && !next.has(row.key)) {
            memories.delete(userId, {
              scope: "device",
              key: row.key,
              deviceId,
            });
          }
        }
        return rows(userId, deviceId);
      });
    },

    /** Every fact for one of the user's devices, or `null` if the user does not own it. */
    list(userId: UserId, deviceId: DeviceId): DeviceFact[] | null {
      return owns(userId, deviceId) ? rows(userId, deviceId) : null;
    },

    /**
     * Adds a learned fact. Writing the same text again updates its source and time rather than
     * adding a row. Throws if the text is empty or the device is full of learned facts.
     */
    addLearned(
      userId: UserId,
      deviceId: DeviceId,
      text: string,
      source: "user" | "model",
    ): DeviceFact | null {
      const content = cleanText(text, FACT_MAX);
      if (content === "") {
        throw new StorageError(
          "invalid_input",
          "a learned fact must not be empty",
        );
      }
      return atomically(db, () => {
        if (!owns(userId, deviceId)) return null;
        const key = learnedKey(content);
        const exists =
          memories.get(userId, { scope: "device", key, deviceId }) !== null;
        if (!exists) {
          const learned = rows(userId, deviceId).filter(
            (r) => r.kind === "learned",
          );
          if (learned.length >= MAX_LEARNED) {
            throw new StorageError(
              "invalid_input",
              `a device holds at most ${MAX_LEARNED} learned facts`,
            );
          }
        }
        return toFact(
          memories.write(userId, {
            scope: "device",
            key,
            deviceId,
            content,
            source,
          }),
        );
      });
    },

    /**
     * Removes one learned fact by its key. Auto facts are refused here: a report owns them, and
     * the next report would only write them back.
     */
    removeLearned(userId: UserId, deviceId: DeviceId, key: string): boolean {
      if (!key.startsWith(LEARNED) || !owns(userId, deviceId)) return false;
      return memories.delete(userId, { scope: "device", key, deviceId });
    },
  };
}

export type DeviceFactsRepo = ReturnType<typeof deviceFactsRepo>;

// ── The `device_facts` tool ─────────────────────────────────────────────────────

/**
 * Named `device_name`, not `device`: `defineTool` reserves `device` for targeting (tools.ts),
 * even on a tool that is not targetable. The name or id is matched only against the caller's
 * own devices, so it can't reach anyone else's.
 */
export const deviceFactsTool = defineTool({
  name: "device_facts",
  description:
    "Lists what is known about one of the user's devices: its reported operating system, hostname, home directory, shells and tools, and facts learned about it. Reported facts come from the device itself. Omit device_name to list every device the user owns.",
  params: z.object({
    device_name: z
      .string()
      .min(1)
      .max(LABEL_MAX)
      .optional()
      .describe(
        "The device's name or id. Omit to list all of the user's devices.",
      ),
  }),
  targetable: false,
  risk: "read",
});

export interface DeviceFactsArgs {
  device_name?: string | undefined;
}

/**
 * The tool's handler. Returns text for the model, labelled so reported and learned facts are
 * told apart. The output is untrusted data, and the Hub fences it before it goes into a prompt.
 */
export function deviceFactsHandler(store: DeviceFactsRepo) {
  return (args: DeviceFactsArgs, ctx: { userId: UserId }): string => {
    const mine = store.devicesOf(ctx.userId);
    const wanted =
      typeof args.device_name === "string" ? args.device_name.trim() : "";

    let targets: Device[];
    if (wanted === "") {
      targets = mine;
    } else {
      const byId = mine.find((d) => d.id === wanted);
      const byName = mine.filter((d) => d.name === wanted);
      if (byId) targets = [byId];
      else if (byName.length === 1) targets = byName;
      else if (byName.length > 1) {
        return "More than one of your devices has that name. Use its id instead.";
      } else {
        return "No device you own matches that name or id.";
      }
    }

    if (targets.length === 0) return "You have no devices yet.";
    return targets
      .map((d) => render(d, store.list(ctx.userId, d.id) ?? []))
      .join("\n\n");
  };
}

function render(device: Device, facts: DeviceFact[]): string {
  const name = cleanText(device.name, LABEL_MAX);
  const head = `Device "${name}" (${device.kind})`;
  if (facts.length === 0) {
    return `${head}: no facts yet. They appear when the device connects, or when a fact is learned about it.`;
  }
  const reported = facts.filter((f) => f.kind === "auto");
  const learned = facts.filter((f) => f.kind === "learned");
  const lines = [`${head}:`];
  if (reported.length > 0) {
    lines.push("Reported by the device (self-reported, unverified):");
    for (const f of reported) lines.push(`- ${f.text}`);
  }
  if (learned.length > 0) {
    lines.push("Learned (written by the user or the assistant):");
    for (const f of learned) lines.push(`- ${f.text}`);
  }
  return lines.join("\n");
}

/**
 * `device_facts` as a Hub tool for the agent loop. Its text comes from the node's own report
 * and from learned notes, so it is untrusted (`node_info`, INV-10).
 */
export function deviceFactsHubTool(store: DeviceFactsRepo): HubTool {
  const handler = deviceFactsHandler(store);
  return {
    def: deviceFactsTool,
    source: "node_info",
    async run(args, ctx) {
      const output = handler(
        {
          ...(typeof args.device_name === "string"
            ? { device_name: args.device_name }
            : {}),
        },
        { userId: ctx.userId },
      );
      return { status: "ok", output, truncated: false };
    },
  };
}

// ── Client API ──────────────────────────────────────────────────────────────────

/**
 * `device.facts`, `device.addFact` and `device.removeFact` (M-03): the device's owner reads its
 * facts and adds or removes learned ones. The user comes from the connection (INV-03); a device
 * the caller doesn't own, shared with them or not, reads as missing. What the owner writes here
 * is their own text (source `user`); the assistant writing facts waits for H-13's approvals,
 * since anything that outlives a tainted run needs one (INV-14).
 */
export function deviceFactsClientHandler(
  store: DeviceFactsRepo,
): ConnectionHandler {
  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
  return {
    client: {
      methods: {
        "device.facts": (conn: ClientConnection, p) => {
          const facts = store.list(conn.identity.userId, p.deviceId);
          if (facts === null) throw notFound();
          return { facts };
        },
        "device.addFact": (conn: ClientConnection, p) => {
          let fact: DeviceFact | null;
          try {
            fact = store.addLearned(
              conn.identity.userId,
              p.deviceId,
              p.text,
              "user",
            );
          } catch (e) {
            // The store's messages name the rule, never the text.
            if (e instanceof StorageError && e.code === "invalid_input") {
              throw new RpcError(ErrorCode.InvalidParams, e.message);
            }
            throw e;
          }
          if (fact === null) throw notFound();
          return { fact };
        },
        "device.removeFact": (conn: ClientConnection, p) => ({
          removed: store.removeLearned(conn.identity.userId, p.deviceId, p.key),
        }),
      },
    },
  };
}
