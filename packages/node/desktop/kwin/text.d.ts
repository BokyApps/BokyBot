/**
 * The KWin script ships as a plain `.js.tmpl` file (KWin must receive JavaScript, and the
 * node renders it with the service name and report token). Bun embeds it at build time
 * (`with { type: "text" }`), so the compiled node binary has no file to read (RA-11b).
 */
declare module "*.js.tmpl" {
  const text: string;
  export default text;
}
