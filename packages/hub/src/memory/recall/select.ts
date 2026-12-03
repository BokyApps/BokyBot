/**
 * Provider selection (M-05): turns the Hub's memory config into a `RecallProvider`.
 *
 * This is the one place a provider is chosen, so adding an adapter is a new case here, a
 * new value for `BOKY_MEMORY_PROVIDER`, and a fake plus tests (see
 * `docs/memory-providers.md`). The rules — one bank per user, recalled output tainted
 * `memory`, tainted runs not retained — are enforced by `service.ts` and hold whichever
 * provider is returned.
 */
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
  /** Where the bundled Mnemosyne lives (OB-20). */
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
                  // The data dir `mnemosyneEnv` gives the server.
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
