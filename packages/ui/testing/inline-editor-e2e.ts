/**
 * DF-18 browser check: Edit (and Add) open their editor directly under the row that asked, in
 * view, inside DF-14's scroll pane, in every list that has one.
 *
 *   bun run --filter @bokybot/ui build          # for the stylesheet
 *   bun run --cwd packages/ui e2e:inline-editor # CHROMIUM_PATH=… to pin a browser binary
 *
 * Not part of `bun test`; like `layout-e2e.ts` it needs `playwright-core` resolvable from
 * packages/ui without it being a dependency. The page is `inline-editor-page.tsx`, bundled here.
 *
 * At 1280x800 and 412x915, for the first, a middle and the last row of the bots, routines,
 * devices and project team lists: the row is scrolled to and its button clicked, and the editor
 * must be inside that row, below the button, above the next row, with its top inside the scroll
 * pane and the viewport and focus in it. Cancel (Done for a device; the same button again for a
 * team slot) must close it and give focus back to the button. Providers' Add must open under its button, above the first provider. The skills and
 * registry lists have no editor (approve/reject, install), and a bot's folders are a form that
 * is always open inside the bot's editor, so there is nothing of theirs to open. Set
 * `PROOF_DIR=<dir>` to save a screenshot of each open editor there.
 * DF-23 also checks the read-only model summary and its Edit links, saving model/reasoning
 * and restoring Hub default across real page reloads, in both themes at both viewports.
 */
import { join, normalize, sep } from "node:path";
import { fixtures } from "@bokybot/protocol/testing";
import { SLOT_LABEL, TEAM_SLOTS } from "../src/projects/projects.ts";

const DIST = join(import.meta.dir, "..", "dist");
const PAGE = join(import.meta.dir, "inline-editor-page.tsx");

// The slice of playwright-core this script uses, typed locally so the file type-checks without it.
interface Locator {
  click(): Promise<void>;
  selectOption(value: string): Promise<unknown>;
  inputValue(): Promise<string>;
  scrollIntoViewIfNeeded(): Promise<void>;
}
interface Page {
  goto(url: string): Promise<unknown>;
  reload(): Promise<unknown>;
  getByRole(role: string, options: { name: string; exact?: boolean }): Locator;
  getByLabel(label: string, options?: { exact: boolean }): Locator;
  screenshot(options: { path: string }): Promise<unknown>;
  evaluate<T>(expression: string): Promise<T>;
  mouse: { click(x: number, y: number): Promise<void> };
  waitForTimeout(ms: number): Promise<void>;
  on(event: "pageerror", handler: (error: Error) => void): void;
  close(): Promise<void>;
}
interface Context {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: {
    viewport: { width: number; height: number };
    colorScheme?: "light" | "dark";
  }): Promise<Context>;
  close(): Promise<void>;
}
interface PlaywrightModule {
  chromium: {
    launch(options: { executablePath?: string | undefined }): Promise<Browser>;
  };
}

async function loadPlaywright(): Promise<PlaywrightModule> {
  const specifier = "playwright-core";
  try {
    return (await import(specifier)) as PlaywrightModule;
  } catch {
    throw new Error(
      "playwright-core is not resolvable from packages/ui. It is not a dependency of this " +
        "workspace; make it resolvable (for example a node_modules link) and re-run.",
    );
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 412, height: 915 },
] as const;

/**
 * One list: the tab it is on, how to find row `i` (an `li` holding the label), the button that
 * opens its editor, the editor's root inside the row, and the button that closes it.
 */
interface List {
  name: string;
  tab: string;
  rows: number;
  label: (i: number) => string;
  opener: string;
  editor: string;
  /** The opener's own text here means it toggles the editor shut. */
  closer: string;
}
const ROWS = 12;
const LISTS: readonly List[] = [
  {
    name: "bots",
    tab: "settings",
    rows: ROWS,
    label: (i) => `Bot ${i + 1}`,
    opener: "Edit",
    editor: "form",
    closer: "Cancel",
  },
  {
    name: "routines",
    tab: "routines",
    rows: ROWS,
    label: (i) => `Routine ${i + 1}`,
    opener: "Edit",
    editor: "form",
    closer: "Cancel",
  },
  {
    name: "devices",
    tab: "devices",
    rows: ROWS,
    label: (i) => `Device ${i + 1}`,
    opener: "Settings",
    // The settings and the device's facts, together (two sections).
    editor: 'div[tabindex="-1"]',
    closer: "Done",
  },
  {
    // The owner has no dev team in the stub, so every slot is the project's own: "Change".
    name: "project team",
    tab: "projects",
    rows: TEAM_SLOTS.length,
    label: (i) => {
      const slot = TEAM_SLOTS[i] ?? "orchestrator";
      return `${SLOT_LABEL[slot]}${slot === "orchestrator" ? " (plans and reviews)" : " tier"}`;
    },
    opener: "Change",
    editor: 'div[tabindex="-1"]',
    closer: "Change",
  },
];

