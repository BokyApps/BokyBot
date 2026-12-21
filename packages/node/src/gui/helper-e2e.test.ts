/**
 * N-20 end to end: the node's four real tools, over a real socket, to the real helper
 * process's server. Everything in between is the shipped code: the node's endpoint
 * check, its socket transport, its reply validation, the guard that reads the window
 * list before it touches the screen, and the helper's own protocol.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";
import {
  A11Y_BUS_NAME,
  ATSPI_ACCESSIBLE_IFACE,
  ATSPI_ACTION_IFACE,
  ATSPI_CACHE_IFACE,
  ATSPI_COMPONENT_IFACE,
  ATSPI_REGISTRY_BUS,
  ATSPI_STATE,
  AtspiClient,
} from "./atspi.ts";
import { connectSessionBus, type DBusValue, Variant } from "./dbus.ts";
import { registerGuiTools } from "./gui.ts";
import type { GuiWindow } from "./helper.ts";
import type { GuiBackend } from "./helper-backend.ts";
import { main as cliMain } from "./helper-cli.ts";
import { startHelperServer } from "./helper-server.ts";
import { OverrideMonitor } from "./override.ts";
import { FakeBus, TEST_UID } from "./testing/fake-bus.ts";

interface Output {
  status: string;
  output: string;
  images?: { path: string; mediaType: string; name?: string }[];
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
]);

/** A desktop that answers, and remembers what it was asked to do. */
function desktop(windows: GuiWindow[] = []) {
  const asked: string[] = [];
  const backend: GuiBackend = {
    async screenshot() {
      asked.push("screenshot");
      return { png: PNG, width: 1280, height: 800, display: "x11-0" };
    },
    async mouse(request) {
      asked.push(`mouse:${request.action}`);
      return { x: 10, y: 20 };
    },
    async keyboard(request) {
      asked.push(`keyboard:${request.action}`);
    },
    async windows() {
      asked.push("windows");
      return {
        displays: [
          {
            id: "x11-0",
            name: "X11 :0",
            width: 1280,
            height: 800,
            primary: true,
          },
        ],
        windows,
      };
    },
  };
  return { backend, asked };
}

/** The node's tools, pointed at a helper that is really listening. */
function harness(backend: GuiBackend) {
  const dir = mkdtempSync(join(tmpdir(), "n20-e2e-"));
  const endpoint = join(dir, "gui.sock");
  const server = startHelperServer({ endpoint, backend });
  chmodSync(endpoint, 0o600);
  cleanups.push(() => {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const tools = new Map<string, { def: ToolDef; handler: Handler }>();
  registerGuiTools(
    {
      registerTool(def: ToolDef, handler: Handler) {
        tools.set(def.spec.name, { def, handler });
      },
    } as unknown as Parameters<typeof registerGuiTools>[0],
    { enabled: true, endpoint },
  );
  const run = (
    name: string,
    args: Record<string, unknown>,
  ): Promise<Output> => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_gui00000001" as ToolCallId,
      deviceId: "dev_gui00000001" as DeviceId,
      risk: "exec",
      signal: new AbortController().signal,
      progress: () => {},
    });
  };
  return { run };
}

