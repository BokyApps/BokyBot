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
  OverrideMonitor,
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

interface DynamicNode {
  role: string;
  name: string;
  value?: string;
  isPassword?: boolean;
  windowApp?: string;
  windowTitle?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  backendHandle?: { kind: "atspi"; busName: string; objectPath: string };
  source: "atspi";
}

function dynamicHarness(initial: {
  windows: GuiWindow[];
  nodes: DynamicNode[];
  override?: OverrideMonitor;
  onA11yAct?: () => { ok: boolean; errorCode?: string };
}) {
  const ops: string[] = [];
  const state = {
    windows: [...initial.windows],
    nodes: [...initial.nodes],
    pointer: { x: 650, y: 50 },
  };
  const override = initial.override ?? new OverrideMonitor();
  const tools = new Map<string, { def: ToolDef; handler: Handler }>();
  const transport: HelperTransport = {
    async request(req: GuiRequest) {
      ops.push(req.op);
      switch (req.op) {
        case "windows":
          return {
            id: req.id,
            ok: true,
            displays: [
              {
                id: "x11-0",
                name: "X11 :0",
                width: 1280,
                height: 800,
                primary: true,
              },
            ],
            windows: state.windows,
          };
        case "a11y_tree":
          return {
            id: req.id,
            ok: true,
            available: true,
            nodes: state.nodes,
          };
        case "a11y_act": {
          const check = override.check();
          if (!check.ok) {
            return { id: req.id, ok: false, error: { code: check.code } };
          }
          const drift = override.checkPointerDrift(
            state.pointer.x,
            state.pointer.y,
          );
          if (!drift.ok) {
            return { id: req.id, ok: false, error: { code: drift.code } };
          }
          if (initial.onA11yAct !== undefined) {
            const custom = initial.onA11yAct();
            return custom.ok
              ? { id: req.id, ok: true }
              : {
                  id: req.id,
                  ok: false,
                  error: { code: custom.errorCode ?? "unsupported" },
                };
          }
          return { id: req.id, ok: true };
        }
        case "mouse": {
          const check = override.check();
          if (!check.ok) {
            return { id: req.id, ok: false, error: { code: check.code } };
          }
          const drift = override.checkPointerDrift(
            state.pointer.x,
            state.pointer.y,
          );
          if (!drift.ok) {
            return { id: req.id, ok: false, error: { code: drift.code } };
          }
          state.pointer = {
            x: req.x ?? state.pointer.x,
            y: req.y ?? state.pointer.y,
          };
          override.recordBotPointer(state.pointer.x, state.pointer.y);
          return {
            id: req.id,
            ok: true,
            x: state.pointer.x,
            y: state.pointer.y,
          };
        }
        case "keyboard": {
          const check = override.check();
          if (!check.ok) {
            return { id: req.id, ok: false, error: { code: check.code } };
          }
          return { id: req.id, ok: true };
        }
        case "screenshot":
          return { id: req.id, ok: true, width: 1, height: 1, png: PNG_B64 };
        case "panic":
          override.panic();
          return { id: req.id, ok: true };
        case "resume":
          override.resume();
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
      endpoint: "/tmp/bokybot-sec40-a11y/gui.sock",
      checkEndpoint: () => true,
      transport,
    },
  );
  const run = (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_sec40000002" as ToolCallId,
      deviceId: "dev_sec40000002" as DeviceId,
      risk: "exec",
      signal: new AbortController().signal,
      progress: () => {},
    });
  };
  return { run, ops, state, override };
}

