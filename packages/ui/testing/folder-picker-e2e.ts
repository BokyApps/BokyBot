/** DF-22: bun run --cwd packages/ui e2e:folders (needs the installed node Playwright). */
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createLogger,
  folderHandler,
  requireRecentAuth,
  startHub,
} from "@bokybot/hub";
import { TEST_TOKEN, testConfig } from "@bokybot/hub/testing";
import { Node } from "@bokybot/node";
import {
  exportPublicKey,
  generateSigningKeyPair,
  newId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";

interface Locator {
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  selectOption(value: string): Promise<unknown>;
  waitFor(options?: { state: "visible" | "hidden" }): Promise<void>;
}
interface Page {
  on(event: "pageerror", listener: (error: Error) => void): void;
  goto(url: string): Promise<unknown>;
  getByRole(role: string, options: { name: string; exact?: boolean }): Locator;
  getByLabel(label: string): Locator;
  screenshot(options: { path: string }): Promise<unknown>;
  evaluate<T>(expression: string): Promise<T>;
  close(): Promise<void>;
}
interface Browser {
  newPage(options: {
    viewport: { width: number; height: number };
    colorScheme: string;
  }): Promise<Page>;
  close(): Promise<void>;
}
const playwrightModule = Bun.resolveSync(
  "playwright",
  join(import.meta.dir, "../../node"),
);
const { chromium } = (await import(playwrightModule)) as {
  chromium: { launch(): Promise<Browser> };
};
const dir = await mkdtemp(join(tmpdir(), "df22-browser-"));
const home = join(dir, "home");
const extra = join(dir, "sarel", "projects");
const locked = join(dir, "unreadable");
await mkdir(join(extra, "Shared project"), { recursive: true });
await mkdir(locked);
await chmod(locked, 0);
await mkdir(join(home, "Projects", "Demo"), { recursive: true });
await writeFile(join(home, "private-file.txt"), "never list this");
const logger = createLogger({ level: "silent", sink: () => {} });
const config = testConfig({ dataDir: join(dir, "hub") });
const assembled = await assembleHub(config, { logger });
const keys = await generateSigningKeyPair();
const publicKey = await exportPublicKey(keys.publicKey);
const deviceId = newId("device");
Object.assign(
  assembled.handler.client?.methods ?? {},
  requireRecentAuth(
    folderHandler({
      devices: assembled.storage.devices,
      nodes: assembled.nodes.registry,
      sign: (input) => assembled.hubKey.sign(input),
      hub: {
        storage: assembled.storage,
        dataDir: join(dir, "hub"),
        deviceId: () => deviceId,
        home,
        user: "fixture-hub-user",
      },
    }),
    { claimed: () => false, recent: () => true },
  ).client?.methods,
);
assembled.storage.devices.create(BOOTSTRAP_USER_ID, {
  id: deviceId,
  name: "Hub (this server)",
  kind: "server",
  status: "offline",
  publicKey,
  certSerial: "0".repeat(32),
  createdAt: Date.now(),
});
const bot = assembled.storage.bots.create(BOOTSTRAP_USER_ID, {
  id: newId("bot"),
  name: "Coder",
  avatar: "preset:coder",
  instructions: "",
  allowedDevices: "all",
  sandbox: { mode: "scoped", paths: [] },
  createdAt: Date.now(),
  updatedAt: Date.now(),
});
const dist = join(import.meta.dir, "../dist");
const css = (
  await Array.fromAsync(new Bun.Glob("assets/*.css").scan({ cwd: dist }))
)[0];
if (!css) throw new Error("build the UI first");
const built = await Bun.build({
  entrypoints: [join(import.meta.dir, "folder-picker-page.tsx")],
  target: "browser",
  define: { "process.env.NODE_ENV": '"development"' },
});
const script = built.outputs[0];
if (!built.success || !script)
  throw new Error("could not bundle the folder picker proof");
const hub = await startHub(config, {
  logger,
  handler: assembled.handler,
  authenticator: assembled.authenticator,
  pairing: assembled.pairing,
  routes: (app) => {
    app.get("/", (c) =>
      c.html(
        `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/proof.css"></head><body class="bg-bg text-fg"><div id="root"></div><script type="module" src="/proof.js"></script></body></html>`,
      ),
    );
    app.get(
      "/proof.js",
      async () =>
        new Response(
          `globalThis.DF22=${JSON.stringify({ bot, device: { ...fixtures.vm, id: deviceId, name: "Hub (this server)", info: { ...fixtures.vmInfo, homeDir: home } }, token: TEST_TOKEN }).replaceAll("<", "\\u003c")};\n${await script.text()}`,
          {
            headers: { "content-type": "text/javascript" },
          },
        ),
    );
    app.get(
      "/proof.css",
      () =>
        new Response(Bun.file(join(dist, css)), {
          headers: { "content-type": "text/css" },
        }),
    );
  },
});
const node = new Node({
  hubUrl: hub.url,
  device: {
    hub: hub.url,
    hubPublicKey: assembled.hubKey.publicKey,
    hubKeyId: assembled.hubKey.keyId,
    publicKey,
    privateKey: keys.privateKey,
    deviceId,
    userId: BOOTSTRAP_USER_ID,
    deviceName: "Hub (this server)",
    certificate: {} as never,
  },
  deviceInfo: () => ({ ...fixtures.vmInfo, homeDir: home }),
  folderPaths: {
    home,
    platform: process.platform,
    pid: process.pid,
    protectedPaths: [join(dir, "hub")],
  },
  logger,
});
const browser = await chromium.launch();
const proof = join(import.meta.dir, "../.proof/DF-31");
const errors: string[] = [];
await mkdir(proof, { recursive: true });
try {
  node.start();
  await node.whenReady(3000);
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 412, height: 915 },
  ]) {
    for (const colorScheme of ["light", "dark"]) {
      assembled.storage.folderRoots.set([home]);
      const page = await browser.newPage({ viewport, colorScheme });
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(hub.url);
      for (const root of [extra, locked]) {
        await page.getByLabel("Absolute root path").fill(root);
        await page
          .getByRole("button", { name: "Add root", exact: true })
          .click();
        await page
          .getByRole("button", { name: `Remove root ${root}`, exact: true })
          .waitFor();
      }
      if (
        !(await page.evaluate<boolean>(
          `document.body.textContent.includes("Hub can't read this folder (permission). Hub Unix user: fixture-hub-user")`,
        ))
      )
        throw new Error("Settings lost its permission warning");
      await page.screenshot({
        path: join(proof, `${viewport.width}-${colorScheme}-settings.png`),
      });
      await page
        .getByRole("button", { name: "Browse for root", exact: true })
        .click();
      await page.getByRole("button", { name: "Projects", exact: true }).click();
      await page
        .getByRole("button", { name: "Select folder", exact: true })
        .click();
      await page.getByRole("button", { name: "Add root", exact: true }).click();
      await page
        .getByRole("button", {
          name: `Remove root ${join(home, "Projects")}`,
          exact: true,
        })
        .waitFor();
      await page.getByRole("button", { name: "Browse folders" }).click();
      await page
        .getByRole("button", { name: "Projects", exact: true })
        .waitFor();
      await page.screenshot({
        path: join(proof, `${viewport.width}-${colorScheme}-home.png`),
      });
      await page.getByRole("button", { name: "Projects", exact: true }).click();
      await page.getByRole("button", { name: "Demo", exact: true }).waitFor();
      await page
        .getByRole("button", { name: "New folder", exact: true })
        .click();
      await page
        .getByLabel("New folder name")
        .fill(`Created-${viewport.width}-${colorScheme}`);
      await page
        .getByRole("button", { name: "Create folder", exact: true })
        .click();
      await page
        .getByRole("button", {
          name: `Created-${viewport.width}-${colorScheme}`,
          exact: true,
        })
        .waitFor();
      const geometry = await page.evaluate<{
        width: number;
        height: number;
        overflow: boolean;
        leaked: boolean;
        minButton: number;
      }>(
        `(() => { const d = document.querySelector('dialog'); const r = d.getBoundingClientRect(); return { width: r.width, height: r.height, overflow: d.scrollWidth > d.clientWidth, leaked: d.textContent.includes('private-file.txt'), minButton: Math.min(...[...d.querySelectorAll('button')].map(b => b.getBoundingClientRect().height)) }; })()`,
      );
      if (
        geometry.overflow ||
        geometry.leaked ||
        geometry.minButton < 44 ||
        (viewport.width === 412 &&
          (geometry.width !== 412 || geometry.height !== 915))
      )
        throw new Error(`picker geometry failed: ${JSON.stringify(geometry)}`);
      await page.screenshot({
        path: join(proof, `${viewport.width}-${colorScheme}-new-folder.png`),
      });
      await page
        .getByRole("button", { name: "Select folder", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Add folder", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Save folders", exact: true })
        .click();
      await page.getByRole("status", { name: "" }).waitFor();
      const saved = assembled.storage.bots.get(
        BOOTSTRAP_USER_ID,
        bot.id,
      )?.sandbox;
      if (
        saved?.mode !== "scoped" ||
        !saved.paths.some(
          (p) =>
            p.path ===
              join(
                home,
                "Projects",
                `Created-${viewport.width}-${colorScheme}`,
              ) && p.device === deviceId,
        )
      )
        throw new Error("the selected folder was not saved to the bot");
      await page.screenshot({
        path: join(proof, `${viewport.width}-${colorScheme}-saved.png`),
      });
      await page.getByRole("button", { name: "Browse folders" }).click();
      await page.getByLabel("Browse root").selectOption(extra);
      await page
        .getByRole("button", { name: "Shared project", exact: true })
        .waitFor();
      if (
        !(await page.evaluate<boolean>(
          `[...document.querySelectorAll('dialog button')].find(b => b.textContent.trim() === 'Up').disabled`,
        ))
      )
        throw new Error("Up escapes the selected root");
      await page.screenshot({
        path: join(proof, `${viewport.width}-${colorScheme}-root-switcher.png`),
      });
      await page.getByLabel("Browse root").selectOption(locked);
      await page.getByRole("alert", { name: "" }).waitFor();
      const permission = await page.evaluate<{
        text: string;
        disabled: boolean;
        overflow: boolean;
      }>(
        `(() => { const d = document.querySelector('dialog'); return { text: d.textContent, disabled: [...d.querySelectorAll('button')].find(b => b.textContent.trim() === 'Select folder').disabled, overflow: d.scrollWidth > d.clientWidth }; })()`,
      );
      if (
        !permission.text.includes("Hub can't read this folder (permission)") ||
        !permission.text.includes("fixture-hub-user") ||
        !permission.text.includes("OS permission change") ||
        !permission.disabled ||
        permission.overflow
      )
        throw new Error("permission message or root confinement failed");
      await page.screenshot({
        path: join(proof, `${viewport.width}-${colorScheme}-permission.png`),
      });
      await page.getByLabel("Browse root").selectOption(home);
      await page
        .getByRole("button", { name: "Projects", exact: true })
        .waitFor();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.close();
      console.log(
        `PASS ${viewport.width} ${colorScheme}: roots, permissions, browse, mkdir, select and persist`,
      );
    }
  }
  if (errors.length) throw new Error(`browser errors: ${errors.join(", ")}`);
} finally {
  await browser.close();
  await node.stop();
  await hub.stop();
  await assembled.close();
  await chmod(locked, 0o700);
  await rm(dir, { recursive: true, force: true });
}