describe("N-20 GUI control, end to end", () => {
  test("a screenshot reaches the caller as an image, not as text", async () => {
    const { backend, asked } = desktop();
    const { run } = harness(backend);
    const result = await run("gui_screenshot", {});
    expect(result.status).toBe("ok");
    // Both node-side guard and helper-side pre+post TOCTOU gate check windows around capture (SEC-40).
    expect(asked).toEqual(["windows", "windows", "screenshot", "windows"]);
    const image = result.images?.[0];
    expect(image?.mediaType).toBe("image/png");
    expect(Array.from(readFileSync(image?.path ?? ""))).toEqual(
      Array.from(PNG),
    );
  });

  test("a click reaches the desktop and the pointer is reported", async () => {
    const { backend, asked } = desktop();
    const { run } = harness(backend);
    const result = await run("gui_mouse", { action: "click", x: 10, y: 20 });
    expect(result.status).toBe("ok");
    expect(result.output).toBe(
      "clicked left at (10, 20); pointer now at (10, 20)",
    );
    expect(asked).toEqual(["windows", "mouse:click"]);
  });

  test("the window list is what the desktop said", async () => {
    const { backend } = desktop([
      {
        id: "w1",
        title: "notes.md",
        app: "code",
        x: 0,
        y: 0,
        width: 800,
        height: 600,
      },
    ]);
    const { run } = harness(backend);
    const result = await run("gui_windows", {});
    expect(result.output).toContain("notes.md");
    expect(result.output).toContain("X11 :0");
  });

  test("a password manager on screen refuses the click, and nothing is injected", async () => {
    const { backend, asked } = desktop([
      {
        id: "w1",
        title: "My vault",
        app: "Bitwarden",
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        focused: true,
      },
    ]);
    const { run } = harness(backend);
    const result = await run("gui_mouse", { action: "click", x: 10, y: 20 });
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("gui_protected_app");
    expect(asked).toEqual(["windows"]);
  });

  test("AT-SPI2 over real socket: excludes Bitwarden, runs cursorless semantic click, yields on drift, and latches --panic", async () => {
    const busDir = mkdtempSync(join(tmpdir(), "n20-e2e-bus-"));
    const sessionBus = await FakeBus.start(busDir);
    const a11yDir = mkdtempSync(join(tmpdir(), "n20-e2e-a11y-"));
    const a11yBus = await FakeBus.start(a11yDir);
    cleanups.push(async () => {
      await a11yBus.stop();
      await sessionBus.stop();
      rmSync(busDir, { recursive: true, force: true });
      rmSync(a11yDir, { recursive: true, force: true });
    });

    sessionBus.serve(A11Y_BUS_NAME, (msg) =>
      msg.member === "GetAddress"
        ? { signature: "s", body: [`unix:path=${a11yBus.path}`] }
        : undefined,
    );

    const STATE_VISIBLE =
      (1 << ATSPI_STATE.ENABLED) |
      (1 << ATSPI_STATE.SENSITIVE) |
      (1 << ATSPI_STATE.SHOWING) |
      (1 << ATSPI_STATE.VISIBLE);
    const thunarBus = "org.bokybot.Thunar";
    const vaultBus = "org.bokybot.Bitwarden";
    const semanticClicks: string[] = [];

    a11yBus.serve(ATSPI_REGISTRY_BUS, (msg) => {
      if (
        msg.interface === ATSPI_ACCESSIBLE_IFACE &&
        msg.member === "GetChildren"
      ) {
        return {
          signature: "a(so)",
          body: [
            [
              [thunarBus, "/app"],
              [vaultBus, "/app"],
            ],
          ],
        };
      }
      return undefined;
    });

    a11yBus.serve(thunarBus, (msg) => {
      if (msg.member === "Get" && msg.path === "/app") {
        return { signature: "v", body: [new Variant("s", "Thunar")] };
      }
      if (msg.interface === ATSPI_CACHE_IFACE && msg.member === "GetItems") {
        const items: DBusValue[] = [
          [
            [thunarBus, "/app"],
            [thunarBus, "/app"],
            [thunarBus, "/app"],
            0,
            0,
            [ATSPI_ACCESSIBLE_IFACE],
            "Thunar",
            75,
            "",
            [STATE_VISIBLE, 0],
          ],
          [
            [thunarBus, "/btn_new"],
            [thunarBus, "/app"],
            [thunarBus, "/app"],
            0,
            0,
            [ATSPI_ACCESSIBLE_IFACE, ATSPI_COMPONENT_IFACE, ATSPI_ACTION_IFACE],
            "New Folder",
            43,
            "",
            [STATE_VISIBLE, 0],
          ],
        ];
        return { signature: "a((so)(so)(so)iiassusau)", body: [items] };
      }
      if (
        msg.interface === ATSPI_COMPONENT_IFACE &&
        msg.member === "GetExtents"
      ) {
        return { signature: "(iiii)", body: [[40, 40, 100, 30]] };
      }
      if (msg.interface === ATSPI_ACTION_IFACE && msg.member === "DoAction") {
        semanticClicks.push(msg.path ?? "");
        return { signature: "b", body: [true] };
      }
      return undefined;
    });
    a11yBus.serve(vaultBus, (msg) => {
      if (msg.member === "Get" && msg.path === "/app") {
        return { signature: "v", body: [new Variant("s", "Bitwarden")] };
      }
      if (msg.interface === ATSPI_CACHE_IFACE && msg.member === "GetItems") {
        const items: DBusValue[] = [
          [
            [vaultBus, "/app"],
            [vaultBus, "/app"],
            [vaultBus, "/app"],
            0,
            0,
            [ATSPI_ACCESSIBLE_IFACE],
            "Bitwarden",
            75,
            "",
            [STATE_VISIBLE, 0],
          ],
          [
            [vaultBus, "/btn_reveal"],
            [vaultBus, "/app"],
            [vaultBus, "/app"],
            0,
            0,
            [ATSPI_ACCESSIBLE_IFACE, ATSPI_COMPONENT_IFACE, ATSPI_ACTION_IFACE],
            "Reveal Master Secret",
            43,
            "",
            [STATE_VISIBLE, 0],
          ],
        ];
        return { signature: "a((so)(so)(so)iiassusau)", body: [items] };
      }
      return { signature: "(iiii)", body: [[650, 40, 100, 30]] };
    });

    const atspi = new AtspiClient({
      connectSession: () =>
        connectSessionBus({
          address: `unix:path=${sessionBus.path}`,
          uid: TEST_UID,
        }),
      connectA11y: (address) => connectSessionBus({ address, uid: TEST_UID }),
    });
    cleanups.push(() => atspi.close());

    const asked: string[] = [];
    let pointer = { x: 100, y: 100 };
    const override = new OverrideMonitor();
    const backend: GuiBackend = {
      async screenshot() {
        asked.push("screenshot");
        return { png: PNG, width: 1280, height: 800, display: "x11-0" };
      },
      async mouse(req) {
        asked.push(`mouse:${req.action}`);
        pointer = { x: req.x ?? pointer.x, y: req.y ?? pointer.y };
        return pointer;
      },
      async keyboard(req) {
        asked.push(`keyboard:${req.action}`);
      },
      async windows() {
        return {
          displays: [
            {
              id: "x11-0",
              name: "X11 :0",
              width: 1280,
              height: 800,
              primary: true,
            },
          ],
          windows: [
            {
              id: "w_thunar",
              app: "Thunar",
              title: "Home",
              x: 0,
              y: 0,
              width: 500,
              height: 500,
              focused: true,
            },
            {
              id: "w_vault",
              app: "Bitwarden",
              title: "My Vault",
              x: 600,
              y: 0,
              width: 400,
              height: 500,
            },
          ],
        };
      },
      async pointerPosition() {
        return pointer;
      },
      async a11yTree(req) {
        const res = await atspi.getTree({
          ...(req.interactiveOnly !== undefined
            ? { interactiveOnly: req.interactiveOnly }
            : {}),
        });
        return { available: res.available, nodes: res.nodes };
      },
      async a11yAct(req) {
        if (req.handle.kind !== "atspi") throw new Error("unexpected handle");
        const res = await atspi.performAction({
          busName: req.handle.busName,
          objectPath: req.handle.objectPath,
          action: req.action,
          ...(req.text !== undefined ? { text: req.text } : {}),
        });
        if (!res.ok) throw new Error(res.reason ?? "failed");
      },
    };

    const dir = mkdtempSync(join(tmpdir(), "n20-e2e-full-"));
    const endpoint = join(dir, "gui.sock");
    const server = startHelperServer({ endpoint, backend, override });
    chmodSync(endpoint, 0o600);
    cleanups.push(() => {
      server.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const tools = new Map<string, { def: ToolDef; handler: Handler }>();
    registerGuiTools(
      {
        registerTool(def: ToolDef, handler: Handler) {
          tools.set(def.spec.name, { def, handler });
        },
      } as unknown as Parameters<typeof registerGuiTools>[0],
      { enabled: true, endpoint },
    );
    const run = (name: string, args: Record<string, unknown>) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`no tool ${name}`);
      return tool.handler(tool.def.params.parse(args), {
        callId: "call_gui00000002" as ToolCallId,
        deviceId: "dev_gui00000002" as DeviceId,
        risk: "exec",
        signal: new AbortController().signal,
        progress: () => {},
      });
    };

    // 1. Tree excludes Bitwarden and keeps Thunar.
    const tree = await run("gui_windows", { mode: "tree" });
    expect(tree.status).toBe("ok");
    expect(tree.output).toContain('[e1] button "New Folder"');
    expect(tree.output).not.toContain("Reveal Master Secret");
    expect(tree.output).not.toContain("My Vault");

    // 2. Cursorless semantic click invokes DoAction with ZERO pointer moves.
    const sem = await run("gui_mouse", {
      action: "click",
      ref: "e1",
      invoke: "semantic",
    });
    expect(sem.status).toBe("ok");
    expect(semanticClicks).toEqual(["/btn_new"]);
    expect(asked.filter((a) => a.startsWith("mouse:"))).toHaveLength(0);

    // 3. Pointer click records bot position; physical cursor drift > 24px -> user_intervened.
    const moved = await run("gui_mouse", { action: "click", x: 100, y: 100 });
    expect(moved.status).toBe("ok");
    pointer = { x: 250, y: 100 }; // user moved physical mouse 150px
    const drifted = await run("gui_mouse", { action: "click", x: 120, y: 120 });
    expect(drifted).toMatchObject({
      status: "error",
      error: { code: "user_intervened" },
    });

    // 4. --resume clears drift, --panic latches kill_switch.
    const io = { out: () => {}, err: () => {} };
    expect(
      await cliMain(["--resume", "--socket", endpoint], {
        env: {},
        io,
        platform: "linux",
      }),
    ).toBe(0);
    expect(
      await cliMain(["--panic", "--socket", endpoint], {
        env: {},
        io,
        platform: "linux",
      }),
    ).toBe(0);

    const panicked = await run("gui_mouse", {
      action: "click",
      ref: "e1",
      invoke: "semantic",
    });
    expect(panicked).toMatchObject({
      status: "error",
      error: { code: "kill_switch" },
    });
  });
});
