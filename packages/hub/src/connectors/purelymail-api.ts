/**
 * Purelymail Admin API v0 client (pinned HTTPS, no redirects, capped body, safe errors).
 */
import { type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import {
  cancelBody,
  hasCtrl,
  isRecord,
  pinnedJsonCall,
  resolveChecked,
} from "./shared.ts";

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

const ERR_AUTH =
  "Purelymail refused the selected API key. Check that it is an active Purelymail API key.";
const ERR_NOT_FOUND =
  "Purelymail couldn't find that mailbox user. Check the email address or login username.";
const ERR_INVALID =
  "Purelymail rejected the app password request. Check your API key and mailbox address.";
const ERR_UNREACHABLE = () =>
  new PurelymailApiError("unreachable", "Could not reach Purelymail's API.");
const ERR_BAD_JSON = () =>
  new PurelymailApiError(
    "invalid",
    "Purelymail API returned an unreadable response.",
  );

const STREAM_ERRORS = {
  timeout: () =>
    new PurelymailApiError(
      "unreachable",
      "Purelymail API timed out. Try again.",
    ),
  tooLarge: () =>
    new PurelymailApiError(
      "invalid",
      "Purelymail API returned an unexpectedly large response.",
    ),
  unreachable: ERR_UNREACHABLE,
};

const RE_AUTH = /AUTH|TOKEN|KEY|PERM|UNAUTHORIZED|FORBIDDEN/;
const RE_NOT_FOUND = /USER_NOT_FOUND|INVALID_USER|NO_SUCH_USER|^NOT_FOUND$/;

function mapHttpError(status: number): PurelymailApiError {
  if (status === 401 || status === 403)
    return new PurelymailApiError("auth", ERR_AUTH);
  if (status === 404) return new PurelymailApiError("not_found", ERR_NOT_FOUND);
  if (status >= 500) {
    return new PurelymailApiError(
      "server",
      "Purelymail's API returned a temporary error. Try again shortly.",
    );
  }
  return new PurelymailApiError("invalid", ERR_INVALID);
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
    if (!apiKey || hasCtrl(apiKey)) {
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
    const resolved = await resolveChecked(
      target.hostname,
      lookup,
      allowPrivate,
    );
    if (resolved.status !== "ok") throw ERR_UNREACHABLE();

    const parsed = await pinnedJsonCall({
      url,
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "BokyBot/0.1 (purelymail)",
        "Purelymail-Api-Token": apiKey,
      },
      body,
      addresses: resolved.addresses,
      fetchFn,
      timeoutMs,
      maxBody: MAX_API_BODY,
      streamErrors: STREAM_ERRORS,
      onRedirect: () =>
        new PurelymailApiError(
          "redirect",
          "Purelymail API returned an unexpected redirect.",
        ),
      onHttpError: async (res) => {
        cancelBody(res);
        return mapHttpError(res.status);
      },
      onBadJson: ERR_BAD_JSON,
      onUnreachable: ERR_UNREACHABLE,
      isOwnError: (e) => e instanceof PurelymailApiError,
    });
    if (!isRecord(parsed)) throw ERR_BAD_JSON();
    if (parsed.type === "error") {
      const code =
        typeof parsed.code === "string" ? parsed.code.trim().toUpperCase() : "";
      if (RE_AUTH.test(code)) throw new PurelymailApiError("auth", ERR_AUTH);
      if (RE_NOT_FOUND.test(code)) {
        throw new PurelymailApiError("not_found", ERR_NOT_FOUND);
      }
      throw new PurelymailApiError("invalid", ERR_INVALID);
    }
    return parsed;
  }

  return {
    async createAppPassword(apiKey, params) {
      if (
        !params.userHandle.trim() ||
        hasCtrl(params.userHandle) ||
        hasCtrl(params.name)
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
      const appPassword = isRecord(data.result)
        ? data.result.appPassword
        : null;
      if (typeof appPassword !== "string") {
        throw new PurelymailApiError(
          "invalid",
          "Purelymail API did not return an app password.",
        );
      }
      if (!appPassword || hasCtrl(appPassword)) {
        throw new PurelymailApiError(
          "invalid",
          "Purelymail API returned an invalid app password.",
        );
      }
      return { appPassword };
    },
    async deleteAppPassword(apiKey, params) {
      if (
        !params.userName.trim() ||
        !params.appPassword ||
        hasCtrl(params.userName) ||
        hasCtrl(params.appPassword)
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
