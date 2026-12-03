/**
 * React Testing Library on a happy-dom window, for tests that render, click and type.
 *
 * Import `rtl` from here rather than `@testing-library/react`, and call `withDom()` (a test
 * hook, not a React one) once at the top of the test file. Two Bun behaviours make the order
 * matter:
 * - one test run loads each module once for every file, so a window installed as a module's
 *   side effect exists only for the first file that imports it; `withDom` gives each file its
 *   own, and puts the globals back when the file is done;
 * - react-dom decides when it first loads whether there is a DOM, and without one a text
 *   field never fires `onChange` (U-11's composer tests type into one). Bun evaluates a
 *   CommonJS package imported for its bindings before the ES modules beside it, so RTL is
 *   required here, after a window is up, rather than imported.
 */
import { afterAll, beforeAll } from "bun:test";
import type * as Rtl from "@testing-library/react";
import { registerDom } from "./dom.ts";

function load(): typeof Rtl {
  const restore = registerDom();
  try {
    return require("@testing-library/react");
  } finally {
    restore();
  }
}

export const rtl: typeof Rtl = load();

/** A happy-dom window for this file's tests only. Call once, at the top of the file. */
export function withDom(): void {
  let restore = () => {};
  beforeAll(() => {
    restore = registerDom();
  });
  // React work still queued must finish while the window is up: run after the globals
  // are gone, it throws "window is not defined" between tests (review 355).
  afterAll(async () => {
    await rtl.act(async () => rtl.cleanup());
    restore();
  });
}
