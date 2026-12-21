import { describe, expect, test } from "bun:test";
import type { DesktopBoxId } from "@bokybot/protocol";
import { BOX_A11Y_SCRIPT, boxA11yArgv, boxName } from "./argv.ts";
import {
  actBoxSemantic,
  captureBoxSnapshot,
  MAX_BOX_A11Y_STDOUT_BYTES,
  parseBoxA11yActResult,
  parseBoxA11ySnapshot,
} from "./box-a11y.ts";
import type { DesktopManager } from "./manager.ts";

const BOX = "dsb_abcdefghijklmnopqrstuvwxyz" as DesktopBoxId;
const encoder = new TextEncoder();

describe("boxA11yArgv", () => {
  test("executes fixed python script as abc with literal opJson and zero shell interpolation", () => {
    const payload = JSON.stringify({
      op: "act",
      handle: { appIndex: 0, path: [0, 1] },
      kind: "type",
      text: "$(rm -rf /) ; `whoami`",
    });
    const argv = boxA11yArgv(BOX, ":1", payload);
    expect(argv.slice(0, 8)).toEqual([
      "exec",
      "--user",
      "abc",
      boxName(BOX),
      "env",
      "HOME=/config",
      "DISPLAY=:1",
      "python3",
    ]);
    expect(argv[8]).toBe("-c");
    expect(argv[9]).toBe(BOX_A11Y_SCRIPT);
    expect(argv[10]).toBe(payload);
    expect(argv).toHaveLength(11);
    expect(BOX_A11Y_SCRIPT).toContain("ATSPI_PW_ROLE = 40");
    expect(BOX_A11Y_SCRIPT).toContain("PASSWORD_TEXT");
    expect(BOX_A11Y_SCRIPT).not.toContain("ATSPI_PW_ROLE = 42");
    expect(BOX_A11Y_SCRIPT).toContain("/config/.dbus/session-bus/*");
    expect(BOX_A11Y_SCRIPT).toContain("select_child");
    expect(BOX_A11Y_SCRIPT).toContain("line.split(None, 9)");
    expect(BOX_A11Y_SCRIPT).not.toContain("comp.grab_focus(): return res(True");
  });

  test("rejects malformed box id, display, empty, null-byte, or oversized payloads", () => {
    expect(() => boxA11yArgv("dsb_bad!", ":1", '{"op":"snapshot"}')).toThrow();
    expect(() => boxA11yArgv(BOX, ":1;id", '{"op":"snapshot"}')).toThrow();
    expect(() => boxA11yArgv(BOX, ":1", "")).toThrow();
    expect(() => boxA11yArgv(BOX, ":1", "a\0b")).toThrow();
    expect(() => boxA11yArgv(BOX, ":1", "x".repeat(70_000))).toThrow();
  });
});

