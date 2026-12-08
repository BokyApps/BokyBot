/**
 * BokyBot's brand logo mark, cropped directly from Boss's `preset:boss` idle key frame in
 * `pixel-avatar.ts`. Rendered as a CSS `pixel-sprite` `<span>` (never `<svg>` or `<img>`)
 * so it stays inert under the Hub's CSP and passes the `ChatView` XSS corpus scan (INV-21).
 */
import {
  avatarParts,
  cropBounds,
  idleGrid,
  still,
} from "../bots/pixel-avatar.ts";

const BOSS_PARTS = avatarParts("preset:boss");
const BOSS_BOX = cropBounds(idleGrid(BOSS_PARTS), 1);

export const BOSS_LOGO_VIEWBOX = `${BOSS_BOX.x} ${BOSS_BOX.y} ${BOSS_BOX.size} ${BOSS_BOX.size}`;

/** Returns the cached `url("data:image/svg+xml,...")` background for Boss's cropped face & crown. */
export function bossLogoImageUrl(): string {
  return still(BOSS_PARTS, BOSS_LOGO_VIEWBOX);
}

export interface BokyLogoProps {
  /** When non-empty, renders as an accessible `role="img"` mark; otherwise decorative (`aria-hidden`). */
  label?: string | undefined;
  className?: string | undefined;
}

export function BokyLogo({ label, className = "size-7" }: BokyLogoProps) {
  const accessible = typeof label === "string" && label.length > 0;
  return (
    <span
      {...(accessible
        ? { role: "img", "aria-label": label, title: label }
        : { "aria-hidden": "true" as const })}
      data-boky-logo="boss"
      className={`pixel-sprite inline-block shrink-0 rounded-lg bg-[#5b5bd6] ${className}`}
      style={{ backgroundImage: bossLogoImageUrl() }}
    />
  );
}
