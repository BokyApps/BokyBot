/**
 * The KWin half of the Wayland window list (RA-11b): render the script the compositor
 * runs, with this helper's own bus name and report token in it.
 *
 * On KDE Plasma 6 the window list is already in the compositor (`workspace.windowList()`
 * from a KWin script), so no extension has to be installed: the helper writes the
 * rendered script, has KWin run it once, and gets the answer on D-Bus.
 *
 * How the helper runs it (RA-11c, not built here):
 *
 * 1. Write `renderKwinScript(service, token)` to a file in `$XDG_RUNTIME_DIR`, created
 *    mode 0600 (the token is a credential; another local user must not read it), and
 *    remove it once the report arrives or the wait times out.
 * 2. `org.kde.KWin` `/Scripting` `org.kde.kwin.Scripting.loadScript(path, pluginName)`
 *    returns the script's id.
 * 3. `org.kde.kwin.Scripting` `/Scripting/Script<id>` `org.kde.kwin.Script.run()`.
 * 4. Wait, bounded, for `Report(token, json)` on the helper's bus name at
 *    `/rocks/myburgh/BokyBot/WindowSink`, interface `rocks.myburgh.BokyBot.WindowSink`,
 *    and hand the JSON to `parseWindowList`. Anything else — no report, a wrong token,
 *    a failed run — is `no_window_list`, never an empty list: an empty list would switch
 *    the deny-list off, and the node must refuse rather than act blind.
 * 5. `org.kde.kwin.Scripting.unloadScript(pluginName)` in a `finally`, so nothing is left
 *    loaded in the user's compositor.
 *
 * `.js.tmpl` beside this file is the one source of truth; Bun embeds it at build time, so
 * the compiled node binary reads no file at runtime (`desktop/kwin/text.d.ts`).
 */

import template from "../../desktop/kwin/bokybot-windows.js.tmpl" with {
  type: "text",
};

/** Where in the template a value goes; the template's only two holes. */
const SERVICE_PLACEHOLDER = "__BOKY_SERVICE__";
const TOKEN_PLACEHOLDER = "__BOKY_TOKEN__";

/** A D-Bus well-known name: dot-separated elements, none starting with a digit. */
const WELL_KNOWN_NAME = /^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z_][A-Za-z0-9_-]*)+$/;
/** A D-Bus unique name, as `GetNameOwner` would hand one over (`:1.42`). */
const UNIQUE_NAME = /^:[A-Za-z0-9_][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;
/** D-Bus names are at most 255 bytes. */
const MAX_NAME = 255;
/** The report token: enough entropy to be unguessable, and safe in a JSON string. */
const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * The script KWin runs, with `service` and `token` spliced in as JSON string literals so
 * neither can become code. Throws on anything D-Bus or the regex would refuse: this is a
 * programming or configuration error in the helper, not peer input, and a script that is
 * rendered with a bad name would simply never report.
 */
export function renderKwinScript(service: string, token: string): string {
  if (
    service.length === 0 ||
    service.length > MAX_NAME ||
    !(WELL_KNOWN_NAME.test(service) || UNIQUE_NAME.test(service))
  ) {
    // The rule only: the value may be a name the user typed, and never belongs in a log.
    throw new Error("kwin: the service is not a D-Bus name");
  }
  if (!TOKEN.test(token)) {
    throw new Error(
      "kwin: the token must be 16 to 128 characters of letters, digits, - and _",
    );
  }
  const script = template
    .replaceAll(SERVICE_PLACEHOLDER, JSON.stringify(service))
    .replaceAll(TOKEN_PLACEHOLDER, JSON.stringify(token));
  // A template that grew a third hole would otherwise ship a script KWin cannot parse.
  if (
    script.includes(SERVICE_PLACEHOLDER) ||
    script.includes(TOKEN_PLACEHOLDER)
  ) {
    throw new Error(
      "kwin: the template still holds a placeholder after rendering",
    );
  }
  return script;
}

/** The template as shipped, for a test to check the two holes and nothing else. */
export function kwinScriptTemplate(): string {
  return template;
}
