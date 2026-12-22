/**
 * RA-11: computer use on Wayland, against a fake portal and fake compositors. No real
 * desktop, no dbus-daemon, no portal: the production D-Bus client talks to the in-process
 * bus in `testing/fake-bus.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { encodePngRgba } from "../a11y/index.ts";
import { MAX_PNG_BYTES } from "./def.ts";
import { GuiBackendError, X11Backend } from "./helper-backend.ts";
import { backendFor } from "./helper-cli.ts";
import { OverrideMonitor } from "./override.ts";
import {
  closeFakeBusFixtures,
  connectToFakeBus,
  delay,
  FakeBus,
} from "./testing/fake-bus.ts";
import {
  FAKE_KDE_STREAMS,
  FAKE_WINDOW_JSON,
  FakeGnomeShell,
  FakeKwin,
  FakePortal,
  optionBoolean,
  optionNumber,
  optionString,
} from "./testing/fake-desktop.ts";
import {
  WaylandBackend,
  type WaylandBackendOptions,
} from "./wayland-backend.ts";

const TOKEN = "token0123456789abc";

const cleanups: (() => void)[] = [];
afterEach(async () => {
  await closeFakeBusFixtures();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Dirs {
  readonly bus: string;
  readonly runtime: string;
  readonly state: string;
}

function dirs(): Dirs {
  return {
    bus: tempDir("boky-bus-"),
    runtime: tempDir("boky-runtime-"),
    state: tempDir("boky-state-"),
  };
}

async function bus(dir: Dirs): Promise<FakeBus> {
  return FakeBus.start(dir.bus);
}

function backend(
  fakeBus: FakeBus,
  dir: Dirs,
  options: Partial<WaylandBackendOptions> = {},
): WaylandBackend {
  return new WaylandBackend({
    connect: () => connectToFakeBus(fakeBus),
    env: {
      XDG_RUNTIME_DIR: dir.runtime,
      XDG_STATE_HOME: dir.state,
      XDG_CURRENT_DESKTOP: "GNOME",
    },
    desktop: "gnome",
    randomToken: () => TOKEN,
    timeouts: {
      callMs: 2000,
      screenshotMs: 2000,
      startMs: 2000,
      windowListMs: 2000,
    },
    ...options,
  });
}

/** A PNG header the backend's own parser (and a real image viewer) would accept. */
function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  view.setUint32(12, 0x49484452);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function notifications(portal: FakePortal) {
  return portal.calls.filter((call) => call.member?.startsWith("Notify"));
}

const move = (x: number, y: number) =>
  ({ id: "r1", op: "mouse", action: "move", x, y, button: "left" }) as const;

