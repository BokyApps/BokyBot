/**
 * RA-11c abuse cases: computer use on Wayland through the portals.
 *
 * The portals are the OS's own consent, but they are peers on the session bus, and the
 * window list is what SEC-40's deny-list reads. These tests pin the parts the node must
 * not trust:
 *
 * - with no window list, every `gui_*` tool is refused and nothing reaches the portal;
 * - a `Response` signal from a connection that is not the portal never completes a
 *   request, so a local process cannot fake a screenshot or an input grant;
 * - a KWin `Report` with the wrong token is ignored;
 * - the single-use restore token is stored 0600;
 * - a screenshot URI that is not a regular file this user owns is refused, and is
 *   neither read nor deleted.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  portalRequestPath,
  registerGuiTools,
  socketTransport,
  WaylandBackend,
} from "@bokybot/node";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";
import type { DBusConnection } from "../../packages/node/src/gui/dbus.ts";
import { Variant } from "../../packages/node/src/gui/dbus-wire.ts";
import { startHelperServer } from "../../packages/node/src/gui/helper-server.ts";
import {
  closeFakeBusFixtures,
  connectToFakeBus,
  FakeBus,
  openPeer,
  waitFor,
} from "../../packages/node/src/gui/testing/fake-bus.ts";
import {
  FAKE_PORTAL_NAME,
  FakeKwin,
  FakePortal,
  optionString,
} from "../../packages/node/src/gui/testing/fake-desktop.ts";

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

interface Dirs {
  readonly bus: string;
  readonly runtime: string;
  readonly state: string;
  readonly socket: string;
}

function dirs(): Dirs {
  return {
    bus: tempDir("boky-sec-bus-"),
    runtime: tempDir("boky-sec-runtime-"),
    state: tempDir("boky-sec-state-"),
    socket: tempDir("boky-sec-socket-"),
  };
}

async function startBus(dir: Dirs): Promise<FakeBus> {
  return FakeBus.start(dir.bus);
}

function backend(
  fakeBus: FakeBus,
  dir: Dirs,
  options: Partial<ConstructorParameters<typeof WaylandBackend>[0]> = {},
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
    timeouts: { callMs: 2000, screenshotMs: 2000, startMs: 2000 },
    ...options,
  });
}

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

describe("RA-11 no window list means no control", () => {
  test("every gui tool is refused and nothing reaches the portal", async () => {
    const dir = dirs();
    const fakeBus = await startBus(dir);
    // A portal that would happily take a screenshot: the refusal must come before it.
    const shot = join(dir.runtime, "would-have-been.png");
    writeFileSync(shot, png(100, 100));
    const portal = new FakePortal({ screenshotUri: pathToFileURL(shot).href });
    portal.install(fakeBus);

    // No GNOME extension and no KWin: `windows()` is always `no_window_list`.
    const wayland = backend(fakeBus, dir);
    const endpoint = join(dir.socket, "gui.sock");
    const server = startHelperServer({ endpoint, backend: wayland });
    chmodSync(endpoint, 0o600);
    cleanups.push(() => {
      server.stop();
      wayland.close();
    });

    const tools = new Map<string, { def: ToolDef; handler: Handler }>();
    registerGuiTools(
      {
        registerTool(def: ToolDef, handler: Handler) {
          tools.set(def.spec.name, { def, handler });
        },
      } as unknown as Parameters<typeof registerGuiTools>[0],
      {
        enabled: true,
        endpoint,
        checkEndpoint: () => true,
        transport: socketTransport,
        platform: "linux",
      },
    );
    const run = (
      name: string,
      args: Record<string, unknown>,
    ): Promise<Output> => {
      const tool = tools.get(name);
      if (tool === undefined) throw new Error(`no tool ${name}`);
      return tool.handler(tool.def.params.parse(args), {
        callId: "call_ra11c0000001" as ToolCallId,
        deviceId: "dev_ra11c0000001" as DeviceId,
        risk: "exec",
        signal: new AbortController().signal,
        progress: () => {},
      });
    };

    const refused = {
      status: "error",
      error: { code: "gui_refused" },
    };
    const screenshot = await run("gui_screenshot", {});
    expect(screenshot).toMatchObject(refused);
    expect(screenshot.error?.message).toContain(
      "doesn't tell BokyBot which windows are open",
    );
    expect(
      await run("gui_mouse", { action: "click", x: 1, y: 1 }),
    ).toMatchObject(refused);
    expect(
      await run("gui_keyboard", { action: "type", text: "hello" }),
    ).toMatchObject(refused);
    expect(await run("gui_windows", {})).toMatchObject(refused);

    // No capture and no input session was even asked for, and the would-be capture
    // is still on disk.
    expect(portal.calls).toEqual([]);
    expect(existsSync(shot)).toBe(true);
  });
});

describe("RA-11 the portal's answers are the portal's", () => {
  test("a Response signal from another connection does not complete a request", async () => {
    const dir = dirs();
    const fakeBus = await startBus(dir);
    const shot = join(dir.runtime, "attacker.png");
    writeFileSync(shot, png(10, 10));
    let requestPath: string | undefined;
    // A portal that receives the request but withholds its own answer.
    fakeBus.serve(FAKE_PORTAL_NAME, (message) => {
      if (message.member !== "Screenshot") return undefined;
      const options =
        message.body[1] instanceof Map ? message.body[1] : undefined;
      const token = optionString(options, "handle_token");
      if (token === undefined || message.sender === undefined) return undefined;
      requestPath = portalRequestPath(message.sender, token);
      return { signature: "o", body: [requestPath] };
    });

    let connection: DBusConnection | undefined;
    const client = backend(fakeBus, dir, {
      connect: async () => {
        connection = await connectToFakeBus(fakeBus);
        return connection;
      },
      timeouts: { callMs: 2000, screenshotMs: 150 },
    });
    const attacker = await openPeer(fakeBus);
    const pending = client.screenshot();
    await waitFor(() => requestPath !== undefined);
    await waitFor(() => connection !== undefined);
    const destination = connection?.uniqueName;
    expect(destination).toBeDefined();

    // The path and the answer are exactly what a portal would send; only the sender
    // is wrong, and that is what `dbus.ts` checks before delivering a signal.
    fakeBus.signal(attacker.uniqueName, {
      destination: destination as string,
      path: requestPath as string,
      interface: "org.freedesktop.portal.Request",
      member: "Response",
      signature: "ua{sv}",
      body: [0, new Map([["uri", new Variant("s", pathToFileURL(shot).href)]])],
    });

    await expect(pending).rejects.toMatchObject({ code: "no_consent" });
    // Nothing read or removed a file the forged answer named.
    expect(existsSync(shot)).toBe(true);
  });
});

describe("RA-11 the compositor's report is not a free pass", () => {
  test("a KWin Report with the wrong token is ignored", async () => {
    const dir = dirs();
    const fakeBus = await startBus(dir);
    const kwin = new FakeKwin({ reportTokens: ["wrong-token"] });
    kwin.install(fakeBus);
    const client = backend(fakeBus, dir, {
      desktop: "kde",
      timeouts: { callMs: 2000, windowListMs: 50 },
    });
    await expect(client.windows()).rejects.toMatchObject({
      code: "no_window_list",
    });
  });
});

describe("RA-11 the restore token and the screenshot file", () => {
  test("the restore token file is mode 0600", async () => {
    const dir = dirs();
    const fakeBus = await startBus(dir);
    new FakePortal().install(fakeBus);
    await backend(fakeBus, dir).mouse({
      id: "r1",
      op: "mouse",
      action: "move",
      x: 10,
      y: 10,
      button: "left",
    });
    const file = join(dir.state, "bokybot", "remote-desktop-token");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("rotated-1");
  });

  test("a screenshot URI that is a directory is refused", async () => {
    const dir = dirs();
    const fakeBus = await startBus(dir);
    const folder = join(dir.runtime, "a-folder");
    mkdirSync(folder);
    new FakePortal({ screenshotUri: pathToFileURL(folder).href }).install(
      fakeBus,
    );
    await expect(backend(fakeBus, dir).screenshot()).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(existsSync(folder)).toBe(true);
  });

  test("a screenshot file this user does not own is refused and left alone", async () => {
    const dir = dirs();
    const fakeBus = await startBus(dir);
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
