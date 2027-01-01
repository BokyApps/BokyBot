/**
 * RD-02: opening a desktop box in its own tab.
 *
 * The cookie that opens a box is `HttpOnly`, so a script cannot forge it and this client
 * cannot read it. Instead the signed-in browser POSTs to the Hub's own `/desktop/session`
 * with the session cookie (`credentials: "same-origin"`), the Hub answers with that box's
 * scoped cookie and the path, and the tab opens at the path. A token-only client has no
 * session cookie and gets `signed_out`: a desktop is only ever opened from a sign-in.
 */
import type { DesktopBoxId, DeviceId } from "@bokybot/protocol";

/** A refused or failed desktop open. `status` is 0 when no HTTP answer arrived. */
export class DesktopOpenError extends Error {
  constructor(
    readonly status: number,
    /** The Hub's answer, or one of ours (`signed_out`, `bad_response`). */
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DesktopOpenError";
  }
}

export interface OpenDesktopOptions {
  deviceId?: DeviceId | undefined;
  boxId: DesktopBoxId;
  /** The Hub's origin for a client that isn't served by it. Default this page's origin. */
  baseUrl?: string;
  /** For tests. */
  fetch?: typeof fetch;
}

/** Mints the box's cookie and returns the path to open in a new tab. */
export async function openDesktop(
  options: OpenDesktopOptions,
): Promise<{ url: string }> {
  const base = (options.baseUrl ?? "").replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${base}/desktop/session`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...(options.deviceId !== undefined
          ? { deviceId: options.deviceId }
          : {}),
        boxId: options.boxId,
      }),
    });
  } catch {
    throw new DesktopOpenError(0, "offline", "could not reach the Hub");
  }
  if (!response.ok) {
    if (response.status === 409) {
      let errCode: string | undefined;
      try {
        const errBody = (await response.json()) as { error?: unknown };
        if (typeof errBody?.error === "string") errCode = errBody.error;
      } catch {
        // Fall through to generic refused error below.
      }
      if (errCode === "device_offline") {
        throw new DesktopOpenError(
          409,
          "device_offline",
          "That device is offline right now.",
        );
      }
      if (errCode === "desktop_stopped") {
        throw new DesktopOpenError(
          409,
          "desktop_stopped",
          "That desktop is stopped. Start it again or ask a bot to start it.",
        );
      }
    }
    throw new DesktopOpenError(
      response.status,
      response.status === 401 || response.status === 404
        ? "signed_out"
        : "refused",
      response.status === 404
        ? "That desktop is no longer available."
        : response.status === 401
          ? "Sign in again to open the desktop."
          : `the Hub refused to open the desktop (${response.status})`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new DesktopOpenError(response.status, "bad_response", "bad answer");
  }
  const path =
    body && typeof body === "object"
      ? (body as { path?: unknown }).path
      : undefined;
  // A path only, never a URL: a Hub answer must not be able to point the tab elsewhere.
  if (
    typeof path !== "string" ||
    !path.startsWith("/desktop/") ||
    path.includes("//") ||
    path.includes("..") ||
    path.includes("\\")
  ) {
    throw new DesktopOpenError(response.status, "bad_response", "bad answer");
  }
  return { url: `${base}${path}` };
}
