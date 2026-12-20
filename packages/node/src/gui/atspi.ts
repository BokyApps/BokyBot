/**
 * Pure-TypeScript AT-SPI2 D-Bus client for Linux host GUI accessibility introspection
 * and cursorless semantic actions.
 *
 * Built directly on BokyBot's zero-dependency `./dbus.ts` and `./dbus-wire.ts` client
 * (no `python3-gi` or native bindings required):
 *
 * 1. Connects to the user's session bus and calls `org.a11y.Bus.GetAddress()` on
 *    `/org/a11y/bus` to discover the dedicated accessibility bus address.
 * 2. Connects to the accessibility bus and queries `org.a11y.atspi.Cache.GetItems`
 *    (falling back to walking `org.a11y.atspi.Accessible` from the desktop root).
 * 3. Immediately redacts `ATSPI_ROLE_PASSWORD_TEXT` (`roleId === 42`) and any password
 *    role BEFORE returning, never calling `Text.GetText` on password fields.
 * 4. Executes background semantic actions without moving the user's cursor:
 *    `Action.DoAction`, `Component.GrabFocus`, `EditableText.SetTextContents`, and
 *    `Selection.SelectChild`.
 * 5. Degrades gracefully when `org.a11y.Bus` is unreachable or an app exposes 0 nodes.
 */
import {
  type A11yActionKind,
  type A11yBounds,
  type A11yNode,
  ATSPI_ROLE_PASSWORD_TEXT,
  cleanA11yText,
  isInteractiveRole,
  isPasswordInput,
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

/** Subset of `AtspiRole` numeric constants relevant to desktop controls and containers. */
const ATSPI_ROLE_NAMES: Readonly<Record<number, string>> = {
  1: "alert",
  4: "application",
  9: "canvas",
  10: "checkbox",
  12: "combobox",
  15: "dialog",
  17: "textbox",
  25: "frame",
  30: "list",
  31: "listbox",
  32: "menuitem",
  33: "menu",
  36: "tab",
  37: "tablist",
  38: "panel",
  [ATSPI_ROLE_PASSWORD_TEXT]: "password_text",
  43: "button",
  44: "radio",
  51: "slider",
  52: "spinbutton",
  60: "textbox",
  61: "toggle_button",
  63: "toolbar",
  65: "tree",
  66: "treeitem",
  69: "window",
  75: "application",
  80: "menuitemcheckbox",
  81: "menuitemradio",
  85: "link",
  86: "document",
  90: "text",
  112: "searchbox",
  129: "switch",
};

const WINDOW_ROLES = new Set(["frame", "window", "dialog", "alert"]);
const TEXT_VALUE_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "spinbutton",
]);