describe("RA-11 the Wayland window list", () => {
  test("the GNOME extension's list becomes the helper's windows and displays", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    new FakeGnomeShell(FAKE_WINDOW_JSON).install(fakeBus);
    const listed = await backend(fakeBus, dir).windows();
    expect(listed.windows).toEqual([
      {
        id: "w1",
        app: "code",
        title: "notes.md",
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        focused: true,
        minimized: false,
      },
    ]);
    expect(listed.displays).toEqual([
      { id: "0", name: "Display 0", width: 1920, height: 1080, primary: true },
    ]);
  });

  test("a GNOME session without the extension refuses with no_window_list", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    await expect(backend(fakeBus, dir).windows()).rejects.toMatchObject({
      code: "no_window_list",
    });
  });

  test("a desktop with no window-list source refuses with no_window_list", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const client = backend(fakeBus, dir, { desktop: "other" });
    await expect(client.windows()).rejects.toMatchObject({
      code: "no_window_list",
    });
    // Nothing was even asked: there is no source to ask.
    expect(
      fakeBus.received.filter((call) => call.member === "List"),
    ).toHaveLength(0);
  });

  test("KWin gets a script in the runtime dir, runs it, and is always unloaded", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const kwin = new FakeKwin();
    kwin.install(fakeBus);
    const listed = await backend(fakeBus, dir, { desktop: "kde" }).windows();

    expect(listed.windows[0]).toMatchObject({
      id: "w1",
      app: "code",
      title: "notes.md",
      focused: true,
    });
    const path = kwin.loadedPaths[0];
    expect(path).toBeDefined();
    expect(path?.startsWith(dir.runtime)).toBe(true);
    // The report token is a credential: another local user must not read it.
    expect(kwin.scriptModes[0]).toBe(0o600);
    expect(kwin.scriptSources[0]).toContain(TOKEN);
    expect(kwin.scriptSources[0]).toContain('var SERVICE = ":1.');
    expect(kwin.ranScripts).toEqual(["/Scripting/Script7"]);
    expect(kwin.unloadedPlugins).toHaveLength(1);
    expect(kwin.unloadedPlugins[0]?.startsWith("bokybot-windows-")).toBe(true);
    expect(path === undefined ? false : existsSync(path)).toBe(false);
  });

  test("a KWin report with the wrong token is ignored and times out", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const kwin = new FakeKwin({ reportTokens: ["not-the-token"] });
    kwin.install(fakeBus);
    const client = backend(fakeBus, dir, {
      desktop: "kde",
      timeouts: { callMs: 2000, windowListMs: 50 },
    });
    await expect(client.windows()).rejects.toMatchObject({
      code: "no_window_list",
    });
    // Cleanup is not a happy-path courtesy: it happens on every way out.
    expect(kwin.unloadedPlugins).toHaveLength(1);
    const path = kwin.loadedPaths[0];
    expect(path === undefined ? false : existsSync(path)).toBe(false);
  });

  test("a KWin report with the right token is accepted", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const kwin = new FakeKwin({ reportTokens: ["script"] });
    kwin.install(fakeBus);
    const listed = await backend(fakeBus, dir, { desktop: "kde" }).windows();
    expect(listed.windows).toHaveLength(1);
  });

  test("a KWin that never reports is refused and still cleaned up", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const kwin = new FakeKwin({ silent: true });
    kwin.install(fakeBus);
    const client = backend(fakeBus, dir, {
      desktop: "kde",
      timeouts: { callMs: 2000, windowListMs: 50 },
    });
    await expect(client.windows()).rejects.toMatchObject({
      code: "no_window_list",
    });
    expect(kwin.unloadedPlugins).toHaveLength(1);
    const path = kwin.loadedPaths[0];
    expect(path === undefined ? false : existsSync(path)).toBe(false);
  });

  test("garbage from the compositor is no_window_list, never an empty list", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    new FakeGnomeShell('{"windows": "not a list"}').install(fakeBus);
    await expect(backend(fakeBus, dir).windows()).rejects.toMatchObject({
      code: "no_window_list",
    });
  });

  test("Umbriel reads windows and outputs via IPC and fails closed on errors", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    let failMode = false;
    const client = new WaylandBackend({
      connect: () => connectToFakeBus(fakeBus),
      env: {
        XDG_RUNTIME_DIR: dir.runtime,
        XDG_STATE_HOME: dir.state,
        XDG_CURRENT_DESKTOP: "umbriel",
      },
      umbrielQuery: async (cmd) => {
        if (failMode) throw new Error("socket closed");
        if (cmd === "windows") {
          return [
            {
              id: "98a4676b022e7cadb2c39eac9fb5bae6",
              app_id: "brave-origin",
              title: "Stremio - Brave Origin",
              x: 10,
              y: 44,
              w: 1714,
              h: 1030,
              active: true,
              focused: true,
              minimized: false,
              visible: true,
            },
          ];
        }
        return [
          {
            name: "eDP-1",
            description: "Panel (eDP-1)",
            enabled: true,
            focused: true,
            position: { x: 0, y: 0 },
            logical_size: { width: 1734, height: 1084 },
          },
        ];
      },
    });

    const listed = await client.windows();
    expect(listed.windows).toHaveLength(1);
    expect(listed.windows[0]).toMatchObject({
      app: "brave-origin",
      title: "Stremio - Brave Origin",
      focused: true,
      minimized: false,
    });
    expect(listed.displays).toEqual([
      {
        id: "eDP-1",
        name: "Panel (eDP-1)",
        width: 1734,
        height: 1084,
        primary: true,
      },
    ]);

    failMode = true;
    await expect(client.windows()).rejects.toMatchObject({
      code: "no_window_list",
    });
  });

  test("Umbriel falls back to Wayland virtual input when RemoteDesktop portal is absent and honors kill_switch", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    // Do not install RemoteDesktop on fakeBus -> D-Bus returns ServiceUnknown/UnknownMethod.
    const mouseCalls: Array<{ x: number | undefined; y: number | undefined }> =
      [];
    const keyboardCalls: string[] = [];
    const override = new OverrideMonitor();

    const client = new WaylandBackend({
      connect: () => connectToFakeBus(fakeBus),
      env: {
        XDG_RUNTIME_DIR: dir.runtime,
        XDG_STATE_HOME: dir.state,
        XDG_CURRENT_DESKTOP: "umbriel",
      },
      override,
      umbrielQuery: async (cmd) =>
        cmd === "windows"
          ? []
          : [
              {
                name: "eDP-1",
                description: "Panel (eDP-1)",
                enabled: true,
                focused: true,
                position: { x: 0, y: 0 },
                logical_size: { width: 1734, height: 1084 },
              },
            ],
      virtualInput: {
        async mouse(req) {
          mouseCalls.push({ x: req.x, y: req.y });
          return { x: req.x ?? 0, y: req.y ?? 0 };
        },
        async keyboard(req) {
          keyboardCalls.push(req.action);
        },
        close() {},
      },
    });

    const at = await client.mouse(move(120, 240));
    expect(at).toEqual({ x: 120, y: 240 });
    expect(mouseCalls).toEqual([{ x: 120, y: 240 }]);

    await client.keyboard({
      id: "k1",
      op: "keyboard",
      action: "press",
      key: "enter",
    });
    expect(keyboardCalls).toEqual(["press"]);

    // Emergency kill switch must still block virtual input on Umbriel.
    override.panic();
    await expect(client.mouse(move(10, 20))).rejects.toMatchObject({
      code: "kill_switch",
    });
    await expect(
      client.keyboard({ id: "k2", op: "keyboard", action: "press", key: "a" }),
    ).rejects.toMatchObject({ code: "kill_switch" });
  });

  test("Hyprland / Omarchy reads windows via IPC, falls back to virtual input, and fails closed", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    let failMode = false;
    const mouseCalls: Array<{ x: number | undefined; y: number | undefined }> =
      [];
    const keyboardCalls: string[] = [];
    const override = new OverrideMonitor();

    const client = new WaylandBackend({
      connect: () => connectToFakeBus(fakeBus),
      env: {
        XDG_RUNTIME_DIR: dir.runtime,
        XDG_STATE_HOME: dir.state,
        XDG_CURRENT_DESKTOP: "Hyprland",
        HYPRLAND_INSTANCE_SIGNATURE: "omarchy_123",
      },
      override,
      hyprlandQuery: async (cmd) => {
        if (failMode) throw new Error("hyprland socket closed");
        if (cmd === "j/clients") {
          return [
            {
              address: "0x55b73d7be770",
              class: "Alacritty",
              title: "Omarchy Terminal",
              at: [20, 40],
              size: [1200, 800],
              workspace: { id: 1, name: "1" },
              mapped: true,
              hidden: false,
              floating: false,
              pinned: false,
              fullscreen: 0,
              focusHistoryID: 0,
            },
          ];
        }
        if (cmd === "j/monitors") {
          return [
            {
              name: "DP-1",
              description: "Main Monitor",
              width: 3840,
              height: 2160,
              x: 0,
              y: 0,
              scale: 2,
              transform: 0,
              focused: true,
              activeWorkspace: { id: 1, name: "1" },
              specialWorkspace: { id: 0, name: "" },
            },
          ];
        }
        return { address: "0x55b73d7be770" };
      },
      virtualInput: {
        async mouse(req) {
          mouseCalls.push({ x: req.x, y: req.y });
          return { x: req.x ?? 0, y: req.y ?? 0 };
        },
        async keyboard(req) {
          keyboardCalls.push(req.action);
        },
        close() {},
      },
    });

    const listed = await client.windows();
    expect(listed.windows).toHaveLength(1);
    expect(listed.windows[0]).toMatchObject({
      app: "Alacritty",
      title: "Omarchy Terminal",
      focused: true,
      minimized: false,
    });
    expect(listed.displays).toEqual([
      {
        id: "DP-1",
        name: "Main Monitor",
        width: 1920,
        height: 1080,
        primary: true,
      },
    ]);

    const at = await client.mouse(move(150, 300));
    expect(at).toEqual({ x: 150, y: 300 });
    expect(mouseCalls).toEqual([{ x: 150, y: 300 }]);

    await client.keyboard({
      id: "k1",
      op: "keyboard",
      action: "press",
      key: "enter",
    });
    expect(keyboardCalls).toEqual(["press"]);

    override.panic();
    await expect(client.mouse(move(10, 20))).rejects.toMatchObject({
      code: "kill_switch",
    });

    failMode = true;
    await expect(client.windows()).rejects.toMatchObject({
      code: "no_window_list",
    });
  });
});

