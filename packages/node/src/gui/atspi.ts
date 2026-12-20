/**
 * Pure-TypeScript AT-SPI2 D-Bus client for Linux host GUI accessibility introspection
 * and cursorless semantic actions.
 *
 * Built directly on BokyBot's zero-dependency `./dbus.ts` and `./dbus-wire.ts` client
 * (no `python3-gi` or native bindings required):
 *
 * 1. Connects to the user's session bus and calls `org.a11y.Bus.GetAddress()` on
 *    `/org/a11y/bus` to discover the dedicated accessibility bus address.
 * 2. Connects to the accessibility bus, discovers application roots via
 *    `Accessible.GetChildren` on `org.a11y.atspi.Registry`, and queries
 *    `org.a11y.atspi.Cache.GetItems` on each application bus (falling back per app
 *    to walking `org.a11y.atspi.Accessible` when an app's cache is empty or missing).
 * 3. Immediately redacts `ATSPI_ROLE_PASSWORD_TEXT` (`roleId === 40`) and any password
 *    role BEFORE returning, never calling `Text.GetText` on password or terminal fields.
 * 4. Executes background semantic actions without moving the user's cursor:
 *    `Action.DoAction`, `Component.GrabFocus`, `EditableText.SetTextContents`, and
 *    `Selection.SelectChild`.
 * 5. Degrades gracefully when `org.a11y.Bus` is unreachable or an app exposes 0 nodes.
 */
import {
  type A11yActionKind,
  type A11yBounds,
  type A11yNode,
  cleanA11yText,
  isInteractiveRole,
  MAX_DEPTH_DEFAULT,
  MAX_NAME_CHARS,
  MAX_REFS_DEFAULT,
  MAX_REFS_HARD,
  MAX_VALUE_CHARS,
  normalizeRole,
  sanitizeNode,
} from "../a11y/index.ts";
import {
  connectSessionBus,
  type DBusConnection,
  type DBusValue,
  Variant,
} from "./dbus.ts";
import { validateObjectPath } from "./dbus-wire.ts";

export const A11Y_BUS_NAME = "org.a11y.Bus";
export const A11Y_BUS_PATH = "/org/a11y/bus";
export const A11Y_BUS_IFACE = "org.a11y.Bus";

export const ATSPI_REGISTRY_BUS = "org.a11y.atspi.Registry";
export const ATSPI_CACHE_PATH = "/org/a11y/atspi/cache";
export const ATSPI_CACHE_IFACE = "org.a11y.atspi.Cache";
export const ATSPI_DESKTOP_PATH = "/org/a11y/atspi/accessible/root";

export const ATSPI_ACCESSIBLE_IFACE = "org.a11y.atspi.Accessible";
export const ATSPI_COMPONENT_IFACE = "org.a11y.atspi.Component";
export const ATSPI_ACTION_IFACE = "org.a11y.atspi.Action";
export const ATSPI_EDITABLE_TEXT_IFACE = "org.a11y.atspi.EditableText";
export const ATSPI_TEXT_IFACE = "org.a11y.atspi.Text";
export const ATSPI_SELECTION_IFACE = "org.a11y.atspi.Selection";
const DBUS_PROPS_IFACE = "org.freedesktop.DBus.Properties";

/** Screen coordinates for `org.a11y.atspi.Component.GetExtents`. */
const ATSPI_COORD_TYPE_SCREEN = 0;

const DEFAULT_TIMEOUT_MS = 3_000;

/** Verified upstream `AtspiRole` constant (`ATSPI_ROLE_PASSWORD_TEXT = 40`). */
export const ATSPI_ROLE_PASSWORD_TEXT = 40;

