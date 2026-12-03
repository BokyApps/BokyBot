/**
 * The shared half of the visual-proof harness (RF-17, split out of `proof.tsx`):
 * the output directory, the built stylesheet every page inlines, the `Screen`
 * shape every scenario module exports, and the `page` wrapper that turns one
 * screen's static markup into a standalone HTML file.
 *
 * `proof.tsx` stays the thin runner: it composes the scenario modules' screens,
 * in the order they have always been written, and prints the same manifest.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tab } from "../../src/shell/tabs.ts";

const here = import.meta.dir;
export const out = join(here, "..", "..", ".proof");
const dist = join(here, "..", "..", "dist", "assets");

const cssFile = readdirSync(dist).find((name) => name.endsWith(".css"));
if (!cssFile)
  throw new Error(`no built stylesheet in ${dist}: build the UI first`);
export const css = readFileSync(join(dist, cssFile), "utf8");
/** The stylesheet's built name, printed by the runner so a change of hash is visible. */
export const cssFileName = cssFile;

export interface Screen {
  name: string;
  /**
   * The app tab the screen belongs to, for the reviewer. A sheet that stands on its own rather
   * than inside a tab (the card detail, U-40) names the tab it opens over — the Projects board.
   */
  tab: Tab;
  render: () => string;
  /** Starts the chat scroller at the bottom, so a card under the messages is in frame. */
  scrollBottom?: boolean;
}

/**
 * Reports the laid-out geometry through the document title, so `--dump-dom` can read it back.
 * It writes nothing into the DOM, so it never changes a screenshot: this is how a reviewer
 * without eyes checks for horizontal overflow, a collapsed row, or a nav that never flipped.
 */
export const MEASURE = `
<script>
addEventListener("load", function () {
  var doc = document.documentElement;
  var nav = document.querySelector("nav");
  var m = {
    viewport: [window.innerWidth, window.innerHeight],
    overflowX: doc.scrollWidth > window.innerWidth + 1,
    scrollWidth: doc.scrollWidth,
    navOrder: nav ? getComputedStyle(nav).order : null,
    navWidth: nav ? Math.round(nav.getBoundingClientRect().width) : null,
    heading: (document.querySelector("h1") || {}).textContent || null,
    current: (document.querySelector('[aria-current="page"]') || {}).textContent || null,
    rows: Array.prototype.slice.call(document.querySelectorAll("li")).map(function (li) {
      var r = li.getBoundingClientRect();
      return [Math.round(r.width), Math.round(r.height), Math.round(r.top)];
    }),
    terms: document.querySelectorAll("dt").length,
    kindLabel: (document.querySelector('[role="img"]') || {}).getAttribute
      ? document.querySelector('[role="img"]').getAttribute("aria-label")
      : null,
    // The exact time has to exist for a screen reader, not only in a tooltip.
    timeDatetime: (document.querySelector("time") || {}).getAttribute
      ? document.querySelector("time").getAttribute("datetime")
      : null
  };
  document.title = "METRICS " + JSON.stringify(m);
});
</script>`;

export function page(
  body: string,
  theme: "light" | "dark",
  scrollBottom = false,
): string {
  // U-34 review #5: a state whose card sits under the messages starts the chat scroller at
  // the bottom. This is proof-only JS (the pages carry no app controller); the scroll runs
  // before MEASURE reads the layout. The message list's parent is the scroller: the first
  // `.overflow-y-auto` is the conversation list, which is `display:none` on a phone, so it
  // must not be the target (review #1).
  const scroll = scrollBottom
    ? `<script>addEventListener("load",function(){var m=document.querySelector('[aria-label="Messages"]');var e=m&&m.parentElement;if(e){e.scrollTop=e.scrollHeight;}});</script>`
    : "";
  return `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>BokyBot — visual proof</title>
<style>${css}</style>
</head>
<body><div id="root">${body}</div>${scroll}${MEASURE}</body>
</html>`;
}
