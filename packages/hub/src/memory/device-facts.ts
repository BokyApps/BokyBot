/**
 * Device facts (M-03): auto-reported (`auto:*`) and learned (`learned:*`) facts per owned device.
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

const LABEL_MAX = 128;
const FACT_MAX = 512;
const MAX_ITEMS = 64;
export const MAX_LEARNED = 50;
const AUTO = "auto:";
const LEARNED = "learned:";
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

export interface DeviceFact {
  key: string;
  kind: "auto" | "learned";
  text: string;
  source: TrustSource;
  updatedAt: number;
}

function clip(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join("")}…`;
}

export const cleanText = (input: string, max: number): string =>
  clip(input.replace(UNSAFE, " ").replace(/\s+/g, " ").trim(), max);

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

function listFact(label: string, items: readonly string[]): string | null {
  const distinct = [...new Set(items.filter(Boolean))];
  if (!distinct.length) return null;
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

const valueFact = (label: string, value: string): string | null =>
  value ? clip(`${label}: ${value}`, FACT_MAX) : null;

function autoFacts(info: DeviceInfo): Map<string, string> {
  const platform = [info.os, info.arch, info.osVersion ?? ""]
    .map((s) => cleanText(s, LABEL_MAX))
    .filter(Boolean)
    .join(", ");
  const tools = info.tools.map((t) => {
    const name = cleanText(t.name, LABEL_MAX);
    const version = cleanText(t.version ?? "", LABEL_MAX);
    return !name ? "" : version ? `${name} ${version}` : name;
  });
  const candidates: [string, string | null][] = [
    ["platform", valueFact("Operating system", platform)],
    ["hostname", valueFact("Hostname", cleanText(info.hostname, LABEL_MAX))],
    [
      "home_dir",
      valueFact("Home directory", cleanText(info.homeDir, FACT_MAX)),
    ],
    [
      "shells",
      listFact(
        "Shells",
        info.shells.map((s) => cleanText(s, LABEL_MAX)),
      ),
    ],
    ["tools", listFact("Tools", tools)],
  ];
  const facts = new Map<string, string>();
  for (const [key, text] of candidates)
    if (text !== null) facts.set(`${AUTO}${key}`, text);
  return facts;
}

export function deviceFactsRepo(db: Database, now: Clock) {
  const memories = memoriesRepo(db, now);
  const devices = devicesRepo(db);
  const owns = (userId: UserId, deviceId: DeviceId) =>
    devices.get(userId, deviceId) !== null;
  const toFact = (e: MemoryEntry): DeviceFact => ({
    key: e.key,
    kind: e.key.startsWith(AUTO) ? "auto" : "learned",
    text: e.content,
    source: e.source,
    updatedAt: e.updatedAt,
  });
  const rows = (userId: UserId, deviceId: DeviceId) =>
    memories
      .list(userId, { scope: "device", deviceId, limit: 200 })
      .map(toFact);

  return {
    devicesOf: (userId: UserId): Device[] => devices.list(userId),

    recordDeviceReport: (
      userId: UserId,
      deviceId: DeviceId,
      info: DeviceInfo,
    ): DeviceFact[] | null =>
      atomically(db, () => {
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
      }),

    list: (userId: UserId, deviceId: DeviceId): DeviceFact[] | null =>
      owns(userId, deviceId) ? rows(userId, deviceId) : null,

    addLearned(
      userId: UserId,
      deviceId: DeviceId,
      text: string,
      source: "user" | "model",
    ): DeviceFact | null {
      const content = cleanText(text, FACT_MAX);
      if (!content) {
        throw new StorageError(
          "invalid_input",
          "a learned fact must not be empty",
        );
      }
      return atomically(db, () => {
        if (!owns(userId, deviceId)) return null;
        const key = `${LEARNED}${createHash("sha256").update(content, "utf8").digest("hex")}`;
        if (!memories.get(userId, { scope: "device", key, deviceId })) {
          const count = rows(userId, deviceId).filter(
            (r) => r.kind === "learned",
          ).length;
          if (count >= MAX_LEARNED) {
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

    removeLearned: (userId: UserId, deviceId: DeviceId, key: string): boolean =>
      key.startsWith(LEARNED) &&
      owns(userId, deviceId) &&
      memories.delete(userId, { scope: "device", key, deviceId }),
  };
}

export type DeviceFactsRepo = ReturnType<typeof deviceFactsRepo>;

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

export function deviceFactsHandler(store: DeviceFactsRepo) {
  return (args: DeviceFactsArgs, ctx: { userId: UserId }): string => {
    const mine = store.devicesOf(ctx.userId);
    const wanted =
      typeof args.device_name === "string" ? args.device_name.trim() : "";
    const targets = !wanted
      ? mine
      : mine.filter((d) => d.id === wanted).length
        ? mine.filter((d) => d.id === wanted)
        : mine.filter((d) => d.name === wanted);
    if (wanted && targets.length > 1) {
      return "More than one of your devices has that name. Use its id instead.";
    }
    if (wanted && !targets.length) {
      return "No device you own matches that name or id.";
    }
    if (!targets.length) return "You have no devices yet.";
    return targets
      .map((d) => render(d, store.list(ctx.userId, d.id) ?? []))
      .join("\n\n");
  };
}

function render(device: Device, facts: DeviceFact[]): string {
  const head = `Device "${cleanText(device.name, LABEL_MAX)}" (${device.kind})`;
  if (!facts.length) {
    return `${head}: no facts yet. They appear when the device connects, or when a fact is learned about it.`;
  }
  const reported = facts.filter((f) => f.kind === "auto");
  const learned = facts.filter((f) => f.kind === "learned");
  const lines = [`${head}:`];
  if (reported.length) {
    lines.push("Reported by the device (self-reported, unverified):");
    for (const f of reported) lines.push(`- ${f.text}`);
  }
  if (learned.length) {
    lines.push("Learned (written by the user or the assistant):");
    for (const f of learned) lines.push(`- ${f.text}`);
  }
  return lines.join("\n");
}

export function deviceFactsHubTool(store: DeviceFactsRepo): HubTool {
  const handler = deviceFactsHandler(store);
  return {
    def: deviceFactsTool,
    source: "node_info",
    run: async (args, ctx) => ({
      status: "ok",
      output: handler(
        typeof args.device_name === "string"
          ? { device_name: args.device_name }
          : {},
        { userId: ctx.userId },
      ),
      truncated: false,
    }),
  };
}

export function deviceFactsClientHandler(
  store: DeviceFactsRepo,
): ConnectionHandler {
  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
  return {
    client: {
      methods: {
        "device.facts": (conn: ClientConnection, p) => ({
          facts:
            store.list(conn.identity.userId, p.deviceId) ??
            (() => {
              throw notFound();
            })(),
        }),
        "device.addFact": (conn: ClientConnection, p) => {
          try {
            const fact = store.addLearned(
              conn.identity.userId,
              p.deviceId,
              p.text,
              "user",
            );
            if (fact === null) throw notFound();
            return { fact };
          } catch (e) {
            if (e instanceof StorageError && e.code === "invalid_input") {
              throw new RpcError(ErrorCode.InvalidParams, e.message);
            }
            throw e;
          }
        },
        "device.removeFact": (conn: ClientConnection, p) => ({
          removed: store.removeLearned(conn.identity.userId, p.deviceId, p.key),
        }),
      },
    },
  };
}
