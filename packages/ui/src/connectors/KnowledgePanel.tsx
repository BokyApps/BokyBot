/**
 * OB-30: the Memory screen's long-term memory (Sarel 2026-11-06: "a spot to view the LLM-Wiki,
 * as well as the mnemosyne memory. It needs to be editable if needed."). It is the signed-in
 * user's own; the Hub picks it from the session. OB-60 moved it to `LongTermMemory.tsx`,
 * where it has search, a bot filter and date groups.
 *
 * OB-55: the knowledge wiki has its own tab now, so the section here is only a pointer to it.
 *
 * Everything shown came from a model or the user: rendered as text, never as markup (INV-21).
 */
import type { HubClient } from "@bokybot/client";
import { openWiki } from "../wiki/open-wiki.ts";
import { LongTermMemorySection } from "./LongTermMemory.tsx";

type Client = Pick<HubClient, "request">;

const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

/**
 * OB-55: the wiki itself is a tab of its own now (Sarel 2026-11-12: "Think 'Obsidian Vault'"),
 * so Settings → Memory only points at it. The old flat list and its editor lived here.
 *
 * OB-59: the `USER.md` and `MEMORY.md` editors are gone with profile memory; this line says
 * where what the bots know lives now, and the button opens the Wiki tab.
 */
export function WikiMemorySection({
  onOpen = openWiki,
}: {
  /** Injectable for tests: the real one changes the fragment to `#wiki`. */
  onOpen?: () => void;
}) {
  return (
    <section className="flex flex-col gap-2" aria-label="Knowledge wiki">
      <h2 className="text-lg font-semibold">Knowledge wiki</h2>
      <p className="text-sm text-fg">
        What bots know about you and your systems now lives in the Wiki.
      </p>
      <p className="text-sm text-muted">
        Pages your bots keep about what they learn, filed in folders and linked
        with [[page names]]. The Wiki tab has the tree, search, links and the
        editor.
      </p>
      <button type="button" className={`${button} self-start`} onClick={onOpen}>
        Open the wiki
      </button>
    </section>
  );
}

/**
 * OB-59: what Settings → Memory shows: the pointer to the wiki (where what a bot knows lives)
 * and long-term memory (OB-60). The profile memory editors that used to be here are gone.
 */
export function MemorySection({ client }: { client: Client }) {
  return (
    <>
      <WikiMemorySection />
      <LongTermMemorySection client={client} />
    </>
  );
}
