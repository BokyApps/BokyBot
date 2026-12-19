/**
 * Shared dialect contract and codec helpers for the H-18/H-18b LLM proxy.
 * Every inbound dialect parses into Hub `LlmMessage`/`LlmToolDef` (never forwarding raw
 * bytes, T6.06) and formats `LlmEvent` streams into SSE frames.
 */
import { z } from "zod";
import type {
  LlmEvent,
  LlmFinishReason,
  LlmMessage,
  LlmToolCall,
  LlmToolDef,
} from "../providers/types.ts";
import type { Usage } from "./openai.ts";

export interface Frame {
  event?: string;
  data: unknown;
}

export interface Answer {
  id: string;
  created: number;
  model: string;
  content: string;
  reasoning: string;
  toolCalls: LlmToolCall[];
  finish: LlmFinishReason;
  usage: Usage;
}

export interface Writer {
  open(): Frame[];
  event(e: LlmEvent): Frame[];
  budgeted(): Frame[];
  error(message: string, code: string): Frame;
  end(usage: Usage, status: string): Frame[];
}

export interface Dialect {
  readonly idPrefix: string;
  complete(answer: Answer): object;
  writer(base: { id: string; created: number; model: string }): Writer;
}

export type MappedRequest =
  | { ok: true; messages: LlmMessage[]; tools: LlmToolDef[] }
  | { ok: false; error: string };

export const ProxyText = z.string().max(1_000_000);
export const ProxyCallId = z.string().min(1).max(200);
export const ProxyName = z.string().min(1).max(128);
export const EMPTY_PARAMS: Record<string, unknown> = {
  type: "object",
  properties: {},
};

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Parses a JSON tool-arguments string into a plain object, or returns an error string. */
export function parseArgsObject(
  raw: unknown,
  label: string,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  if (raw !== undefined && typeof raw !== "string") {
    return { ok: false, error: `${label}: arguments must be a string` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse((raw as string | undefined) || "{}");
  } catch {
    return { ok: false, error: `${label}: arguments must be JSON` };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: `${label}: arguments must be an object` };
  }
  return { ok: true, args: parsed };
}

export function buildToolDef(
  name: string,
  description: unknown,
  parameters: unknown,
): LlmToolDef {
  return {
    name: name.slice(0, 128),
    description:
      typeof description === "string" ? description.slice(0, 8192) : "",
    parameters:
      typeof parameters === "object" && parameters !== null
        ? (parameters as Record<string, unknown>)
        : EMPTY_PARAMS,
  };
}

export function encodeSseFrame(encoder: TextEncoder, f: Frame): Uint8Array {
  const data = typeof f.data === "string" ? f.data : JSON.stringify(f.data);
  return encoder.encode(
    `${f.event ? `event: ${f.event}\n` : ""}data: ${data}\n\n`,
  );
}
