/**
 * OB-56's visual proof, and its CSP check.
 *
 * `wiki-editor-proof.tsx` bundles `wiki-editor-page.tsx` with Bun (React, TipTap and the real
 * component), copies the built app stylesheet beside it, and writes one page per mode and theme.
 * Each page carries the Hub's CSP in a `<meta http-equiv>`; opening it in headless Chromium with
 * `--dump-dom`/`--screenshot` therefore proves the editor renders with `script-src 'self'` and
 * `style-src 'self'` and without an injected `<style>` element.
 *
 * Run after `bun run --filter @bokybot/ui build`; output goes to the gitignored `packages/ui/.proof/`.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const here = import.meta.dir;
const dist = join(here, "..", "dist", "assets");
const out = join(here, "..", ".proof");
mkdirSync(out, { recursive: true });

const cssFile = readdirSync(dist).find((name) => name.endsWith(".css"));
if (!cssFile) {
  throw new Error("build the UI first: no packages/ui/dist/assets/*.css");
}
// The Hub serves the stylesheet at `/assets/…`; a proof page is opened as a file, so point the
// font URLs at the built directory beside it.
const css = readFileSync(join(dist, cssFile), "utf8").replaceAll(
  "url(/assets/",
  "url(../dist/assets/",
);
writeFileSync(join(out, "wiki-editor.css"), css);

const result = await Bun.build({
  entrypoints: [join(here, "wiki-editor-page.tsx")],
  outdir: out,
  target: "browser",
  format: "esm",
  splitting: false,
  minify: false,
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  throw new Error("the wiki editor proof bundle did not build");
}
const script = result.outputs.find((output) => output.path.endsWith(".js"));
if (!script) throw new Error("the wiki editor proof bundle has no script");
const scriptName = basename(script.path);

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";

const written: string[] = [];
for (const theme of ["light", "dark"] as const) {
  for (const mode of ["visual", "markdown"] as const) {
    const file = `wiki-editor-${mode}-${theme}.html`;
    writeFileSync(
      join(out, file),
      `<!doctype html>
<html lang="en" data-theme="${theme}" data-wiki-mode="${mode}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>BokyBot wiki editor — ${mode} / ${theme}</title>
<link rel="stylesheet" href="./wiki-editor.css">
<script type="module" src="./${scriptName}"></script>
</head>
<body class="bg-bg text-fg"><div id="root"></div></body>
</html>
`,
    );
    written.push(file);
  }
}

process.stdout.write(`styles: ${cssFile}\nscript: ${scriptName}\n`);
for (const file of written) process.stdout.write(`  ${join(out, file)}\n`);
