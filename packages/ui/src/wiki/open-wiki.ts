/**
 * OB-55: Settings → Memory's pointer to the Wiki tab. The Wiki is a screen of its own now,
 * but a person who thinks "wiki" and opens Settings still finds the way. The fragment is the
 * app's routing (U-05): `App` hears `hashchange`, shows the Wiki, and a refresh lands there.
 */
export function openWiki(): void {
  try {
    window.location.hash = "#wiki";
  } catch {
    // An opaque origin refuses history writes; Settings simply stays open.
  }
}