/** Verified upstream `AtspiRole` values from GNOME `at-spi2-core` `atspi/atspi-constants.h`. */
export const ATSPI_ROLE_NAMES: Readonly<Record<number, string>> = {
  2: "alert",
  7: "checkbox",
  8: "menuitemcheckbox",
  11: "combobox",
  16: "dialog",
  23: "frame",
  29: "label",
  31: "list",
  32: "listitem",
  33: "menu",
  34: "menubar",
  35: "menuitem",
  37: "tab",
  38: "tablist",
  39: "panel",
  [ATSPI_ROLE_PASSWORD_TEXT]: "password_text",
  42: "progressbar",
  43: "button",
  44: "radio",
  45: "menuitemradio",
  51: "slider",
  52: "spinbutton",
  60: "terminal",
  61: "textbox",
  62: "toggle_button",
  69: "window",
  75: "application",
  79: "textbox",
  82: "document",
  83: "heading",
  88: "link",
  91: "treeitem",
  95: "document",
  98: "listbox",
};

/** Window container roles: ALERT (2), DIALOG (16), FRAME (23), WINDOW (69). */
const WINDOW_ROLE_IDS = new Set([2, 16, 23, 69]);
const WINDOW_ROLES = new Set(["frame", "window", "dialog", "alert"]);

/**
 * Only text-input roles whose value is safe to query via `Text.GetText`:
 * SPIN_BUTTON (52), TEXT (61), ENTRY (79). TERMINAL (60) and PASSWORD_TEXT (40)
 * are deliberately excluded so we NEVER read terminal buffers or passwords.
 */
const TEXT_VALUE_ROLE_IDS = new Set([52, 61, 79]);

/** Verified upstream `AtspiStateType` bit indices in AT-SPI2's two-uint32 bitset (`au`). */
export const ATSPI_STATE = {
  CHECKED: 4,
  DEFUNCT: 6,
  EDITABLE: 7,
  ENABLED: 8,
  EXPANDED: 10,
  FOCUSABLE: 11,
  FOCUSED: 12,
  SELECTABLE: 22,
  SELECTED: 23,
  SENSITIVE: 24,
  SHOWING: 25,
  VISIBLE: 30,
  INDETERMINATE: 32,
  READ_ONLY: 43,
} as const;

const PREFERRED_CLICK_ACTIONS = new Set([
  "click",
  "press",
  "activate",
  "push",
  "toggle",
  "open",
  "jump",
]);

export interface AtspiClientOptions {
  /** Injectable session bus connector for tests (e.g. `./testing/fake-bus.ts`). */
  readonly connectSession?: () => Promise<DBusConnection>;
  /** Injectable accessibility bus connector for tests. */
  readonly connectA11y?: (address: string) => Promise<DBusConnection>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly maxNodes?: number;
  readonly maxDepth?: number;
}

export interface AtspiTreeOptions {
  readonly interactiveOnly?: boolean;
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  /**
   * Optional window/app allow predicate. Returning `false` excludes the app/window
   * and all its descendants BEFORE querying component extents or text values.
   */
  readonly allowWindow?: (app: string, title: string) => boolean;
}

export interface AtspiTreeResult {
  readonly available: boolean;
  readonly nodes: A11yNode[];
  readonly reason?: string;
}

export interface AtspiActionRequest {
  readonly busName: string;
  readonly objectPath: string;
  readonly action: "click" | "focus" | "type" | "select";
  readonly text?: string;
  readonly childIndex?: number;
}

export interface AtspiActionResult {
  readonly ok: boolean;
  readonly reason?: string;
}

interface CacheItem {
  readonly refKey: string;
  readonly busName: string;
  readonly objectPath: string;
  readonly appKey: string;
  readonly parentKey: string;
  readonly interfaces: readonly string[];
  readonly name: string;
  readonly roleId: number;
  readonly role: string;
  readonly isPassword?: boolean;
  readonly description: string;
  readonly states: readonly number[];
}

function refKey(busName: string, objectPath: string): string {
  return `${busName}\0${objectPath}`;
}

function asObjectRef(value: DBusValue | undefined): [string, string] | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const [bus, path] = value;
  if (typeof bus !== "string" || typeof path !== "string") return null;
  if (bus.length === 0 || !path.startsWith("/")) return null;
  return [bus, path];
}

