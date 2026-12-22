/**
 * H-63 wiring through the assembled Hub: the `secret_save` tool is offered only when the
 * operator configured an external store for the Hub's machine credentials to write to
 * (`externalSecrets.bitwarden` or `.openbao`), so a bot is never promised a save the Hub
 * can't make. The write itself is `secrets/store.test.ts`; the owner-only refusal and the
 * forced ask are `secrets/service.test.ts` and `tests/security/secret-store.test.ts`.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testConfig } from "../testing/testing.ts";
import { assembleHub } from "./assemble.ts";
import { BOOTSTRAP_USER_ID } from "./auth.ts";
import { silentLogger } from "./log.ts";
import { SECRET_STORE_TOOL } from "./secrets/index.ts";
import { openStorage } from "./storage/index.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function assembled(externalSecrets: {
  bitwarden?: { accessTokenFile: string; projectId: string };
}) {
  const dataDir = mkdtempSync(join(tmpdir(), "h63-assemble-"));
  const config = testConfig({ dataDir, externalSecrets });
  const hub = await assembleHub(config, { logger: silentLogger });
  cleanups.push(async () => {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return hub;
}

test("without an external store the Hub offers no secret_save, so no card promises one", async () => {
  const hub = await assembled({});
  expect(hub.toolNames.has(SECRET_STORE_TOOL)).toBe(false);
});

test("a configured Bitwarden store offers secret_save to the owner's runs", async () => {
  const hub = await assembled({
    bitwarden: {
      accessTokenFile: "/run/secrets/bws-token",
      projectId: "project-1",
    },
  });
  expect(hub.toolNames.has(SECRET_STORE_TOOL)).toBe(true);
});

test("OB-59 the Hub offers the wiki, not memory_update or legacy memory_search, for what a bot learns", async () => {
  const hub = await assembled({});
  expect(hub.toolNames.has("memory_update")).toBe(false);
  expect(hub.toolNames.has("memory_search")).toBe(false);
  expect(hub.toolNames.has("wiki_write")).toBe(true);
  expect(hub.toolNames.has("wiki_read")).toBe(true);
});

test("OB-59 at the next Hub start a user's USER.md note is in their wiki, once", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ob59-assemble-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const first = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
  });
  await first.close();

  // The rows the previous Hub kept: a note in the owner's profile memory.
  const storage = openStorage({ dir: dataDir });
  storage.memories.write(BOOTSTRAP_USER_ID, {
    scope: "user",
    key: "note:00000001",
    content: "Lives in Cape Town.",
    source: "model",
  });
  storage.close();

  const second = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
  });
  cleanups.push(() => second.close());
  const page = await Bun.file(
    join(dataDir, "wiki", BOOTSTRAP_USER_ID, "pages", "about-owner.md"),
  ).text();
  expect(page).toContain('title: "About Owner"');
  expect(page).toContain('folder: "People"');
  expect(page).toContain("Lives in Cape Town.");
  await second.close();

  // A third start sees the migration row and leaves the page byte-for-byte as it was.
  const third = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
  });
  cleanups.push(() => third.close());
  const again = await Bun.file(
    join(dataDir, "wiki", BOOTSTRAP_USER_ID, "pages", "about-owner.md"),
  ).text();
  expect(again).toBe(page);
});
