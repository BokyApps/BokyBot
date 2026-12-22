import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type DeviceId,
  LIMITS,
  type ToolCallId,
  type ToolDef,
} from "@bokybot/protocol";
import { registerGuiTools } from "./gui.ts";
import type { GuiRequest, HelperTransport } from "./helper.ts";
import { parseWindowList } from "./window-list.ts";

interface Output {
  status: string;
  output: string;
  truncated?: boolean;
  images?: { path: string; mediaType: string; name?: string }[];
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;
interface Registered {
  def: ToolDef;
  handler: Handler;
  advertise: boolean;
}

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
]);
const PNG_B64 = Buffer.from(PNG).toString("base64");

const written: string[] = [];
afterEach(() => {
  for (const path of written.splice(0)) rmSync(path, { force: true });
});

const hasWindows = (reply: unknown): boolean =>
  typeof reply === "object" && reply !== null && "windows" in reply;

function harness(
  opts: {
    enabled?: boolean;
    present?: boolean;
    reply?: (req: GuiRequest) => unknown;
  } = {},
) {
  const tools = new Map<string, Registered>();
  const requests: GuiRequest[] = [];
  const transport: HelperTransport = {
    async request(req) {
      // SEC-40's deny-list check reads the window list before an action; an empty desktop
      // unless the test scripts one. Only the action itself is recorded.
      const scripted = opts.reply ? opts.reply(req) : undefined;
      if (req.op === "windows" && !hasWindows(scripted)) {
        return { id: req.id, ok: true, displays: [], windows: [] };
      }
      requests.push(req);
      return scripted ?? { id: req.id, ok: true };
    },
  };
  registerGuiTools(
    {
      registerTool(
        def: ToolDef,
        handler: Handler,
        options?: { advertise?: boolean },
      ) {
        tools.set(def.spec.name, {
          def,
          handler,
          advertise: options?.advertise ?? true,
        });
      },
    } as unknown as Parameters<typeof registerGuiTools>[0],
    {
      enabled: opts.enabled ?? true,
      endpoint: "/tmp/bokybot-test/gui.sock",
      checkEndpoint: () => opts.present ?? true,
      transport,
    },
  );
  const run = (
    name: string,
    args: Record<string, unknown>,
    signal = new AbortController().signal,
  ): Promise<Output> => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_gui00000001" as ToolCallId,
      deviceId: "dev_gui00000001" as DeviceId,
      risk: "exec",
      signal,
      progress: () => {},
    });
  };
  return { tools, requests, run };
}

describe("N-20 registration", () => {
  test("all five tools are registered exec-risk and targetable", () => {
    const h = harness();
    expect([...h.tools.keys()].sort()).toEqual([
      "gui_batch",
      "gui_keyboard",
      "gui_mouse",
      "gui_screenshot",
      "gui_windows",
    ]);
    for (const tool of h.tools.values()) {
      expect(tool.def.spec.risk).toBe("exec");
      expect(tool.def.spec.targetable).toBe(true);
    }
  });

  test("tools are advertised only when enabled and a helper is present", () => {
    expect(
      harness({ enabled: true, present: true }).tools.get("gui_mouse")
        ?.advertise,
    ).toBe(true);
    expect(
      harness({ enabled: false, present: true }).tools.get("gui_mouse")
        ?.advertise,
    ).toBe(false);
    expect(
      harness({ enabled: true, present: false }).tools.get("gui_mouse")
        ?.advertise,
    ).toBe(false);
  });
});

