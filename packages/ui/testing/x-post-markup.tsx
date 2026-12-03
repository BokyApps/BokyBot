/**
 * OB-80: renders one X post card to HTML for the abuse cases in `tests/security`, which have
 * no React dependency of their own. The card is presentational and its own effect only fills
 * an unfetched card, so a seeded result is the whole render.
 */
import type { EmbedXPostResult } from "@bokybot/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { XPostCard } from "../src/chat/XPostCard.tsx";

export function renderXPostMarkup(
  url: string,
  result: EmbedXPostResult,
): string {
  return renderToStaticMarkup(
    createElement(XPostCard, {
      url,
      embeds: { initial: { [url]: result } },
    }),
  );
}
