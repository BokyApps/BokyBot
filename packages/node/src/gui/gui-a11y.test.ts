import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import type { BotId, DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";
import { type A11yNode, decodePngRgba, encodePngRgba } from "../a11y/index.ts";
import { registerGuiTools } from "./gui.ts";
import type {
  GuiDisplay,
  GuiRequest,
  GuiWindow,
  HelperTransport,
} from "./helper.ts";

interface Output {
  status: string;
  output: string;
  images?: { path: string; mediaType: string; name?: string }[];
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

const written: string[] = [];
afterEach(() => {
  for (const p of written.splice(0)) rmSync(p, { force: true });
});

function makeSolidPng(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 40;
    rgba[i * 4 + 1] = 60;
    rgba[i * 4 + 2] = 80;
    rgba[i * 4 + 3] = 255;
  }
  return encodePngRgba(width, height, rgba);
}

const SOLID_PNG = makeSolidPng(240, 160);
const SOLID_B64 = Buffer.from(SOLID_PNG).toString("base64");

function setup(opts: {
  displays?: GuiDisplay[];
  windows?: GuiWindow[];
  nodes?: A11yNode[];
  a11yAvailable?: boolean;
  a11yActOk?: boolean;
  a11yActErrorCode?: string;
}) {
  const ops: GuiRequest[] = [];
  const tools = new Map<string, { def: ToolDef; handler: Handler }>();
  const state = {
    displays: opts.displays ?? [
      {
        id: "x11-0",
        name: "X11 :0",
        width: 240,
        height: 160,
        primary: true,
      },
    ],
    windows: opts.windows ?? [
      {
        id: "w1",
        app: "Thunar",
        title: "Files",
        x: 0,
        y: 0,
        width: 240,
        height: 160,
        focused: true,
      },
    ],
    nodes: opts.nodes ?? [],
    a11yAvailable: opts.a11yAvailable ?? true,
  };

  const transport: HelperTransport = {
    async request(req) {
      ops.push(req);
      switch (req.op) {
        case "windows":
          return {
            id: req.id,
            ok: true,
            displays: state.displays,
            windows: state.windows,
          };
        case "a11y_tree":
          return {
            id: req.id,
            ok: true,
            available: state.a11yAvailable,
            nodes: state.nodes,
          };
        case "a11y_act":
          if (opts.a11yActOk === false || opts.a11yActErrorCode !== undefined) {
            return {
              id: req.id,
              ok: false,
              error: { code: opts.a11yActErrorCode ?? "unsupported" },
            };
          }
          return { id: req.id, ok: true };
        case "screenshot":
          return {
            id: req.id,
            ok: true,
            display: "x11-0",
            width: 240,
            height: 160,
            png: SOLID_B64,
          };
        case "mouse":
          return { id: req.id, ok: true, x: req.x ?? 0, y: req.y ?? 0 };
        case "keyboard":
          return { id: req.id, ok: true };
        case "panic":
        case "resume":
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
      endpoint: "/tmp/bokybot-a11y-test/gui.sock",
      checkEndpoint: () => true,
      transport,
    },
  );

  const run = async (
    name: string,
    args: Record<string, unknown>,
    bot?: BotId,
  ): Promise<Output> => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    const out = await tool.handler(tool.def.params.parse(args), {
      callId: "call_guia11y0001" as ToolCallId,
      deviceId: "dev_guia11y0001" as DeviceId,
      ...(bot !== undefined ? { bot } : {}),
      risk: "exec",
      signal: new AbortController().signal,
      progress: () => {},
    });
    for (const img of out.images ?? []) written.push(img.path);
    return out;
  };

  return { run, ops, state };
}

describe("Host GUI accessibility, SoM/Guide overlays, and semantic actions", () => {
  test("gui_windows(mode='tree') populates RefStore, hides passwords, and shows graceful hint on empty tree", async () => {
    const empty = setup({ nodes: [], a11yAvailable: true });
    const emptyOut = await empty.run("gui_windows", { mode: "tree" });
    expect(emptyOut.status).toBe("ok");
    expect(emptyOut.output).toContain("gui_screenshot(annotate=true)");

    const rich = setup({
      nodes: [
        {
          role: "button",
          name: "Open",
          windowApp: "Thunar",
          bounds: { x: 20, y: 20, width: 60, height: 24 },
          backendHandle: {
            kind: "atspi",
            busName: "org.app",
            objectPath: "/open",
          },
          source: "atspi",
        },
        {
          role: "password_text",
          name: "PIN",
          isPassword: true,
          value: "123456",
          windowApp: "Thunar",
          bounds: { x: 20, y: 60, width: 120, height: 24 },
          source: "atspi",
        },
      ],
    });
    const out = await rich.run("gui_windows", { mode: "tree" });
    expect(out.status).toBe("ok");
    expect(out.output).toContain('[e1] button "Open"');
    expect(out.output).toContain("password, value redacted");
    expect(out.output).not.toContain("123456");
  });

  test("gui_screenshot(annotate=true) fetches fresh a11y snapshot (or 200px grid when empty) and respects screenshotGuard", async () => {
    // Empty tree -> 200px coordinate grid fallback.
    const empty = setup({ nodes: [] });
    const gridShot = await empty.run("gui_screenshot", { annotate: true });
    expect(gridShot.status).toBe("ok");
    expect(gridShot.output).toContain("200px coordinate grid");
    const gridBytes = readFileSync(gridShot.images?.[0]?.path ?? "");
    const decodedGrid = decodePngRgba(gridBytes);
    expect(decodedGrid.ok).toBe(true);
    expect(
      Buffer.compare(Buffer.from(gridBytes), Buffer.from(SOLID_PNG)),
    ).not.toBe(0);

    // Non-empty tree without prior gui_windows call -> fetches fresh snapshot & annotates 1 ref!
    const h = setup({
      nodes: [
        {
          role: "button",
          name: "Save",
          windowApp: "Thunar",
          bounds: { x: 30, y: 30, width: 80, height: 30 },
          source: "atspi",
        },
      ],
    });
    const somShot = await h.run("gui_screenshot", { annotate: true });
    expect(somShot.status).toBe("ok");
    expect(somShot.output).toContain("annotated 1 refs");
    expect(somShot.output).not.toContain("saved to");
    expect(somShot.images?.[0]?.path).toBeDefined();
    expect(h.ops.map((o) => o.op)).toEqual([
      "windows",
      "a11y_tree",
      "screenshot",
    ]);

    // When a second control appears, next annotate=true stamps fresh 2 refs (not stale 1).
    h.state.nodes = [
      ...h.state.nodes,
      {
        role: "button",
        name: "Cancel",
        windowApp: "Thunar",
        bounds: { x: 130, y: 30, width: 80, height: 30 },
        source: "atspi",
      },
    ];
    const freshSom = await h.run("gui_screenshot", { annotate: true });
    expect(freshSom.status).toBe("ok");
    expect(freshSom.output).toContain("annotated 2 refs");

    const guideShot = await h.run("gui_screenshot", { guideRef: "e1" });
    expect(guideShot.status).toBe("ok");
    expect(guideShot.output).toContain("guided [e1]");

    // Protected app on screen blocks gui_screenshot(annotate=true) before a11y_tree or screenshot!
    h.ops.length = 0;
    h.state.windows = [
      ...h.state.windows,
      {
        id: "w_vault",
        app: "Bitwarden",
        title: "Vault",
        x: 0,
        y: 0,
        width: 100,
        height: 100,
      },
    ];
    const blocked = await h.run("gui_screenshot", { annotate: true });
    expect(blocked).toMatchObject({
      status: "error",
      error: { code: "gui_protected_app" },
    });
    expect(h.ops.map((o) => o.op)).toEqual(["windows"]);
  });

  test("multi-monitor setups preserve controls on secondary monitors (x >= 1920 or x < 0)", async () => {
    const h = setup({
      displays: [
        {
          id: "d1",
          name: "DP-1",
          width: 1920,
          height: 1080,
          primary: true,
        },
        {
          id: "d2",
          name: "DP-2",
          width: 1920,
          height: 1080,
          primary: false,
        },
      ],
      windows: [
        {
          id: "w1",
          app: "Thunar",
          title: "Files",
          x: 2000,
          y: 100,
          width: 800,
          height: 600,
          focused: true,
        },
      ],
      nodes: [
        {
          role: "button",
          name: "Right Monitor Button",
          windowApp: "Thunar",
          bounds: { x: 2100, y: 150, width: 100, height: 32 },
          source: "atspi",
        },
        {
          role: "button",
          name: "Left Monitor Button",
          windowApp: "Thunar",
          bounds: { x: -400, y: 150, width: 100, height: 32 },
          source: "atspi",
        },
      ],
    });

    const out = await h.run("gui_windows", { mode: "tree" });
    expect(out.status).toBe("ok");
    expect(out.output).toContain('button "Right Monitor Button"');
    expect(out.output).toContain('button "Left Monitor Button"');
  });

  test("GUI RefStore scopes snapshots per bot so different bots never share refs", async () => {
    const h = setup({
      nodes: [
        {
          role: "button",
          name: "Bot A Action",
          windowApp: "Thunar",
          bounds: { x: 40, y: 40, width: 80, height: 30 },
          backendHandle: {
            kind: "atspi",
            busName: "org.app",
            objectPath: "/a",
          },
          source: "atspi",
        },
      ],
    });
    const botA = "bot_alpha0001" as BotId;
    const botB = "bot_beta00002" as BotId;

    const snapA = await h.run("gui_windows", { mode: "tree" }, botA);
    expect(snapA.status).toBe("ok");
    expect(snapA.output).toContain('[e1] button "Bot A Action"');

    // Bot B cannot resolve Bot A's [e1].
    const clickB = await h.run(
      "gui_mouse",
      { action: "click", ref: "e1", invoke: "semantic" },
      botB,
    );
    expect(clickB).toMatchObject({
      status: "error",
      error: { code: "unknown_ref" },
    });

    // Bot A can still invoke its own [e1].
    const clickA = await h.run(
      "gui_mouse",
      { action: "click", ref: "e1", invoke: "semantic" },
      botA,
    );
    expect(clickA.status).toBe("ok");
  });

  test("gui_mouse(action='guide') is read-only with ZERO pointer injection", async () => {
    const h = setup({
      nodes: [
        {
          role: "button",
          name: "Submit",
          windowApp: "Thunar",
          bounds: { x: 40, y: 40, width: 80, height: 30 },
          backendHandle: {
            kind: "atspi",
            busName: "org.app",
            objectPath: "/submit",
          },
          source: "atspi",
        },
      ],
    });
    await h.run("gui_windows", { mode: "tree" });
    h.ops.length = 0;

    const guided = await h.run("gui_mouse", { action: "guide", ref: "e1" });
    expect(guided.status).toBe("ok");
    expect(guided.output).toContain("no pointer moved");
    expect(guided.images).toHaveLength(1);
    expect(h.ops.some((o) => o.op === "mouse")).toBe(false);
    expect(h.ops.some((o) => o.op === "a11y_act")).toBe(false);
  });

  test("gui_mouse(ref) honors invoke='semantic' (cursorless), 'auto' fallback, and 'pointer'", async () => {
    const node: A11yNode = {
      role: "button",
      name: "Run",
      windowApp: "Thunar",
      bounds: { x: 40, y: 40, width: 80, height: 30 },
      backendHandle: { kind: "atspi", busName: "org.app", objectPath: "/run" },
      source: "atspi",
    };

    // Semantic mode: cursorless a11y_act, zero mouse ops.
    const sem = setup({ nodes: [node] });
    await sem.run("gui_windows", { mode: "tree" });
    sem.ops.length = 0;
    const semOut = await sem.run("gui_mouse", {
      action: "click",
      ref: "e1",
      invoke: "semantic",
    });
    expect(semOut.status).toBe("ok");
    expect(semOut.output).toContain("cursorless");
    expect(sem.ops.filter((o) => o.op === "a11y_act")).toHaveLength(1);
    expect(sem.ops.filter((o) => o.op === "mouse")).toHaveLength(0);

    // Semantic mode fails closed if a11y_act is unsupported (no pointer fallback).
    const semFail = setup({ nodes: [node], a11yActOk: false });
    await semFail.run("gui_windows", { mode: "tree" });
    semFail.ops.length = 0;
    const semFailOut = await semFail.run("gui_mouse", {
      action: "click",
      ref: "e1",
      invoke: "semantic",
    });
    expect(semFailOut.status).toBe("error");
    expect(semFail.ops.filter((o) => o.op === "mouse")).toHaveLength(0);

    // Auto mode falls back to pointer click at live center when a11y_act is unsupported.
    const auto = setup({ nodes: [node], a11yActOk: false });
    await auto.run("gui_windows", { mode: "tree" });
    auto.ops.length = 0;
    const autoOut = await auto.run("gui_mouse", {
      action: "click",
      ref: "e1",
      invoke: "auto",
    });
    expect(autoOut.status).toBe("ok");
    const mouseOp = auto.ops.find((o) => o.op === "mouse");
    expect(mouseOp).toMatchObject({
      op: "mouse",
      action: "click",
      x: 80,
      y: 55,
    });
  });

  test("gui_keyboard(ref) uses semantic SetTextContents and NEVER echoes typed text", async () => {
    const h = setup({
      nodes: [
        {
          role: "textbox",
          name: "Search",
          windowApp: "Thunar",
          bounds: { x: 20, y: 20, width: 150, height: 28 },
          backendHandle: {
            kind: "atspi",
            busName: "org.app",
            objectPath: "/search",
          },
          source: "atspi",
        },
      ],
    });
    await h.run("gui_windows", { mode: "tree" });
    h.ops.length = 0;

    const out = await h.run("gui_keyboard", {
      action: "type",
      ref: "e1",
      text: "super-secret-query",
      invoke: "semantic",
    });
    expect(out.status).toBe("ok");
    expect(out.output).toBe("typed 18 characters");
    expect(out.output).not.toContain("super-secret-query");
    expect(h.ops.filter((o) => o.op === "a11y_act")).toHaveLength(1);
    expect(h.ops.filter((o) => o.op === "keyboard")).toHaveLength(0);
  });
});