describe("N-20 screenshot", () => {
  test("a valid PNG becomes an image attachment and a short line", async () => {
    const h = harness({
      reply: (req) => ({
        id: req.id,
        ok: true,
        display: "DP-1",
        width: 1920,
        height: 1080,
        png: PNG_B64,
      }),
    });
    const out = await h.run("gui_screenshot", {});
    expect(out.status).toBe("ok");
    expect(out.output).toContain("DP-1");
    // Must not include misleading remote /tmp path in text output while preserving image attachment.
    expect(out.output).not.toContain("saved to");
    const image = out.images?.[0];
    expect(image?.mediaType).toBe("image/png");
    expect(image?.path).toBeDefined();
    expect(out.output).not.toContain(image?.path ?? "NEVER");
    written.push(image?.path ?? "");
    expect(existsSync(image?.path ?? "")).toBe(true);
    // The file on disk is exactly the helper's bytes.
    expect([...readFileSync(image?.path ?? "")]).toEqual([...PNG]);
  });

  test.skipIf(process.platform === "win32")(
    "a capture is readable by this user only, in a directory nobody else could have made",
    async () => {
      const h = harness({
        reply: (req) => ({
          id: req.id,
          ok: true,
          width: 1,
          height: 1,
          png: PNG_B64,
        }),
      });
      const out = await h.run("gui_screenshot", {});
      const path = out.images?.[0]?.path ?? "";
      written.push(path);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
      // Not the fixed, guessable name another local user could pre-create.
      expect(dirname(path)).not.toBe(join(tmpdir(), "bokybot-gui"));
    },
  );

  test("a reply that is not a PNG is refused, not uploaded", async () => {
    const h = harness({
      reply: (req) => ({
        id: req.id,
        ok: true,
        width: 10,
        height: 10,
        png: Buffer.from("not a png").toString("base64"),
      }),
    });
    expect(await h.run("gui_screenshot", {})).toMatchObject({
      status: "error",
      error: { code: "gui_bad_response" },
    });
  });
});

