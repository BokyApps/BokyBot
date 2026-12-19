/** Provider selection (M-05): builds the configured `RecallProvider`. */
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { hindsightProvider } from "./hindsight.ts";
import { mnemosyneProvider } from "./mnemosyne.ts";
import { mnemosyneCommand, mnemosyneHome } from "./mnemosyne-install.ts";
import { sqliteProvider } from "./sqlite.ts";
import type { RecallConfig, RecallProvider } from "./types.ts";

export function recallProvider(
  config: RecallConfig,
  db: Database,
  host?: { dataDir: string; env: Readonly<Record<string, string | undefined>> },
): RecallProvider {
  switch (config.provider) {
    case "hindsight":
      return hindsightProvider({
        baseUrl: config.url,
        ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      });
    case "sqlite":
      return sqliteProvider({ db });
    case "mnemosyne":
      return mnemosyneProvider({
        command: async () =>
          host
            ? mnemosyneCommand({
                ...host,
                ...(config.bin ? { bin: config.bin } : {}),
              })
            : null,
        ...(host
          ? {
              bankFile: (bank: string) =>
                join(
                  mnemosyneHome(host.dataDir).dir,
                  "data",
                  "banks",
                  bank,
                  "mnemosyne.db",
                ),
            }
          : {}),
      });
  }
}
