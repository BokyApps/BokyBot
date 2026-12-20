import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  A11Y_BUS_NAME,
  ATSPI_ACCESSIBLE_IFACE,
  ATSPI_ACTION_IFACE,
  ATSPI_CACHE_IFACE,
  ATSPI_COMPONENT_IFACE,
  ATSPI_EDITABLE_TEXT_IFACE,
  ATSPI_REGISTRY_BUS,
  ATSPI_ROLE_PASSWORD_TEXT,
  ATSPI_SELECTION_IFACE,
  ATSPI_STATE,
  ATSPI_TEXT_IFACE,
  AtspiClient,
} from "./atspi.ts";
import { connectSessionBus, type DBusValue, Variant } from "./dbus.ts";
import { FakeBus, TEST_UID } from "./testing/fake-bus.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const STATE_SHOWING_VISIBLE_ENABLED =
  (1 << ATSPI_STATE.ENABLED) |
  (1 << ATSPI_STATE.SENSITIVE) |
  (1 << ATSPI_STATE.SHOWING) |
  (1 << ATSPI_STATE.VISIBLE);

async function makeBus(name: string): Promise<FakeBus> {
  const dir = mkdtempSync(join(tmpdir(), `atspi-${name}-`));
  const bus = await FakeBus.start(dir);
  cleanups.push(async () => {
    await bus.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return bus;
}

function makeCacheEntry(opts: {
  bus: string;
  path: string;
  appBus: string;
  appPath: string;
  parentBus: string;
  parentPath: string;
  interfaces: string[];
  name: string;
  roleId: number;
  description?: string;
  states?: number[];
}): DBusValue {
  return [
    [opts.bus, opts.path],
    [opts.appBus, opts.appPath],
    [opts.parentBus, opts.parentPath],
    0,
    0,
    opts.interfaces,
    opts.name,
    opts.roleId,
    opts.description ?? "",
    opts.states ?? [STATE_SHOWING_VISIBLE_ENABLED, 0],
  ];
}

describe("AT-SPI2 pure-TS D-Bus client", () => {
  test("queries per-app Cache.GetItems, uses upstream role/state constants, redacts roleId 40, and skips terminal text & protected apps", async () => {
    const sessionBus = await makeBus("session");
    const a11yBus = await makeBus("a11y");
    const a11yAddr = `unix:path=${a11yBus.path}`;

    sessionBus.serve(A11Y_BUS_NAME, (msg) => {
      if (msg.member === "GetAddress") {
        return { signature: "s", body: [a11yAddr] };
      }
      return undefined;
    });

    const textGetCalls: string[] = [];
    const extentsCalls: string[] = [];
    const vaultCalls: string[] = [];

    const appBus = "org.bokybot.Thunar";
    const vaultBus = "org.bokybot.Bitwarden";

    // Desktop root lists application roots; Cache.GetItems lives on each app bus.
    a11yBus.serve(ATSPI_REGISTRY_BUS, (msg) => {
      if (
        msg.interface === ATSPI_ACCESSIBLE_IFACE &&
        msg.member === "GetChildren"
      ) {
        return {
          signature: "a(so)",
          body: [
            [
              [appBus, "/app"],
              [vaultBus, "/app"],
            ],
          ],
        };
      }
      return undefined;
    });

    a11yBus.serve(appBus, (msg) => {
      if (msg.member === "Get" && msg.path === "/app") {
        return { signature: "v", body: [new Variant("s", "Thunar")] };
      }
      if (msg.interface === ATSPI_CACHE_IFACE && msg.member === "GetItems") {
        const items: DBusValue[] = [
          makeCacheEntry({
            bus: appBus,
            path: "/app",
            appBus,
            appPath: "/app",
            parentBus: appBus,
            parentPath: "/app",
            interfaces: [ATSPI_ACCESSIBLE_IFACE],
            name: "Thunar",
            roleId: 75,
          }),
          makeCacheEntry({
            bus: appBus,
            path: "/frame",
            appBus,
            appPath: "/app",
            parentBus: appBus,
            parentPath: "/app",
            interfaces: [ATSPI_ACCESSIBLE_IFACE],
            name: "Downloads - Thunar",
            roleId: 23, // ATSPI_ROLE_FRAME
          }),
          makeCacheEntry({
            bus: appBus,
            path: "/btn_open",
            appBus,
            appPath: "/app",
            parentBus: appBus,
            parentPath: "/frame",
            interfaces: [
              ATSPI_ACCESSIBLE_IFACE,
              ATSPI_COMPONENT_IFACE,
              ATSPI_ACTION_IFACE,
            ],
            name: "Open Folder",
            roleId: 43, // ATSPI_ROLE_PUSH_BUTTON
          }),
          makeCacheEntry({
            bus: appBus,
            path: "/entry_path",
            appBus,
            appPath: "/app",
            parentBus: appBus,
            parentPath: "/frame",
            interfaces: [
              ATSPI_ACCESSIBLE_IFACE,
              ATSPI_COMPONENT_IFACE,
              ATSPI_TEXT_IFACE,
              ATSPI_EDITABLE_TEXT_IFACE,
            ],
            name: "Location",
            roleId: 79, // ATSPI_ROLE_ENTRY
          }),
          makeCacheEntry({
            bus: appBus,
            path: "/entry_pass",
            appBus,
            appPath: "/app",
            parentBus: appBus,
            parentPath: "/frame",
            interfaces: [
              ATSPI_ACCESSIBLE_IFACE,
              ATSPI_COMPONENT_IFACE,
              ATSPI_TEXT_IFACE,
              ATSPI_EDITABLE_TEXT_IFACE,
            ],
            name: "Archive Password",
            roleId: ATSPI_ROLE_PASSWORD_TEXT, // 40
          }),
          makeCacheEntry({
            bus: appBus,
            path: "/terminal",
            appBus,
            appPath: "/app",
            parentBus: appBus,
            parentPath: "/frame",
            interfaces: [
              ATSPI_ACCESSIBLE_IFACE,
              ATSPI_COMPONENT_IFACE,
              ATSPI_TEXT_IFACE,
              ATSPI_EDITABLE_TEXT_IFACE,
            ],
            name: "Terminal",
            roleId: 60, // ATSPI_ROLE_TERMINAL — must NEVER call Text.GetText!
          }),
          makeCacheEntry({
            bus: appBus,
            path: "/progress",
            appBus,
            appPath: "/app",
            parentBus: appBus,
            parentPath: "/frame",
            interfaces: [ATSPI_ACCESSIBLE_IFACE, ATSPI_COMPONENT_IFACE],
            name: "Copy Progress",
            roleId: 42, // ATSPI_ROLE_PROGRESS_BAR — NOT password_text!
          }),
          makeCacheEntry({
            bus: appBus,
            path: "/chk_mixed",
            appBus,
            appPath: "/app",
            parentBus: appBus,
            parentPath: "/frame",
            interfaces: [
              ATSPI_ACCESSIBLE_IFACE,
              ATSPI_COMPONENT_IFACE,
              ATSPI_ACTION_IFACE,
            ],
            name: "Mixed Option",
            roleId: 7, // ATSPI_ROLE_CHECK_BOX
            states: [
              STATE_SHOWING_VISIBLE_ENABLED | (1 << ATSPI_STATE.FOCUSED),
              1 << (ATSPI_STATE.INDETERMINATE - 32), // bit 32 -> word 1 bit 0
            ],
          }),
        ];
        return { signature: "a((so)(so)(so)iiassusau)", body: [items] };
      }
      if (
        msg.interface === ATSPI_COMPONENT_IFACE &&
        msg.member === "GetExtents"
      ) {
        extentsCalls.push(msg.path ?? "");
        const rects: Record<string, number[]> = {
          "/btn_open": [20, 40, 120, 32],
          "/entry_path": [20, 90, 300, 28],
          "/entry_pass": [20, 130, 300, 28],
          "/terminal": [20, 170, 400, 200],
          "/progress": [20, 380, 200, 16],
          "/chk_mixed": [20, 400, 100, 24],
        };
        return {
          signature: "(iiii)",
          body: [rects[msg.path ?? ""] ?? [0, 0, 50, 20]],
        };
      }
      if (msg.interface === ATSPI_TEXT_IFACE && msg.member === "GetText") {
        textGetCalls.push(msg.path ?? "");
        if (msg.path === "/entry_path") {
          return { signature: "s", body: ["/home/alice/Downloads"] };
        }
        return { signature: "s", body: ["MUST-NEVER-BE-READ"] };
      }
      return undefined;
    });

    a11yBus.serve(vaultBus, (msg) => {
      if (msg.member === "Get" && msg.path === "/app") {
        return { signature: "v", body: [new Variant("s", "Bitwarden")] };
      }
      vaultCalls.push(`${msg.interface ?? ""}.${msg.member ?? ""}`);
      return { signature: "(iiii)", body: [[0, 0, 100, 30]] };
    });

    const client = new AtspiClient({
      connectSession: () =>
        connectSessionBus({
          address: `unix:path=${sessionBus.path}`,
          uid: TEST_UID,
        }),
      connectA11y: (address) => connectSessionBus({ address, uid: TEST_UID }),
    });
    cleanups.push(() => client.close());

    expect(ATSPI_ROLE_PASSWORD_TEXT).toBe(40);
    const res = await client.getTree({
      interactiveOnly: false,
      allowWindow: (app) => app.toLowerCase() !== "bitwarden",
    });

    expect(res.available).toBe(true);

    const openBtn = res.nodes.find((n) => n.name === "Open Folder");
    expect(openBtn).toMatchObject({
      role: "button",
      windowApp: "Thunar",
      windowTitle: "Downloads - Thunar",
      bounds: { x: 20, y: 40, width: 120, height: 32 },
      backendHandle: {
        kind: "atspi",
        busName: appBus,
        objectPath: "/btn_open",
      },
      source: "atspi",
    });

    const locInput = res.nodes.find((n) => n.name === "Location");
    expect(locInput?.value).toBe("/home/alice/Downloads");

    const passInput = res.nodes.find((n) => n.name === "Archive Password");
    expect(passInput?.role).toBe("password_text");
    expect(passInput?.isPassword).toBe(true);
    expect(passInput?.value).toBeUndefined();

    const term = res.nodes.find((n) => n.name === "Terminal");
    expect(term?.role).toBe("terminal");
    expect(term?.value).toBeUndefined();

    const progress = res.nodes.find((n) => n.name === "Copy Progress");
    expect(progress?.role).toBe("progressbar");
    expect(progress?.isPassword).toBeUndefined();

    const chk = res.nodes.find((n) => n.name === "Mixed Option");
    expect(chk?.role).toBe("checkbox");
    expect(chk?.focused).toBe(true);
    expect(chk?.checked).toBe("mixed");

    // Password & terminal text were NEVER queried over D-Bus!
    expect(textGetCalls).toEqual(["/entry_path"]);
    // Protected Bitwarden bus was skipped before Cache.GetItems / GetExtents!
    expect(vaultCalls).toEqual([]);
  });

  test("executes cursorless semantic actions via Action.GetActions and Properties.Get(NActions) fallback", async () => {
    const sessionBus = await makeBus("session-act");
    const a11yBus = await makeBus("a11y-act");
    const calls: Array<{
      path: string;
      iface: string;
      member: string;
      body: DBusValue[];
    }> = [];

    sessionBus.serve(A11Y_BUS_NAME, (msg) =>
      msg.member === "GetAddress"
        ? { signature: "s", body: [`unix:path=${a11yBus.path}`] }
        : undefined,
    );

    const targetBus = "org.bokybot.App";
    a11yBus.serve(targetBus, (msg) => {
      calls.push({
        path: msg.path ?? "",
        iface: msg.interface ?? "",
        member: msg.member ?? "",
        body: msg.body,
      });
      if (msg.interface === ATSPI_ACTION_IFACE && msg.member === "GetActions") {
        if (msg.path === "/btn") {
          return {
            signature: "a(sss)",
            body: [
              [
                ["focus", "Focus widget", ""],
                ["click", "Click button", ""],
              ],
            ],
          };
        }
        // Fallback path (/btn_legacy): return empty so Properties.Get("NActions") runs.
        return { signature: "a(sss)", body: [[]] };
      }
      if (
        msg.interface === "org.freedesktop.DBus.Properties" &&
        msg.member === "Get" &&
        msg.body[1] === "NActions"
      ) {
        return { signature: "v", body: [new Variant("i", 2)] };
      }
      if (msg.interface === ATSPI_ACTION_IFACE && msg.member === "GetName") {
        return {
          signature: "s",
          body: [msg.body[0] === 1 ? "activate" : "hover"],
        };
      }
      if (msg.interface === ATSPI_ACTION_IFACE && msg.member === "DoAction") {
        return { signature: "b", body: [true] };
      }
      if (
        msg.interface === ATSPI_COMPONENT_IFACE &&
        msg.member === "GrabFocus"
      ) {
        return { signature: "b", body: [true] };
      }
      if (
        msg.interface === ATSPI_EDITABLE_TEXT_IFACE &&
        msg.member === "SetTextContents"
      ) {
        return { signature: "b", body: [true] };
      }
      if (
        msg.interface === ATSPI_SELECTION_IFACE &&
        msg.member === "SelectChild"
      ) {
        return { signature: "b", body: [true] };
      }
      return undefined;
    });

    const client = new AtspiClient({
      connectSession: () =>
        connectSessionBus({
          address: `unix:path=${sessionBus.path}`,
          uid: TEST_UID,
        }),
      connectA11y: (address) => connectSessionBus({ address, uid: TEST_UID }),
    });
    cleanups.push(() => client.close());

    expect(
      await client.performAction({
        busName: targetBus,
        objectPath: "/btn",
        action: "click",
      }),
    ).toEqual({ ok: true });
    expect(
      await client.performAction({
        busName: targetBus,
        objectPath: "/btn_legacy",
        action: "click",
      }),
    ).toEqual({ ok: true });
    expect(
      await client.performAction({
        busName: targetBus,
        objectPath: "/input",
        action: "focus",
      }),
    ).toEqual({ ok: true });
    expect(
      await client.performAction({
        busName: targetBus,
        objectPath: "/input",
        action: "type",
        text: "hello world",
      }),
    ).toEqual({ ok: true });
    expect(
      await client.performAction({
        busName: targetBus,
        objectPath: "/list",
        action: "select",
        childIndex: 3,
      }),
    ).toEqual({ ok: true });

    expect(calls).toContainEqual({
      path: "/btn",
      iface: ATSPI_ACTION_IFACE,
      member: "DoAction",
      body: [1],
    });
    expect(calls).toContainEqual({
      path: "/btn_legacy",
      iface: ATSPI_ACTION_IFACE,
      member: "DoAction",
      body: [1],
    });
    expect(calls).toContainEqual({
      path: "/input",
      iface: ATSPI_COMPONENT_IFACE,
      member: "GrabFocus",
      body: [],
    });
    expect(calls).toContainEqual({
      path: "/input",
      iface: ATSPI_EDITABLE_TEXT_IFACE,
      member: "SetTextContents",
      body: ["hello world"],
    });
    expect(calls).toContainEqual({
      path: "/list",
      iface: ATSPI_SELECTION_IFACE,
      member: "SelectChild",
      body: [3],
    });
  });

  test("falls back per app to walking Accessible tree and detects password via GetRoleName", async () => {
    const sessionBus = await makeBus("session-walk");
    const a11yBus = await makeBus("a11y-walk");
    sessionBus.serve(A11Y_BUS_NAME, (msg) =>
      msg.member === "GetAddress"
        ? { signature: "s", body: [`unix:path=${a11yBus.path}`] }
        : undefined,
    );

    const textGetCalls: string[] = [];
    const appBus = "org.bokybot.Editor";
    a11yBus.serve(ATSPI_REGISTRY_BUS, (msg) => {
      if (
        msg.interface === ATSPI_ACCESSIBLE_IFACE &&
        msg.member === "GetChildren"
      ) {
        return { signature: "a(so)", body: [[[appBus, "/app"]]] };
      }
      return undefined;
    });

    a11yBus.serve(appBus, (msg) => {
      if (msg.interface === ATSPI_CACHE_IFACE && msg.member === "GetItems") {
        // Empty cache triggers clean per-app walk fallback.
        return { signature: "a((so)(so)(so)iiassusau)", body: [[]] };
      }
      if (msg.member === "GetChildren") {
        if (msg.path === "/app") {
          return {
            signature: "a(so)",
            body: [
              [
                [appBus, "/save"],
                [appBus, "/secret"],
              ],
            ],
          };
        }
        return { signature: "a(so)", body: [[]] };
      }
      if (msg.member === "Get") {
        const names: Record<string, string> = {
          "/app": "gedit",
          "/save": "Save",
          "/secret": "Token",
        };
        return {
          signature: "v",
          body: [new Variant("s", names[msg.path ?? ""] ?? "")],
        };
      }
      if (msg.member === "GetRole") {
        if (msg.path === "/app") return { signature: "u", body: [75] };
        if (msg.path === "/save") return { signature: "u", body: [43] };
        // Misreported numeric roleId (ENTRY=79), but GetRoleName says "password text"!
        return { signature: "u", body: [79] };
      }
      if (msg.member === "GetRoleName") {
        return {
          signature: "s",
          body: [msg.path === "/secret" ? "password text" : "push button"],
        };
      }
      if (msg.member === "GetState") {
        return { signature: "au", body: [[STATE_SHOWING_VISIBLE_ENABLED, 0]] };
      }
      if (msg.member === "GetInterfaces") {
        if (msg.path === "/app") {
          return { signature: "as", body: [[ATSPI_ACCESSIBLE_IFACE]] };
        }
        if (msg.path === "/secret") {
          return {
            signature: "as",
            body: [
              [
                ATSPI_ACCESSIBLE_IFACE,
                ATSPI_TEXT_IFACE,
                ATSPI_EDITABLE_TEXT_IFACE,
              ],
            ],
          };
        }
        return {
          signature: "as",
          body: [[ATSPI_ACCESSIBLE_IFACE, ATSPI_ACTION_IFACE]],
        };
      }
      if (msg.interface === ATSPI_TEXT_IFACE && msg.member === "GetText") {
        textGetCalls.push(msg.path ?? "");
        return { signature: "s", body: ["LEAKED-TOKEN"] };
      }
      return undefined;
    });

    const client = new AtspiClient({
      connectSession: () =>
        connectSessionBus({
          address: `unix:path=${sessionBus.path}`,
          uid: TEST_UID,
        }),
      connectA11y: (address) => connectSessionBus({ address, uid: TEST_UID }),
    });
    cleanups.push(() => client.close());

    const res = await client.getTree();
    expect(res.available).toBe(true);
    expect(res.nodes).toHaveLength(2);
    expect(res.nodes[0]).toMatchObject({
      role: "button",
      name: "Save",
      windowApp: "gedit",
    });
    expect(res.nodes[1]).toMatchObject({
      role: "password_text",
      name: "Token",
      isPassword: true,
    });
    expect(res.nodes[1]?.value).toBeUndefined();
    expect(textGetCalls).toEqual([]);
  });

  test("degrades gracefully when org.a11y.Bus is unreachable or desktop root exposes 0 apps", async () => {
    const unreachable = new AtspiClient({
      connectSession: async () => {
        throw new Error("no session bus");
      },
    });
    expect(await unreachable.getTree()).toMatchObject({
      available: false,
      nodes: [],
    });

    const sessionBus = await makeBus("session-empty");
    const a11yBus = await makeBus("a11y-empty");
    sessionBus.serve(A11Y_BUS_NAME, (msg) =>
      msg.member === "GetAddress"
        ? { signature: "s", body: [`unix:path=${a11yBus.path}`] }
        : undefined,
    );
    a11yBus.serve(ATSPI_REGISTRY_BUS, (msg) =>
      msg.interface === ATSPI_ACCESSIBLE_IFACE && msg.member === "GetChildren"
        ? { signature: "a(so)", body: [[]] }
        : undefined,
    );

    const emptyClient = new AtspiClient({
      connectSession: () =>
        connectSessionBus({
          address: `unix:path=${sessionBus.path}`,
          uid: TEST_UID,
        }),
      connectA11y: (address) => connectSessionBus({ address, uid: TEST_UID }),
    });
    cleanups.push(() => emptyClient.close());
    expect(await emptyClient.getTree()).toEqual({ available: true, nodes: [] });
  });
});