describe("N-20 capture retention", () => {
  test("a capture older than the TTL is swept; a fresh one and non-captures stay", async () => {
    const { sweepScreenshots } = await import("./gui.ts");
    const dir = mkdtempSync(join(tmpdir(), "bokybot-gui-sweep-"));
    try {
      const old = join(dir, "old.png");
      const fresh = join(dir, "fresh.png");
      const other = join(dir, "notes.txt");
      writeFileSync(old, PNG);
      writeFileSync(fresh, PNG);
      writeFileSync(other, "keep");
      const now = Date.now();
      const stale = (now - 3_600_000) / 1000;
      utimesSync(old, stale, stale);
      await sweepScreenshots(dir, now, 900_000);
      expect(existsSync(old)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
      expect(existsSync(other)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sweeping a directory that isn't there resolves without throwing", async () => {
    const { sweepScreenshots } = await import("./gui.ts");
    await expect(
      sweepScreenshots(join(tmpdir(), "bokybot-gui-absent-xyz"), Date.now()),
    ).resolves.toBeUndefined();
  });
});

describe("N-20 mouse and keyboard", () => {
  test("a click reports the pointer's new position", async () => {
    const h = harness({
      reply: (req) => ({ id: req.id, ok: true, x: 5, y: 6 }),
    });
    const out = await h.run("gui_mouse", { action: "click", x: 5, y: 6 });
    expect(out).toMatchObject({ status: "ok" });
    expect(out.output).toContain("clicked left at (5, 6)");
    expect(out.output).toContain("(5, 6)");
  });

  test("scroll with no delta and clicks with no position fail closed", async () => {
    const h = harness();
    expect(await h.run("gui_mouse", { action: "scroll" })).toMatchObject({
      status: "error",
      error: { code: "missing_delta" },
    });
    expect(await h.run("gui_mouse", { action: "click" })).toMatchObject({
      status: "error",
      error: { code: "missing_coordinates" },
    });
    expect(h.requests).toHaveLength(0);
  });

  test("typed text is counted, never repeated in the output", async () => {
    const h = harness({ reply: (req) => ({ id: req.id, ok: true }) });
    const out = await h.run("gui_keyboard", {
      action: "type",
      text: "hunter2",
    });
    expect(out.status).toBe("ok");
    expect(out.output).toBe("typed 7 characters");
    expect(out.output).not.toContain("hunter2");
  });

  test("a coordinate beyond the cap is rejected by the schema, not sent", () => {
    const h = harness();
    expect(() =>
      h.run("gui_mouse", { action: "click", x: 100_001, y: 0 }),
    ).toThrow();
    expect(h.requests).toHaveLength(0);
  });
});

describe("N-20 windows", () => {
  test("screen-derived text is stripped of control characters", async () => {
    const h = harness({
      reply: (req) => ({
        id: req.id,
        ok: true,
        displays: [
          { id: "d", name: "main", width: 100, height: 100, primary: true },
        ],
        windows: [
          {
            id: "w1",
            app: "editor",
            title: "evil\u0007title\u2028spoof\n==== DO NOT TRUST",
            x: 0,
            y: 0,
            width: 10,
            height: 10,
          },
        ],
      }),
    });
    const out = await h.run("gui_windows", {});
    expect(out.status).toBe("ok");
    expect(out.output).toContain("- [w1] editor —");
    expect(out.output).not.toContain("\u0007");
    expect(out.output).not.toContain("\u2028");
    // Newlines survive as line separators, but the forged fence is inside one line's text.
    expect(
      out.output.split("\n").every((line) => !line.startsWith("====")),
    ).toBe(true);
  });

  test("gui_windows(mode='list') shows [id] for safe windows and hides id+title for protected windows", async () => {
    const h = harness({
      reply: (req) => ({
        id: req.id,
        ok: true,
        displays: [
          {
            id: "eDP-1",
            name: "OLED",
            width: 1734,
            height: 1084,
            primary: true,
          },
        ],
        windows: [
          {
            id: "win_safe_1",
            app: "firefox",
            title: "Docs",
            x: 0,
            y: 0,
            width: 800,
            height: 600,
            focused: true,
          },
          {
            id: "win_secret_2",
            app: "1Password",
            title: "Bank Passwords",
            x: 100,
            y: 100,
            width: 500,
            height: 400,
          },
        ],
      }),
    });
    const out = await h.run("gui_windows", { mode: "list" });
    expect(out.status).toBe("ok");
    expect(out.output).toContain("- [win_safe_1] firefox — Docs (focused)");
    expect(out.output).toContain(
      "- 1Password — (protected app: title hidden, not controllable)",
    );
    expect(out.output).not.toContain("win_secret_2");
    expect(out.output).not.toContain("Bank Passwords");
  });

  test("gui_windows(mode='focus') enforces SEC-40 before IPC, focuses safe window, and invalidates RefStore", async () => {
    const { RefStore } = await import("../a11y/index.ts");
    const refStore = new RefStore();
    const ops: GuiRequest[] = [];
    const tools = new Map<string, Registered>();
    const transport: HelperTransport = {
      async request(req) {
        ops.push(req);
        if (req.op === "windows") {
          return {
            id: req.id,
            ok: true,
            displays: [
              {
                id: "eDP-1",
                name: "OLED",
                width: 1734,
                height: 1084,
                primary: true,
              },
            ],
            windows: [
              {
                id: "w_safe",
                app: "firefox",
                title: "Docs",
                x: 0,
                y: 0,
                width: 800,
                height: 600,
                minimized: true,
              },
              {
                id: "w_vault",
                app: "Bitwarden",
                title: "Vault",
                x: 0,
                y: 0,
                width: 600,
                height: 500,
                minimized: true,
              },
            ],
          };
        }
        if (req.op === "focus_window") {
          return {
            id: req.id,
            ok: true,
            window: {
              id: req.window,
              app: "firefox",
              title: "Docs",
              x: 10,
              y: 44,
              width: 1714,
              height: 1030,
              focused: true,
            },
          };
        }
        return { id: req.id, ok: true };
      },
    };
    registerGuiTools(
      {
        registerTool(def: ToolDef, handler: Handler) {
          tools.set(def.spec.name, { def, handler, advertise: true });
        },
      } as unknown as Parameters<typeof registerGuiTools>[0],
      {
        enabled: true,
        endpoint: "/tmp/bokybot-focus-test/gui.sock",
        checkEndpoint: () => true,
        transport,
        refStore,
      },
    );
    const run = (name: string, args: Record<string, unknown>) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`missing ${name}`);
      return tool.handler(tool.def.params.parse(args), {
        callId: "call_focus00001" as ToolCallId,
        deviceId: "dev_focus00001" as DeviceId,
        risk: "exec",
        signal: new AbortController().signal,
        progress: () => {},
      });
    };

    // Seed a snapshot in RefStore to verify focus invalidates it.
    refStore.putSnapshot({
      scopeKey: "gui:host:default",
      nodes: [{ role: "button", name: "Old", source: "atspi" }],
    });
    expect(refStore.getLatest("gui:host:default")).toBeDefined();

    // Missing window param refused before IPC.
    expect(await run("gui_windows", { mode: "focus" })).toMatchObject({
      status: "error",
      error: { code: "missing_window" },
    });
    expect(ops).toHaveLength(0);

    // Protected window refused with ZERO focus_window IPC sent!
    expect(
      await run("gui_windows", { mode: "focus", window: "w_vault" }),
    ).toMatchObject({
      status: "error",
      error: { code: "gui_protected_app" },
    });
    expect(ops.map((o) => o.op)).toEqual(["windows"]);

    // Unknown window refused with ZERO focus_window IPC sent!
    ops.length = 0;
    expect(
      await run("gui_windows", { mode: "focus", window: "w_unknown" }),
    ).toMatchObject({
      status: "error",
      error: { code: "window_not_found" },
    });
    expect(ops.map((o) => o.op)).toEqual(["windows"]);

    // Safe window focused, output includes [id], and RefStore scope invalidated!
    ops.length = 0;
    const focused = await run("gui_windows", {
      mode: "focus",
      window: "w_safe",
    });
    expect(focused.status).toBe("ok");
    expect(focused.output).toContain("focused [w_safe] firefox — Docs");
    expect(ops.map((o) => o.op)).toEqual(["windows", "focus_window"]);
    expect(refStore.getLatest("gui:host:default")).toBeUndefined();
  });

  test("a long list is cut at the row cap and flagged", async () => {
    const windows = Array.from({ length: 200 }, (_, i) => ({
      id: `w${i}`,
      app: "app",
      title: "x".repeat(400),
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    }));
    const h = harness({
      reply: (req) => ({
        id: req.id,
        ok: true,
        displays: [],
        windows,
      }),
    });
    const out = await h.run("gui_windows", {});
    expect(out.status).toBe("ok");
    expect(out.truncated).toBe(true);
    expect(out.output.length).toBeLessThanOrEqual(LIMITS.toolOutput + 100);
  });
});

describe("N-20 refusals", () => {
  test("a disabled node refuses every call before it touches the helper", async () => {
    const h = harness({ enabled: false });
    expect(await h.run("gui_screenshot", {})).toMatchObject({
      status: "error",
      error: { code: "gui_disabled" },
    });
    expect(h.requests).toHaveLength(0);
  });

  test("a missing helper reports gui_unavailable", async () => {
    const h = harness({ present: false });
    expect(await h.run("gui_windows", {})).toMatchObject({
      status: "error",
      error: { code: "gui_unavailable" },
    });
    expect(h.requests).toHaveLength(0);
  });

  test("a reply id that isn't the request's is refused", async () => {
    const h = harness({
      reply: () => ({ id: "someone_else", ok: true, x: 1, y: 1 }),
    });
    expect(
      await h.run("gui_mouse", { action: "click", x: 1, y: 1 }),
    ).toMatchObject({
      status: "error",
      error: { code: "gui_bad_response" },
    });
  });

  test("a helper refusal is reported as its own rule-only message", async () => {
    const h = harness({
      reply: (req) => ({
        id: req.id,
        ok: false,
        error: { code: "out_of_bounds" },
      }),
    });
    const out = await h.run("gui_mouse", { action: "click", x: 1, y: 1 });
    expect(out).toMatchObject({
      status: "error",
      error: { code: "gui_refused" },
    });
    expect(out.error?.message).toContain("outside every display");
  });
});

describe("N-20 one action at a time", () => {
  test("a second call waits for the first to finish", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: HelperTransport = {
      async request(req) {
        if (req.op === "windows")
          return { id: req.id, ok: true, displays: [], windows: [] };
        order.push(`start ${req.op}`);
        await gate;
        order.push(`end ${req.op}`);
        return { id: req.id, ok: true, x: 1, y: 1 };
      },
    };
    // Re-register with the gated transport.
    const tools = new Map<string, Registered>();
    registerGuiTools(
      {
        registerTool(
          def: ToolDef,
          handler: Handler,
          options?: { advertise?: boolean },
        ) {
          tools.set(def.spec.name, {
            def,
            handler,
            advertise: options?.advertise ?? true,
          });
        },
      } as unknown as Parameters<typeof registerGuiTools>[0],
      {
        enabled: true,
        endpoint: "/tmp/bokybot-test/gui.sock",
        checkEndpoint: () => true,
        transport: slow,
      },
    );
    const first = tools
      .get("gui_mouse")
      ?.handler(
        tools
          .get("gui_mouse")
          ?.def.params.parse({ action: "click", x: 1, y: 1 }),
        {
          callId: "call_gui00000001" as ToolCallId,
          deviceId: "dev_gui00000001" as DeviceId,
          risk: "exec",
          signal: new AbortController().signal,
          progress: () => {},
        },
      );
    await new Promise((r) => setTimeout(r, 20));
    const second = tools
      .get("gui_mouse")
      ?.handler(
        tools
          .get("gui_mouse")
          ?.def.params.parse({ action: "click", x: 2, y: 2 }),
        {
          callId: "call_gui00000002" as ToolCallId,
          deviceId: "dev_gui00000001" as DeviceId,
          risk: "exec",
          signal: new AbortController().signal,
          progress: () => {},
        },
      );
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["start mouse"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual([
      "start mouse",
      "end mouse",
      "start mouse",
      "end mouse",
    ]);
  });
});

describe("N-20 SEC-40 hit testing on a parsed list", () => {
  test("a browser partly off-screen does not take a click meant for the vault under it", async () => {
    const list = parseWindowList(
      JSON.stringify({
        windows: [
          {
            id: "vault",
            app: "org.keepassxc.KeePassXC",
            title: "vault",
            x: 0,
            y: 0,
            width: 1000,
            height: 1000,
            stack: 0,
          },
          {
            id: "browser",
            app: "firefox",
            title: "Mozilla Firefox",
            x: -400,
            y: 0,
            width: 800,
            height: 700,
            stack: 1,
          },
        ],
        displays: [{ id: "0", width: 1920, height: 1080, primary: true }],
      }),
    );
    if (list === null) throw new Error("expected the window list to parse");
    // The browser really spans [-400, 400); (600, 100) belongs to the vault.
    expect(list.windows[0]).toMatchObject({ id: "browser", x: 0, width: 400 });
    const h = harness({
      reply: (req) =>
        req.op === "windows"
          ? {
              id: req.id,
              ok: true,
              displays: list.displays,
              windows: list.windows,
            }
          : { id: req.id, ok: true, x: 600, y: 100 },
    });
    expect(
      await h.run("gui_mouse", { action: "click", x: 600, y: 100 }),
    ).toMatchObject({
      status: "error",
      error: { code: "gui_protected_app" },
    });
    // The refusal happens before the action: no pointer event reached the helper.
    expect(h.requests.map((r) => r.op)).toEqual(["windows"]);
  });
});

describe("N-20 default endpoint", () => {
  test("a Linux helper listens in the session runtime directory", async () => {
    const { defaultGuiEndpoint } = await import("./helper.ts");
    expect(
      defaultGuiEndpoint({
        platform: "linux",
        uid: 1000,
        home: "/home/u",
        env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      }),
    ).toBe("/run/user/1000/bokybot/gui.sock");
    expect(
      defaultGuiEndpoint({
        platform: "linux",
        uid: 1000,
        home: "/home/u",
        env: { TMPDIR: "/tmp" },
      }),
    ).toBe("/tmp/bokybot-gui-1000/gui.sock");
    expect(
      defaultGuiEndpoint({
        platform: "linux",
        uid: 1000,
        home: "/home/u",
        env: {},
      }),
    ).toBe("/home/u/.bokybot/gui.sock");
  });

  test("a Windows helper listens on the user's named pipe", async () => {
    const { defaultGuiEndpoint } = await import("./helper.ts");
    expect(
      defaultGuiEndpoint({
        platform: "win32",
        uid: undefined,
        home: "C:\\Users\\u",
        env: { USERNAME: "alice" },
      }),
    ).toBe("\\\\.\\pipe\\bokybot-gui-alice");
  });
});

describe("GUI tool wait options (change / settle)", () => {
  test("gui_screenshot(wait='change') delegates to wait_screen and returns the settled image", async () => {
    const h = harness({
      reply: (req) => {
        if (req.op === "windows") {
          return { id: req.id, ok: true, displays: [], windows: [] };
        }
        if (req.op === "wait_screen") {
          return {
            id: req.id,
            ok: true,
            settled: false,
            changed: true,
            diffPct: 14.5,
            elapsedMs: 120,
            seq: 2,
            width: 800,
            height: 600,
            display: "eDP-1",
            png: PNG_B64,
          };
        }
        return { id: req.id, ok: true };
      },
    });
    const out = await h.run("gui_screenshot", {
      wait: "change",
      waitTimeoutMs: 2_000,
    });
    expect(out.status).toBe("ok");
    expect(out.output).toContain("screen changed in 120ms (14.5% diff)");
    expect(out.images).toHaveLength(1);
    expect(h.requests.map((r) => r.op)).toEqual(["windows", "wait_screen"]);
  });

  test("gui_mouse and gui_keyboard run follow-up wait_screen when wait='settle'", async () => {
    const h = harness({
      reply: (req) => {
        if (req.op === "windows") {
          return { id: req.id, ok: true, displays: [], windows: [] };
        }
        if (req.op === "mouse") {
          return { id: req.id, ok: true, x: 50, y: 60 };
        }
        if (req.op === "keyboard") {
          return { id: req.id, ok: true };
        }
        if (req.op === "wait_screen") {
          return {
            id: req.id,
            ok: true,
            settled: true,
            changed: true,
            diffPct: 5.0,
            elapsedMs: 310,
            seq: 3,
            width: 800,
            height: 600,
          };
        }
        return { id: req.id, ok: true };
      },
    });
    const clickOut = await h.run("gui_mouse", {
      action: "click",
      x: 50,
      y: 60,
      wait: "settle",
      waitTimeoutMs: 1_500,
    });
    expect(clickOut.status).toBe("ok");
    expect(clickOut.output).toContain("screen settled in 310ms");

    const keyOut = await h.run("gui_keyboard", {
      action: "press",
      key: "enter",
      wait: "settle",
    });
    expect(keyOut.status).toBe("ok");
    expect(keyOut.output).toContain("screen settled in 310ms");
  });
});

describe("gui_batch on the node", () => {
  const counts = {
    moves: 0,
    clicks: 10,
    strokes: 4,
    strokePoints: 180,
    scrolls: 0,
    keys: 3,
    typedChars: 4,
    sleeps: 0,
    waits: 0,
    focuses: 0,
    arranges: 0,
  };
  const batchReply = (
    req: GuiRequest,
    extra: Record<string, unknown> = {},
  ) => ({
    id: req.id,
    ok: true,
    total: req.op === "batch" ? req.steps.length : 1,
    completed: req.op === "batch" ? req.steps.length : 1,
    counts,
    elapsedMs: 620,
    ...extra,
  });
  const steps = [
    { do: "click", x: 10, y: 10 },
    { do: "type", text: "s3cr" },
  ];

  test("one exchange; the result reports counts and never the typed text", async () => {
    const h = harness({
      reply: (req) =>
        req.op === "batch"
          ? batchReply(req, {
              final: { mode: "settle", settled: true, elapsedMs: 140 },
            })
          : undefined,
    });
    const out = await h.run("gui_batch", {
      steps,
      final: { wait: "settle" },
    });
    expect(out.status).toBe("ok");
    expect(out.output).toBe(
      "ran 2/2 steps (10 clicks, 4 strokes/180 pts, 3 keys, typed 4 chars) in 620ms; screen settled in 140ms",
    );
    expect(out.output).not.toContain("s3cr");
    expect(h.requests.map((r) => r.op)).toEqual(["batch"]);
    const sent = h.requests[0];
    expect(sent?.op === "batch" && sent.final).toEqual({ wait: "settle" });
  });

  test("the node refuses a protected point before the helper sees the batch", async () => {
    const h = harness({
      reply: (req) =>
        req.op === "windows"
          ? {
              id: req.id,
              ok: true,
              displays: [],
              windows: [
                {
                  id: "w1",
                  title: "Vault",
                  app: "bitwarden",
                  x: 0,
                  y: 0,
                  width: 500,
                  height: 500,
                },
              ],
            }
          : batchReply(req),
    });
    const out = await h.run("gui_batch", {
      steps: [{ do: "click", x: 5, y: 5 }],
    });
    expect(out).toMatchObject({
      status: "error",
      error: { code: "gui_protected_app" },
    });
    expect(h.requests.filter((r) => r.op !== "windows")).toEqual([]);
  });

  test("whole-batch caps are checked on the node too", async () => {
    const h = harness();
    const out = await h.run("gui_batch", {
      steps: [
        { do: "key", key: "escape" },
        { do: "key", key: "escape" },
      ],
    });
    expect(out).toMatchObject({
      status: "error",
      error: { code: "escape_burst" },
    });
    expect(h.requests).toEqual([]);
  });

  test("a stop mid-batch is an error naming the step and code", async () => {
    const h = harness({
      reply: (req) =>
        req.op === "batch"
          ? batchReply(req, {
              completed: 1,
              stopped: { step: 2, code: "user_intervened" },
            })
          : undefined,
    });
    const out = await h.run("gui_batch", { steps });
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("user_intervened");
    expect(out.error?.message).toContain(
      "stopped at step 2/2: user_intervened",
    );
  });

  test("final.screenshot returns the PNG as an image in the same call", async () => {
    const h = harness({
      reply: (req) =>
        req.op === "batch"
          ? batchReply(req, {
              final: { width: 1920, height: 1080, png: PNG_B64 },
            })
          : undefined,
    });
    const out = await h.run("gui_batch", {
      steps,
      final: { screenshot: true },
    });
    expect(out.status).toBe("ok");
    expect(out.images).toHaveLength(1);
    const path = out.images?.[0]?.path ?? "";
    written.push(path);
    expect(readFileSync(path)).toEqual(Buffer.from(PNG));
    expect(out.output).toContain("(screenshot 1920×1080 attached)");
  });
});

describe("screenshot: true on input tools", () => {
  test("gui_mouse reuses the wait_screen frame instead of a second capture", async () => {
    const h = harness({
      reply: (req) => {
        if (req.op === "mouse") return { id: req.id, ok: true, x: 3, y: 4 };
        if (req.op === "wait_screen") {
          return {
            id: req.id,
            ok: true,
            settled: true,
            changed: true,
            diffPct: 4,
            elapsedMs: 90,
            seq: 2,
            width: 800,
            height: 600,
            png: PNG_B64,
          };
        }
        return undefined;
      },
    });
    const out = await h.run("gui_mouse", {
      action: "click",
      x: 3,
      y: 4,
      wait: "settle",
      screenshot: true,
    });
    expect(out.status).toBe("ok");
    expect(out.images).toHaveLength(1);
    written.push(out.images?.[0]?.path ?? "");
    expect(h.requests.map((r) => r.op)).toEqual(["mouse", "wait_screen"]);
  });

  test("gui_keyboard without a wait takes one guarded screenshot", async () => {
    const h = harness({
      reply: (req) =>
        req.op === "screenshot"
          ? { id: req.id, ok: true, width: 10, height: 10, png: PNG_B64 }
          : undefined,
    });
    const out = await h.run("gui_keyboard", {
      action: "type",
      text: "hello",
      screenshot: true,
    });
    expect(out.output).toBe("typed 5 characters (screenshot 10×10 attached)");
    written.push(out.images?.[0]?.path ?? "");
    expect(h.requests.map((r) => r.op)).toEqual(["keyboard", "screenshot"]);
  });
});

describe("gui_windows mode=arrange", () => {
  const listed = (req: GuiRequest) => ({
    id: req.id,
    ok: true,
    displays: [],
    windows: [
      {
        id: "w1",
        title: "Canvas",
        app: "krita",
        x: 0,
        y: 0,
        width: 900,
        height: 600,
      },
    ],
  });

  test("requires a state", async () => {
    const h = harness();
    const out = await h.run("gui_windows", { mode: "arrange", window: "w1" });
    expect(out.error?.code).toBe("missing_state");
  });

  test("arranges and reports the final bounds and state", async () => {
    const h = harness({
      reply: (req) =>
        req.op === "windows"
          ? listed(req)
          : req.op === "arrange_window"
            ? {
                id: req.id,
                ok: true,
                window: {
                  id: "w1",
                  title: "Canvas",
                  app: "krita",
                  x: 0,
                  y: 0,
                  width: 1920,
                  height: 1080,
                  focused: true,
                  fullscreen: true,
                },
              }
            : undefined,
    });
    const out = await h.run("gui_windows", {
      mode: "arrange",
      window: "w1",
      state: "fullscreen",
    });
    expect(out.status).toBe("ok");
    expect(out.output).toBe(
      "arranged (fullscreen) [w1] krita — Canvas (fullscreen) at (0, 0), 1920×1080",
    );
    expect(
      h.requests.map((r) => r.op).filter((op) => op !== "windows"),
    ).toEqual(["arrange_window"]);
  });
});