// In-page helpers, shared by every measurement: a button is found by its text, and the row is
// the list item whose own heading or name is exactly the label and that has the opener (the
// providers panel lists the bots too, for their models, with no Edit).
const HELPERS = `
  const buttonIn = (root, text) => [...root.querySelectorAll("button")]
    .find((b) => b.textContent.trim() === text);
  const rowOf = (label, opener) => [...document.querySelectorAll("main li")].find((li) =>
    [...li.querySelectorAll("h2, h3, span")].some((el) => el.textContent.trim() === label
      && el.closest("li") === li) && (!opener || buttonIn(li, opener)));
`;

interface Opened {
  error?: string;
  editorTop: number;
  editorBottom: number;
  openerBottom: number;
  nextTop: number | null;
  paneTop: number;
  paneBottom: number;
  innerHeight: number;
  focusInside: boolean;
  editors: number;
}

async function main(): Promise<void> {
  const css = (
    await Array.fromAsync(new Bun.Glob("assets/*.css").scan({ cwd: DIST }))
  )[0];
  assert(
    css !== undefined,
    "packages/ui/dist has no stylesheet: run `bun run --filter @bokybot/ui build` first",
  );
  const built = await Bun.build({
    entrypoints: [PAGE],
    target: "browser",
    define: { "process.env.NODE_ENV": '"development"' },
  });
  assert(
    built.success && built.outputs[0],
    `bundling the page failed: ${built.logs.join("\n")}`,
  );
  const script = await built.outputs[0].text();
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<link rel="stylesheet" href="/${css}"></head>
<body><div id="root"></div>
<script>window.DF18_PROJECT = ${JSON.stringify(fixtures.project).replaceAll("<", "\\u003c")}</script>
<script type="module" src="/page.js"></script></body></html>`;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/")
        return new Response(html, { headers: { "content-type": "text/html" } });
      if (pathname === "/page.js")
        return new Response(script, {
          headers: { "content-type": "text/javascript" },
        });
      const file = normalize(join(DIST, pathname.slice(1)));
      if (!file.startsWith(DIST + sep) || !(await Bun.file(file).exists()))
        return new Response("not found", { status: 404 });
      return new Response(Bun.file(file));
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const pw = await loadPlaywright();
  const browser = await pw.chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const steps: string[] = [];
  const errors: string[] = [];

  /** Loads a fresh page on `tab`, so every case starts with nothing open. */
  const fresh = async (context: Context, tab: string): Promise<Page> => {
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${origin}/#${tab}`);
    for (let waited = 0; waited < 10_000; waited += 100) {
      if (
        await page.evaluate<boolean>(
          `document.querySelector("main li") !== null`,
        )
      )
        return page;
      await page.waitForTimeout(100);
    }
    throw new Error(`the ${tab} tab never showed a list`);
  };
  /** Clicks a button the way a thumb does, at its centre, after the page put it in view. */
  const click = async (page: Page, find: string, what: string) => {
    const at = await page.evaluate<{ x: number; y: number } | null>(`(() => {
      ${HELPERS}
      let button;
      try {
        button = ${find};
      } catch {
        return null;
      }
      if (!button) return null;
      button.scrollIntoView({ block: "center" });
      button.dataset.e2eOpener = "";
      const r = button.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    assert(at, `${what}: no such button`);
    await page.mouse.click(at.x, at.y);
    await page.waitForTimeout(400);
  };

  try {
    for (const vp of VIEWPORTS) {
      const size = `${vp.width}x${vp.height}`;
      const context = await browser.newContext({ viewport: vp });
      for (const list of LISTS) {
        for (const i of [0, Math.floor(list.rows / 2), list.rows - 1]) {
          const label = list.label(i);
          const next = i + 1 < list.rows ? list.label(i + 1) : null;
          const at = `${size} ${list.name}, ${list.opener} on ${label}`;
          const page = await fresh(context, list.tab);
          await click(
            page,
            `buttonIn(rowOf(${JSON.stringify(label)}, ${JSON.stringify(list.opener)}), ${JSON.stringify(list.opener)})`,
            at,
          );
          const m = await page.evaluate<Opened>(`(() => {
            ${HELPERS}
            const row = rowOf(${JSON.stringify(label)}, ${JSON.stringify(list.opener)});
            const editor = row.querySelector(${JSON.stringify(list.editor)});
            if (!editor) return { error: "no editor inside the row" };
            const opener = row.querySelector("[data-e2e-opener]").getBoundingClientRect();
            const pane = document.querySelector("main section").getBoundingClientRect();
            const box = editor.getBoundingClientRect();
            const nextRow = ${next === null ? "null" : `rowOf(${JSON.stringify(next)}, ${JSON.stringify(list.opener)})`};
            return { editorTop: box.top, editorBottom: box.bottom,
              openerBottom: opener.bottom,
              nextTop: nextRow ? nextRow.getBoundingClientRect().top : null,
              paneTop: pane.top, paneBottom: pane.bottom, innerHeight: window.innerHeight,
              focusInside: editor.parentElement.contains(document.activeElement),
              editors: [...document.querySelectorAll(${JSON.stringify(`main li ${list.editor}`)})]
                .filter((e) => !e.parentElement.closest(${JSON.stringify(list.editor)})).length };
          })()`);
          assert(!m.error, `${at}: ${m.error}`);
          assert(
            m.editorTop >= m.openerBottom - 1,
            `${at}: the editor starts at ${m.editorTop}px, above the button (${m.openerBottom}px)`,
          );
          assert(
            m.nextTop === null || m.editorBottom <= m.nextTop + 1,
            `${at}: the editor runs past the next row`,
          );
          assert(
            m.editorTop >= m.paneTop - 1 &&
              m.editorTop < Math.min(m.paneBottom, m.innerHeight) - 40,
            `${at}: the editor's top (${m.editorTop}px) is outside the scroll pane (${m.paneTop}–${m.paneBottom}px)`,
          );
          assert(m.editors === 1, `${at}: ${m.editors} editors are open`);
          assert(m.focusInside, `${at}: focus did not move into the editor`);
          if (process.env.PROOF_DIR)
            await page.screenshot({
              path: join(
                process.env.PROOF_DIR,
                `${size}-${list.name}-${i + 1}.png`,
              ),
            });

          await click(
            page,
            list.closer === list.opener
              ? `buttonIn(rowOf(${JSON.stringify(label)}, ${JSON.stringify(list.opener)}), ${JSON.stringify(list.opener)})`
              : `buttonIn(rowOf(${JSON.stringify(label)}, ${JSON.stringify(list.opener)}).querySelector(${JSON.stringify(list.editor)}), ${JSON.stringify(list.closer)})`,
            `${at}, ${list.closer}`,
          );
          const after = await page.evaluate<{ open: boolean; back: boolean }>(
            `(() => {
              ${HELPERS}
              const row = rowOf(${JSON.stringify(label)}, ${JSON.stringify(list.opener)});
              return { open: row.querySelector(${JSON.stringify(list.editor)}) !== null,
                back: document.activeElement === buttonIn(row, ${JSON.stringify(list.opener)}) };
            })()`,
          );
          assert(!after.open, `${at}: ${list.closer} left the editor open`);
          assert(after.back, `${at}: focus did not return to ${list.opener}`);
          steps.push(`${at}: opens under the row, in view; closes back to it`);
          await page.close();
        }
      }

      // Providers' Add: under its button, above the providers (D-07), in view.
      const page = await fresh(context, "settings");
      await click(
        page,
        `buttonIn(document, "Add provider")`,
        `${size} providers`,
      );
      const p = await page.evaluate<{
        ok: boolean;
        top: number;
        focus: boolean;
        paneTop: number;
        paneBottom: number;
      }>(`(() => {
        ${HELPERS}
        const heading = [...document.querySelectorAll("h3")]
          .find((h) => h.textContent.trim() === "Add a provider");
        const editor = heading?.closest("[tabindex]");
        const button = buttonIn(document, "Add provider").getBoundingClientRect();
        const first = rowOf("Provider 1").getBoundingClientRect();
        const pane = document.querySelector("main section").getBoundingClientRect();
        const box = editor.getBoundingClientRect();
        return { ok: box.top >= button.bottom - 1 && box.bottom <= first.top + 1, top: box.top,
          focus: editor.contains(document.activeElement),
          paneTop: pane.top, paneBottom: pane.bottom };
      })()`);
      assert(
        p.ok,
        `${size} providers: Add did not open between its button and the first provider`,
      );
      assert(
        p.top >= p.paneTop - 1 && p.top < p.paneBottom - 40,
        `${size} providers: the form's top (${p.top}px) is outside the scroll pane`,
      );
      assert(p.focus, `${size} providers: focus did not move into the form`);
      if (process.env.PROOF_DIR)
        await page.screenshot({
          path: join(process.env.PROOF_DIR, `${size}-providers-add.png`),
        });
      steps.push(`${size} providers: Add opens under its button, in view`);
      await page.close();
      await context.close();
    }
    // DF-23: the summary only navigates; one Edit Save owns model and reasoning.
    for (const vp of VIEWPORTS) {
      for (const colorScheme of ["light", "dark"] as const) {
        const context = await browser.newContext({ viewport: vp, colorScheme });
        const page = await fresh(context, "settings");
        const size = `${vp.width}x${vp.height}-${colorScheme}`;
        const readOnly = () =>
          page.evaluate<boolean>(`(() => {
          const summary = document.querySelector('[aria-label="Bot model summary"]');
          return !!summary && !summary.querySelector('input, select, textarea, button, [contenteditable]');
        })()`);
        assert(await readOnly(), `${size}: the summary has editable controls`);
        if (process.env.PROOF_DIR) {
          await page
            .getByRole("heading", { name: "Which model each bot runs on" })
            .scrollIntoViewIfNeeded();
          await page.screenshot({
            path: join(process.env.PROOF_DIR, `${size}-model-summary.png`),
          });
        }
        await page
          .getByRole("link", { name: "Edit Bot 1", exact: true })
          .click();
        await page
          .getByRole("group", { name: "Model", exact: true })
          .scrollIntoViewIfNeeded();
        await page
          .getByLabel("Provider", { exact: true })
          .selectOption("prv_row00002");
        await page.getByLabel("Model", { exact: true }).selectOption("model-b");
        await page
          .getByLabel("Reasoning effort", { exact: true })
          .selectOption("xhigh");
        if (process.env.PROOF_DIR)
          await page.screenshot({
            path: join(process.env.PROOF_DIR, `${size}-bot-model-edit.png`),
          });
        assert(
          await page.evaluate<boolean>(
            `document.documentElement.scrollWidth <= innerWidth`,
          ),
          `${size}: horizontal overflow`,
        );
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.reload();
        assert(
          await readOnly(),
          `${size}: reloaded summary has editable controls`,
        );
        assert(
          await page.evaluate<boolean>(`(() => {
          const row = document.querySelector('[aria-label="Edit Bot 1"]').closest('li');
          return row.textContent.includes('Provider 2') && row.textContent.includes('model-b') && row.textContent.includes('xhigh');
        })()`),
          `${size}: the summary lost the saved model or reasoning`,
        );
        await page
          .getByRole("link", { name: "Edit Bot 1", exact: true })
          .click();
        assert(
          (await page.getByLabel("Provider", { exact: true }).inputValue()) ===
            "prv_row00002",
          `${size}: provider was not saved`,
        );
        assert(
          (await page.getByLabel("Model", { exact: true }).inputValue()) ===
            "model-b",
          `${size}: model was not saved`,
        );
        assert(
          (await page
            .getByLabel("Reasoning effort", { exact: true })
            .inputValue()) === "xhigh",
          `${size}: reasoning was not saved`,
        );
        await page
          .getByLabel("Reasoning effort", { exact: true })
          .selectOption("");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.reload();
        await page
          .getByRole("link", { name: "Edit Bot 1", exact: true })
          .click();
        assert(
          (await page
            .getByLabel("Reasoning effort", { exact: true })
            .inputValue()) === "",
          `${size}: Hub default was not saved`,
        );
        steps.push(
          `${size}: read-only summary opens Edit; model, reasoning and Hub default survive reload`,
        );
        await context.close();
      }
    }
    assert(errors.length === 0, `the page threw: ${errors.join("; ")}`);
  } finally {
    await browser.close();
    server.stop(true);
  }
  for (const name of steps) console.log(`ok - ${name}`);
}

main().then(
  () => {
    console.log("inline-editor-e2e passed");
    process.exit(0);
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`inline-editor-e2e FAILED: ${message}`);
    process.exit(1);
  },
);
