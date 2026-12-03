/**
 * Bun embeds the GNOME extension's sources at build time (`import … with { type:
 * "text" }`), so the compiled node binary carries them and `gui-setup` installs them
 * (RA-11c). `extension.js` has no type side of its own — only `windows.js` does, for the
 * shaping test — so this declaration tells TypeScript that the text import is a string.
 *
 * It is deliberately narrow: a bare `*.js` would also turn `windows.js` into text for
 * the test that imports it as a module.
 */
declare module "*@myburgh.rocks/extension.js" {
  const text: string;
  export default text;
}