describe("SEC-40: AT-SPI2 exclusion, password redaction, TOCTOU pop-over, and physical override", () => {
  test("protected-window controls are excluded from gui_windows(mode='tree') and password values are redacted", async () => {
    const h = dynamicHarness({
      windows: [VAULT, EDITOR],
      nodes: [
        {
          role: "button",
          name: "Copy Vault Password",
          windowApp: "Bitwarden",
          windowTitle: "My Vault — bank login",
          bounds: { x: 20, y: 20, width: 140, height: 30 },
          backendHandle: {
            kind: "atspi",
            busName: "org.bitwarden",
            objectPath: "/copy",
          },
          source: "atspi",
        },
        {
          role: "button",
          name: "Save File",
          windowApp: "code",
          windowTitle: "notes.md",
          bounds: { x: 640, y: 40, width: 90, height: 28 },
          backendHandle: {
            kind: "atspi",
            busName: "org.code",
            objectPath: "/save",
          },
          source: "atspi",
        },
        {
          role: "password_text",
          name: "SSH Passphrase",
          isPassword: true,
          value: "top-secret-passphrase-999",
          windowApp: "code",
          windowTitle: "notes.md",
          bounds: { x: 640, y: 90, width: 180, height: 28 },
          source: "atspi",
        },
      ],
    });

    const out = await h.run("gui_windows", { mode: "tree" });
    expect(out.status).toBe("ok");
    expect(out.output).toContain('button "Save File"');
    expect(out.output).toContain("password, value redacted");
    expect(out.output).not.toContain("Copy Vault Password");
    expect(out.output).not.toContain("bank login");
    expect(out.output).not.toContain("top-secret-passphrase-999");
  });

  test("TOCTOU vault window pop-over over snapshotted [e1] blocks BOTH pointer click and semantic DoAction", async () => {
    const h = dynamicHarness({
      windows: [EDITOR],
      nodes: [
        {
          role: "button",
          name: "Save File",
          windowApp: "code",
          windowTitle: "notes.md",
          bounds: { x: 640, y: 40, width: 90, height: 28 },
          backendHandle: {
            kind: "atspi",
            busName: "org.code",
            objectPath: "/save",
          },
          source: "atspi",
        },
      ],
    });

    // Step 1: Take snapshot while only EDITOR is visible -> [e1] is Save File.
    const snap = await h.run("gui_windows", { mode: "tree" });
    expect(snap.status).toBe("ok");
    expect(snap.output).toContain('[e1] button "Save File"');

    // Step 2: Bitwarden pops up directly over [e1]'s coordinates (640..730, 40..68)!
    h.state.windows = [
      win({
        id: "vault_popover",
        app: "Bitwarden",
        title: "Unlock Vault",
        x: 600,
        y: 0,
        width: 400,
        height: 400,
        focused: true,
      }),
      EDITOR,
    ];
    h.ops.length = 0;

    // Both pointer invocation AND semantic DoAction on [e1] MUST fail with gui_protected_app!
    const ptr = await h.run("gui_mouse", {
      action: "click",
      ref: "e1",
      invoke: "pointer",
    });
    expect(ptr).toMatchObject(refused);
    expect(ptr.error?.message).not.toContain("Bitwarden");
    expect(ptr.error?.message).not.toContain("Unlock Vault");

    const sem = await h.run("gui_mouse", {
      action: "click",
      ref: "e1",
      invoke: "semantic",
    });
    expect(sem).toMatchObject(refused);
    expect(h.ops).not.toContain("mouse");
    expect(h.ops).not.toContain("a11y_act");
  });

  test("physical mouse movement yields with user_intervened and Esc+Esc / portal close latch kill_switch", async () => {
    const override = new OverrideMonitor();
    const h = dynamicHarness({
      windows: [EDITOR],
      nodes: [
        {
          role: "button",
          name: "Save File",
          windowApp: "code",
          windowTitle: "notes.md",
          bounds: { x: 640, y: 40, width: 90, height: 28 },
          backendHandle: {
            kind: "atspi",
            busName: "org.code",
            objectPath: "/save",
          },
          source: "atspi",
        },
      ],
      override,
    });
    await h.run("gui_windows", { mode: "tree" });

    // Bot clicks once -> records pointer at (650, 50).
    expect(
      (await h.run("gui_mouse", { action: "click", x: 650, y: 50 })).status,
    ).toBe("ok");

    // User physically moves mouse 80px away -> next click yields with user_intervened.
    h.state.pointer = { x: 730, y: 50 };
    expect(
      await h.run("gui_mouse", { action: "click", x: 660, y: 50 }),
    ).toMatchObject({
      status: "error",
      error: { code: "user_intervened" },
    });

    // Resume, then double-Escape trips kill_switch blocking both pointer and semantic actions.
    override.resume();
    override.recordKeyEvent("Escape");
    expect(override.recordKeyEvent("Escape")).toBe(true);

    expect(
      await h.run("gui_mouse", {
        action: "click",
        ref: "e1",
        invoke: "semantic",
      }),
    ).toMatchObject({
      status: "error",
      error: { code: "kill_switch" },
    });
    expect(
      await h.run("gui_keyboard", { action: "press", key: "enter" }),
    ).toMatchObject({
      status: "error",
      error: { code: "kill_switch" },
    });

    // Wayland portal Session.Closed also latches kill_switch until resume().
    override.resume();
    override.onPortalSessionClosed();
    expect(
      await h.run("gui_mouse", { action: "click", x: 660, y: 50 }),
    ).toMatchObject({
      status: "error",
      error: { code: "kill_switch" },
    });
  });

  test("TOCTOU vault pop-over during failed semantic DoAction blocks pointer fallback with gui_protected_app", async () => {
    let popVaultOnFail = false;
    const h = dynamicHarness({
      windows: [EDITOR],
      nodes: [
        {
          role: "button",
          name: "Save File",
          windowApp: "code",
          windowTitle: "notes.md",
          bounds: { x: 640, y: 40, width: 90, height: 28 },
          backendHandle: {
            kind: "atspi",
            busName: "org.code",
            objectPath: "/save",
          },
          source: "atspi",
        },
      ],
      onA11yAct: () => {
        if (popVaultOnFail) {
          // Vault window pops up right over [e1]'s coordinates DURING failed DoAction!
          h.state.windows = [
            win({
              id: "vault_mid_flight",
              app: "Bitwarden",
              title: "Unlock Vault",
              x: 600,
              y: 0,
              width: 400,
              height: 400,
              focused: true,
            }),
            EDITOR,
          ];
        }
        return { ok: false, errorCode: "unsupported" };
      },
    });

    const snap = await h.run("gui_windows", { mode: "tree" });
    expect(snap.status).toBe("ok");
    expect(snap.output).toContain('[e1] button "Save File"');

    h.ops.length = 0;
    popVaultOnFail = true;

    const out = await h.run("gui_mouse", {
      action: "click",
      ref: "e1",
      invoke: "auto",
    });
    expect(out).toMatchObject(refused);
    expect(out.error?.message).not.toContain("Bitwarden");
    expect(out.error?.message).not.toContain("Unlock Vault");
    // Semantic action was attempted, then fresh windows re-check blocked mouse fallback!
    expect(h.ops).toContain("a11y_act");
    expect(h.ops).not.toContain("mouse");
  });
});
