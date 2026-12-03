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
import { registerGuiTools } from "./gui.ts";
import type { GuiWindow } from "./helper.ts";
import type { GuiBackend } from "./helper-backend.ts";
import { startHelperServer } from "./helper-server.ts";

interface Output {
  status: string;
  output: string;
  images?: { path: string; mediaType: string; name?: string }[];
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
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
    // The guard reads the window list before any pixel is captured (SEC-40).
    expect(asked).toEqual(["windows", "screenshot"]);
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
});
