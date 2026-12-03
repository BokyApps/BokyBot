/**
 * OB-56's proof page entry. `wiki-editor-proof.tsx` bundles this with Bun (the real component,
 * the real TipTap, the real CSS) and opens it in headless Chromium at phone and desktop widths.
 * The query string picks the mode: `?mode=markdown` clicks the toggle after mount, so the
 * screenshot is a real interaction, not a static mock.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { WikiBodyEditor } from "../src/wiki/WikiBodyEditor.tsx";

const BODY = `# Home network

The router lives in the hall cupboard. See [[router|the router]] and [[home-network]].

## Addresses

- homelab - 192.168.1.10
- the NAS - 192.168.1.20

1. Reserve the printer's address
2. Point the guest Wi-Fi at the slower AP

- [x] Wired the office
- [ ] Label the switch ports

> The fibre box is on the shelf; do not unplug it.

---

\`\`\`sh
ssh homelab
\`\`\`

| Device | Address | Notes |
| --- | --- | --- |
| homelab | 192.168.1.10 | server |
| NAS | 192.168.1.20 | backups |

[A longer note](https://example.com/network) and a page that does not exist yet: [[printer]].`;

const KNOWN = new Set(["home-network", "router"]);

function App() {
  const [value, setValue] = useState(BODY);
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-3 p-4">
      <p className="text-xs text-muted">Knowledge wiki / Home network</p>
      <WikiBodyEditor
        value={value}
        onChange={setValue}
        label="Page body"
        knownSlugs={KNOWN}
      />
    </main>
  );
}

const params = new URLSearchParams(window.location.search);
const wantMarkdown =
  document.documentElement.dataset.wikiMode === "markdown" ||
  params.get("mode") === "markdown";

// Each screenshot shares this browser profile's file:// localStorage. Start from Visual so a
// previous Markdown shot cannot decide what this one shows; the Markdown shot then clicks the
// toggle, which is the interaction the proof is meant to capture.
try {
  window.localStorage.setItem("boky.wiki.editorMode", "visual");
} catch {
  // A file:// profile may block storage; the component's default is Visual anyway.
}

const root = document.getElementById("root");
if (!root) throw new Error("the proof page has no #root");
createRoot(root).render(<App />);

function finish(): void {
  document.documentElement.dataset.wikiReady = "true";
  document.title = `BokyBot wiki editor — ${wantMarkdown ? "markdown" : "visual"}`;
}

function waitFor(selector: string, then: () => void): void {
  const started = Date.now();
  const timer = window.setInterval(() => {
    if (document.querySelector(selector)) {
      window.clearInterval(timer);
      then();
      return;
    }
    if (Date.now() - started > 4000) {
      window.clearInterval(timer);
      finish(); // A screenshot of a stuck page is better proof than a missing file.
    }
  }, 25);
}

if (wantMarkdown) {
  waitFor("button", () => {
    const button = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Markdown",
    );
    // The first commit can be visible a frame before React's root listener is attached; click
    // on the next task so the proof page is exercising the real toggle handler.
    window.setTimeout(() => {
      button?.click();
      waitFor("textarea", finish);
    }, 100);
  });
} else {
  waitFor(".ProseMirror", finish);
}