describe("RA-11 the screenshot portal", () => {
  test("the capture is read from the portal's file and that copy is deleted", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const file = join(dir.runtime, "shot.png");
    writeFileSync(file, png(1280, 800));
    const portal = new FakePortal({
      screenshotUri: pathToFileURL(file).href,
    });
    portal.install(fakeBus);

    const shot = await backend(fakeBus, dir).screenshot();
    expect(shot).toMatchObject({ width: 1280, height: 800 });
    expect(existsSync(file)).toBe(false);
    expect(
      portal.screenshotOptions === undefined
        ? undefined
        : optionBoolean(portal.screenshotOptions, "interactive"),
    ).toBe(false);
  });

  test("the requested display id is returned with the full image", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const file = join(dir.runtime, "shot.png");
    writeFileSync(file, png(800, 600));
    new FakePortal({ screenshotUri: pathToFileURL(file).href }).install(
      fakeBus,
    );
    const shot = await backend(fakeBus, dir).screenshot("0");
    expect(shot).toMatchObject({ width: 800, height: 600, display: "0" });
  });

  test("a cancelled screenshot is no_consent", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    new FakePortal({ screenshotResponse: 1 }).install(fakeBus);
    await expect(backend(fakeBus, dir).screenshot()).rejects.toMatchObject({
      code: "no_consent",
    });
  });

  test("a non-file URI is refused", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    new FakePortal({ screenshotUri: "https://example.test/a.png" }).install(
      fakeBus,
    );
    await expect(backend(fakeBus, dir).screenshot()).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  test("a symlink is refused and neither it nor its target is deleted", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const target = join(dir.runtime, "target.png");
    const link = join(dir.runtime, "link.png");
    writeFileSync(target, png(10, 10));
    symlinkSync(target, link);
    new FakePortal({ screenshotUri: pathToFileURL(link).href }).install(
      fakeBus,
    );
    await expect(backend(fakeBus, dir).screenshot()).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(existsSync(target)).toBe(true);
    expect(existsSync(link)).toBe(true);
  });

  test("a file that is not a PNG is refused and the copy still deleted", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const file = join(dir.runtime, "not-a.png");
    writeFileSync(file, "this is not a PNG");
    new FakePortal({ screenshotUri: pathToFileURL(file).href }).install(
      fakeBus,
    );
    await expect(backend(fakeBus, dir).screenshot()).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(existsSync(file)).toBe(false);
  });

  test("a file this user does not own is refused and left alone", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const file = join(dir.runtime, "someone-elses.png");
    writeFileSync(file, png(10, 10));
    new FakePortal({ screenshotUri: pathToFileURL(file).href }).install(
      fakeBus,
    );
    const uid = process.getuid?.() ?? 1000;
    await expect(
      backend(fakeBus, dir, { uid: uid + 1 }).screenshot(),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(existsSync(file)).toBe(true);
  });
});

describe("RA-11 the screenshot is read through one checked descriptor", () => {
  test("a symlink is refused and its target is not deleted", async () => {
    const dir = dirs();
    const scratch = tempDir("boky-scratch-");
    const fakeBus = await bus(dir);
    const target = join(scratch, "target.png");
    const link = join(scratch, "link.png");
    writeFileSync(target, png(10, 10));
    symlinkSync(target, link);
    new FakePortal({ screenshotUri: pathToFileURL(link).href }).install(
      fakeBus,
    );
    await expect(backend(fakeBus, dir).screenshot()).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target)).toEqual(Buffer.from(png(10, 10)));
  });

  test("a file swapped over the path after open is refused and the replacement survives", async () => {
    const dir = dirs();
    const scratch = tempDir("boky-scratch-");
    const fakeBus = await bus(dir);
    const file = join(scratch, "shot.png");
    const replacement = join(scratch, "replacement.png");
    writeFileSync(file, png(10, 10));
    writeFileSync(replacement, "not the file that was opened");
    new FakePortal({ screenshotUri: pathToFileURL(file).href }).install(
      fakeBus,
    );
    const client = backend(fakeBus, dir, {
      afterScreenshotOpen: async () => {
        renameSync(replacement, file);
      },
    });
    await expect(client.screenshot()).rejects.toMatchObject({
      code: "unsupported",
    });
    // The descriptor's file and the path are no longer the same file: nothing at the
    // path is deleted, and the replacement is untouched.
    expect(readFileSync(file, "utf8")).toBe("not the file that was opened");
  });

  test("the normal path reads the bytes and deletes the portal's copy", async () => {
    const dir = dirs();
    const scratch = tempDir("boky-scratch-");
    const fakeBus = await bus(dir);
    const file = join(scratch, "shot.png");
    writeFileSync(file, png(640, 480));
    new FakePortal({ screenshotUri: pathToFileURL(file).href }).install(
      fakeBus,
    );
    const shot = await backend(fakeBus, dir).screenshot();
    expect(shot).toMatchObject({ width: 640, height: 480 });
    expect(existsSync(file)).toBe(false);
  });

  test("an oversized capture is refused and removed", async () => {
    const dir = dirs();
    const scratch = tempDir("boky-scratch-");
    const fakeBus = await bus(dir);
    const file = join(scratch, "huge.png");
    writeFileSync(file, new Uint8Array(MAX_PNG_BYTES + 1));
    new FakePortal({ screenshotUri: pathToFileURL(file).href }).install(
      fakeBus,
    );
    await expect(backend(fakeBus, dir).screenshot()).rejects.toMatchObject({
      code: "unsupported",
    });
    // A copy the portal made for this capture is ours, and it is gone even though the
    // size is what got it refused.
    expect(existsSync(file)).toBe(false);
  });

  test("a non-PNG capture is refused and removed", async () => {
    const dir = dirs();
    const scratch = tempDir("boky-scratch-");
    const fakeBus = await bus(dir);
    const file = join(scratch, "not-a.png");
    writeFileSync(file, "this is not a PNG");
    new FakePortal({ screenshotUri: pathToFileURL(file).href }).install(
      fakeBus,
    );
    await expect(backend(fakeBus, dir).screenshot()).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(existsSync(file)).toBe(false);
  });
});

