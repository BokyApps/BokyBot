import { describe, expect, test } from "bun:test";
import { a11yHandleSchema, UIA_RUNTIME_ID_RE } from "./helper.ts";
import {
  type GuiBackend,
  type RunCommand,
  withUiaProvider,
} from "./helper-backend.ts";
import {
  encodePowerShell,
  UIA_ACT_SCRIPT,
  UIA_TREE_SCRIPT,
  UiaProvider,
} from "./uia.ts";

const enc = new TextEncoder();

describe("Windows UIA PowerShell provider", () => {
  test("invokes fixed zero-interpolation -EncodedCommand and strips password values", async () => {
    const invocations: Array<{ cmd: readonly string[]; stdin?: string }> = [];
    const run: RunCommand = async (cmd, options) => {
      invocations.push({
        cmd,
        ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
      });
      return {
        code: 0,
        stderr: "",
        stdout: enc.encode(
          JSON.stringify({
            available: true,
            nodes: [
              {
                runtimeId: "42.1001.2",
                role: "Button",
                name: "Submit",
                bounds: { x: 10, y: 20, width: 80, height: 30 },
                windowApp: "notepad",
                windowTitle: "Untitled - Notepad",
                actions: ["click"],
              },
              {
                runtimeId: "42.1001.3",
                role: "Edit",
                name: "Master Password",
                // Even if an adversarial script returned a value with isPassword=true,
                // TS parsing strips it as defense in depth!
                value: "SHOULD-NEVER-SURVIVE",
                isPassword: true,
                bounds: { x: 10, y: 60, width: 200, height: 24 },
                windowApp: "notepad",
                windowTitle: "Untitled - Notepad",
                actions: ["type"],
              },
              {
                runtimeId: "42.9999.1",
                role: "Button",
                name: "Copy Secret",
                bounds: { x: 300, y: 20, width: 100, height: 30 },
                windowApp: "Bitwarden",
                windowTitle: "Vault",
                actions: ["click"],
              },
            ],
          }),
        ),
      };
    };

    const uia = new UiaProvider({ run });
    const res = await uia.getTree({
      allowWindow: (app) => app.toLowerCase() !== "bitwarden",
    });

    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.cmd).toEqual([
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encodePowerShell(UIA_TREE_SCRIPT),
    ]);
    // PowerShell script redacts IsPassword, guards NaN/Infinity bounds, truncates Name, caps $visited, and checks TogglePattern.
    expect(UIA_TREE_SCRIPT).toContain("IsPassword");
    expect(UIA_TREE_SCRIPT).toContain("if (-not $isPwd)");
    expect(UIA_TREE_SCRIPT).toContain("[double]::IsInfinity");
    expect(UIA_TREE_SCRIPT).toContain("[double]::IsNaN");
    expect(UIA_TREE_SCRIPT).toContain("$nameStr.Substring(0, 300)");
    expect(UIA_TREE_SCRIPT).toContain("$maxVisited = 3000");
    expect(UIA_TREE_SCRIPT).toContain("TogglePattern");
    expect(JSON.parse(invocations[0]?.stdin ?? "{}")).toMatchObject({
      interactiveOnly: true,
    });

    expect(res.available).toBe(true);
    expect(res.nodes).toHaveLength(2);
    expect(res.nodes[0]).toMatchObject({
      role: "button",
      name: "Submit",
      source: "uia",
      backendHandle: { kind: "uia", runtimeId: "42.1001.2" },
    });
    expect(res.nodes[1]).toMatchObject({
      role: "password_text",
      name: "Master Password",
      isPassword: true,
    });
    expect(res.nodes[1]?.value).toBeUndefined();
  });

  test("executes InvokePattern, ValuePattern, SetFocus via stdin JSON without interpolating argv", async () => {
    const calls: Array<{ cmd: readonly string[]; stdin?: string }> = [];
    const run: RunCommand = async (cmd, options) => {
      calls.push({
        cmd,
        ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
      });
      return {
        code: 0,
        stderr: "",
        stdout: enc.encode(JSON.stringify({ ok: true })),
      };
    };

    const uia = new UiaProvider({ run });
    expect(
      await uia.performAction({
        runtimeId: "42.10.1",
        action: "type",
        text: "$(calc.exe); hunter2",
      }),
    ).toEqual({ ok: true });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toEqual([
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encodePowerShell(UIA_ACT_SCRIPT),
    ]);
    // Secret/injection text is NEVER in argv — only JSON on stdin.
    expect(calls[0]?.cmd.join(" ")).not.toContain("calc.exe");
    expect(calls[0]?.cmd.join(" ")).not.toContain("hunter2");
    expect(JSON.parse(calls[0]?.stdin ?? "{}")).toEqual({
      runtimeId: "42.10.1",
      action: "type",
      text: "$(calc.exe); hunter2",
    });

    // Invalid runtimeId is rejected before spawning PowerShell.
    expect(
      await uia.performAction({
        runtimeId: "42; rm -rf /",
        action: "click",
      }),
    ).toEqual({ ok: false, reason: "invalid_runtime_id" });
    expect(calls).toHaveLength(1);
  });

  test("rejects malformed JSON / schema cleanly and wires behind GuiBackend", async () => {
    const badRunner: RunCommand = async () => ({
      code: 0,
      stderr: "",
      stdout: enc.encode("not-json"),
    });
    const badUia = new UiaProvider({ run: badRunner });
    expect(await badUia.getTree()).toMatchObject({
      available: false,
      nodes: [],
      reason: "uia_invalid_json",
    });

    const okRunner: RunCommand = async (_cmd, opts) => {
      const payload = JSON.parse(opts?.stdin ?? "{}") as { action?: string };
      if (payload.action) {
        return {
          code: 0,
          stderr: "",
          stdout: enc.encode(JSON.stringify({ ok: true })),
        };
      }
      return {
        code: 0,
        stderr: "",
        stdout: enc.encode(
          JSON.stringify({
            available: true,
            nodes: [
              {
                runtimeId: "7.1",
                role: "Button",
                name: "OK",
                bounds: { x: 1, y: 2, width: 40, height: 20 },
              },
            ],
          }),
        ),
      };
    };

    const base: GuiBackend = {
      async screenshot() {
        return { png: new Uint8Array(), width: 1, height: 1 };
      },
      async mouse() {
        return { x: 0, y: 0 };
      },
      async keyboard() {},
      async windows() {
        return { displays: [], windows: [] };
      },
    };
    const wrapped = withUiaProvider(base, new UiaProvider({ run: okRunner }));
    const tree = await wrapped.a11yTree?.({ id: "1", op: "a11y_tree" });
    expect(tree?.available).toBe(true);
    expect(tree?.nodes).toHaveLength(1);
    await wrapped.a11yAct?.({
      id: "2",
      op: "a11y_act",
      handle: { kind: "uia", runtimeId: "7.1" },
      action: "click",
    });
  });

  test("accepts negative signed 32-bit MSAA runtimeIds and TogglePattern checked state across uia.ts & helper.ts", async () => {
    const msaaId = "42.198342.4.-4";
    expect(UIA_RUNTIME_ID_RE.test(msaaId)).toBe(true);
    expect(
      a11yHandleSchema.safeParse({ kind: "uia", runtimeId: msaaId }).success,
    ).toBe(true);

    const run: RunCommand = async (_cmd, opts) => {
      const payload = JSON.parse(opts?.stdin ?? "{}") as { action?: string };
      if (payload.action) {
        return {
          code: 0,
          stderr: "",
          stdout: enc.encode(JSON.stringify({ ok: true })),
        };
      }
      return {
        code: 0,
        stderr: "",
        stdout: enc.encode(
          JSON.stringify({
            available: true,
            nodes: [
              {
                runtimeId: msaaId,
                role: "CheckBox",
                name: "Enable sync",
                checked: true,
                bounds: { x: 10, y: 20, width: 120, height: 24 },
                windowApp: "settings",
                windowTitle: "Settings",
                actions: ["click"],
              },
              {
                runtimeId: "42.198342.4.-5",
                role: "CheckBox",
                name: "Partial sync",
                checked: "mixed",
                bounds: { x: 10, y: 50, width: 120, height: 24 },
                windowApp: "settings",
                windowTitle: "Settings",
                actions: ["click"],
              },
            ],
          }),
        ),
      };
    };

    const uia = new UiaProvider({ run });
    const tree = await uia.getTree({ interactiveOnly: true });
    expect(tree.available).toBe(true);
    expect(tree.nodes).toHaveLength(2);
    expect(tree.nodes[0]).toMatchObject({
      role: "checkbox",
      name: "Enable sync",
      checked: true,
      backendHandle: { kind: "uia", runtimeId: msaaId },
      actionsSupported: ["focus", "click"],
    });
    expect(tree.nodes[1]).toMatchObject({
      role: "checkbox",
      name: "Partial sync",
      checked: "mixed",
    });

    expect(
      await uia.performAction({ runtimeId: msaaId, action: "click" }),
    ).toEqual({ ok: true });
  });
});
