/** Shared class strings for the Rooms screens, matching the buttons and fields elsewhere. */
const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

export const primaryButton = `min-h-11 rounded-card bg-accent px-4 py-2 text-sm font-semibold text-accent-fg ${focusRing} disabled:opacity-50`;

export const secondaryButton = `min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg ${focusRing} disabled:opacity-50`;

export const dangerButton = `min-h-11 rounded-card border border-danger/40 px-3 py-2 text-sm text-danger ${focusRing} disabled:opacity-50`;

export const textField = `min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg ${focusRing}`;

export const pillBase =
  "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium";

export const card = "rounded-card border border-border bg-surface p-3";
