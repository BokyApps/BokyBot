import {
  formatModelPricingAria,
  formatModelPricingCompact,
  isFreePricing,
  type ModelPricing,
  type ProviderView,
} from "@bokybot/protocol";

/**
 * Returns known per-model token pricing for an API provider, always returning `undefined`
 * for OAuth/subscription providers so subscription harnesses never show API token rates.
 */
export function providerModelPricing(
  provider: Pick<ProviderView, "auth" | "subscription" | "pricing"> | undefined,
  model: string | undefined,
): ModelPricing | undefined {
  if (!provider || !model) return undefined;
  if (provider.auth === "oauth" || provider.subscription !== undefined) {
    return undefined;
  }
  return provider.pricing?.[model];
}

/**
 * Plain-text label for native `<option>` elements where rich JSX cannot be rendered.
 * Returns the raw model label unchanged when pricing is unknown.
 */
export function formatModelOptionLabel(
  label: string,
  pricing?: ModelPricing | undefined,
): string {
  if (!pricing) return label;
  return `${label} — ${formatModelPricingCompact(pricing)}`;
}

/**
 * Pure text/CSS token-cost indicator (zero `<svg>` tags, safe for chat/palette XSS invariants).
 * Renders a `Free` badge only when explicitly free, otherwise `In $X · Out $Y · Cache $Z /1M`
 * using `tabular-nums` and `<bdi>` for RTL safety. Renders nothing when `pricing` is absent.
 */
export function ModelPriceBadge({
  pricing,
  compact = false,
  showLabel = false,
  tone = "muted",
  className = "",
}: {
  pricing?: ModelPricing | undefined;
  /** Slightly tighter typography for dense menus such as the composer popover. */
  compact?: boolean;
  /** Prefix with "Token cost:" when shown standalone below a closed select/combobox. */
  showLabel?: boolean;
  /** Use "fg" on highlighted/active surfaces so contrast stays >= 4.5:1. */
  tone?: "muted" | "fg";
  className?: string;
}) {
  if (!pricing) return null;
  const free = isFreePricing(pricing);
  const text = formatModelPricingCompact(pricing);
  const description = formatModelPricingAria(pricing);
  const sizeClass = compact ? "text-[11px]" : "text-xs";
  const textTone = tone === "fg" ? "text-fg" : "text-muted";

  if (free) {
    return (
      <span
        className={`inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5 ${sizeClass} ${className}`.trim()}
      >
        {showLabel ? (
          <span aria-hidden="true" className={textTone}>
            Token cost:
          </span>
        ) : null}
        <span
          title={description}
          className="inline-flex shrink-0 items-center rounded-full border border-ok/40 bg-ok/10 px-1.5 py-0.5 font-medium leading-none text-ok"
        >
          <bdi aria-hidden="true">{text}</bdi>
          <span className="sr-only">{description}</span>
        </span>
      </span>
    );
  }

  return (
    <span
      title={description}
      className={`inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-1 font-normal leading-snug ${textTone} tabular-nums ${sizeClass} ${className}`.trim()}
    >
      {showLabel ? <span aria-hidden="true">Token cost:</span> : null}
      <bdi aria-hidden="true" className="break-words">
        {text}
      </bdi>
      <span className="sr-only">{description}</span>
    </span>
  );
}
