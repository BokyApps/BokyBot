import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATSPI_ROLE_PASSWORD_TEXT } from "../a11y/index.ts";
import {
  A11Y_BUS_NAME,
  ATSPI_ACCESSIBLE_IFACE,
  ATSPI_ACTION_IFACE,
  ATSPI_CACHE_IFACE,
  ATSPI_COMPONENT_IFACE,
  ATSPI_EDITABLE_TEXT_IFACE,
  ATSPI_REGISTRY_BUS,
  ATSPI_SELECTION_IFACE,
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
  (1 << 10) | (1 << 26) | (1 << 28) | (1 << 30);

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
  test("discovers a11y bus via org.a11y.Bus.GetAddress, extracts controls, and redacts password roleId 42", async () => {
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

    const appBus = "org.bokybot.Thunar";
    const vaultBus = "org.bokybot.Bitwarden";

    a11yBus.serve(ATSPI_REGISTRY_BUS, (msg) => {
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
            roleId: 25,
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
            roleId: 43,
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
            roleId: 17,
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
            roleId: ATSPI_ROLE_PASSWORD_TEXT,
          }),
          // Protected app entry: should be skipped before extents/text calls!
          makeCacheEntry({
            bus: vaultBus,
            path: "/app",
            appBus: vaultBus,
            appPath: "/app",
            parentBus: vaultBus,
            parentPath: "/app",
            interfaces: [ATSPI_ACCESSIBLE_IFACE],
            name: "Bitwarden",
            roleId: 75,
          }),
          makeCacheEntry({
            bus: vaultBus,
            path: "/btn_copy",
            appBus: vaultBus,
            appPath: "/app",
            parentBus: vaultBus,
            parentPath: "/app",
            interfaces: [
              ATSPI_ACCESSIBLE_IFACE,
              ATSPI_COMPONENT_IFACE,
              ATSPI_ACTION_IFACE,
            ],
            name: "Copy Master Key",
            roleId: 43,
          }),
        ];
        return {
          signature: "a((so)(so)(so)iiassusau)",
          body: [items],
        };
      }
      return undefined;
    });

    a11yBus.serve(appBus, (msg) => {
      if (
        msg.interface === ATSPI_COMPONENT_IFACE &&
        msg.member === "GetExtents"
      ) {
        extentsCalls.push(msg.path ?? "");
        if (msg.path === "/btn_open") {
          return { signature: "(iiii)", body: [[20, 40, 120, 32]] };
        }
        if (msg.path === "/entry_path") {
          return { signature: "(iiii)", body: [[20, 90, 300, 28]] };
        }
        if (msg.path === "/entry_pass") {
          return { signature: "(iiii)", body: [[20, 130, 300, 28]] };
        }
      }
      if (msg.interface === ATSPI_TEXT_IFACE && msg.member === "GetText") {
        textGetCalls.push(msg.path ?? "");
        if (msg.path === "/entry_path") {
          return { signature: "s", body: ["/home/alice/Downloads"] };
        }
        if (msg.path === "/entry_pass") {
          return { signature: "s", body: ["SUPER-SECRET-PASSWORD"] };
        }
      }
      return undefined;
    });

    a11yBus.serve(vaultBus, (msg) => {
      extentsCalls.push(`VAULT:${msg.path ?? ""}`);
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

    const res = await client.getTree({
      allowWindow: (app) => app.toLowerCase() !== "bitwarden",
    });

    expect(res.available).toBe(true);
    expect(res.nodes).toHaveLength(3);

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
    // Password field text was NEVER even queried over D-Bus!
    expect(textGetCalls).toEqual(["/entry_path"]);
    // Excluded Bitwarden app was NEVER queried for extents!
    expect(extentsCalls.some((c) => c.startsWith("VAULT:"))).toBe(false);
  });

  test("executes cursorless semantic actions: DoAction, GrabFocus, SetTextContents, SelectChild", async () => {
    const sessionBus = await makeBus("session-act");
    const a11yBus = await makeBus("a11y-act");
    const calls: Array<{ iface: string; member: string; body: DBusValue[] }> =
      [];

    sessionBus.serve(A11Y_BUS_NAME, (msg) =>
      msg.member === "GetAddress"
        ? { signature: "s", body: [`unix:path=${a11yBus.path}`] }
        : undefined,
    );

    const targetBus = "org.bokybot.App";
    a11yBus.serve(targetBus, (msg) => {
      calls.push({
        iface: msg.interface ?? "",
        member: msg.member ?? "",
        body: msg.body,
      });
      if (
        msg.interface === ATSPI_ACTION_IFACE &&
        msg.member === "GetNActions"
      ) {
        return { signature: "i", body: [2] };
      }
      if (msg.interface === ATSPI_ACTION_IFACE && msg.member === "GetName") {
        return {
          signature: "s",
          body: [msg.body[0] === 1 ? "click" : "focus"],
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
      iface: ATSPI_ACTION_IFACE,
      member: "DoAction",
      body: [1],
    });
    expect(calls).toContainEqual({
      iface: ATSPI_COMPONENT_IFACE,
      member: "GrabFocus",
      body: [],
    });
    expect(calls).toContainEqual({
      iface: ATSPI_EDITABLE_TEXT_IFACE,
      member: "SetTextContents",
      body: ["hello world"],
    });
    expect(calls).toContainEqual({
      iface: ATSPI_SELECTION_IFACE,
      member: "SelectChild",
      body: [3],
    });
  });

  test("falls back to walking Accessible desktop root when Cache.GetItems is unavailable", async () => {
    const sessionBus = await makeBus("session-walk");
    const a11yBus = await makeBus("a11y-walk");
    sessionBus.serve(A11Y_BUS_NAME, (msg) =>
      msg.member === "GetAddress"
        ? { signature: "s", body: [`unix:path=${a11yBus.path}`] }
        : undefined,
    );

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
      if (msg.member === "GetChildren") {
        if (msg.path === "/app") {
          return { signature: "a(so)", body: [[[appBus, "/save"]]] };
        }
        return { signature: "a(so)", body: [[]] };
      }
      if (msg.member === "Get") {
        return {
          signature: "v",
          body: [new Variant("s", msg.path === "/app" ? "gedit" : "Save")],
        };
      }
      if (msg.member === "GetRole") {
        return { signature: "u", body: [msg.path === "/app" ? 75 : 43] };
      }
      if (msg.member === "GetState") {
        return { signature: "au", body: [[STATE_SHOWING_VISIBLE_ENABLED, 0]] };
      }
      if (msg.member === "GetInterfaces") {
        return {
          signature: "as",
          body: [
            msg.path === "/app"
              ? [ATSPI_ACCESSIBLE_IFACE]
              : [ATSPI_ACCESSIBLE_IFACE, ATSPI_ACTION_IFACE],
          ],
        };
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
    expect(res.nodes).toHaveLength(1);
    expect(res.nodes[0]).toMatchObject({
      role: "button",
      name: "Save",
      windowApp: "gedit",
    });
  });

  test("degrades gracefully when org.a11y.Bus is unreachable or exposes 0 nodes", async () => {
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
      msg.member === "GetItems"
        ? { signature: "a((so)(so)(so)iiassusau)", body: [[]] }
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