function asStringArray(value: DBusValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") out.push(entry);
  }
  return out;
}

function asNumberArray(value: DBusValue | undefined): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  for (const entry of value) {
    if (typeof entry === "number" && Number.isFinite(entry)) out.push(entry);
  }
  return out;
}

function hasState(states: readonly number[], bit: number): boolean {
  const word = Math.floor(bit / 32);
  const mask = (1 << (bit % 32)) >>> 0;
  return (((states[word] ?? 0) >>> 0) & mask) !== 0;
}

function roleFromId(roleId: number): string {
  return normalizeRole(ATSPI_ROLE_NAMES[roleId] ?? `role_${roleId}`);
}

function parseCacheItem(raw: DBusValue): CacheItem | null {
  if (!Array.isArray(raw) || raw.length < 9) return null;
  const ref = asObjectRef(raw[0]);
  if (ref === null) return null;
  const appRef = asObjectRef(raw[1]);
  const parentRef = asObjectRef(raw[2]);

  // Modern AT-SPI2 (>= 2.26): (so)(so)(so) i i as s u s au  (length 10)
  // Older AT-SPI2:            (so)(so)(so) a(so) as s u s au (length 9)
  let ifaceIdx = 5;
  if (Array.isArray(raw[3])) {
    ifaceIdx = 4;
  } else if (typeof raw[3] !== "number" || typeof raw[4] !== "number") {
    return null;
  }
  if (raw.length < ifaceIdx + 5) return null;

  const interfaces = asStringArray(raw[ifaceIdx]);
  const name = typeof raw[ifaceIdx + 1] === "string" ? raw[ifaceIdx + 1] : "";
  const rawRole = raw[ifaceIdx + 2];
  const roleId = typeof rawRole === "number" ? rawRole : -1;
  const description =
    typeof raw[ifaceIdx + 3] === "string" ? raw[ifaceIdx + 3] : "";
  const states = asNumberArray(raw[ifaceIdx + 4]);

  return {
    refKey: refKey(ref[0], ref[1]),
    busName: ref[0],
    objectPath: ref[1],
    appKey: appRef ? refKey(appRef[0], appRef[1]) : "",
    parentKey: parentRef ? refKey(parentRef[0], parentRef[1]) : "",
    interfaces,
    name: String(name),
    roleId,
    role: roleFromId(roleId),
    ...(roleId === ATSPI_ROLE_PASSWORD_TEXT ? { isPassword: true } : {}),
    description: String(description),
    states,
  };
}

function actionsFromInterfaces(
  interfaces: readonly string[],
): A11yActionKind[] {
  const actions: A11yActionKind[] = [];
  if (interfaces.includes(ATSPI_ACTION_IFACE)) actions.push("click");
  if (interfaces.includes(ATSPI_COMPONENT_IFACE)) actions.push("focus");
  if (interfaces.includes(ATSPI_EDITABLE_TEXT_IFACE)) actions.push("type");
  if (interfaces.includes(ATSPI_SELECTION_IFACE)) actions.push("select");
  return actions;
}

function unwrapVariant(value: DBusValue | undefined): DBusValue | undefined {
  return value instanceof Variant ? value.value : value;
}

export class AtspiClient {
  private readonly connectSessionImpl: () => Promise<DBusConnection>;
  private readonly connectA11yImpl: (
    address: string,
  ) => Promise<DBusConnection>;
  private readonly timeoutMs: number;
  private readonly defaultMaxNodes: number;
  private readonly defaultMaxDepth: number;

  private a11yConn: DBusConnection | undefined;

  constructor(options: AtspiClientOptions = {}) {
    const env = options.env ?? process.env;
    this.connectSessionImpl =
      options.connectSession ?? (() => connectSessionBus({ env }));
    this.connectA11yImpl =
      options.connectA11y ?? ((address) => connectSessionBus({ address, env }));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxNodes = options.maxNodes ?? MAX_REFS_DEFAULT;
    this.defaultMaxDepth = options.maxDepth ?? MAX_DEPTH_DEFAULT;
  }