/** Bit positions in AT-SPI2's two-uint32 state bitset (`au`). */
const STATE_CHECKED = 4;
const STATE_ENABLED = 10;
const STATE_EXPANDED = 12;
const STATE_FOCUSED = 14;
const STATE_SELECTED = 25;
const STATE_SENSITIVE = 26;
const STATE_SHOWING = 28;
const STATE_VISIBLE = 30;
const STATE_INDETERMINATE = 31;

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
  const mask = 1 << (bit % 32);
  return ((states[word] ?? 0) & mask) !== 0;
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
  const roleId = typeof raw[ifaceIdx + 2] === "number" ? raw[ifaceIdx + 2] : -1;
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

    let items = await this.readCacheItems(bus);
    if (items === null) {
      items = await this.walkDesktopRoot(bus, maxDepth, maxNodes * 4);
    }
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
        if (title === "" && WINDOW_ROLES.has(cursor.role) && cursor.name) {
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

      const meta = resolveWindowMeta(item);
      if (meta.depth > maxDepth) continue;
      if (
        options.allowWindow !== undefined &&
        !options.allowWindow(meta.app, meta.title)
      ) {
        continue;
      }

      const password = isPasswordInput({
        atspiRoleId: item.roleId,
        role: item.role,
      });
      const actions = actionsFromInterfaces(item.interfaces);
      const interactive =
        password ||
        isInteractiveRole(item.role) ||
        actions.includes("click") ||
        actions.includes("type");
      if (interactiveOnly && !interactive) continue;

      if (item.states.length > 0) {
        const visible = hasState(item.states, STATE_VISIBLE);
        const showing = hasState(item.states, STATE_SHOWING);
        if (!visible && !showing) continue;
      }

      const bounds = item.interfaces.includes(ATSPI_COMPONENT_IFACE)
        ? await this.getExtents(bus, item.busName, item.objectPath)
        : undefined;

      // Never read text contents from password controls.
      let value: string | undefined;
      if (
        !password &&
        item.interfaces.includes(ATSPI_TEXT_IFACE) &&
        TEXT_VALUE_ROLES.has(item.role)
      ) {
        value = await this.getTextValue(bus, item.busName, item.objectPath);
      }

      const disabled =
        item.states.length > 0 &&
        (!hasState(item.states, STATE_ENABLED) ||
          !hasState(item.states, STATE_SENSITIVE));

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
        ...(hasState(item.states, STATE_FOCUSED) ? { focused: true } : {}),
        ...(hasState(item.states, STATE_SELECTED) ? { selected: true } : {}),
        ...(hasState(item.states, STATE_EXPANDED) ? { expanded: true } : {}),
        ...(hasState(item.states, STATE_INDETERMINATE)
          ? { checked: "mixed" as const }
          : hasState(item.states, STATE_CHECKED)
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

    try {
      switch (req.action) {
        case "click": {
          const actionIndex = await this.selectClickActionIndex(
            bus,
            req.busName,
            req.objectPath,
          );
          const reply = await bus.call(
            {
              destination: req.busName,
              path: req.objectPath,
              interface: ATSPI_ACTION_IFACE,
              member: "DoAction",
              signature: "i",
              body: [actionIndex],
            },
            { timeoutMs: this.timeoutMs },
          );
          return reply.body[0] === true
            ? { ok: true }
            : { ok: false, reason: "action_rejected" };
        }
        case "focus": {
          const reply = await bus.call(
            {
              destination: req.busName,
              path: req.objectPath,
              interface: ATSPI_COMPONENT_IFACE,
              member: "GrabFocus",
            },
            { timeoutMs: this.timeoutMs },
          );
          return reply.body[0] === true
            ? { ok: true }
            : { ok: false, reason: "focus_rejected" };
        }
        case "type": {
          const reply = await bus.call(
            {
              destination: req.busName,
              path: req.objectPath,
              interface: ATSPI_EDITABLE_TEXT_IFACE,
              member: "SetTextContents",
              signature: "s",
              body: [req.text ?? ""],
            },
            { timeoutMs: this.timeoutMs },
          );
          return reply.body[0] === true
            ? { ok: true }
            : { ok: false, reason: "set_text_rejected" };
        }
        case "select": {
          const reply = await bus.call(
            {
              destination: req.busName,
              path: req.objectPath,
              interface: ATSPI_SELECTION_IFACE,
              member: "SelectChild",
              signature: "i",
              body: [req.childIndex ?? 0],
            },
            { timeoutMs: this.timeoutMs },
          );
          return reply.body[0] === true
            ? { ok: true }
            : { ok: false, reason: "select_rejected" };
        }
      }
    } catch {
      return { ok: false, reason: "action_failed" };
    }
  }

  private async readCacheItems(
    bus: DBusConnection,
  ): Promise<CacheItem[] | null> {
    try {
      const reply = await bus.call(
        {
          destination: ATSPI_REGISTRY_BUS,
          path: ATSPI_CACHE_PATH,
          interface: ATSPI_CACHE_IFACE,
          member: "GetItems",
        },
        { timeoutMs: this.timeoutMs },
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

  private async walkDesktopRoot(
    bus: DBusConnection,
    maxDepth: number,
    budget: number,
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

    const items: CacheItem[] = [];
    const queue: Array<{
      busName: string;
      objectPath: string;
      appKey: string;
      parentKey: string;
      depth: number;
    }> = [];

    for (const [b, p] of rootChildren) {
      queue.push({
        busName: b,
        objectPath: p,
        appKey: refKey(b, p),
        parentKey: "",
        depth: 0,
      });
    }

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
    const reply = await bus.call(
      {
        destination: busName,
        path: objectPath,
        interface: ATSPI_ACCESSIBLE_IFACE,
        member: "GetChildren",
      },
      { timeoutMs: this.timeoutMs },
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
    try {
      const [nameReply, roleReply, stateReply, ifaceReply] = await Promise.all([
        bus
          .call(
            {
              destination: busName,
              path: objectPath,
              interface: DBUS_PROPS_IFACE,
              member: "Get",
              signature: "ss",
              body: [ATSPI_ACCESSIBLE_IFACE, "Name"],
            },
            { timeoutMs: this.timeoutMs },
          )
          .catch(() => null),
        bus.call(
          {
            destination: busName,
            path: objectPath,
            interface: ATSPI_ACCESSIBLE_IFACE,
            member: "GetRole",
          },
          { timeoutMs: this.timeoutMs },
        ),
        bus
          .call(
            {
              destination: busName,
              path: objectPath,
              interface: ATSPI_ACCESSIBLE_IFACE,
              member: "GetState",
            },
            { timeoutMs: this.timeoutMs },
          )
          .catch(() => null),
        bus
          .call(
            {
              destination: busName,
              path: objectPath,
              interface: ATSPI_ACCESSIBLE_IFACE,
              member: "GetInterfaces",
            },
            { timeoutMs: this.timeoutMs },
          )
          .catch(() => null),
      ]);

      const rawName = unwrapVariant(nameReply?.body[0]);
      const name = typeof rawName === "string" ? rawName : "";
      const roleId =
        typeof roleReply.body[0] === "number" ? roleReply.body[0] : -1;
      const states = asNumberArray(stateReply?.body[0]);
      const interfaces = asStringArray(ifaceReply?.body[0]);

      return {
        refKey: refKey(busName, objectPath),
        busName,
        objectPath,
        appKey,
        parentKey,
        interfaces,
        name,
        roleId,
        role: roleFromId(roleId),
        description: "",
        states,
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
      const reply = await bus.call(
        {
          destination: busName,
          path: objectPath,
          interface: ATSPI_COMPONENT_IFACE,
          member: "GetExtents",
          signature: "u",
          body: [ATSPI_COORD_TYPE_SCREEN],
        },
        { timeoutMs: this.timeoutMs },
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
      const reply = await bus.call(
        {
          destination: busName,
          path: objectPath,
          interface: ATSPI_TEXT_IFACE,
          member: "GetText",
          signature: "ii",
          body: [0, MAX_VALUE_CHARS],
        },
        { timeoutMs: this.timeoutMs },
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
    try {
      const countReply = await bus.call(
        {
          destination: busName,
          path: objectPath,
          interface: ATSPI_ACTION_IFACE,
          member: "GetNActions",
        },
        { timeoutMs: this.timeoutMs },
      );
      const count =
        typeof countReply.body[0] === "number"
          ? Math.min(countReply.body[0], 10)
          : 0;
      for (let i = 0; i < count; i++) {
        const nameReply = await bus
          .call(
            {
              destination: busName,
              path: objectPath,
              interface: ATSPI_ACTION_IFACE,
              member: "GetName",
              signature: "i",
              body: [i],
            },
            { timeoutMs: this.timeoutMs },
          )
          .catch(() => null);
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
