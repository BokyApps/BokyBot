/** DF-57 brains e2e (`docs/design/brains.md`): a REAL fresh Hub (main.ts) + built UI, with fake
 * ready Claude Code and Codex CLIs (`tests/e2e/fakes`) and a local mock OpenAI-compatible
 * "DeepSeek" (no network, no secrets). Setup makes an API brain and then Codex the default and
 * the starter bots get Codex; Edit bot gives one bot DeepSeek and another Claude Code, each with
 * a model and a reasoning level that are shown again after a reload; each answers a chat
 * through its own brain. Same tooling as v01-smoke (NODE_PATH, CHROMIUM_PATH). Exits non-zero
 * when any step fails. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// playwright-core is not a repo dependency: the gate host provides it via NODE_PATH (see fgate.sh).
const PW_MODULE = "playwright-core";
// biome-ignore lint/suspicious/noExplicitAny: untyped optional dependency
const pw: any = await import(PW_MODULE);

/** The playwright-core surface these probes read, without importing the optional module. */
interface PageConsole {
  type(): string;
  text(): string;
}
interface PageResponse {
  status(): number;
  url(): string;
}
const OUT = process.env.SMOKE_OUT ?? "/tmp/df57-brains-out";
mkdirSync(OUT, { recursive: true });
const results: { step: string; ok: boolean; note?: string | undefined }[] = [];
const rec = (step: string, ok: boolean, note?: string) => {
  results.push({ step, ok, note });
  console.log(`${ok ? "ok" : "FAIL"} - ${step}${note ? `: ${note}` : ""}`);
};
let replies = 0;
// Review 368: the API brain is keyed, so this run proves the key reaches the provider. A fresh
// dummy each run: nothing to leak, nothing for gitleaks to find.
const KEY = `e2e-${randomBytes(12).toString("hex")}`;
const auth = { ok: 0, bad: 0 };
const mock = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname.startsWith("/v1/")) {
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) {
        auth.bad++;
        return new Response("unauthorized", { status: 401 });
      }
      auth.ok++;
    }
    if (u.pathname === "/v1/models")
      return Response.json({
        object: "list",
        data: [
          { id: "deepseek-chat", object: "model" },
          { id: "deepseek-reasoner", object: "model" },
        ],
      });
    if (u.pathname === "/v1/chat/completions") {
      await req.text();
      replies++;
      const f = (d: unknown, fin: string | null) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: d, finish_reason: fin }] })}\n\n`;
      return new Response(
        f({ content: `Hello from mock DeepSeek (${replies}).` }, null) +
          f({}, "stop") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response("nf", { status: 404 });
  },
});
const mockBase = `http://localhost:${mock.port}/v1`;
const external = undefined as string | undefined;
const data = external ? undefined : mkdtempSync(join(tmpdir(), "v01-hub-"));
const PORT = 18000 + Math.floor(Math.random() * 1000);
// DF-36: bun's own bin dir also holds globally installed CLIs (a host `codex`), so the Hub's
// PATH gets a dir with nothing but `bun` in it.
const bunBin = data ? join(data, ".smoke-bin") : undefined;
if (bunBin) {
  mkdirSync(bunBin);
  symlinkSync(process.execPath, join(bunBin, "bun"));
  // DF-57: the fake harnesses the scan finds on PATH, run by this bun.
  for (const [bin, file] of [
    ["claude", "claude.ts"],
    ["codex", "codex.ts"],
  ] as const) {
    writeFileSync(
      join(bunBin, bin),
      `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fakes", file)}" "$@"\n`,
      { mode: 0o755 },
    );
  }
}
const hubOut: string[] = [];
const hub = data
  ? spawn("bun", ["run", "packages/hub/src/main.ts"], {
      // Hermetic: the DF-47 scan must not find this host's own harnesses.
      env: {
        ...process.env,
        HOME: data,
        PATH: `${bunBin}:/usr/bin:/bin`,
        BOKY_DATA_DIR: data,
        BOKY_PORT: String(PORT),
        BOKY_VAULT_KEY: randomBytes(32).toString("base64"),
        BOKY_LOG_LEVEL: "info",
        BOKY_ALLOWED_ORIGINS: `http://localhost:${PORT}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
  : undefined;
hub?.stdout?.on("data", (d) => hubOut.push(String(d)));
hub?.stderr?.on("data", (d) => hubOut.push(String(d)));
const base = external ?? `http://localhost:${PORT}`;
let up = false;
for (let i = 0; i < 60 && !up; i++) {
  await Bun.sleep(500);
  try {
    up = (await fetch(`${base}/healthz`)).ok;
  } catch {}
}
rec(
  "hub process starts and /healthz answers",
  up,
  up ? (external ? base : `port ${PORT}`) : hubOut.join("").slice(-400),
);
const idx = up ? await fetch(`${base}/`) : undefined;
const html = idx ? await idx.text() : "";
rec(
  "GET / serves the built UI",
  !!idx && idx.ok && /<script|<div id/.test(html),
  idx ? `status ${idx.status}, ${html.length} bytes` : "",
);
const setup = up
  ? ((await (await fetch(`${base}/api/setup/state`)).json()) as {
      state?: string;
    })
  : {};
rec(
  "an unclaimed Hub: /api/setup/state says open",
  setup.state === "open",
  setup.state,
);
if (setup.state !== "open") {
  // Nothing past here can pass on a claimed (or absent) Hub: stop now, not after every timeout.
  hub?.kill("SIGTERM");
  mock.stop(true);
  if (data) rmSync(data, { recursive: true, force: true });
  process.exit(1);
}
if (hub) {
  for (let i = 0; i < 20 && !hubOut.join("").includes("no admin yet"); i++)
    await Bun.sleep(250);
  const said = hubOut.join("");
  rec(
    "the console says where to set it up, and prints no claim code",
    said.includes("The first visitor becomes its admin") &&
      !/claim code|#claim=|entering this code/i.test(said),
  );
}
const browser = await pw.chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
});
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
const consoleErr: string[] = [];
page.on("console", (m: PageConsole) => {
  if (m.type() === "error") consoleErr.push(m.text().slice(0, 200));
});
page.on("response", (r: PageResponse) => {
  if (r.status() >= 400)
    consoleErr.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`);
});
page.on("pageerror", (e: unknown) =>
  consoleErr.push(`pageerror: ${String(e).slice(0, 200)}`),
);
const shot = (n: string) =>
  page
    .screenshot({ path: join(OUT, `${n}.png`), fullPage: true })
    .catch(() => {});
async function step(name: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    rec(name, true);
    return true;
  } catch (e) {
    rec(
      name,
      false,
      String((e as Error).message)
        .split("\n")[0]
        ?.slice(0, 200),
    );
    await shot(`fail-${name.replace(/\W+/g, "_").slice(0, 40)}`);
    return false;
  }
}
const db = async <T>(sql: string): Promise<T[]> => {
  const { Database } = await import("bun:sqlite");
  const d = new Database(join(data as string, "bokybot.db"), {
    readonly: true,
  });
  try {
    d.exec("PRAGMA busy_timeout = 5000");
    return d.query(sql).all() as T[];
  } finally {
    d.close();
  }
};
const card = (name: string) =>
  page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name, exact: true }),
  });
const nav = (name: string) =>
  page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: new RegExp(name) });
try {
  await step("setup step 1: create the admin account", async () => {
    await page.goto(`${base}/`);
    await page
      .getByRole("heading", { name: "Create your admin account" })
      .waitFor({ timeout: 15000 });
    await page.getByLabel("Username").fill("sarel");
    await page
      .getByLabel("Password", { exact: true })
      .fill("correct horse battery staple");
    await page
      .getByLabel("Confirm password")
      .fill("correct horse battery staple");
    await page.getByRole("button", { name: "Create admin account" }).click();
    await page
      .getByRole("heading", { name: "Add a passkey" })
      .waitFor({ timeout: 15000 });
    await page.getByRole("button", { name: "Skip for now" }).click();
    await page
      .getByRole("heading", { name: "Connect a brain" })
      .waitFor({ timeout: 15000 });
  });
  await step(
    "setup step 2: the fake Claude Code and Codex are ready, each with Use for my bots",
    async () => {
      for (const name of ["Claude Code", "Codex"]) {
        await card(name)
          .getByText("Ready · Subscription (owner@example.com)")
          .waitFor({ timeout: 20000 });
        await card(name)
          .getByRole("button", { name: "Use for my bots" })
          .waitFor();
      }
      await page.getByRole("region", { name: "Use an API key" }).waitFor();
      await shot("01-connect-brain");
    },
  );
  await step(
    "setup step 2: a tested DeepSeek model can be picked for the starter bots",
    async () => {
      await page.getByRole("button", { name: "Add an API key" }).click();
      await page.getByLabel("Provider").first().selectOption("custom");
      await page.getByRole("textbox", { name: "Name" }).fill("DeepSeek");
      await page.getByRole("textbox", { name: "Address" }).fill(mockBase);
      await page.getByLabel("API key", { exact: true }).fill(KEY);
      await page.getByRole("checkbox", { name: /on my own network/ }).click();
      await page.getByRole("button", { name: "Add provider" }).click();
      await page.getByText(/^Added: /).waitFor({ timeout: 15000 });
      await page.getByRole("button", { name: "Test it" }).click();
      await page.getByText(/It works:/).waitFor({ timeout: 20000 });
      if (auth.bad > 0 || auth.ok === 0)
        throw new Error(`mock saw ${JSON.stringify(auth)} key checks`);
      await page
        .getByRole("combobox", { name: "Model", exact: true })
        .selectOption("deepseek-chat", { timeout: 20000 });
      await page
        .getByRole("region", { name: "Use an API key" })
        .getByText("✓ Your bots' brain")
        .waitFor({ timeout: 10000 });
      await shot("02-deepseek-picked");
    },
  );
  await step(
    "setup: Codex is picked for the starter bots, and each starter gets it (OB-89)",
    async () => {
      await card("Codex")
        .getByRole("button", { name: "Use for my bots" })
        .click();
      await card("Codex")
        .getByText("✓ Your bots' brain")
        .waitFor({ timeout: 10000 });
      await page.getByRole("button", { name: "Continue" }).click();
      await page
        .getByText("They think with Codex, the brain you picked.")
        .waitFor({ timeout: 15000 });
      await page.getByRole("checkbox", { name: "Coder", exact: true }).check();
      await page.getByRole("button", { name: "Finish" }).click();
      await nav("Chats").waitFor({ timeout: 20000 });
      const bots = await db<{ name: string; brain: string }>(
        "SELECT name, brain FROM bots ORDER BY created_at",
      );
      if (bots.length < 2) throw new Error(`${bots.length} starter bots`);
      for (const b of bots) {
        const brain = JSON.parse(b.brain);
        if (brain.kind !== "harness" || brain.runtimeId !== "codex")
          throw new Error(`${b.name} is on ${b.brain}`);
      }
    },
  );
  await step(
    "Settings > Brains: lists the connected brains with no default option (OB-89)",
    async () => {
      await nav("Settings").click();
      await page.getByText("DeepSeek").first().waitFor({ timeout: 20000 });
      await page.getByText(/Codex/).first().waitFor({ timeout: 20000 });
      if (
        (await page
          .getByRole("button", { name: /Set as default|Default ✓/ })
          .count()) > 0
      )
        throw new Error("a default-brain button is still shown in Settings");
      await shot("02b-settings-brains");
    },
  );
  const edit = async (
    name: string,
    brain: RegExp,
    model: string,
    /** Absent: this model has no levels here, so the control is disabled. */
    reasoning?: { label: string; value: string },
  ) => {
    await nav("Settings").click();
    const row = page
      .getByRole("listitem")
      .filter({ has: page.getByRole("heading", { name, exact: true }) })
      .filter({ has: page.getByRole("button", { name: "Edit", exact: true }) })
      .first();
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    const form = page.locator("form").filter({
      has: page.getByRole("heading", { name: `Edit ${name}`, exact: true }),
    });
    const pick = form.getByRole("combobox", { name: "Brain", exact: true });
    await page.waitForFunction(
      (re: string) =>
        [
          ...((
            document.querySelector('form select[aria-label="Brain"]') as
              | HTMLSelectElement
              | undefined
          )?.options ?? []),
        ].some((o) => new RegExp(re).test(o.textContent ?? "")),
      brain.source,
      { timeout: 20000 },
    );
    const value = await pick.evaluate(
      (s: HTMLSelectElement, re: string) =>
        [...s.options].find((o) => new RegExp(re).test(o.textContent ?? ""))
          ?.value,
      brain.source,
    );
    await pick.selectOption(value);
    await form
      .getByRole("combobox", { name: "Model", exact: true })
      .selectOption(model, { timeout: 20000 });
    if (reasoning)
      await form
        .getByRole("combobox", { name: reasoning.label, exact: true })
        .selectOption(reasoning.value, { timeout: 10000 });
    else if (
      !(await form
        .getByRole("combobox", { name: "Reasoning effort", exact: true })
        .isDisabled())
    )
      throw new Error("an effort is offered for a model with none");
    await shot(`03-edit-${name}`);
    await form.getByRole("button", { name: "Save" }).first().click();
    await form.waitFor({ state: "detached", timeout: 10000 });
  };
  const shown = async (
    name: string,
    expected: { brain: RegExp; model: string; reasoning: [string, string] },
  ) => {
    const row = page
      .getByRole("listitem")
      .filter({ has: page.getByRole("heading", { name, exact: true }) })
      .filter({ has: page.getByRole("button", { name: "Edit", exact: true }) })
      .first();
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    const form = page.locator("form").filter({
      has: page.getByRole("heading", { name: `Edit ${name}`, exact: true }),
    });
    const read = (label: string) =>
      form
        .getByRole("combobox", { name: label, exact: true })
        .evaluate(
          (s: HTMLSelectElement) => s.options[s.selectedIndex]?.textContent,
        );
    const got = {
      brain: await read("Brain"),
      model: await form
        .getByRole("combobox", { name: "Model", exact: true })
        .inputValue({ timeout: 20000 }),
      reasoning: await form
        .getByRole("combobox", { name: expected.reasoning[0], exact: true })
        .inputValue(),
    };
    if (
      !expected.brain.test(got.brain ?? "") ||
      got.model !== expected.model ||
      got.reasoning !== expected.reasoning[1]
    )
      throw new Error(`${name} shows ${JSON.stringify(got)}`);
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
  };
  await step(
    "Edit bot: Boss gets the DeepSeek brain with a model",
    async () => {
      // A local mock publishes no effort levels (DF-21 knows them for OpenAI, OpenRouter and
      // xAI hosts), so DeepSeek's effort can't be picked here; bots-panel.test covers it.
      await edit("Boss", /\(API\)$/, "deepseek-reasoner");
    },
  );
  await step(
    "Edit bot: Coder gets Claude Code with a model and reasoning level",
    async () => {
      await edit("Coder", /^Claude Code/, "opus", {
        label: "Reasoning",
        value: "high",
      });
    },
  );
  await step(
    "after a reload, each bot's brain, model and reasoning are shown again",
    async () => {
      await page.reload();
      await nav("Settings").click();
      await shown("Boss", {
        brain: /\(API\)$/,
        model: "deepseek-reasoner",
        reasoning: ["Reasoning effort", ""],
      });
      await shown("Coder", {
        brain: /^Claude Code/,
        model: "opus",
        reasoning: ["Reasoning", "high"],
      });
      const rows = await db<{ name: string; brain: string }>(
        "SELECT name, brain FROM bots WHERE name IN ('Boss', 'Coder') ORDER BY name",
      );
      const brains = Object.fromEntries(
        rows.map((r) => [r.name, JSON.parse(r.brain)]),
      );
      if (
        brains.Boss?.kind !== "api" ||
        brains.Boss.model !== "deepseek-reasoner" ||
        brains.Boss.reasoning !== undefined ||
        brains.Coder?.kind !== "harness" ||
        brains.Coder.runtimeId !== "claude-code" ||
        brains.Coder.model !== "opus" ||
        brains.Coder.reasoning !== "high"
      )
        throw new Error(JSON.stringify(brains));
    },
  );
  const chat = async (name: string, answer: RegExp) => {
    await nav("Chats").click();
    await page
      .locator("main, body")
      .getByText(name, { exact: true })
      .first()
      .click();
    await page
      .getByRole("heading", { name: `Chat with ${name}` })
      .waitFor({ timeout: 10000 });
    const box = page.getByRole("textbox", { name: /^Message/ });
    await box.waitFor({ timeout: 10000 });
    if (await page.getByText("This bot has no model yet").count())
      throw new Error(`${name} says it has no model`);
    await box.fill(`Hi ${name}`);
    await box.press("Enter");
    await page.getByText(answer).first().waitFor({ timeout: 30000 });
  };
  await step("chat: Boss answers through DeepSeek", async () => {
    await chat("Boss", /Hello from mock DeepSeek/);
    if (auth.bad > 0) throw new Error(`${auth.bad} calls without the key`);
  });
  await step("chat: Coder answers through Claude Code", async () => {
    await chat("Coder", /Hello from fake Claude Code \(opus\)/);
    await shot("04-coder-chat");
  });
} finally {
  writeFileSync(join(OUT, "console-errors.txt"), consoleErr.join("\n"));
  writeFileSync(
    join(OUT, "hub-log-tail.txt"),
    hubOut
      .join("")
      .replace(/(token|key)=\S+/gi, "$1=<redacted>")
      .slice(-8000),
  );
  writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 1));
  await browser.close().catch(() => {});
  hub?.kill("SIGTERM");
  mock.stop(true);
  if (data) rmSync(data, { recursive: true, force: true });
}
const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} steps ok`);
process.exit(bad.length > 0 ? 1 : 0);
