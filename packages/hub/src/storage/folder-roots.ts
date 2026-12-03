import type { Database } from "bun:sqlite";
import { FolderRoots } from "@bokybot/protocol";

/** DF-31: one owner-managed list for the built-in Hub device. */
export function folderRootsRepo(db: Database, home: string) {
  db.query("INSERT OR IGNORE INTO folder_roots (id, roots) VALUES (1, ?)").run(
    JSON.stringify([home]),
  );
  return {
    get(): string[] {
      const row = db
        .query<{ roots: string }, []>(
          "SELECT roots FROM folder_roots WHERE id = 1",
        )
        .get();
      return FolderRoots.parse(JSON.parse(row?.roots ?? "null"));
    },
    set(roots: string[]) {
      db.query("UPDATE folder_roots SET roots = ? WHERE id = 1").run(
        JSON.stringify(FolderRoots.parse(roots)),
      );
    },
  };
}
