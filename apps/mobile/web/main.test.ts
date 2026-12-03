/**
 * The mobile app's screen: the elements it reaches for must be on the page (U-21).
 *
 * The screen is plain DOM, so the risk is a name that drifted between `index.html` and
 * `main.ts`: the app would throw on its first line. This checks the two agree.
 */
import { expect, test } from "bun:test";

const html = await Bun.file(new URL("./index.html", import.meta.url)).text();
const main = await Bun.file(new URL("./main.ts", import.meta.url)).text();

test("every element the screen reaches for is on the page", () => {
  const ids = [...main.matchAll(/el<[^>]*>\("([^"]+)"\)/g)].map((m) => m[1]);
  expect(ids.length).toBeGreaterThan(5);
  for (const id of ids) {
    expect(html).toContain(`id="${id}"`);
  }
});

test("the page loads the bundle the build writes", () => {
  expect(html).toContain("./main.js");
  expect(html).toContain("./style.css");
});
