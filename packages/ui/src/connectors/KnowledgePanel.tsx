/**
 * OB-55/OB-59: Settings → Memory points at the Knowledge Wiki tab and explains BokyBot's
 * two-layer memory model: the Knowledge Wiki (with pinned pages) plus automatic full-text
 * search across past chats.
 */
import { openWiki } from "../wiki/open-wiki.ts";

const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

/**
 * OB-55: the wiki itself is a tab of its own now (Sarel 2026-11-12: "Think 'Obsidian Vault'"),
 * so Settings → Memory points at it and describes how BokyBot's two-layer memory works.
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
        What bots know about you and your systems lives in the Wiki, paired with
        automatic full-text search across past chats.
      </p>
      <p className="text-sm text-muted">
        Pages your bots keep about what they learn, filed in folders, pinned
        when they should always stay in context, and linked with [[page names]].
        The Wiki tab has the tree, search, links and the editor.
      </p>
      <button type="button" className={`${button} self-start`} onClick={onOpen}>
        Open the wiki
      </button>
    </section>
  );
}

/** Settings → Memory: the pointer to the Knowledge Wiki. */
export function MemorySection() {
  return <WikiMemorySection />;
}