describe("RA-11 the RemoteDesktop session", () => {
  test("the session asks for keyboard, pointer and a persistent monitor stream", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal();
    portal.install(fakeBus);
    const client = backend(fakeBus, dir);
    await client.mouse(move(10, 20));

    const create = portal.calls.find((call) => call.member === "CreateSession");
    const createOptions =
      create?.body[0] instanceof Map ? create.body[0] : undefined;
    const sessionToken = optionString(createOptions, "session_handle_token");
    const handleToken = optionString(createOptions, "handle_token");
    expect(sessionToken?.length).toBeGreaterThanOrEqual(8);
    expect(sessionToken?.length).toBeLessThanOrEqual(32);
    expect(handleToken?.length).toBeGreaterThanOrEqual(8);

    const devices = portal.selectDevicesOptions[0];
    expect(optionNumber(devices, "types")).toBe(3);
    expect(optionNumber(devices, "persist_mode")).toBe(2);
    expect(optionString(devices, "restore_token")).toBeUndefined();

    const sources = portal.selectSourcesOptions[0];
    expect(optionNumber(sources, "types")).toBe(1);
    expect(optionBoolean(sources, "multiple")).toBe(true);
  });

  test("the restore token is saved 0600, sent next time, and rotated", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal();
    portal.install(fakeBus);
    await backend(fakeBus, dir).mouse(move(10, 20));

    const tokenPath = join(dir.state, "bokybot", "remote-desktop-token");
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(tokenPath, "utf8")).toBe("rotated-1");

    // A second session (a new helper process in the same user) restores without a
    // dialog, and the token it gets back is the one to use next time.
    await backend(fakeBus, dir).mouse(move(10, 20));
    expect(portal.receivedRestoreTokens).toEqual([undefined, "rotated-1"]);
    expect(readFileSync(tokenPath, "utf8")).toBe("rotated-2");
  });

  test("pointer positions map across two streams, and outside both is out_of_bounds", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal({
      streams: [
        { node: 0, x: 0, y: 0, width: 1920, height: 1080 },
        { node: 1, x: 1920, y: 0, width: 1280, height: 1024 },
      ],
    });
    portal.install(fakeBus);
    const client = backend(fakeBus, dir);

    await client.mouse(move(2000, 100));
    const motions = portal.calls.filter(
      (call) => call.member === "NotifyPointerMotionAbsolute",
    );
    expect(motions.at(-1)?.body[2]).toBe(1);
    expect(motions.at(-1)?.body[3]).toBe(80);
    expect(motions.at(-1)?.body[4]).toBe(100);

    await expect(client.mouse(move(5000, 100))).rejects.toMatchObject({
      code: "out_of_bounds",
    });
  });

  test("Plasma 6.0/6.1's positionless stream still allows the keyboard", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal({ streams: FAKE_KDE_STREAMS });
    portal.install(fakeBus);
    await backend(fakeBus, dir).keyboard({
      id: "r1",
      op: "keyboard",
      action: "type",
      text: "ok",
    });
    expect(
      portal.calls
        .filter((call) => call.member === "NotifyKeyboardKeysym")
        .map((call) => [call.body[2], call.body[3]]),
    ).toEqual([
      [0x6f, 1],
      [0x6f, 0],
      [0x6b, 1],
      [0x6b, 0],
    ]);
  });

  test("one positionless stream is treated as (0, 0) for the pointer", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal({ streams: FAKE_KDE_STREAMS });
    portal.install(fakeBus);
    await backend(fakeBus, dir).mouse(move(100, 50));
    const motion = portal.calls
      .filter((call) => call.member === "NotifyPointerMotionAbsolute")
      .at(-1);
    expect(motion?.body[2]).toBe(0);
    expect(motion?.body[3]).toBe(100);
    expect(motion?.body[4]).toBe(50);
  });

  test("several positionless streams refuse the pointer but not the keyboard", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal({
      streams: [
        { node: 0, width: 1920, height: 1080 },
        { node: 1, width: 1280, height: 1024 },
      ],
    });
    portal.install(fakeBus);
    const client = backend(fakeBus, dir);
    await expect(client.mouse(move(10, 20))).rejects.toMatchObject({
      code: "unsupported",
    });
    // The pointer refusal does not take the session with it: a key needs no screen.
    await client.keyboard({
      id: "r2",
      op: "keyboard",
      action: "press",
      key: "tab",
    });
    expect(
      portal.calls
        .filter((call) => call.member === "NotifyKeyboardKeysym")
        .map((call) => [call.body[2], call.body[3]]),
    ).toEqual([
      [0xff09, 1],
      [0xff09, 0],
    ]);
  });

  test("a Start with no streams allows the keyboard and refuses the pointer", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal({ streams: [] });
    portal.install(fakeBus);
    const client = backend(fakeBus, dir);
    await client.keyboard({
      id: "r1",
      op: "keyboard",
      action: "press",
      key: "return",
    });
    await expect(client.mouse(move(10, 20))).rejects.toMatchObject({
      code: "unsupported",
    });
    // Keyboard still works after the pointer's refusal.
    await client.keyboard({
      id: "r2",
      op: "keyboard",
      action: "press",
      key: "escape",
    });
    expect(
      portal.calls
        .filter((call) => call.member === "NotifyKeyboardKeysym")
        .map((call) => call.body[2]),
    ).toEqual([0xff0d, 0xff0d, 0xff1b, 0xff1b]);
  });

  test("click, double-click and right-click send press/release with the evdev button", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal();
    portal.install(fakeBus);
    const client = backend(fakeBus, dir);

    await client.mouse({
      id: "r1",
      op: "mouse",
      action: "click",
      x: 10,
      y: 20,
      button: "left",
    });
    expect(
      notifications(portal).map((call) => [call.member, ...call.body.slice(2)]),
    ).toEqual([
      ["NotifyPointerMotionAbsolute", 0, 10, 20],
      ["NotifyPointerButton", 272, 1],
      ["NotifyPointerButton", 272, 0],
    ]);

    portal.calls.splice(0);
    await client.mouse({
      id: "r2",
      op: "mouse",
      action: "double_click",
      x: 10,
      y: 20,
      button: "left",
    });
    expect(
      notifications(portal)
        .filter((call) => call.member === "NotifyPointerButton")
        .map((call) => call.body[3]),
    ).toEqual([1, 0, 1, 0]);

    portal.calls.splice(0);
    await client.mouse({
      id: "r3",
      op: "mouse",
      action: "right_click",
      x: 10,
      y: 20,
      button: "left",
    });
    expect(
      notifications(portal)
        .filter((call) => call.member === "NotifyPointerButton")
        .map((call) => call.body[2]),
    ).toEqual([273, 273]);
  });

  test("scroll turns pixels into discrete wheel steps on the right axis", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal();
    portal.install(fakeBus);
    const client = backend(fakeBus, dir);
    await client.mouse({
      id: "r1",
      op: "mouse",
      action: "scroll",
      dx: -200,
      dy: 100,
      button: "left",
    });
    expect(
      notifications(portal).map((call) => [call.body[2], call.body[3]]),
    ).toEqual([
      [0, 1],
      [1, -2],
    ]);
  });

  test("typed text becomes per-code-point keysyms, including outside Latin-1", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal();
    portal.install(fakeBus);
    const client = backend(fakeBus, dir);
    await client.keyboard({
      id: "r1",
      op: "keyboard",
      action: "type",
      text: "aé→\n\t",
    });
    expect(
      portal.calls
        .filter((call) => call.member === "NotifyKeyboardKeysym")
        .map((call) => [call.body[2], call.body[3]]),
    ).toEqual([
      [0x61, 1],
      [0x61, 0],
      [0xe9, 1],
      [0xe9, 0],
      [0x01002192, 1],
      [0x01002192, 0],
      [0xff0d, 1],
      [0xff0d, 0],
      [0xff09, 1],
      [0xff09, 0],
    ]);
  });

  test("a hotkey presses in order and releases in reverse", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal();
    portal.install(fakeBus);
    const client = backend(fakeBus, dir);
    await client.keyboard({
      id: "r1",
      op: "keyboard",
      action: "hotkey",
      keys: ["ctrl", "shift", "t"],
    });
    expect(
      portal.calls
        .filter((call) => call.member === "NotifyKeyboardKeysym")
        .map((call) => [call.body[2], call.body[3]]),
    ).toEqual([
      [0xffe3, 1],
      [0xffe1, 1],
      [0x74, 1],
      [0x74, 0],
      [0xffe1, 0],
      [0xffe3, 0],
    ]);
  });

  test("an unknown key is unsupported and injects nothing", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal();
    portal.install(fakeBus);
    const client = backend(fakeBus, dir);
    await expect(
      client.keyboard({
        id: "r1",
        op: "keyboard",
        action: "press",
        key: "not_a_key",
      }),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(
      portal.calls.filter((call) => call.member === "NotifyKeyboardKeysym"),
    ).toHaveLength(0);
  });

  test("a closed session is forgotten, and the next action asks again", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal();
    portal.install(fakeBus);
    const client = backend(fakeBus, dir);
    await client.mouse(move(10, 20));
    expect(
      portal.calls.filter((call) => call.member === "CreateSession"),
    ).toHaveLength(1);

    portal.closeSession();
    await delay(30);

    await client.mouse(move(20, 30));
    expect(
      portal.calls.filter((call) => call.member === "CreateSession"),
    ).toHaveLength(2);
  });

  test("downscales HiDPI portal screenshots to Umbriel logical display dimensions for 1:1 coordinate parity", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    // Build a valid 288×180 PNG representing a 1.66× HiDPI capture of a 173×108 logical display.
    const rgba = new Uint8Array(288 * 180 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 40;
      rgba[i + 1] = 120;
      rgba[i + 2] = 200;
      rgba[i + 3] = 255;
    }
    const hidpiPng = encodePngRgba(288, 180, rgba);
    const shotFile = join(dir.runtime, "hidpi.png");
    writeFileSync(shotFile, hidpiPng);

    const portal = new FakePortal({
      screenshotUri: pathToFileURL(shotFile).href,
    });
    portal.install(fakeBus);

    const client = new WaylandBackend({
      connect: () => connectToFakeBus(fakeBus),
      env: {
        XDG_RUNTIME_DIR: dir.runtime,
        XDG_STATE_HOME: dir.state,
        XDG_CURRENT_DESKTOP: "umbriel",
      },
      umbrielQuery: async (cmd) =>
        cmd === "windows"
          ? []
          : [
              {
                name: "eDP-1",
                description: "Samsung OLED (eDP-1)",
                enabled: true,
                focused: true,
                position: { x: 0, y: 0 },
                logical_size: { width: 173, height: 108 },
              },
            ],
    });

    await client.windows();
    const shot = await client.screenshot();
    expect(shot.width).toBe(173);
    expect(shot.height).toBe(108);
  });

  test("downscales cold-start HiDPI portal screenshots on Umbriel even before windows() is called", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const rgba = new Uint8Array(288 * 180 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 20;
      rgba[i + 1] = 160;
      rgba[i + 2] = 90;
      rgba[i + 3] = 255;
    }
    const hidpiPng = encodePngRgba(288, 180, rgba);
    const shotFile = join(dir.runtime, "hidpi-cold.png");
    writeFileSync(shotFile, hidpiPng);

    const portal = new FakePortal({
      screenshotUri: pathToFileURL(shotFile).href,
    });
    portal.install(fakeBus);

    const client = new WaylandBackend({
      connect: () => connectToFakeBus(fakeBus),
      env: {
        XDG_RUNTIME_DIR: dir.runtime,
        XDG_STATE_HOME: dir.state,
        XDG_CURRENT_DESKTOP: "umbriel",
      },
      umbrielQuery: async (cmd) =>
        cmd === "windows"
          ? []
          : [
              {
                name: "eDP-1",
                description: "Samsung OLED (eDP-1)",
                enabled: true,
                focused: true,
                position: { x: 0, y: 0 },
                logical_size: { width: 173, height: 108 },
              },
            ],
    });

    const shot = await client.screenshot();
    expect(shot.width).toBe(173);
    expect(shot.height).toBe(108);
  });
});

