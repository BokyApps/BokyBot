/**
 * Builds the mobile app's web bundle (U-21).
 *
 * Bun bundles it: no bundler dependency, and the workspace packages (`@bokybot/client`,
 * `@bokybot/protocol`) come along. The result is what Capacitor wraps (`webDir: "dist"`)
 * and what the Hub serves at `/app/` for the browser build.
 */
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");

const result = await Bun.build({
  entrypoints: [join(root, "web/main.ts")],
  outdir: dist,
  target: "browser",
  minify: true,
  naming: { entry: "main.js" },
});

if (!result.success) {
  for (const log of result.logs) console.error(String(log));
  process.exit(1);
}

await Bun.write(
  join(dist, "index.html"),
  Bun.file(join(root, "web/index.html")),
);
await Bun.write(join(dist, "style.css"), Bun.file(join(root, "web/style.css")));

console.log("the mobile app is in apps/mobile/dist");
