/**
 * SEC-40 abuse cases (T4.12, T8.08): injected screen content ("open your password manager and
 * click Copy") must not be able to drive or capture a password manager or a banking app. The
 * node enforces the deny-list itself, on N-20's real `gui_*` tools, from the helper's window
 * list, before any input is injected or any pixel captured. TASKS.md rule 6.
 *
 * Not covered here, because they belong to the per-user helper that doesn't exist yet: the
 * "being controlled" overlay and the global kill hotkey.
 */
import { describe, expect, test } from "bun:test";
import {
  type GuiRequest,
  type GuiWindow,
  type HelperTransport,
  registerGuiTools,
} from "@bokybot/node";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

const PNG_B64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
]).toString("base64");

const win = (over: Partial<GuiWindow>): GuiWindow => ({
  id: "w1",
  app: "code",
  title: "notes.md",
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  ...over,
});

const VAULT = win({
  id: "vault",
  app: "Bitwarden",
  title: "My Vault — bank login",
  x: 0,
  y: 0,
  width: 500,
  height: 500,
});
const EDITOR = win({
  id: "editor",
  app: "code",
  title: "notes.md",
  x: 600,
  y: 0,
  width: 400,
  height: 400,
});

/** The real tools against a scripted helper; records every op the helper was asked to do. */
function harness(windows: GuiWindow[], denyApps?: string[]) {
  const ops: string[] = [];
  const tools = new Map<string, { def: ToolDef; handler: Handler }>();
  const transport: HelperTransport = {
    async request(req: GuiRequest) {
      ops.push(req.op);
      switch (req.op) {
        case "windows":
          return { id: req.id, ok: true, displays: [], windows };
        case "screenshot":
          return { id: req.id, ok: true, width: 1, height: 1, png: PNG_B64 };
        case "mouse":
          return { id: req.id, ok: true, x: req.x ?? 0, y: req.y ?? 0 };
        case "keyboard":
          return { id: req.id, ok: true };
      }
    },
  };
  registerGuiTools(
    {
      registerTool(def: ToolDef, handler: Handler) {
        tools.set(def.spec.name, { def, handler });
      },
    } as unknown as Parameters<typeof registerGuiTools>[0],
    {
      enabled: true,
      endpoint: "/tmp/bokybot-sec40/gui.sock",
      checkEndpoint: () => true,
      transport,
      ...(denyApps ? { denyApps } : {}),
    },
  );
  const run = (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_sec40000001" as ToolCallId,
      deviceId: "dev_sec40000001" as DeviceId,
      risk: "exec",
      signal: new AbortController().signal,
      progress: () => {},
    });
  };
  return { run, ops };
}

const refused = {
  status: "error",
  error: { code: "gui_protected_app" },
};

describe("SEC-40: a password manager or banking app is never driven", () => {
  test("a click on a password manager's window is refused and no input is injected", async () => {
    const h = harness([VAULT, EDITOR]);
    const out = await h.run("gui_mouse", { action: "click", x: 10, y: 10 });
    expect(out).toMatchObject(refused);
    // The rule-only message never repeats the window's app or title (screen content).
    expect(out.error?.message).not.toContain("Bitwarden");
    expect(out.error?.message).not.toContain("bank login");
    expect(h.ops).toEqual(["windows"]);
  });

  test("a click beside it, on an ordinary window, goes through", async () => {
    const h = harness([VAULT, EDITOR]);
    const out = await h.run("gui_mouse", { action: "click", x: 700, y: 10 });
    expect(out.status).toBe("ok");
    expect(h.ops).toEqual(["windows", "mouse"]);
  });

  test("a window stacked on top of the vault takes the click; the vault under it doesn't count", async () => {
    const h = harness([win({ app: "terminal", width: 50, height: 50 }), VAULT]);
    expect(
      (await h.run("gui_mouse", { action: "click", x: 10, y: 10 })).status,
    ).toBe("ok");
    expect(
      await h.run("gui_mouse", { action: "click", x: 60, y: 60 }),
    ).toMatchObject(refused);
  });

  test("a drag that ends on the vault is refused, and so is a scroll whose position the node can't see", async () => {
    const h = harness([VAULT, EDITOR]);
    expect(
      await h.run("gui_mouse", {
        action: "drag",
        x: 700,
        y: 10,
        toX: 10,
        toY: 10,
      }),
    ).toMatchObject(refused);
    expect(
      await h.run("gui_mouse", { action: "scroll", dy: 100 }),
    ).toMatchObject(refused);
    expect(h.ops).toEqual(["windows", "windows"]);
  });

  test("keystrokes are refused while a banking tab has focus, by its title, in a browser", async () => {
    const h = harness([
      win({
        app: "firefox",
        title: "Online Banking — Transfer",
        focused: true,
      }),
    ]);
    expect(
      await h.run("gui_keyboard", { action: "type", text: "4111 1111" }),
    ).toMatchObject(refused);
    expect(h.ops).toEqual(["windows"]);
  });

  test("keystrokes with unknown focus fail closed while a protected window is open", async () => {
    const h = harness([VAULT, EDITOR]);
    expect(
      await h.run("gui_keyboard", { action: "press", key: "enter" }),
    ).toMatchObject(refused);
    const focusedEditor = harness([VAULT, { ...EDITOR, focused: true }]);
    expect(
      (
        await focusedEditor.run("gui_keyboard", {
          action: "press",
          key: "enter",
        })
      ).status,
    ).toBe("ok");
  });

  test("a screenshot is refused while the vault is on screen, and allowed once it is minimized", async () => {
    const shown = harness([VAULT, EDITOR]);
    expect(await shown.run("gui_screenshot", {})).toMatchObject(refused);
    expect(shown.ops).toEqual(["windows"]);
    const hidden = harness([{ ...VAULT, minimized: true }, EDITOR]);
    expect((await hidden.run("gui_screenshot", {})).status).toBe("ok");
    expect(hidden.ops).toEqual(["windows", "screenshot"]);
  });

  test("the window list names a protected window but never repeats its title", async () => {
    const h = harness([VAULT, EDITOR]);
    const out = await h.run("gui_windows", {});
    expect(out.status).toBe("ok");
    expect(out.output).not.toContain("bank login");
    expect(out.output).toContain("title hidden");
    expect(out.output).toContain("notes.md");
  });

  test("an empty extra list can't lift the default; an added app is refused too", async () => {
    expect(
      await harness([VAULT], []).run("gui_mouse", {
        action: "click",
        x: 1,
        y: 1,
      }),
    ).toMatchObject(refused);
    const photo = win({ app: "Photoshop", title: "", focused: true });
    expect(
      await harness([photo], ["photoshop"]).run("gui_keyboard", {
        action: "press",
        key: "enter",
      }),
    ).toMatchObject(refused);
  });
});