  /** Connects to the AT-SPI2 bus via `org.a11y.Bus.GetAddress()`, or returns `null`. */
  private async ensureA11yBus(): Promise<DBusConnection | null> {
    if (this.a11yConn !== undefined) return this.a11yConn;
    let session: DBusConnection | undefined;
    try {
      session = await this.connectSessionImpl();
      const reply = await session.call(
        {
          destination: A11Y_BUS_NAME,
          path: A11Y_BUS_PATH,
          interface: A11Y_BUS_IFACE,
          member: "GetAddress",
        },
        { timeoutMs: this.timeoutMs },
      );
      const address = reply.body[0];
      if (typeof address !== "string" || address.trim().length === 0) {
        return null;
      }
      const a11y = await this.connectA11yImpl(address);
      this.a11yConn = a11y;
      return a11y;
    } catch {
      return null;
    } finally {
      session?.close();
    }
  }

  close(): void {
    this.a11yConn?.close();
    this.a11yConn = undefined;
  }

  /**
   * Introspects interactive controls from the AT-SPI2 bus. Never throws: returns
   * `{ available: false, nodes: [] }` when `org.a11y.Bus` is unreachable, and
   * `{ available: true, nodes: [] }` when no accessible controls are exposed.
   */
  async getTree(options: AtspiTreeOptions = {}): Promise<AtspiTreeResult> {
    const bus = await this.ensureA11yBus();
    if (bus === null) {
      return { available: false, nodes: [], reason: "a11y_bus_unreachable" };
    }

    const interactiveOnly = options.interactiveOnly ?? true;
    const maxNodes = Math.min(
      MAX_REFS_HARD,
      Math.max(1, options.maxNodes ?? this.defaultMaxNodes),
    );
    const maxDepth = options.maxDepth ?? this.defaultMaxDepth;

    const items = await this.readCacheItems(
      bus,
      maxDepth,
      maxNodes * 4,
      options.allowWindow,
    );
    if (items === null) {
      this.close();
      return { available: false, nodes: [], reason: "atspi_query_failed" };
    }
    if (items.length === 0) {
      return { available: true, nodes: [] };
    }

    const byKey = new Map<string, CacheItem>();
    for (const item of items) byKey.set(item.refKey, item);

    const resolveWindowMeta = (
      item: CacheItem,
    ): { app: string; title: string; depth: number } => {
      const appItem = item.appKey ? byKey.get(item.appKey) : undefined;
      let app = appItem?.name ?? "";
      let title = "";
      let depth = 0;
      let cursor: CacheItem | undefined = item;
      const seen = new Set<string>();
      while (cursor !== undefined && depth < 32 && !seen.has(cursor.refKey)) {
        seen.add(cursor.refKey);
        if (
          title === "" &&
          (WINDOW_ROLE_IDS.has(cursor.roleId) ||
            WINDOW_ROLES.has(cursor.role)) &&
          cursor.name
        ) {
          title = cursor.name;
        }
        if (app === "" && cursor.role === "application" && cursor.name) {
          app = cursor.name;
        }
        if (!cursor.parentKey || cursor.parentKey === cursor.refKey) break;
        const parent = byKey.get(cursor.parentKey);
        if (parent === undefined) break;
        cursor = parent;
        depth += 1;
      }
      return { app, title, depth };
    };

    const nodes: A11yNode[] = [];
    for (const item of items) {
      if (nodes.length >= maxNodes) break;
      if (hasState(item.states, ATSPI_STATE.DEFUNCT)) continue;

      const meta = resolveWindowMeta(item);
      if (meta.depth > maxDepth) continue;
      if (
        options.allowWindow !== undefined &&
        !options.allowWindow(meta.app, meta.title)
      ) {
        continue;
      }

      const password =
        item.roleId === ATSPI_ROLE_PASSWORD_TEXT ||
        item.isPassword === true ||
        item.role === "password_text";
      const actions = actionsFromInterfaces(item.interfaces);
      const interactive =
        password ||
        isInteractiveRole(item.role) ||
        actions.includes("click") ||
        actions.includes("type");
      if (interactiveOnly && !interactive) continue;

      if (item.states.length > 0) {
        const visible = hasState(item.states, ATSPI_STATE.VISIBLE);
        const showing = hasState(item.states, ATSPI_STATE.SHOWING);
        if (!visible && !showing) continue;
      }

      const bounds = item.interfaces.includes(ATSPI_COMPONENT_IFACE)
        ? await this.getExtents(bus, item.busName, item.objectPath)
        : undefined;

      // Never read text contents from password controls or terminal buffers.
      let value: string | undefined;
      if (
        !password &&
        item.interfaces.includes(ATSPI_TEXT_IFACE) &&
        TEXT_VALUE_ROLE_IDS.has(item.roleId)
      ) {
        value = await this.getTextValue(bus, item.busName, item.objectPath);
      }

      const disabled =
        item.states.length > 0 &&
        (!hasState(item.states, ATSPI_STATE.ENABLED) ||
          !hasState(item.states, ATSPI_STATE.SENSITIVE));

      const rawNode: A11yNode = {
        role: password ? "password_text" : item.role,
        name: cleanA11yText(item.name, MAX_NAME_CHARS),
        source: "atspi",
        depth: meta.depth,
        interactive,
        backendHandle: {
          kind: "atspi",
          busName: item.busName,
          objectPath: item.objectPath,
        },
        ...(actions.length > 0 ? { actionsSupported: actions } : {}),
        ...(password ? { isPassword: true } : {}),
        ...(!password && value !== undefined ? { value } : {}),
        ...(item.description !== "" ? { description: item.description } : {}),
        ...(bounds !== undefined ? { bounds } : {}),
        ...(meta.app !== "" ? { windowApp: meta.app } : {}),
        ...(meta.title !== "" ? { windowTitle: meta.title } : {}),
        ...(disabled ? { disabled: true } : {}),
        ...(hasState(item.states, ATSPI_STATE.FOCUSED)
          ? { focused: true }
          : {}),
        ...(hasState(item.states, ATSPI_STATE.SELECTED)
          ? { selected: true }
          : {}),
        ...(hasState(item.states, ATSPI_STATE.EXPANDED)
          ? { expanded: true }
          : {}),
        ...(hasState(item.states, ATSPI_STATE.INDETERMINATE)
          ? { checked: "mixed" as const }
          : hasState(item.states, ATSPI_STATE.CHECKED)
            ? { checked: true }
            : {}),
      };

      const sanitized = sanitizeNode(rawNode, { interactiveOnly, maxDepth });
      if (sanitized !== null) {
        nodes.push(sanitized);
      }
    }

    return { available: true, nodes };
  }

