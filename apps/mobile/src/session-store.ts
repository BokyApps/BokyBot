/**
 * Where the mobile app keeps its Hub session token (U-21, SEC-30).
 *
 * It goes in the platform secure store (Android Keystore / iOS Keychain) through the
 * `NativeBridge`, never in `localStorage` or `sessionStorage`: a WebView store is readable by
 * any script the app renders, and INV-21 says no rendered content can reach the shell. This
 * module deliberately imports neither `window` nor `Storage`; the token has exactly one home.
 */
import type { SecureStore } from "./bridge.ts";

export const SESSION_KEY = "boky.session";

/** The minimum a Hub session token must look like before it is worth storing. */
export function isSessionToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 16 &&
    value.length <= 4096 &&
    !/[\s]/.test(value)
  );
}

export interface SessionStore {
  read(): Promise<string | null>;
  save(token: string): Promise<void>;
  clear(): Promise<void>;
}

export function createSessionStore(
  secret: SecureStore,
  key = SESSION_KEY,
): SessionStore {
  return {
    async read() {
      const token = await secret.get(key);
      return isSessionToken(token) ? token : null;
    },
    async save(token) {
      if (!isSessionToken(token))
        throw new Error(
          "refusing to store something that is not a session token",
        );
      await secret.set(key, token);
    },
    async clear() {
      await secret.remove(key);
    },
  };
}
