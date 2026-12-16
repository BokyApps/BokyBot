import { describe, expect, test } from "bun:test";
import {
  DEFAULT_UI_PREFERENCES,
  newId,
  THEME_SCHEMES,
  type UiPreferences,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import { openStorage } from "../storage/repos.ts";
import { buildClientBootstrap } from "../wire/client-bootstrap.ts";
import { uiPreferencesHandler } from "./ui-preferences.ts";

function fakeConn(userId: UserId): ClientConnection {
  return {
    identity: { role: "client", userId },
  } as unknown as ClientConnection;
}

describe("user_ui_preferences migration, repo, RPC handler, and bootstrap", () => {
  test("defaults to BokyBot Default + system mode and merges partial updates", () => {
    const storage = openStorage({ dir: ":memory:" });
    try {
      const user = storage.users.create({
        id: newId("user"),
        displayName: "Alice",
        role: "owner",
        createdAt: 1000,
      });
      const announced: Array<{ userId: UserId; prefs: UiPreferences }> = [];
      const handler = uiPreferencesHandler({
        storage,
        onChanged: (userId, prefs) => announced.push({ userId, prefs }),
      });
      const methods = handler.client?.methods;
      expect(methods).toBeDefined();

      expect(
        methods?.["user.preferences.get"]?.(fakeConn(user.id), {}),
      ).toEqual({
        preferences: DEFAULT_UI_PREFERENCES,
      });

      // Partial update: only scheme
      expect(
        methods?.["user.preferences.set"]?.(fakeConn(user.id), {
          themeScheme: "catppuccin",
        }),
      ).toEqual({
        preferences: { themeScheme: "catppuccin", themeMode: "system" },
      });
      expect(announced).toEqual([
        {
          userId: user.id,
          prefs: { themeScheme: "catppuccin", themeMode: "system" },
        },
      ]);

      // No-op update emits nothing
      expect(
        methods?.["user.preferences.set"]?.(fakeConn(user.id), {
          themeScheme: "catppuccin",
        }),
      ).toEqual({
        preferences: { themeScheme: "catppuccin", themeMode: "system" },
      });
      expect(announced.length).toBe(1);

      // Partial update: only mode
      expect(
        methods?.["user.preferences.set"]?.(fakeConn(user.id), {
          themeMode: "dark",
        }),
      ).toEqual({
        preferences: { themeScheme: "catppuccin", themeMode: "dark" },
      });
      expect(announced.length).toBe(2);

      // Bootstrap includes persisted uiPreferences
      const bootstrap = buildClientBootstrap(
        storage,
        { listTasks: () => [] },
        user.id,
      );
      expect(bootstrap?.uiPreferences).toEqual({
        themeScheme: "catppuccin",
        themeMode: "dark",
      });
    } finally {
      storage.close();
    }
  });

  test("SQLite CHECK constraints enforce closed enum of all 11 schemes and 3 modes, and cascade on user delete", () => {
    const storage = openStorage({ dir: ":memory:" });
    try {
      const user = storage.users.create({
        id: newId("user"),
        displayName: "Bob",
        role: "member",
        createdAt: 1000,
      });

      // All 11 valid schemes persist cleanly
      for (const scheme of THEME_SCHEMES) {
        const res = storage.uiPreferences.set(user.id, { themeScheme: scheme });
        expect(res.preferences.themeScheme).toBe(scheme);
      }

      // Invalid scheme rejected by SQLite CHECK
      expect(() =>
        storage.db
          .query(
            "UPDATE user_ui_preferences SET theme_scheme = 'invalid-scheme' WHERE user_id = ?",
          )
          .run(user.id),
      ).toThrow();

      // Invalid mode rejected by SQLite CHECK
      expect(() =>
        storage.db
          .query(
            "UPDATE user_ui_preferences SET theme_mode = 'neon' WHERE user_id = ?",
          )
          .run(user.id),
      ).toThrow();

      // Foreign key ON DELETE CASCADE cleans up preferences when user is deleted
      storage.db.query("DELETE FROM users WHERE id = ?").run(user.id);
      const row = storage.db
        .query("SELECT * FROM user_ui_preferences WHERE user_id = ?")
        .get(user.id);
      expect(row).toBeNull();
    } finally {
      storage.close();
    }
  });

  test("best-effort onChanged never fails user.preferences.set", () => {
    const storage = openStorage({ dir: ":memory:" });
    try {
      const user = storage.users.create({
        id: newId("user"),
        displayName: "Carol",
        role: "owner",
        createdAt: 1000,
      });
      const handler = uiPreferencesHandler({
        storage,
        onChanged: () => {
          throw new Error("stream unavailable");
        },
      });
      const res = handler.client?.methods?.["user.preferences.set"]?.(
        fakeConn(user.id),
        { themeScheme: "gruvbox", themeMode: "light" },
      );
      expect(res).toEqual({
        preferences: { themeScheme: "gruvbox", themeMode: "light" },
      });
      expect(storage.uiPreferences.get(user.id)).toEqual({
        themeScheme: "gruvbox",
        themeMode: "light",
      });
    } finally {
      storage.close();
    }
  });
});
