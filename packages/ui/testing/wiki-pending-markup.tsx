/**
 * OB-64: renders the wiki's waiting list to HTML for the abuse cases in `tests/security`,
 * which have no React dependency of their own. The list is presentational and uses no
 * effects, so a static render is the whole screen's treatment of the text.
 */
import type { WikiPendingWrite } from "@bokybot/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WikiPendingList } from "../src/wiki/WikiPending.tsx";

export function renderWikiPendingMarkup(
  writes: readonly WikiPendingWrite[],
): string {
  return renderToStaticMarkup(createElement(WikiPendingList, { writes }));
}