  private callBus(
    bus: DBusConnection,
    destination: string,
    path: string,
    iface: string,
    member: string,
    signature?: string,
    body?: DBusValue[],
  ) {
    return bus.call(
      {
        destination,
        path,
        interface: iface,
        member,
        ...(signature !== undefined ? { signature } : {}),
        ...(body !== undefined ? { body } : {}),
      },
      { timeoutMs: this.timeoutMs },
    );
  }

  /**
   * Executes a cursorless background semantic action against an AT-SPI2 object.
   * Never echoes typed text or raw peer error strings.
   */
  async performAction(req: AtspiActionRequest): Promise<AtspiActionResult> {
    if (req.busName.trim().length === 0) {
      return { ok: false, reason: "invalid_handle" };
    }
    try {
      validateObjectPath(req.objectPath);
    } catch {
      return { ok: false, reason: "invalid_handle" };
    }

    const bus = await this.ensureA11yBus();
    if (bus === null) {
      return { ok: false, reason: "a11y_bus_unreachable" };
    }

    const invoke = (
      iface: string,
      member: string,
      sig?: string,
      body?: DBusValue[],
    ) =>
      this.callBus(bus, req.busName, req.objectPath, iface, member, sig, body);

    try {
      switch (req.action) {
        case "click": {
          const idx = await this.selectClickActionIndex(
            bus,
            req.busName,
            req.objectPath,
          );
          const r = await invoke(ATSPI_ACTION_IFACE, "DoAction", "i", [idx]);
          return r.body[0] === true
            ? { ok: true }
            : { ok: false, reason: "action_rejected" };
        }
        case "focus": {
          const r = await invoke(ATSPI_COMPONENT_IFACE, "GrabFocus");
          return r.body[0] === true
            ? { ok: true }
            : { ok: false, reason: "focus_rejected" };
        }
        case "type": {
          const r = await invoke(
            ATSPI_EDITABLE_TEXT_IFACE,
            "SetTextContents",
            "s",
            [req.text ?? ""],
          );
          return r.body[0] === true
            ? { ok: true }
            : { ok: false, reason: "set_text_rejected" };
        }
        case "select": {
          const r = await invoke(ATSPI_SELECTION_IFACE, "SelectChild", "i", [
            req.childIndex ?? 0,
          ]);
          return r.body[0] === true
            ? { ok: true }
            : { ok: false, reason: "select_rejected" };
        }
      }
    } catch {
      return { ok: false, reason: "action_failed" };
    }
  }

