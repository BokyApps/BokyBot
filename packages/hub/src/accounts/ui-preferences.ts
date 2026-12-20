import type { UiPreferences, UserId } from "@bokybot/protocol";
import type { ConnectionHandler } from "../handler.ts";
import type { Storage } from "../storage/repos.ts";

export interface UiPreferencesHandlerOptions {
  storage: Pick<Storage, "uiPreferences">;
  /**
   * Called after `user.preferences.set` persisted a real change so the Hub can broadcast
   * `user.preferences.changed` to the caller's other connected clients. Best effort.
   */
  onChanged?: (userId: UserId, preferences: UiPreferences) => void;
}

/**
 * RPC handler for per-user UI appearance preferences (`user.preferences.get` / `user.preferences.set`).
 * Scoped strictly to `conn.identity.userId` with no recent-sign-in wall so switching themes
 * feels instantaneous on desktop, mobile web, and Android WebView.
 */
export function uiPreferencesHandler(
  options: UiPreferencesHandlerOptions,
): ConnectionHandler {
  const { storage, onChanged } = options;
  return {
    client: {
      methods: {
        "user.preferences.get": (conn) => ({
          preferences: storage.uiPreferences.get(conn.identity.userId),
        }),
        "user.preferences.set": (conn, params) => {
          const { preferences, changed } = storage.uiPreferences.set(
            conn.identity.userId,
            params,
          );
          if (changed && onChanged) {
            try {
              onChanged(conn.identity.userId, preferences);
            } catch {
              // Best effort: persistence already succeeded.
            }
          }
          return { preferences };
        },
      },
    },
  };
}
