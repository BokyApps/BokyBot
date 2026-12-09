/**
 * U-20 abuse case: the desktop window must not hand any IPC to the Hub page (review #137
 * round 3, item 1). The window loads the Hub's own page, which is *remote* content; the only
 * IPC the app declares is `set_hub`, and it belongs to the local first-run page alone. A Hub
 * page that could call `set_hub` would let a script move the app to an attacker's Hub and
 * re-route the node's login output there.
 *
 * Tauri 2's capability model makes this a property of the shipped capability file: a
 * capability covers local content (`local`, default `true`) unless a `remote` entry names the
 * URLs that may use it. (The older `context` field the review suggests no longer exists —
 * tauri-apps/tauri#8950 replaced it with `remote`/`local`.) This test fails if `remote` is
 * ever added, `local` is dropped, or another permission reaches the window, so the guard is
 * the config, not a promise. It reads the shipped file, so it checks the artifact.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

interface Capability {
  identifier?: string;
  local?: boolean;
  remote?: { urls?: string[] };
  windows?: string[];
  permissions?: string[];
}

const capability = JSON.parse(
  readFileSync(
    join(ROOT, "apps/desktop/src-tauri/capabilities/default.json"),
    "utf8",
  ),
) as Capability;

const EXPECTED_PERMISSIONS = [
  "allow-add-hub",
  "allow-cancel-desktop-action",
  "allow-confirm-desktop-action",
  "allow-get-pending-action",
  "allow-list-hubs",
  "allow-open-hub-manager",
  "allow-remove-hub",
  "allow-set-hub",
  "allow-switch-hub",
];

describe("the desktop capability", () => {
  test("names no remote URL, so the Hub page gets no IPC at all", () => {
    // Absent or `{ urls: [] }` are both safe; only a non-empty list would open it up.
    expect(capability.remote?.urls ?? []).toEqual([]);
  });

  test("is local-only, the default made explicit", () => {
    expect(capability.local).toBe(true);
  });

  test("reaches only the main and confirm windows with the local-only allowlist", () => {
    expect(capability.windows).toEqual(["main", "confirm"]);
    expect([...(capability.permissions ?? [])].sort()).toEqual(
      EXPECTED_PERMISSIONS,
    );
  });
});