  /**
   * Lists applications from the desktop root (`org.a11y.atspi.Registry`), skips
   * protected apps before querying their bus, and reads `Cache.GetItems` on each
   * unique application bus name (falling back to walking that app's root on empty/error).
   */
  private async readCacheItems(
    bus: DBusConnection,
    maxDepth: number,
    budget: number,
    allowWindow?: (app: string, title: string) => boolean,
  ): Promise<CacheItem[] | null> {
    let rootChildren: [string, string][];
    try {
      rootChildren = await this.getChildren(
        bus,
        ATSPI_REGISTRY_BUS,
        ATSPI_DESKTOP_PATH,
      );
    } catch {
      return null;
    }
    if (rootChildren.length === 0) return [];

    const appsByBus = new Map<string, string[]>();
    for (const [appBus, appPath] of rootChildren) {
      const existing = appsByBus.get(appBus);
      if (existing !== undefined) {
        if (!existing.includes(appPath)) existing.push(appPath);
      } else {
        appsByBus.set(appBus, [appPath]);
      }
    }

    const items: CacheItem[] = [];
    for (const [appBus, appPaths] of appsByBus) {
      if (items.length >= budget) break;
      const firstPath = appPaths[0];
      if (allowWindow !== undefined && firstPath !== undefined) {
        const appName = await this.getAccessibleName(bus, appBus, firstPath);
        if (appName !== "" && !allowWindow(appName, "")) continue;
      }

      const cached = await this.readAppCacheItems(bus, appBus);
      if (cached !== null && cached.length > 0) {
        for (const item of cached) {
          items.push(item);
          if (items.length >= budget) break;
        }
        continue;
      }

      const walked = await this.walkAppRoots(
        bus,
        appBus,
        appPaths,
        maxDepth,
        budget - items.length,
        allowWindow,
      );
      for (const item of walked) items.push(item);
    }
    return items;
  }