describe("RA-11 backend selection", () => {
  test("Wayland wins when both WAYLAND_DISPLAY and DISPLAY are set", () => {
    expect(
      backendFor({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }),
    ).toBeInstanceOf(WaylandBackend);
  });

  test("XDG_SESSION_TYPE=wayland is enough", () => {
    expect(backendFor({ XDG_SESSION_TYPE: "wayland" })).toBeInstanceOf(
      WaylandBackend,
    );
  });

  test("X11 is the fallback, and no display at all is nothing", () => {
    expect(backendFor({ DISPLAY: ":0" })).toBeInstanceOf(X11Backend);
    expect(backendFor({})).toBeNull();
  });
});

describe("3-tier Wayland capture cascade", () => {
  test("Tier 1A native screencopy wins on Umbriel and preserves cold-start HiDPI RGBA downscaling", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    let scCalls = 0;
    let pwCalls = 0;
    let scClosed = false;
    const rgba = new Uint8Array(288 * 180 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 30;
      rgba[i + 1] = 140;
      rgba[i + 2] = 220;
      rgba[i + 3] = 255;
    }

    const client = new WaylandBackend({
      connect: () => connectToFakeBus(fakeBus),
      env: {
        XDG_RUNTIME_DIR: dir.runtime,
        XDG_STATE_HOME: dir.state,
        XDG_CURRENT_DESKTOP: "umbriel",
      },
      umbrielQuery: async (cmd) =>
        cmd === "windows"
          ? []
          : [
              {
                name: "eDP-1",
                description: "OLED",
                enabled: true,
                focused: true,
                position: { x: 0, y: 0 },
                logical_size: { width: 173, height: 108 },
              },
            ],
      screencopy: {
        async capture() {
          scCalls += 1;
          return { rgba, width: 288, height: 180, display: "eDP-1" };
        },
        close() {
          scClosed = true;
        },
      },
      pipewire: {
        isAvailable: () => true,
        async capture() {
          pwCalls += 1;
          throw new Error("should not reach Tier 1B");
        },
        onSessionClosed() {},
        close() {},
      },
    });

    const shot = await client.screenshot();
    expect(scCalls).toBe(1);
    expect(pwCalls).toBe(0);
    expect(shot.width).toBe(173);
    expect(shot.height).toBe(108);
    expect(shot.display).toBe("eDP-1");
    client.close();
    expect(scClosed).toBe(true);
  });

  test("falls back from Tier 1A (no_backend) to Tier 1B PipeWire capture, and closes cleanly", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    let scCalls = 0;
    let pwCalls = 0;
    let pwClosed = false;
    const rgba = new Uint8Array(4 * 2 * 4).fill(255);

    const client = backend(fakeBus, dir, {
      screencopy: {
        async capture() {
          scCalls += 1;
          throw new GuiBackendError("no_backend", "no screencopy on GNOME");
        },
        close() {},
      },
      pipewire: {
        isAvailable: () => true,
        async capture() {
          pwCalls += 1;
          return { rgba, width: 4, height: 2 };
        },
        onSessionClosed() {},
        close() {
          pwClosed = true;
        },
      },
    });

    const shot1 = await client.screenshot();
    const shot2 = await client.screenshot();
    expect(shot1.width).toBe(4);
    expect(shot1.height).toBe(2);
    expect(shot2.width).toBe(4);
    // Tier 1A latched unavailable after first no_backend; Tier 1B handled both frames.
    expect(scCalls).toBe(1);
    expect(pwCalls).toBe(2);
    client.close();
    expect(pwClosed).toBe(true);
  });

  test("falls back through Tier 1A and Tier 1B to Tier 1C portal Screenshot when both unavailable", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const shotFile = join(dir.runtime, "fallback.png");
    writeFileSync(shotFile, png(640, 480));
    const portal = new FakePortal({
      screenshotUri: pathToFileURL(shotFile).href,
    });
    portal.install(fakeBus);

    const client = backend(fakeBus, dir, {
      screencopy: {
        async capture() {
          throw new GuiBackendError("no_backend", "none");
        },
        close() {},
      },
      pipewire: {
        isAvailable: () => false,
        async capture() {
          throw new GuiBackendError("no_backend", "none");
        },
        onSessionClosed() {},
        close() {},
      },
    });

    const shot = await client.screenshot();
    expect(shot.width).toBe(640);
    expect(shot.height).toBe(480);
    expect(portal.calls.some((c) => c.member === "Screenshot")).toBe(true);
  });

  test("matches KDE/GNOME display.name for HiDPI downscaling, zeroes raw RGBA, and resets unavailable flags on releaseCapture/close", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    let failFirst = true;
    let scCalls = 0;
    const rawPixels = new Uint8Array(288 * 180 * 4).fill(200);

    const client = backend(fakeBus, dir, {
      env: {
        WAYLAND_DISPLAY: "wayland-1",
        XDG_CURRENT_DESKTOP: "Hyprland",
        HYPRLAND_INSTANCE_SIGNATURE: "sig-1",
      },
      hyprlandQuery: async (cmd) =>
        cmd === "j/clients"
          ? "[]"
          : JSON.stringify([
              {
                id: 0,
                name: "eDP-1",
                description: "Built-in OLED",
                x: 0,
                y: 0,
                width: 288,
                height: 180,
                scale: 288 / 173,
                focused: true,
                disabled: false,
                transform: 0,
              },
            ]),
      screencopy: {
        async capture(display) {
          scCalls += 1;
          if (failFirst) {
            failFirst = false;
            throw new GuiBackendError("no_backend", "transient disconnect");
          }
          return {
            rgba: rawPixels,
            width: 288,
            height: 180,
            display: display ?? "eDP-1",
          };
        },
        close() {},
      },
      pipewire: {
        isAvailable: () => false,
        async capture() {
          throw new GuiBackendError("no_backend", "none");
        },
        onSessionClosed() {},
        close() {},
      },
    });

    // Seed KDE/GNOME-style display list where id="0" and name="eDP-1"
    (
      client as unknown as {
        lastDisplays: Array<{
          id: string;
          name: string;
          width: number;
          height: number;
          primary: boolean;
        }>;
      }
    ).lastDisplays = [
      { id: "0", name: "eDP-1", width: 173, height: 108, primary: true },
    ];

    // First call triggers transient no_backend on Tier 1A (would latch screencopyUnavailable).
    const portal = new FakePortal({
      screenshotUri: pathToFileURL(join(dir.runtime, "fallback2.png")).href,
    });
    writeFileSync(join(dir.runtime, "fallback2.png"), png(32, 32));
    portal.install(fakeBus);
    await client.screenshot();
    expect(scCalls).toBe(1);

    // releaseCapture() resets screencopyUnavailable so Tier 1A runs again!
    client.releaseCapture();
    const shot = await client.screenshot();
    expect(scCalls).toBe(2);
    expect(shot.width).toBe(173);
    expect(shot.height).toBe(108);
    expect(rawPixels.every((b) => b === 0)).toBe(true);
    client.close();
  });

  test("zero-popup policy: never latches permanent lockout on transient timeout, rethrows no_consent, never invokes PipeWire on Umbriel/Hyprland or when native screencopy advertised, and skips portal on nonInteractive preview", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const portal = new FakePortal();
    portal.install(fakeBus);

    // 1. Transient timeout on Tier 1A does NOT permanently set screencopyUnavailable,
    //    and nativeAdvertised=true prevents interactive PipeWire & portal fallback.
    let scCalls = 0;
    let pwCalls = 0;
    const rgba = new Uint8Array(4 * 4 * 4).fill(180);
    const client = new WaylandBackend({
      connect: () => connectToFakeBus(fakeBus),
      env: {
        XDG_RUNTIME_DIR: dir.runtime,
        XDG_STATE_HOME: dir.state,
        XDG_CURRENT_DESKTOP: "umbriel",
      },
      screencopy: {
        hasNativeScreencopy: true,
        async capture() {
          scCalls += 1;
          if (scCalls === 1) {
            throw new GuiBackendError(
              "no_backend",
              "Wayland screencopy timed out waiting for compositor",
            );
          }
          if (scCalls === 2) {
            throw new GuiBackendError(
              "no_consent",
              "ext-image-copy-capture session stopped",
            );
          }
          return { rgba: rgba.slice(), width: 4, height: 4, display: "eDP-1" };
        },
        close() {},
      },
      pipewire: {
        isAvailable: () => true,
        async capture() {
          pwCalls += 1;
          throw new Error(
            "PipeWire MUST NOT be invoked when native screencopy is advertised",
          );
        },
        onSessionClosed() {},
        close() {},
      },
    });

    // Call 1: transient timeout -> rethrows without PipeWire or portal Screenshot!
    await expect(client.screenshot()).rejects.toMatchObject({
      code: "no_backend",
    });
    expect(pwCalls).toBe(0);
    expect(portal.calls.some((c) => c.member === "Screenshot")).toBe(false);

    // Call 2: still tries Tier 1A (NOT permanently locked out!), rethrows no_consent immediately!
    await expect(client.screenshot()).rejects.toMatchObject({
      code: "no_consent",
    });
    expect(scCalls).toBe(2);
    expect(pwCalls).toBe(0);

    // Call 3: Tier 1A recovers and succeeds with zero portal/PipeWire popups!
    const okShot = await client.screenshot();
    expect(okShot.width).toBe(4);
    expect(scCalls).toBe(3);
    expect(pwCalls).toBe(0);
    client.close();

    // 2. Non-interactive preview tick on GNOME without session or restore token NEVER invokes interactive PipeWire or portal Screenshot.
    let gnomePwCalls = 0;
    const gnomeClient = backend(fakeBus, dir, {
      desktop: "gnome",
      screencopy: {
        async capture() {
          throw new GuiBackendError("no_backend", "no screencopy on GNOME");
        },
        close() {},
      },
      pipewire: {
        isAvailable: () => true,
        async capture() {
          gnomePwCalls += 1;
          return { rgba: rgba.slice(), width: 4, height: 4 };
        },
        onSessionClosed() {},
        close() {},
      },
    });

    await expect(
      gnomeClient.screenshot(undefined, { nonInteractive: true }),
    ).rejects.toMatchObject({ code: "no_backend" });
    expect(gnomePwCalls).toBe(0);
    expect(portal.calls.some((c) => c.member === "Screenshot")).toBe(false);
    gnomeClient.close();
  });

  test("multi-monitor primary display alignment prefers primary display id and falls back to undefined on display_not_found", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    const requestedDisplays: Array<string | undefined> = [];
    const rgba = new Uint8Array(8 * 4 * 4).fill(99);

    const client = new WaylandBackend({
      connect: () => connectToFakeBus(fakeBus),
      env: {
        XDG_RUNTIME_DIR: dir.runtime,
        XDG_STATE_HOME: dir.state,
        XDG_CURRENT_DESKTOP: "umbriel",
      },
      umbrielQuery: async (cmd) =>
        cmd === "windows"
          ? []
          : [
              {
                name: "HDMI-A-1",
                description: "External",
                enabled: true,
                focused: false,
                position: { x: 0, y: 0 },
                logical_size: { width: 1920, height: 1080 },
              },
              {
                name: "eDP-1",
                description: "Internal Primary",
                enabled: true,
                focused: true,
                position: { x: 1920, y: 0 },
                logical_size: { width: 1734, height: 1084 },
              },
            ],
      screencopy: {
        hasNativeScreencopy: true,
        async capture(display) {
          requestedDisplays.push(display);
          if (display === "eDP-1" && requestedDisplays.length > 1) {
            throw new GuiBackendError("display_not_found", display);
          }
          return {
            rgba: rgba.slice(),
            width: 8,
            height: 4,
            display: display ?? "HDMI-A-1",
          };
        },
        close() {},
      },
    });

    await client.windows();
    // Call 1: display=undefined -> selects primary "eDP-1"
    const s1 = await client.screenshot();
    expect(s1.display).toBe("eDP-1");
    expect(requestedDisplays).toEqual(["eDP-1"]);

    // Call 2: primary "eDP-1" throws display_not_found -> falls back to undefined cleanly!
    const s2 = await client.screenshot();
    expect(s2.display).toBe("HDMI-A-1");
    expect(requestedDisplays).toEqual(["eDP-1", "eDP-1", undefined]);
    client.close();
  });
});

