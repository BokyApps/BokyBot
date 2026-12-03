// Stubbed out for `bun build --compile` (N-10 spike): playwright-core lazily
// requires this BiDi-over-CDP module, which the static bundler cannot resolve
// (and which is not published in that layout anymore). CDP flows — everything
// the browser tool uses — never execute this path. If one ever does, fail loud.
export function createBidiMapper() {
  throw new Error("bokybot: BiDi mapper is stubbed out; CDP flows only");
}
