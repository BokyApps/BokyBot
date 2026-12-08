/**
 * Purelymail Admin API v0 client for server-side app-password provisioning and rollback.
 *
 * Security invariants:
 * - Pinned strictly to `https://purelymail.com/api/v0/...` via `pinnedFetch` (`net/egress.ts`).
 * - Enforces public-egress IP validation (`egressPolicy`), refuses redirects (`redirect: "manual"`),
 *   caps response size, and never formats the API key or minted app password into errors or logs.
 * - Strictly invoked from owner Settings RPCs (`botEmail.purelymail.connect` / `.update`),
 *   never exposed as a bot tool.
 */

import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";

export const PURELYMAIL_API_HOST = "purelymail.com";
export const PURELYMAIL_API_BASE = `https://${PURELYMAIL_API_HOST}/api/v0`;
const MAX_API_BODY = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

export type PurelymailApiErrorKind =
  | "auth"
  | "not_found"
  | "invalid"
  | "redirect"
  | "server"
  | "unreachable";

export class PurelymailApiError extends Error {
  constructor(
    readonly kind: PurelymailApiErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "PurelymailApiError";
  }
}

export interface PurelymailAdminApiOptions {
  fetch?: PinnedFetch;
  lookup?: Lookup;
  /** Test-only override for loopback/private addresses. Always false in production. */
  allowPrivate?: boolean;
  timeoutMs?: number;
}

export interface PurelymailAdminApi {
  createAppPassword(
    apiKey: string,
    params: { userHandle: string; name: string },
  ): Promise<{ appPassword: string }>;
  deleteAppPassword(
    apiKey: string,
    params: { userName: string; appPassword: string },
  ): Promise<void>;
}

function hasLineBreakOrNul(value: string): boolean {
  return /[\r\n\0]/.test(value);
}

async function readCapped(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        throw new PurelymailApiError(
          "unreachable",
          "Purelymail API timed out. Try again.",
        );
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_API_BODY) {
        throw new PurelymailApiError(
          "invalid",
          "Purelymail API returned an unexpectedly large response.",
        );
      }
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function mapHttpError(status: number): PurelymailApiError {
  if (status === 401 || status === 403) {
    return new PurelymailApiError(
      "auth",
      "Purelymail refused the selected API key. Check that it is an active Purelymail API key.",
    );
  }
  if (status === 404) {
    return new PurelymailApiError(
      "not_found",
      "Purelymail couldn't find that mailbox user. Check the email address or login username.",
    );
  }
  if (status >= 500) {
    return new PurelymailApiError(
      "server",
      "Purelymail's API returned a temporary error. Try again shortly.",
    );
  }
  return new PurelymailApiError(
    "invalid",
    "Purelymail rejected the app password request. Check your API key and mailbox address.",
  );
}

function mapApiErrorCode(code: string): PurelymailApiError {
  const norm = code.trim().toUpperCase();
  if (
    norm.includes("AUTH") ||
    norm.includes("TOKEN") ||
    norm.includes("KEY") ||
    norm.includes("PERM") ||
    norm === "UNAUTHORIZED" ||
    norm === "FORBIDDEN"
  ) {
    return new PurelymailApiError(
      "auth",
      "Purelymail refused the selected API key. Check that it is an active Purelymail API key.",
    );
  }
  if (
    norm.includes("USER_NOT_FOUND") ||
    norm.includes("INVALID_USER") ||
    norm.includes("NO_SUCH_USER") ||
    norm === "NOT_FOUND"
  ) {
    return new PurelymailApiError(
      "not_found",
      "Purelymail couldn't find that mailbox user. Check the email address or login username.",
    );
  }
  return new PurelymailApiError(
    "invalid",
    "Purelymail rejected the app password request. Check your API key and mailbox address.",
  );
}

export function createPurelymailAdminApi(
  options: PurelymailAdminApiOptions = {},
): PurelymailAdminApi {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const allowPrivate = options.allowPrivate === true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function post(
    apiKey: string,
    path: "/createAppPassword" | "/deleteAppPassword",
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (apiKey === "" || hasLineBreakOrNul(apiKey)) {
      throw new PurelymailApiError(
        "auth",
        "The selected Purelymail API key is invalid.",
      );
    }
    const url = `${PURELYMAIL_API_BASE}${path}`;
    const target = new URL(url);
    if (
      target.protocol !== "https:" ||
      target.hostname !== PURELYMAIL_API_HOST
    ) {
      throw new PurelymailApiError(
        "invalid",
        "Purelymail API URL validation failed.",
      );
    }

    let addresses: string[] | null;
    try {
      addresses = await resolveHost(target.hostname, lookup);
    } catch {
      addresses = null;
    }
    if (
      addresses === null ||
      addresses.length === 0 ||
      (!allowPrivate && egressPolicy().check(addresses) !== "ok")
    ) {
      throw new PurelymailApiError(
        "unreachable",
        "Could not reach Purelymail's API.",
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(
        url,
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            "user-agent": "BokyBot/0.1 (purelymail)",
            "Purelymail-Api-Token": apiKey,
          },
          body: JSON.stringify(body),
          redirect: "manual",
          signal: controller.signal,
        },
        addresses,
      );
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        throw new PurelymailApiError(
          "redirect",
          "Purelymail API returned an unexpected redirect.",
        );
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw mapHttpError(response.status);
      }
      const text = await readCapped(response, controller.signal);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new PurelymailApiError(
          "invalid",
          "Purelymail API returned an unreadable response.",
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new PurelymailApiError(
          "invalid",
          "Purelymail API returned an unreadable response.",
        );
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.type === "error") {
        const code = typeof obj.code === "string" ? obj.code : "";
        throw mapApiErrorCode(code);
      }
      return obj;
    } catch (error) {
      if (error instanceof PurelymailApiError) throw error;
      throw new PurelymailApiError(
        "unreachable",
        "Could not reach Purelymail's API.",
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async createAppPassword(apiKey, params) {
      if (
        params.userHandle.trim() === "" ||
        hasLineBreakOrNul(params.userHandle) ||
        hasLineBreakOrNul(params.name)
      ) {
        throw new PurelymailApiError(
          "invalid",
          "Invalid Purelymail mailbox user or app password label.",
        );
      }
      const data = await post(apiKey, "/createAppPassword", {
        userHandle: params.userHandle.trim(),
        name: params.name.trim(),
      });
      const result = data.result;
      if (
        !result ||
        typeof result !== "object" ||
        Array.isArray(result) ||
        typeof (result as Record<string, unknown>).appPassword !== "string"
      ) {
        throw new PurelymailApiError(
          "invalid",
          "Purelymail API did not return an app password.",
        );
      }
      const appPassword = (result as Record<string, unknown>)
        .appPassword as string;
      if (appPassword === "" || hasLineBreakOrNul(appPassword)) {
        throw new PurelymailApiError(
          "invalid",
          "Purelymail API returned an invalid app password.",
        );
      }
      return { appPassword };
    },

    async deleteAppPassword(apiKey, params) {
      if (
        params.userName.trim() === "" ||
        params.appPassword === "" ||
        hasLineBreakOrNul(params.userName) ||
        hasLineBreakOrNul(params.appPassword)
      ) {
        return;
      }
      await post(apiKey, "/deleteAppPassword", {
        userName: params.userName.trim(),
        appPassword: params.appPassword,
      });
    },
  };
}