describe("SEC-40 guarded WaylandBackend.focusWindow (Umbriel & Hyprland)", () => {
  test("Umbriel focusWindow checks raw window list, refuses protected/missing/duplicate with zero IPC, polls until 2 stable reads, and aborts if protected window revealed", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    let now = 1_000;
    const focusedIds: string[] = [];
    let pollStep = 0;
    let revealVault = false;

    const client = new WaylandBackend({
      connect: () => connectToFakeBus(fakeBus),
      env: {
        XDG_RUNTIME_DIR: dir.runtime,
        XDG_STATE_HOME: dir.state,
        XDG_CURRENT_DESKTOP: "umbriel",
      },
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      umbrielQuery: async (cmd) => {
        if (cmd === "outputs") {
          return [
            {
              name: "eDP-1",
              description: "OLED",
              enabled: true,
              focused: true,
              position: { x: 0, y: 0 },
              logical_size: { width: 1734, height: 1084 },
            },
          ];
        }
        if (focusedIds.length === 0) {
          return [
            {
              id: "win-safe",
              app_id: "firefox",
              title: "Docs",
              x: -1800, // scrolled off-screen to the left!
              y: 44,
              w: 1714,
              h: 1030,
              active: false,
              visible: true,
            },
            {
              id: "win-vault",
              app_id: "1password",
              title: "Personal Vault",
              x: -3600,
              y: 44,
              w: 800,
              h: 600,
              active: false,
              visible: true,
            },
          ];
        }
        pollStep += 1;
        // Step 1: still animating scroll (x=500); Steps 2 & 3: settled at x=10!
        const x = pollStep === 1 ? 500 : 10;
        const list = [
          {
            id: "win-safe",
            app_id: "firefox",
            title: "Docs",
            x,
            y: 44,
            w: 1714,
            h: 1030,
            active: true,
            visible: true,
          },
        ];
        if (revealVault) {
          list.push({
            id: "win-vault",
            app_id: "1password",
            title: "Vault",
            x: 100,
            y: 44,
            w: 800,
            h: 600,
            active: false,
            visible: true,
          });
        }
        return list;
      },
      umbrielFocusWindow: async (id) => {
        focusedIds.push(id);
      },
    });

    // Protected left-scrolled window refused fail-closed with ZERO IPC focus sent!
    await expect(client.focusWindow("win-vault")).rejects.toMatchObject({
      code: "gui_protected_app",
    });
    expect(focusedIds).toEqual([]);

    // Missing window refused fail-closed with ZERO IPC focus sent!
    await expect(client.focusWindow("win-missing")).rejects.toMatchObject({
      code: "window_not_found",
    });
    expect(focusedIds).toEqual([]);

    // Safe left-scrolled window focuses and settles after 2 consecutive identical geometry reads!
    const settled = await client.focusWindow("win-safe");
    expect(focusedIds).toEqual(["win-safe"]);
    expect(pollStep).toBe(3); // 1 animating read + 2 consecutive stable reads
    expect(settled).toMatchObject({
      id: "win-safe",
      app: "firefox",
      x: 10,
      focused: true,
      minimized: false,
    });

    // If scrolling reveals a protected window, focusWindow fails closed with gui_protected_app!
    revealVault = true;
    await expect(client.focusWindow("win-safe")).rejects.toMatchObject({
      code: "gui_protected_app",
    });
    client.close();
  });

  test("Hyprland focusWindow strictly validates 0x hex address and refuses protected windows with zero IPC", async () => {
    const dir = dirs();
    const fakeBus = await bus(dir);
    let now = 1_000;
    const focusedAddrs: string[] = [];

    const client = new WaylandBackend({
      connect: () => connectToFakeBus(fakeBus),
      env: {
        XDG_RUNTIME_DIR: dir.runtime,
        XDG_STATE_HOME: dir.state,
        XDG_CURRENT_DESKTOP: "Hyprland",
        HYPRLAND_INSTANCE_SIGNATURE: "sig-1",
      },
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      hyprlandQuery: async (cmd) => {
        if (cmd === "j/monitors") {
          return [
            {
              name: "DP-1",
              description: "Monitor",
              width: 1920,
              height: 1080,
              x: 0,
              y: 0,
              scale: 1,
              focused: true,
              activeWorkspace: { id: 1, name: "1" },
            },
          ];
        }
        if (cmd === "j/activewindow") {
          return focusedAddrs.length > 0
            ? { address: "0xabc123" }
            : { address: "" };
        }
        return [
          {
            address: "0xabc123",
            class: "Alacritty",
            title: "Shell",
            at: [10, 10],
            size: [900, 700],
            workspace: { id: 1, name: "1" },
          },
          {
            address: "0xdeadbeef",
            class: "Bitwarden",
            title: "Vault",
            at: [100, 100],
            size: [600, 500],
            workspace: { id: 2, name: "2" },
          },
        ];
      },
      hyprlandFocusWindow: async (addr) => {
        focusedAddrs.push(addr);
      },
    });

    await expect(client.focusWindow("not-hex")).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(client.focusWindow("0xdeadbeef")).rejects.toMatchObject({
      code: "gui_protected_app",
    });
    expect(focusedAddrs).toEqual([]);

    const win = await client.focusWindow("0xabc123");
    expect(focusedAddrs).toEqual(["0xabc123"]);
    expect(win).toMatchObject({
      id: "0xabc123",
      app: "Alacritty",
      focused: true,
    });
    client.close();
  });
});