describe("parseBoxA11ySnapshot", () => {
  test("parses AT-SPI2 nodes, strips password values, cleans spoofing chars, and applies redactor", () => {
    const raw = {
      ok: true,
      backend: "atspi",
      viewport: { width: 1280, height: 720 },
      windows: [
        {
          id: "w1",
          app: "Chromium",
          title: "Login\u202ePage secret-token",
          focused: true,
          bounds: { x: 0, y: 0, width: 1280, height: 720 },
        },
      ],
      nodes: [
        {
          role: "push button",
          name: "Sign in\u200b",
          windowId: "w1",
          windowApp: "Chromium",
          windowTitle: "Login",
          depth: 2,
          interactive: true,
          bounds: { x: 100, y: 200, width: 120, height: 40 },
          backendHandle: {
            kind: "box-atspi",
            appIndex: 0,
            path: [0, 3],
            windowId: "w1",
          },
          actionsSupported: ["click", "focus"],
          source: "atspi",
        },
        {
          role: "password text",
          name: "Password",
          value: "super-secret-password",
          windowId: "w1",
          depth: 2,
          interactive: true,
          bounds: { x: 100, y: 120, width: 200, height: 32 },
          source: "atspi",
        },
        {
          role: "entry",
          name: "Token",
          value: "Bearer secret-token",
          windowId: "w1",
          depth: 2,
          interactive: true,
          bounds: { x: 100, y: 80, width: 200, height: 32 },
          source: "atspi",
        },
        {
          role: "button",
          name: "Offscreen trap",
          windowId: "w1",
          depth: 2,
          interactive: true,
          bounds: { x: 5000, y: 5000, width: 50, height: 50 },
          source: "atspi",
        },
        {
          role: "button",
          name: "Hidden trap",
          hidden: true,
          windowId: "w1",
          depth: 2,
          interactive: true,
          bounds: { x: 10, y: 10, width: 50, height: 50 },
          source: "atspi",
        },
      ],
    };

    const parsed = parseBoxA11ySnapshot(encoder.encode(JSON.stringify(raw)), {
      redact: (s) => s.replaceAll("secret-token", "[REDACTED]"),
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.backend).toBe("atspi");
    expect(parsed.windows[0]?.title).toBe("LoginPage [REDACTED]");
    expect(parsed.nodes).toHaveLength(3);
    expect(parsed.nodes[0]?.role).toBe("button");
    expect(parsed.nodes[0]?.name).toBe("Sign in");
    expect(parsed.nodes[1]?.role).toBe("password_text");
    expect(parsed.nodes[1]?.isPassword).toBe(true);
    expect(parsed.nodes[1]?.value).toBeUndefined();
    expect(parsed.nodes[2]?.value).toBe("Bearer [REDACTED]");
  });

  test("handles X11 fallback payload cleanly", () => {
    const raw = {
      ok: true,
      backend: "x11",
      windows: [
        {
          id: "w1",
          handle: "0x01200003",
          app: "Xfce4-terminal",
          title: "Terminal",
          focused: true,
          bounds: { x: 10, y: 20, width: 800, height: 600 },
        },
      ],
      nodes: [
        {
          role: "window",
          name: "Terminal",
          windowId: "w1",
          windowApp: "Xfce4-terminal",
          windowTitle: "Terminal",
          bounds: { x: 10, y: 20, width: 800, height: 600 },
          focused: true,
          interactive: false,
          source: "atspi",
        },
      ],
    };
    const parsed = parseBoxA11ySnapshot(encoder.encode(JSON.stringify(raw)));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.backend).toBe("x11");
    expect(parsed.windows).toHaveLength(1);
    expect(parsed.nodes).toHaveLength(1);
  });

  test("enforces 512 KiB stdout cap and strict JSON/Zod validation", () => {
    const tooBig = new Uint8Array(MAX_BOX_A11Y_STDOUT_BYTES + 1);
    expect(parseBoxA11ySnapshot(tooBig)).toMatchObject({
      ok: false,
      code: "stdout_too_large",
    });
    expect(parseBoxA11ySnapshot(encoder.encode("not json"))).toMatchObject({
      ok: false,
      code: "invalid_payload",
    });
    expect(
      parseBoxA11ySnapshot(encoder.encode('{"ok":"yes","backend":"bogus"}')),
    ).toMatchObject({
      ok: false,
      code: "invalid_payload",
    });
  });
});

describe("parseBoxA11yActResult and manager wrappers", () => {
  test("parses acted true/false and rejects oversized or invalid payloads", () => {
    expect(
      parseBoxA11yActResult(
        encoder.encode(
          JSON.stringify({
            acted: true,
            bounds: { x: 1, y: 2, width: 30, height: 40 },
          }),
        ),
      ),
    ).toEqual({
      acted: true,
      bounds: { x: 1, y: 2, width: 30, height: 40 },
    });
    expect(
      parseBoxA11yActResult(
        encoder.encode(
          JSON.stringify({ acted: false, reason: "unsupported_action" }),
        ),
      ),
    ).toEqual({ acted: false, reason: "unsupported_action" });
    expect(
      parseBoxA11yActResult(new Uint8Array(MAX_BOX_A11Y_STDOUT_BYTES + 1)),
    ).toEqual({ acted: false, reason: "stdout_too_large" });
    expect(parseBoxA11yActResult(encoder.encode("{"))).toEqual({
      acted: false,
      reason: "invalid_payload",
    });
  });

  test("captureBoxSnapshot and actBoxSemantic report exec failures cleanly", async () => {
    const manager = {
      exec: async () => ({
        code: 1,
        stdout: new Uint8Array(0),
        stderr: "boom",
      }),
    } as unknown as DesktopManager;
    const snap = await captureBoxSnapshot(manager, BOX, ":1");
    expect(snap).toMatchObject({ ok: false, code: "exec_failed" });
    const act = await actBoxSemantic(
      manager,
      BOX,
      ":1",
      { handle: { kind: "box-atspi", appIndex: 0, path: [0] }, kind: "click" },
      new AbortController().signal,
    );
    expect(act).toEqual({ acted: false, reason: "exec_failed" });
  });
});
