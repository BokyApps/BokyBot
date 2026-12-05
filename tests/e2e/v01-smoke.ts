/** v0.1 smoke: a REAL Hub process (main.ts) + built UI, Chromium with a virtual passkey, a local
 * mock OpenAI-compatible model (no network, no secrets), a real paired node. Run by fgate.sh (the gate).
 * Host dependencies: NODE_PATH=$HOME/v01-smoke/pw/node_modules and CHROMIUM_PATH pointing to
 * ~/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome; build packages/ui first.
 * `SMOKE_BASE_URL=<url>` drives an already-running, fresh (unclaimed) Hub instead of starting one; it
 * must reach this machine's mock model on 127.0.0.1. Exits non-zero when any step fails. */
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
import { HubClient } from "@bokybot/client";
import { joinHub } from "@bokybot/node";
import { ErrorCode, RpcError, UserCode } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";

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
interface PageRoute {
  fulfill(answer: {
    status: number;
    contentType: string;
    body: string;
  }): Promise<void>;
}
const OUT = process.env.SMOKE_OUT ?? "/tmp/v01-smoke-out";
mkdirSync(OUT, { recursive: true });
const results: { step: string; ok: boolean; note?: string | undefined }[] = [];
const rec = (step: string, ok: boolean, note?: string) => {
  results.push({ step, ok, note });
  console.log(`${ok ? "ok" : "FAIL"} - ${step}${note ? `: ${note}` : ""}`);
};
let replies = 0;
const mock = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/v1/models")
      return Response.json({
        object: "list",
        data: [{ id: "mock-model", object: "model" }],
      });
    if (u.pathname === "/v1/chat/completions") {
      await req.text();
      replies++;
      const f = (d: unknown, fin: string | null) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: d, finish_reason: fin }] })}\n\n`;
      return new Response(
        f({ content: `Hello from the mock provider (${replies}).` }, null) +
          f({}, "stop") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response("nf", { status: 404 });
  },
});
const mockBase = `http://localhost:${mock.port}/v1`;
const external = process.env.SMOKE_BASE_URL?.replace(/\/+$/, "");
const data = external ? undefined : mkdtempSync(join(tmpdir(), "v01-hub-"));
const PORT = 18000 + Math.floor(Math.random() * 1000);
// DF-36: bun's own bin dir also holds globally installed CLIs (a host `codex`), so the Hub's
// PATH gets a dir with nothing but `bun` in it.
const bunBin = data ? join(data, ".smoke-bin") : undefined;
if (bunBin) {
  mkdirSync(bunBin);
  symlinkSync(process.execPath, join(bunBin, "bun"));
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
const starterAvatars = new Map<string, string>();
try {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  // W-05: site data from a previous Hub on this origin must never skip a fresh Hub's setup.
  await page.context().addInitScript(() => {
    localStorage.setItem("bokybot.onboarded.v1", "1");
    localStorage.setItem("bokybot.onboarding.progress.v1", "bots");
  });
  await step("setup step 1: create the admin account", async () => {
    await page.goto(`${base}/`);
    await page
      .getByRole("heading", { name: "Create your admin account" })
      .waitFor({ timeout: 15000 });
    // W-06: this browser pinned another Hub's key on this origin (a valid fingerprint that is
    // not this Hub's), as Sarel's had after a reinstall. With pinning off while we test
    // (DF-52, `HUB_KEY_PINNING_ENFORCED`), the app re-pins and connects instead of warning.
    await page.evaluate(() => {
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      localStorage.setItem(
        `boky.hubKey:${scheme}//${location.host}/ws/client`,
        `sha256:${"ab".repeat(32)}`,
      );
    });
    await page.getByLabel("Username").fill("sarel");
    await page
      .getByLabel("Password", { exact: true })
      .fill("correct horse battery staple");
    await page
      .getByLabel("Confirm password")
      .fill("correct horse battery staple");
    await shot("00-setup-admin");
    await page.getByRole("button", { name: "Create admin account" }).click();
  });
  await step(
    "wizard: a changed Hub key is re-pinned while pinning is off (DF-52), and setup carries on",
    async () => {
      await page
        .getByRole("heading", { name: "Add a passkey" })
        .waitFor({ timeout: 15000 });
      await shot("00-hub-key-repinned");
      if (
        await page
          .getByRole("heading", { name: "This isn't the Hub you were using" })
          .count()
      )
        throw new Error("a changed Hub key still shows the warning screen");
    },
  );
  await step(
    "wizard: stale flags cannot skip setup after claim or reload",
    async () => {
      await page.reload();
      await page.getByRole("heading", { name: "Set up BokyBot" }).waitFor();
      await page.getByRole("heading", { name: "Add a passkey" }).waitFor();
      if (await page.getByRole("navigation", { name: "Primary" }).count())
        throw new Error("unfinished setup opened the app");
    },
  );
  await step(
    "wizard: a failed setup check shows Retry and never opens chats",
    async () => {
      await page.route("**/api/auth/passkey/setup", (route: PageRoute) =>
        route.fulfill({
          status: 503,
          contentType: "application/json",
          body: "{}",
        }),
      );
      try {
        await page.reload();
        await page
          .getByRole("alert")
          .filter({ hasText: "Couldn't check setup" })
          .waitFor();
        for (const [width, height, size] of [
          [1280, 860, "desktop"],
          [390, 844, "mobile"],
        ] as const) {
          await page.setViewportSize({ width, height });
          for (const theme of ["light", "dark"]) {
            await page.evaluate(
              (value: string) =>
                document.documentElement.setAttribute("data-theme", value),
              theme,
            );
            await shot(`00-check-error-${size}-${theme}`);
            if (
              await page.evaluate(
                () => document.documentElement.scrollWidth > window.innerWidth,
              )
            )
              throw new Error("setup check error overflows");
          }
        }
        if (await page.getByRole("navigation", { name: "Primary" }).count())
          throw new Error("failed setup check opened the app");
      } finally {
        await page.unroute("**/api/auth/passkey/setup");
        await page.setViewportSize({ width: 1280, height: 860 });
        await page.evaluate(() =>
          document.documentElement.setAttribute("data-theme", "light"),
        );
      }
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.getByRole("heading", { name: "Add a passkey" }).waitFor();
    },
  );
  await step(
    "wizard: skip passkey survives reload and another browser",
    async () => {
      await page.getByRole("button", { name: "Skip for now" }).click();
      await page.getByRole("heading", { name: "Connect a brain" }).waitFor();
      await page.reload();
      await page.getByRole("heading", { name: "Connect a brain" }).waitFor();
      const other = await browser.newContext();
      const otherPage = await other.newPage();
      try {
        await otherPage.goto(`${base}/`);
        await otherPage.getByLabel("Login name").fill("sarel");
        await otherPage
          .getByLabel("Password", { exact: true })
          .fill("correct horse battery staple");
        await otherPage
          .getByRole("button", { name: "Sign in", exact: true })
          .click();
        await otherPage
          .getByRole("heading", { name: "Connect a brain" })
          .waitFor();
      } finally {
        await other.close();
      }
    },
  );
  await step("wizard: sign out and sign in resumes providers", async () => {
    await page.evaluate(async () => {
      const res = await fetch("/api/auth/logout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (!res.ok) throw new Error("logout failed");
    });
    await page.reload();
    await page.getByLabel("Login name").fill("sarel");
    await page
      .getByLabel("Password", { exact: true })
      .fill("correct horse battery staple");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Connect a brain" }).waitFor();
  });
  await step("wizard: Connect a brain with no harness installed", async () => {
    const card = (name: string) =>
      page.getByRole("listitem").filter({
        has: page.getByRole("heading", { name, exact: true }),
      });
    // The scan also looks in /usr/local/bin, so a host-wide CLI may show Update or Sign in.
    // DF-36: Codex has a real card now, like Claude Code.
    for (const name of ["Claude Code", "Codex"])
      await card(name)
        .getByRole("button", { name: /^(Install|Update|Sign in)$/ })
        .waitFor({ timeout: 15000 });
    for (const name of ["OpenCode", "Gemini CLI"])
      await card(name).getByText("Coming soon", { exact: true }).waitFor();
    await card("Pi").getByText("Not supported yet", { exact: true }).waitFor();
    if (await page.getByRole("button", { name: "Continue" }).isEnabled())
      throw new Error("Continue is enabled before a brain is chosen");
    await page.getByRole("button", { name: "Add an API key" }).waitFor();
    await shot("00-connect-brain-desktop-light");
  });
  // DF-55 (Sarel, 2026-10-29 14:34 ICT): a setup session over ten minutes old left every card
  // "Checking…". Age this Hub's sessions in its own database, then put them back for the steps
  // after this one that do need a recent sign-in. Needs the data dir, so not on an external Hub.
  if (data) {
    await step(
      "wizard: Connect a brain still scans on a sign-in older than ten minutes",
      async () => {
        const { Database } = await import("bun:sqlite");
        const age = 11 * 60_000;
        const db = new Database(join(data, "bokybot.db"));
        const shift = (by: number) =>
          db
            .query(
              "UPDATE sessions SET created_at = created_at + ?1, auth_at = auth_at + ?1",
            )
            .run(by);
        try {
          db.exec("PRAGMA busy_timeout = 5000");
          shift(-age);
          const recent = () =>
            page.evaluate(
              async () =>
                (
                  (await (await fetch("/api/auth/state")).json()) as {
                    recent?: boolean;
                  }
                ).recent,
            );
          if ((await recent()) !== false)
            throw new Error("the session did not go stale");
          await page.reload();
          await page
            .getByRole("heading", { name: "Connect a brain" })
            .waitFor();
          await page
            .getByRole("listitem")
            .filter({
              has: page.getByRole("heading", {
                name: "Claude Code",
                exact: true,
              }),
            })
            .getByRole("button", { name: /^(Install|Update|Sign in)$/ })
            .waitFor({ timeout: 15000 });
          const text = (await page.textContent("body")) ?? "";
          if (text.includes("Checking…"))
            throw new Error("a card still says Checking…");
          if (text.includes("Connecting a brain needs a recent sign-in"))
            throw new Error("the scan asked to confirm it's you");
        } finally {
          shift(age);
          db.close();
        }
      },
    );
  }
  await step("wizard: add + test a model provider (local mock)", async () => {
    await page.getByRole("button", { name: "Add an API key" }).click();
    await page.getByRole("heading", { name: "Add a model provider" }).waitFor();
    await page.getByLabel("Provider").first().selectOption("ollama-local");
    await page.getByRole("textbox", { name: "Address" }).fill(mockBase);
    await page.getByRole("checkbox", { name: /on my own network/ }).click();
    await page.getByRole("button", { name: "Add provider" }).click();
    await page.getByText(/^Added: /).waitFor({ timeout: 15000 });
    await page.getByRole("button", { name: "Test it" }).click();
    await page.getByText(/It works:/).waitFor({ timeout: 20000 });
    await page
      .getByRole("combobox", { name: "Model", exact: true })
      .selectOption("mock-model", { timeout: 20000 });
    await page.getByText("Step 2 of 3", { exact: true }).waitFor();
    await shot("00-providers-desktop-light");
    await page.evaluate(() =>
      document.documentElement.setAttribute("data-theme", "dark"),
    );
    await shot("00-providers-desktop-dark");
    await page.setViewportSize({ width: 390, height: 844 });
    await shot("00-providers-mobile-dark");
    await page.evaluate(() =>
      document.documentElement.setAttribute("data-theme", "light"),
    );
    await shot("00-providers-mobile-light");
    if (
      await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      )
    )
      throw new Error("provider step overflows on mobile");
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.getByRole("button", { name: "Continue" }).click();
    await page
      .getByRole("heading", { name: "Pick your starter bots" })
      .waitFor({ timeout: 15000 });
  });
  await step("wizard: pick Boss, Personal assistant and Coder", async () => {
    await page.getByRole("checkbox", { name: "Coder", exact: true }).check();
    await page.getByRole("checkbox", { name: /Personal assistant/ }).waitFor();
    await page.getByRole("button", { name: "Change avatar for Coder" }).click();
    await page.getByRole("button", { name: "Load preset Researcher" }).click();
    await page
      .getByRole("button", { name: "Done with Coder's avatar" })
      .click();
    await page.getByRole("button", { name: "Change avatar for Boss" }).click();
    await page.getByRole("button", { name: "Head type: Robot" }).click();
    for (const name of ["Boss", "Coder"]) {
      const card = page
        .locator("div.rounded-card")
        .filter({
          has: page.getByRole("checkbox", { name: new RegExp(`^${name}`) }),
        })
        .last();
      const code = await card
        .locator("[data-avatar]")
        .first()
        .getAttribute("data-avatar");
      if (!code) throw new Error(`${name} has no avatar preview`);
      starterAvatars.set(name, code);
    }
    for (const [width, height, size] of [
      [1280, 860, "desktop"],
      [390, 844, "mobile"],
    ] as const) {
      await page.setViewportSize({ width, height });
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value: string) =>
            document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await page.screenshot({
          path: join(OUT, `00-starters-avatars-${size}-${theme}.png`),
          fullPage: true,
        });
        if (
          await page.evaluate(
            () => document.documentElement.scrollWidth > window.innerWidth,
          )
        )
          throw new Error("starter step overflows");
      }
    }
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.evaluate(() =>
      document.documentElement.setAttribute("data-theme", "light"),
    );
    await page.getByRole("button", { name: "Finish", exact: true }).click();
    await page
      .getByRole("navigation", { name: "Primary" })
      .waitFor({ timeout: 15000 });
  });
  await step("chat: setup opens Boss ready to send", async () => {
    await page
      .getByRole("textbox", { name: /Message/ })
      .first()
      .fill("hello");
    await page.getByRole("button", { name: /Send/ }).first().click();
    await page
      .getByText(/Hello from the mock provider/)
      .first()
      .waitFor({ timeout: 20000 });
  });
  // DF-65: prove a fresh Hub's scope cut before opting into the existing feature checks.
  await step(
    "scope cut: unset flags are off and their RPCs refuse access",
    async () => {
      const cookie = (await page.context().cookies(base))
        .map((c: { name: string; value: string }) => `${c.name}=${c.value}`)
        .join("; ");
      const client = new HubClient({
        url: `${base.replace(/^http/, "ws")}/ws/client`,
        session: true,
        cache: false,
        requestTimeoutMs: 5000,
        webSocket: (url) =>
          // Bun supplies the browser session's cookie on this test-only connection.
          new WebSocket(url, { headers: { cookie, Origin: base } } as never),
      });
      try {
        await client.connect();
        const { features } = await client.request("hub.settings.get", {});
        if (features.sharing !== false)
          throw new Error("sharing is enabled on a fresh Hub");
        for (const key of ["routines", "projects", "devices"] as const)
          if (features[key] !== true)
            throw new Error(`${key} is disabled on a fresh Hub`);
        for (const key of ["routines", "projects", "devices"] as const)
          await client.request("hub.settings.set", { key, value: false });
        const { bots } = await client.request("bot.list", {});
        const boss = bots.find((b) => b.name === "Boss");
        if (!boss) throw new Error("the owner's Boss is missing");
        const refused = [
          ["Routines", () => client.request("routine.list", {})],
          ["Projects", () => client.request("project.list", {})],
          [
            "Devices",
            () =>
              client.request("device.lookup", {
                userCode: UserCode.parse("BDFG-HJKL"),
              }),
          ],
          [
            "Bot sharing",
            () =>
              client.request("bot.update", {
                botId: boss.id,
                sharedWith: [fixtures.ids.member],
              }),
          ],
        ] as const;
        for (const [feature, call] of refused) {
          try {
            await call();
          } catch (e) {
            if (
              e instanceof RpcError &&
              e.code === ErrorCode.Forbidden &&
              e.message.includes("turned off for now") &&
              e.message.includes(feature)
            )
              continue;
            throw new Error(`${feature} did not return its scope-cut refusal`);
          }
          throw new Error(`${feature} RPC succeeded while turned off`);
        }
      } finally {
        client.close();
      }
    },
  );
  for (const feature of ["Routines", "Projects", "Devices"]) {
    await step(
      `scope cut: ${feature} tab is absent and its bookmark opens Chats`,
      async () => {
        await page.goto(`${base}/#${feature.toLowerCase()}`);
        await page.reload();
        const primary = page.getByRole("navigation", { name: "Primary" });
        await primary
          .locator('button[aria-current="page"]', { hasText: "Chats" })
          .waitFor({ timeout: 5000 });
        await page.waitForURL(`${base}/#chats`, { timeout: 5000 });
        for (const hidden of ["Routines", "Projects", "Devices"])
          if (
            await primary
              .getByRole("button", { name: new RegExp(hidden) })
              .count()
          )
            throw new Error(`${hidden} tab is visible while turned off`);
      },
    );
  }
  await step(
    "scope cut: owner sees Features, but no sharing or Project Mode controls",
    async () => {
      await page
        .getByRole("navigation", { name: "Primary" })
        .getByRole("button", { name: /Settings/ })
        .click();
      const features = page.getByRole("region", {
        name: "Features",
        exact: true,
      });
      await features.waitFor({ timeout: 5000 });
      if ((await features.getByRole("switch").count()) !== 4)
        throw new Error("the owner does not have four feature switches");
      for (const toggle of await features.getByRole("switch").all())
        if (await toggle.isChecked())
          throw new Error("a feature switch starts on");
      if (
        await page
          .getByRole("heading", { name: "Project Mode", exact: true })
          .count()
      )
        throw new Error("Project Mode settings are visible while turned off");
      if (
        await page
          .getByRole("button", { name: "Invite someone", exact: true })
          .count()
      )
        throw new Error("People sharing controls are visible while turned off");
      const boss = page.locator("li").filter({
        has: page.getByRole("heading", { name: "Boss", exact: true }),
      });
      await boss.getByRole("button", { name: "Edit", exact: true }).click();
      const form = page.locator("form").filter({
        has: page.getByRole("heading", { name: "Edit Boss", exact: true }),
      });
      await form.waitFor({ timeout: 5000 });
      if (
        await form
          .getByRole("group", { name: "Share this bot", exact: true })
          .count()
      )
        throw new Error("bot sharing controls are visible while turned off");
      await form.getByRole("radio", { name: /^Folders/ }).check();
      if (
        await form
          .getByRole("button", { name: "Browse folders", exact: true })
          .count()
      )
        throw new Error(
          "external device folder controls are visible while turned off",
        );
      await form.getByRole("button", { name: "Cancel", exact: true }).click();
    },
  );
  await step(
    "scope cut: the recently signed-in owner turns all four features on",
    async () => {
      const features = page.getByRole("region", {
        name: "Features",
        exact: true,
      });
      for (const feature of [
        "Bot sharing",
        "Routines",
        "Projects",
        "Devices",
      ]) {
        const toggle = features.getByRole("switch", {
          name: new RegExp(`^${feature}`),
        });
        await toggle.click({ timeout: 5000 });
        // A response re-enables the switch; wait for it before changing the next setting.
        await page.waitForFunction(
          (label: string) => {
            const input = [
              ...document.querySelectorAll(
                'section[aria-label="Features"] label',
              ),
            ]
              .find((el) => el.textContent?.trim() === label)
              ?.querySelector("input");
            return (
              input instanceof HTMLInputElement &&
              input.checked &&
              !input.disabled
            );
          },
          feature,
          { timeout: 5000 },
        );
      }
      const primary = page.getByRole("navigation", { name: "Primary" });
      for (const feature of ["Routines", "Projects", "Devices"])
        await primary
          .getByRole("button", { name: new RegExp(feature) })
          .waitFor({ timeout: 5000 });
      await page
        .getByRole("heading", { name: "Project Mode", exact: true })
        .waitFor({ timeout: 5000 });
    },
  );
  await step("Settings > Devices exposes pairing", async () => {
    const nav = page.getByRole("navigation", { name: "Primary" });
    await nav.getByRole("button", { name: /Devices/ }).click();
    await page.getByRole("heading", { name: "Pair a device" }).waitFor();
    await page.getByRole("textbox", { name: "Device code" }).waitFor();
  });
  await step("Settings > Devices approves a real node", async () => {
    let printed = "";
    let onLink: () => void = () => {};
    const got = new Promise<void>((r) => {
      onLink = r;
    });
    void joinHub({
      hub: base,
      name: "pc",
      deviceInfo: () => fixtures.pcInfo,
      out: (t: string) => {
        printed += t;
        if (printed.includes("/device#code=")) onLink();
      },
      sleep: () => new Promise((r) => setTimeout(r, 200)),
    }).catch(() => {});
    await Promise.race([
      got,
      Bun.sleep(10000).then(() => {
        throw new Error("node printed no link");
      }),
    ]);
    const link = /(http:\/\/\S+\/device#code=\S+)/.exec(printed)?.[1];
    const check = /check code[^\n]*\n\n {2}(\S+)/.exec(printed)?.[1];
    const uc = /#code=([^&\s]+)/.exec(link ?? "")?.[1];
    await page.getByLabel("Device code").fill(uc ?? "");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("Check code shown on the device").fill(check ?? "");
    await page.getByRole("button", { name: "Add device" }).click();
    await page
      .getByRole("heading", { name: "Device added" })
      .waitFor({ timeout: 15000 });
  });
  await step("reload: signed-in app shell with Primary nav", async () => {
    await page.goto(`${base}/#chats`);
    await page.reload();
    await page
      .getByRole("navigation", { name: "Primary" })
      .waitFor({ timeout: 15000 });
  });
  await shot("02-chats");
  await step(
    "chat: a second message in the normal chat view gets an answer",
    async () => {
      const before = replies;
      await page
        .getByRole("list", { name: "Bots", exact: true })
        .getByRole("button", { name: /^Boss, primary bot,/ })
        .click();
      await Bun.sleep(800);
      const box = page.getByRole("textbox", { name: /Message/ }).first();
      await box.waitFor({ timeout: 15000 });
      await box.fill("second hello");
      await box.press("Enter");
      await page
        .getByText(`Hello from the mock provider (${before + 1}).`)
        .first()
        .waitFor({ timeout: 20000 });
    },
  );
  await shot("03-chat-2");
  const nav = (label: string) =>
    page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("button", { name: new RegExp(label) });
  for (const t of ["Routines", "Projects", "Devices", "Registry", "Settings"]) {
    await step(`tab ${t} loads (no placeholder, no crash)`, async () => {
      await nav(t).click();
      await Bun.sleep(1500);
      const txt: string = await page.locator("main").innerText();
      if (/not built yet|Something went wrong|Unexpected error/i.test(txt))
        throw new Error(`page says: ${txt.slice(0, 160).replace(/\s+/g, " ")}`);
      if (txt.trim().length < 20) throw new Error("page nearly empty");
    });
    await shot(`10-${t.toLowerCase()}`);
  }
  await nav("Settings").click();
  await Bun.sleep(1000);
  await step(
    "settings: skipped passkey still nags and can be added",
    async () => {
      await page
        .getByRole("note")
        .filter({ hasText: "You don't have a passkey yet" })
        .waitFor();
      await page
        .locator("form")
        .filter({ has: page.getByLabel("Passkey name") })
        .getByRole("button", { name: "Add", exact: true })
        .click();
      await page.getByText("Passkey added.", { exact: true }).waitFor();
    },
  );
  for (const h of [
    /^Bots$/,
    /^Memory$/,
    /^Skill drafts$/,
    /Providers|Brains|Models/,
    /^Project Mode$/,
  ])
    await step(`settings: section ${h} present`, async () => {
      await page
        .getByRole("heading", { name: h })
        .first()
        .waitFor({ timeout: 8000 });
    });
  await step(
    "starter avatars survive reload and open unchanged in the bot editor",
    async () => {
      if (starterAvatars.size !== 2)
        throw new Error("starter avatars were not picked");
      await page.reload();
      await nav("Settings").click();
      for (const [name, code] of starterAvatars) {
        const row = page
          .locator("li")
          .filter({ has: page.getByRole("heading", { name, exact: true }) });
        if (
          (await row
            .locator("[data-avatar]")
            .first()
            .getAttribute("data-avatar")) !== code
        )
          throw new Error(`${name}'s starter avatar was not saved`);
        await row.getByRole("button", { name: "Edit", exact: true }).click();
        const form = page.locator("form").filter({
          has: page.getByRole("heading", {
            name: `Edit ${name}`,
            exact: true,
          }),
        });
        if (
          (await form
            .locator("[data-avatar]")
            .first()
            .getAttribute("data-avatar")) !== code
        )
          throw new Error(`${name}'s editor changed the starter avatar`);
        await form.getByRole("button", { name: "Cancel", exact: true }).click();
      }
    },
  );
  await step("settings: create a new bot (name + model, Save)", async () => {
    await page.getByRole("button", { name: "New bot" }).click();
    const form = page
      .locator("form")
      .filter({ has: page.getByRole("heading", { name: "New bot" }) });
    await form.waitFor({ timeout: 8000 });
    await form.getByPlaceholder("Boss").fill("SmokeBot");
    await form.getByRole("combobox", { name: "Model", exact: true }).waitFor();
    await page.waitForFunction(() => {
      const m = document.querySelector('form select[aria-label="Model"]');
      return m instanceof HTMLSelectElement && m.value === "mock-model";
    });
    await form.getByRole("button", { name: "Save" }).first().click();
    await Bun.sleep(1500);
    if (await form.count()) {
      const t: string = await form.innerText();
      throw new Error(
        `editor still open: ${t.replace(/\s+/g, " ").slice(-300)}`,
      );
    }
    await page.getByText("SmokeBot").first().waitFor({ timeout: 10000 });
    await Bun.sleep(800);
    if (await page.getByRole("heading", { name: "New bot" }).count()) {
      const t: string = await page.locator("main").innerText();
      throw new Error(
        "editor still open: " +
          (t.match(/[^\n]*(error|required|refused|didn)[^\n]*/i)?.[0] ?? ""),
      );
    }
  });
  await shot("20-settings-bots");
  await step("chat: talk to the new bot", async () => {
    await nav("Chats").click();
    await Bun.sleep(1000);
    await page.getByText("SmokeBot").first().click({ timeout: 8000 });
    await Bun.sleep(800);
    const startBtn = page
      .getByRole("button", { name: /New chat|Start|Chat with SmokeBot/ })
      .first();
    if (await startBtn.count()) await startBtn.click();
    await Bun.sleep(800);
    const before = replies;
    const box = page.getByRole("textbox", { name: /Message/ }).first();
    await box.fill("hi smoke");
    await box.press("Enter");
    await page
      .getByText(`Hello from the mock provider (${before + 1}).`)
      .first()
      .waitFor({ timeout: 20000 });
  });
  await shot("21-chat-smokebot");
  await step(
    "D-06: share a bot with a chosen member, chat on the owner's model, and revoke access",
    async () => {
      const invitation = await page.evaluate(async () => {
        const r = await fetch("/api/auth/invites", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        if (!r.ok) throw new Error("invite refused");
        return (await r.json()).link as string;
      });
      const token = new URLSearchParams(invitation.split("#")[1]).get("token");
      const member = await browser.newPage({
        viewport: { width: 390, height: 844 },
      });
      try {
        await member.goto(base);
        await member.evaluate(async (inviteToken: string) => {
          const r = await fetch("/api/auth/invite/accept", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              token: inviteToken,
              loginName: "smoke-member",
              password: "local-smoke-member-password",
            }),
          });
          if (!r.ok) throw new Error("member signup refused");
        }, token);
        await nav("Settings").click();
        await page
          .getByRole("button", { name: "Edit", exact: true })
          .last()
          .click();
        const form = page.locator("form").filter({
          has: page.getByRole("heading", { name: "Edit SmokeBot" }),
        });
        await form
          .getByRole("checkbox", { name: "smoke-member", exact: true })
          .check();
        const sharing = form.getByRole("group", { name: "Share this bot" });
        for (const [width, height, size] of [
          [1280, 860, "desktop"],
          [390, 844, "mobile"],
        ] as const) {
          await page.setViewportSize({ width, height });
          for (const theme of ["light", "dark"]) {
            await page.evaluate(
              (value: string) =>
                document.documentElement.setAttribute("data-theme", value),
              theme,
            );
            await sharing.scrollIntoViewIfNeeded();
            await page.screenshot({
              path: join(OUT, `D-06-sharing-${size}-${theme}.png`),
            });
            if (
              await page.evaluate(
                () => document.documentElement.scrollWidth > innerWidth,
              )
            )
              throw new Error("sharing form overflows");
          }
        }
        await page.setViewportSize({ width: 1280, height: 860 });
        await page.evaluate(() =>
          document.documentElement.setAttribute("data-theme", "light"),
        );
        await form.getByRole("button", { name: "Save", exact: true }).click();
        await form.waitFor({ state: "detached" });
        await member.goto(`${base}/#chats`);
        await member.reload();
        await member.getByRole("navigation", { name: "Primary" }).waitFor();
        await member.getByText("SmokeBot", { exact: true }).first().click();
        const before = replies;
        const box = member.getByRole("textbox", { name: /Message/ }).first();
        await box.fill("hello from the chosen member");
        await box.press("Enter");
        await member
          .getByText(`Hello from the mock provider (${before + 1}).`)
          .waitFor({ timeout: 20000 });
        await member
          .getByText(/This bot uses its owner's provider and model/)
          .waitFor();
        await member.screenshot({
          path: join(OUT, "D-06-member-chat.png"),
        });
        await page
          .getByRole("button", { name: "Edit", exact: true })
          .last()
          .click();
        await form
          .getByRole("checkbox", { name: "smoke-member", exact: true })
          .uncheck();
        await form.getByRole("button", { name: "Save", exact: true }).click();
        await form.waitFor({ state: "detached" });
        await member.reload();
        await member
          .getByText("Chat with SmokeBot", { exact: true })
          .first()
          .click();
        await member
          .getByText(`Hello from the mock provider (${before + 1}).`)
          .waitFor();
        if (await member.getByRole("button", { name: /^SmokeBot/ }).count())
          throw new Error("revoked bot still listed");
      } finally {
        await member.close();
      }
    },
  );
  await step("routines: create form or list renders", async () => {
    await nav("Routines").click();
    await Bun.sleep(1000);
    const t: string = await page.locator("main").innerText();
    if (!/routine/i.test(t)) throw new Error(t.slice(0, 120));
  });
  await step("narrow (390px) layout renders the tab bar", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await Bun.sleep(500);
    await nav("Chats").waitFor({ timeout: 5000 });
    await shot("30-mobile");
  });
} finally {
  writeFileSync(join(OUT, "console-errors.txt"), consoleErr.join("\n"));
  writeFileSync(
    join(OUT, "hub-log-tail.txt"),
    hubOut
      .join("")
      .replace(/[\u2580-\u259f]+/g, "")
      .replace(/(token|key)=\S+/gi, "$1=<redacted>")
      .slice(-6000),
  );
  writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 1));
  await browser.close().catch(() => {});
  hub?.kill("SIGTERM");
  mock.stop(true);
  if (data) rmSync(data, { recursive: true, force: true });
}
const bad = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - bad.length}/${results.length} steps ok; console errors: ${consoleErr.length}`,
);
process.exit(bad.length > 0 ? 1 : 0);
