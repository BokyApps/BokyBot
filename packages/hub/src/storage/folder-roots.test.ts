import { expect, test } from "bun:test";
import { openDb } from "./db.ts";
import { folderRootsRepo } from "./folder-roots.ts";
import { migrate } from "./migrate.ts";
import { MIGRATIONS } from "./migrations.ts";

test("fresh and upgraded Hubs start with their injected home and keep saved roots on reopening", () => {
  for (const upgrade of [false, true]) {
    const db = openDb({
      dir: ":memory:",
      migrations: upgrade ? MIGRATIONS.slice(0, 66) : MIGRATIONS,
    });
    try {
      if (upgrade) migrate(db);
      const roots = folderRootsRepo(db, "/home/hub-owner");
      expect(roots.get()).toEqual(["/home/hub-owner"]);
      roots.set(["/home/hub-owner", "/home/alex/projects"]);
      expect(folderRootsRepo(db, "/home/changed").get()).toEqual([
        "/home/hub-owner",
        "/home/alex/projects",
      ]);
      expect(() => roots.set([])).toThrow();
    } finally {
      db.close();
    }
  }
});
