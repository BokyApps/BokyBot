/**
 * SEC-40: the per-app deny-list GUI control (N-20) applies before it touches the screen
 * (T4.12, T8.08). Password managers and banking are what an injected instruction would steer
 * a click or a keystroke toward, so the node refuses them itself, from the helper's window
 * list (`gui.ts`), before any input is injected or any pixel captured.
 *
 * Kept in code, not in device policy, so a compromised Hub cannot take a password manager off
 * it (the same reasoning as N-21's per-CLI flag allowlist). The visible "being controlled"
 * overlay and the global kill hotkey belong to the per-user helper (S-05 §6.7), which does
 * not exist yet; they are not modelled here.
 */

/**
 * Apps GUI control refuses to drive even when the model asks, matched case-insensitively on
 * the window's app name or identifier. A curated list, deliberately short: a false positive
 * only refuses a call the user can do by hand, which is the safe side to fail on.
 *
 * Matching is by substring on the folded name, so entries are deliberately broad and do
 * over-match. That is accepted: `bank` also catches "banker" and "banking", and `keeper`
 * catches any app with "keeper" in its name. A false positive costs one hand-run call; a
 * false negative hands a credential app to injected input, so the list errs toward denying
 * (T4.12). Keep entries broad, not narrow.
 */
export const DEFAULT_DENY_APPS: readonly string[] = [
  // Password managers and credential stores.
  "1password",
  "onepassword",
  "bitwarden",
  "dashlane",
  "enpass",
  "keepass",
  "keeper", // broad: also "Keeper" and any "...keeper" app
  "lastpass",
  "nordpass",
  "protonpass", // precise, not "proton": Proton Mail/Drive/VPN must stay controllable (#150)

  "roboform",
  "passwordmanager",
  "keychain",
  "authenticator", // broad: any app calling itself an authenticator
  // Banking and payment apps.
  "bank", // broad: matches "banker", "banking" — acceptable false positive
  "paypal",
  "venmo",
  "cash app",
  "revolut",
  "monzo",
  "coinbase",
  "binance",
  "kraken",
];

/**
 * Lowercased and reduced to letters and digits, so a space, dot or the `.exe`/`.app` suffix
 * can't split a name the deny-list already covers (`1 Password` and
 * `com.agilebits.onepassword` both fold onto their entries).
 */
function normalizeApp(app: string): string {
  return app.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * True if `app` must not be controlled. Fails closed: a name with no letters or digits is
 * denied, and matching is by substring on the folded form, so a bundle id or a marketing
 * suffix hits its entry too. The error paths never carry the app name — it may be a window
 * title the attacker chose (AGENTS.md §4).
 *
 * `extraDenyApps` can only *add* denials: the code-resident `DEFAULT_DENY_APPS` is always in
 * force, so a caller fed a list by the Hub cannot take a password manager off it (T4.12).
 */
export function appIsDenied(
  app: string,
  extraDenyApps: readonly string[] = [],
): boolean {
  const name = normalizeApp(app);
  if (name === "") return true;
  return onList(name, extraDenyApps);
}

function onList(name: string, extraDenyApps: readonly string[]): boolean {
  const list =
    extraDenyApps.length === 0
      ? DEFAULT_DENY_APPS
      : [...DEFAULT_DENY_APPS, ...extraDenyApps];
  return list.some((entry) => {
    const needle = normalizeApp(entry);
    return needle !== "" && name.includes(needle);
  });
}

/**
 * True if a window must not be driven or captured: its app is denied, or its title names a
 * denied app. Banking and web vaults mostly live in a browser tab, whose app is the browser,
 * so the title counts too; a page can only use that to make the bot refuse, which is the safe
 * side. An empty title adds nothing (the app decides).
 */
export function windowIsProtected(
  window: { readonly app: string; readonly title: string },
  extraDenyApps: readonly string[] = [],
): boolean {
  if (appIsDenied(window.app, extraDenyApps)) return true;
  const title = normalizeApp(window.title);
  return title !== "" && onList(title, extraDenyApps);
}