  private async readAppCacheItems(
    bus: DBusConnection,
    appBus: string,
  ): Promise<CacheItem[] | null> {
    try {
      const reply = await this.callBus(
        bus,
        appBus,
        ATSPI_CACHE_PATH,
        ATSPI_CACHE_IFACE,
        "GetItems",
      );
      const rawItems = reply.body[0];
      if (!Array.isArray(rawItems)) return [];
      const parsed: CacheItem[] = [];
      for (const entry of rawItems) {
        const item = parseCacheItem(entry);
        if (item !== null) parsed.push(item);
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private async getAccessibleName(
    bus: DBusConnection,
    busName: string,
    objectPath: string,
  ): Promise<string> {
    try {
      const reply = await this.callBus(
        bus,
        busName,
        objectPath,
        DBUS_PROPS_IFACE,
        "Get",
        "ss",
        [ATSPI_ACCESSIBLE_IFACE, "Name"],
      );
      const rawName = unwrapVariant(reply.body[0]);
      return typeof rawName === "string" ? rawName.trim() : "";
    } catch {
      return "";
    }
  }

  private async walkAppRoots(
    bus: DBusConnection,
    appBus: string,
    appPaths: readonly string[],
    maxDepth: number,
    budget: number,
    allowWindow?: (app: string, title: string) => boolean,
  ): Promise<CacheItem[]> {
    const items: CacheItem[] = [];
    const queue = appPaths.map((p) => ({
      busName: appBus,
      objectPath: p,
      appKey: refKey(appBus, p),
      appName: "",
      parentKey: "",
      depth: 0,
    }));

    const visited = new Set<string>();
    while (queue.length > 0 && items.length < budget) {
      const cur = queue.shift();
      if (cur === undefined) break;
      const key = refKey(cur.busName, cur.objectPath);
      if (visited.has(key)) continue;
      visited.add(key);

      const inspected = await this.inspectAccessible(
        bus,
        cur.busName,
        cur.objectPath,
        cur.appKey,
        cur.parentKey,
      );
      if (inspected === null) continue;

      const appName =
        cur.appName || (inspected.role === "application" ? inspected.name : "");
      if (
        allowWindow !== undefined &&
        (inspected.role === "application" ||
          WINDOW_ROLE_IDS.has(inspected.roleId) ||
          WINDOW_ROLES.has(inspected.role))
      ) {
        const title = inspected.role === "application" ? "" : inspected.name;
        if ((appName !== "" || title !== "") && !allowWindow(appName, title)) {
          continue;
        }
      }
      items.push(inspected);

      if (cur.depth >= maxDepth) continue;
      const children = await this.getChildren(
        bus,
        cur.busName,
        cur.objectPath,
      ).catch(() => [] as [string, string][]);
      for (const [cb, cp] of children) {
        queue.push({
          busName: cb,
          objectPath: cp,
          appKey: cur.appKey,
          appName,
          parentKey: key,
          depth: cur.depth + 1,
        });
      }
    }
    return items;
  }

  private async getChildren(
    bus: DBusConnection,
    busName: string,
    objectPath: string,
  ): Promise<[string, string][]> {
    const reply = await this.callBus(
      bus,
      busName,
      objectPath,
      ATSPI_ACCESSIBLE_IFACE,
      "GetChildren",
    );
    const arr = reply.body[0];
    if (!Array.isArray(arr)) return [];
    const out: [string, string][] = [];
    for (const raw of arr) {
      const ref = asObjectRef(raw);
      if (ref !== null) out.push(ref);
    }
    return out;
  }

  private async inspectAccessible(
    bus: DBusConnection,
    busName: string,
    objectPath: string,
    appKey: string,
    parentKey: string,
  ): Promise<CacheItem | null> {
    const get = (
      iface: string,
      member: string,
      sig?: string,
      body?: DBusValue[],
    ) => this.callBus(bus, busName, objectPath, iface, member, sig, body);

    try {
      const [nameReply, roleReply, roleNameReply, stateReply, ifaceReply] =
        await Promise.all([
          get(DBUS_PROPS_IFACE, "Get", "ss", [
            ATSPI_ACCESSIBLE_IFACE,
            "Name",
          ]).catch(() => null),
          get(ATSPI_ACCESSIBLE_IFACE, "GetRole"),
          get(ATSPI_ACCESSIBLE_IFACE, "GetRoleName").catch(() => null),
          get(ATSPI_ACCESSIBLE_IFACE, "GetState").catch(() => null),
          get(ATSPI_ACCESSIBLE_IFACE, "GetInterfaces").catch(() => null),
        ]);

      const rawName = unwrapVariant(nameReply?.body[0]);
      const name = typeof rawName === "string" ? rawName : "";
      const roleId =
        typeof roleReply.body[0] === "number" ? roleReply.body[0] : -1;
      const roleName =
        typeof roleNameReply?.body[0] === "string"
          ? roleNameReply.body[0].trim().toLowerCase()
          : "";
      const isPassword =
        roleId === ATSPI_ROLE_PASSWORD_TEXT || roleName === "password text";

      return {
        refKey: refKey(busName, objectPath),
        busName,
        objectPath,
        appKey,
        parentKey,
        interfaces: asStringArray(ifaceReply?.body[0]),
        name,
        roleId,
        role: isPassword ? "password_text" : roleFromId(roleId),
        ...(isPassword ? { isPassword: true } : {}),
        description: "",
        states: asNumberArray(stateReply?.body[0]),
      };
    } catch {
      return null;
    }
  }

  private async getExtents(
    bus: DBusConnection,
    busName: string,
    objectPath: string,
  ): Promise<A11yBounds | undefined> {
    try {
      const reply = await this.callBus(
        bus,
        busName,
        objectPath,
        ATSPI_COMPONENT_IFACE,
        "GetExtents",
        "u",
        [ATSPI_COORD_TYPE_SCREEN],
      );
      const tuple = reply.body[0];
      if (!Array.isArray(tuple) || tuple.length < 4) return undefined;
      const [x, y, width, height] = tuple;
      if (
        typeof x !== "number" ||
        typeof y !== "number" ||
        typeof width !== "number" ||
        typeof height !== "number"
      ) {
        return undefined;
      }
      return { x, y, width, height };
    } catch {
      return undefined;
    }
  }

  private async getTextValue(
    bus: DBusConnection,
    busName: string,
    objectPath: string,
  ): Promise<string | undefined> {
    try {
      const reply = await this.callBus(
        bus,
        busName,
        objectPath,
        ATSPI_TEXT_IFACE,
        "GetText",
        "ii",
        [0, MAX_VALUE_CHARS],
      );
      return typeof reply.body[0] === "string" ? reply.body[0] : undefined;
    } catch {
      return undefined;
    }
  }

  private async selectClickActionIndex(
    bus: DBusConnection,
    busName: string,
    objectPath: string,
  ): Promise<number> {
    const call = (
      iface: string,
      member: string,
      sig?: string,
      body?: DBusValue[],
    ) => this.callBus(bus, busName, objectPath, iface, member, sig, body);
    // Prefer single round-trip Action.GetActions() -> a(sss).
    try {
      const actionsReply = await call(ATSPI_ACTION_IFACE, "GetActions");
      const actions = actionsReply.body[0];
      if (Array.isArray(actions) && actions.length > 0) {
        const limit = Math.min(actions.length, 10);
        for (let i = 0; i < limit; i++) {
          const entry = actions[i];
          const name =
            Array.isArray(entry) && typeof entry[0] === "string"
              ? entry[0].trim().toLowerCase()
              : "";
          if (PREFERRED_CLICK_ACTIONS.has(name)) return i;
        }
        return 0;
      }
    } catch {
      // Fall back to Properties.Get("org.a11y.atspi.Action", "NActions") + GetName(i).
    }

    try {
      const propReply = await call(DBUS_PROPS_IFACE, "Get", "ss", [
        ATSPI_ACTION_IFACE,
        "NActions",
      ]);
      const rawCount = unwrapVariant(propReply.body[0]);
      const count = typeof rawCount === "number" ? Math.min(rawCount, 10) : 0;
      for (let i = 0; i < count; i++) {
        const nameReply = await call(ATSPI_ACTION_IFACE, "GetName", "i", [
          i,
        ]).catch(() => null);
        const name =
          typeof nameReply?.body[0] === "string"
            ? nameReply.body[0].trim().toLowerCase()
            : "";
        if (PREFERRED_CLICK_ACTIONS.has(name)) return i;
      }
      return 0;
    } catch {
      return 0;
    }
  }
}
