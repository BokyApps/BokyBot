/**
 * OB-81 (Sarel 2026-11-14): "the back button should send you to whatever the previous state
 * was. Right now it backs out of the entire bokybot. Eg if I go to Boss chat, then go to
 * Researcher, and tap back in android navigation, it should go back to Boss."
 *
 * The app used to rewrite one address-bar entry (`history.replaceState`), so the browser and
 * the Android shell saw a single page and Back left the site. This module owns that one
 * address bar: a *meaningful* move (another chat, another screen, Settings, the chats drawer,
 * a lightbox, the chat menu) **pushes** an entry, a correction (first load, an old route, a
 * deleted chat, typing) **replaces** the current one, and `popstate` hands the state back to
 * the app to draw — without pushing again.
 *
 * The URL keeps the fragment formats the app already had (`#chats&conversation=…`,
 * `#chats&bot=…`, `#settings/<section>`, `#wiki&page=…`, `#routines`), so old links, a
 * refresh and a share still land on the same screen. `history.state` carries the same
 * information typed, which is what makes `popstate` a restore instead of a guess.
 *
 * Stacked transient overlays (`layers`) also live in `history.state` (never in the URL hash)
 * so Android hardware/gesture Back (`WebView.goBack()` -> `popstate`) closes the topmost
 * open drawer, palette, trace, takeover or nested dialog instead of navigating the page
 * behind it.
 *
 * Async `history.back()` race-condition rules:
 * - Real browsers dispatch `popstate` asynchronously after `history.back()`, so calling
 *   `push()` immediately after `closeLayer()` / `closeOverlay()` / `back()` would push on
 *   top of the stale entry before `popstate` unwinds it, or a rapid double ×/Escape would
 *   pop two entries.
 * - `useNavHistory` holds a traversal lock (`pendingRef`) from the moment `history.back()`
 *   is called until `popstate` restores state (with a 600 ms safety fallback).
 * - While the lock is active: a second `back()` is deduped (returns `true` without calling
 *   `history.back()` again), and any mutating call (`push`, `replace`, `openLayer`,
 *   `replaceTopLayer`, `closeLayer`, `consumeLayer`, `closeOverlay`) is queued and drained
 *   sequentially right after `popstate` restores `stateRef.current`.
 * - Transient choosers (e.g. Command Palette) use `consumeLayer(kind, run)` so the first
 *   synchronous `push` or `openLayer` replaces the chooser's entry directly with zero
 *   `history.back()` traversals.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  fragmentDeepLink,
  fragmentTab,
  isBrainRoute,
  type Tab,
} from "./tabs.ts";

/** A screen of its own. Settings is an overlay now, and Devices/Registry live inside it. */
export type NavScreen = "chats" | "wiki" | "routines" | "tasks" | "rooms";

/** What can sit on top of a screen and be closed by Back. */
export type NavOverlay = "settings" | "chats" | "lightbox" | "more";

/** Transient overlay/drawer/dialog layers stacked above the current screen/overlay. */
export type NavLayerKind =
  | "palette"
  | "needs_you"
  | "supervision"
  | "worktree_diff"
  | "trace"
  | "takeover"
  | "dialog";

export interface NavLayer {
  kind: NavLayerKind;
  /** Optional opaque key (<= MAX_LAYER_KEY chars) to distinguish stacked instances. */
  key?: string;
}

export interface NavState {
  /** Shape version: a state written by another build is read as "not ours". */
  v: 1;
  /** The screen behind any overlay. */
  screen: NavScreen;
  /** The bot whose chat is shown (or started) when no conversation is open. */
  botId?: string;
  /** The open conversation. Either this or `botId`, never both, when the chat is open. */
  conversationId?: string;
  /** The open background task when `screen === "tasks"` (`#tasks&task=…`). */
  taskId?: string;
  /** What is open on top of the screen. */
  overlay?: NavOverlay;
  /** OB-08b: the Settings section, so a refresh lands on it. */
  section?: string;
  /** OB-55: the wiki page in the pane (`#wiki&page=…`). */
  page?: string;
  /**
   * Which image a `lightbox` entry shows (Sol's review of #499): an opaque key the
   * lightbox that pushed it recognises, so Forward reopens that image. Only kept while the
   * overlay is the lightbox.
   */
  image?: string;
  /**
   * Stacked transient layers (mobile split drawers, command palette, trace sheet, browser
   * takeover, nested dialogs). Kept in `history.state` only, never in the URL hash.
   */
  layers?: readonly NavLayer[];
  /**
   * How many app entries deep this state is; 0 is the page's first entry. It is what tells
   * "closing Settings" whether Back returns inside the app or would leave it.
   */
  index: number;
}

/** A change to the current state. An explicit `undefined` clears the field. */
export interface NavPatch {
  screen?: NavScreen | undefined;
  botId?: string | undefined;
  conversationId?: string | undefined;
  taskId?: string | undefined;
  overlay?: NavOverlay | undefined;
  section?: string | undefined;
  page?: string | undefined;
  image?: string | undefined;
  layers?: readonly NavLayer[] | undefined;
}

export interface NavController {
  state: NavState;
  /** The topmost stacked overlay layer, if any. */
  topLayer: NavLayer | undefined;
  /** A meaningful move: a new browser (and Android) back entry. Identical states dedupe. */
  push: (patch: NavPatch) => void;
  /** A correction or an update in place: no new entry, so Back skips it. */
  replace: (patch: NavPatch) => void;
  /**
   * Goes to the previous entry this build wrote, when there is one. False means the page is
   * on its first entry: the caller has to replace or push instead, or Back would leave.
   */
  back: () => boolean;
  /**
   * Closes the overlay this entry opened: Back when there is an entry to return to (so × and
   * Back stay in sync and leave no dead entry), a replace when this is the first entry.
   * Returns true when it went back.
   */
  closeOverlay: () => boolean;
  /**
   * Pushes a transient layer onto the stack. Switching between split-pane tabs
   * (`needs_you` | `supervision` | `worktree_diff`) replaces the top split layer in place
   * so one Back closes the drawer regardless of tab switches.
   */
  openLayer: (layer: NavLayer) => void;
  /** Replaces the top layer in place without creating a new history entry. */
  replaceTopLayer: (layer: NavLayer) => void;
  /**
   * Closes a layer matching `kind` (and optional `key`). Pops via `back()` when it is on top
   * and `index > 0` (returns `true`); replaces in place when at `index === 0` or below top
   * (returns `false`). No-op if absent.
   */
  closeLayer: (kind: NavLayerKind, key?: string) => boolean;
  /**
   * Runs a transient chooser action (`run`) so the first synchronous `push` or `openLayer`
   * replaces the chooser's entry directly (0 traversals). If `run` writes nothing and the
   * layer is still present afterwards, closes it via `closeLayer(kind)`.
   */
  consumeLayer: (kind: NavLayerKind, run: () => void) => void;
}

/**
 * OB-78d/OB-81: Ask Boss leaves Settings for the chats screen. It is a move, not a
 * correction, so Back returns to Settings on the section it was asked from. App.tsx's
 * `askBoss` calls this; the test drives the same function.
 */
export function leaveSettingsForChats(nav: NavController): void {
  nav.push({ screen: "chats", overlay: undefined, section: undefined });
}

/**
 * The pieces of the browser the controller reads, small enough that a test can stand one up
 * without a DOM. `window` is one structurally; the cast is in `browserEnv`.
 */
export interface NavEnv {
  history: {
    state: unknown;
    pushState(state: unknown, unused: string, url?: string | null): void;
    replaceState(state: unknown, unused: string, url?: string | null): void;
    back(): void;
  };
  location: { hash: string };
  addEventListener(
    type: "popstate" | "hashchange",
    listener: (event: { state?: unknown }) => void,
  ): void;
  removeEventListener(
    type: "popstate" | "hashchange",
    listener: (event: { state?: unknown }) => void,
  ): void;
}

export const NavContext = createContext<NavController | undefined>(undefined);

/** The nav controller for this page. Undefined outside the app (a bare `ChatView` in a test). */
export function useNav(): NavController | undefined {
  return useContext(NavContext);
}

const SCREENS: readonly NavScreen[] = [
  "chats",
  "wiki",
  "routines",
  "tasks",
  "rooms",
];
const OVERLAYS: readonly NavOverlay[] = [
  "settings",
  "chats",
  "lightbox",
  "more",
];
const LAYER_KINDS: readonly NavLayerKind[] = [
  "palette",
  "needs_you",
  "supervision",
  "worktree_diff",
  "trace",
  "takeover",
  "dialog",
];
const SPLIT_LAYER_KINDS: readonly NavLayerKind[] = [
  "needs_you",
  "supervision",
  "worktree_diff",
];

function isScreen(value: unknown): value is NavScreen {
  return SCREENS.includes(value as NavScreen);
}

/** A lightbox entry's image key is short and opaque; anything longer is not ours. */
export const MAX_IMAGE_KEY = 200;

/** A stacked layer's opaque key bound and maximum stack depth. */
export const MAX_LAYER_KEY = 200;
export const MAX_LAYERS = 8;

function isOverlay(value: unknown): value is NavOverlay {
  return OVERLAYS.includes(value as NavOverlay);
}

function isLayerKind(value: unknown): value is NavLayerKind {
  return LAYER_KINDS.includes(value as NavLayerKind);
}

function isSplitLayerKind(kind: NavLayerKind): boolean {
  return SPLIT_LAYER_KINDS.includes(kind);
}

function isNavLayer(value: unknown): value is NavLayer {
  if (typeof value !== "object" || value === null) return false;
  const layer = value as Record<string, unknown>;
  return (
    isLayerKind(layer.kind) &&
    (layer.key === undefined ||
      (typeof layer.key === "string" && layer.key.length <= MAX_LAYER_KEY))
  );
}

function normalizeLayer(layer: NavLayer): NavLayer {
  return layer.key !== undefined
    ? { kind: layer.kind, key: layer.key.slice(0, MAX_LAYER_KEY) }
    : { kind: layer.kind };
}

function normalizeLayers(
  layers: readonly NavLayer[] | undefined,
): readonly NavLayer[] | undefined {
  if (!layers || layers.length === 0) return undefined;
  return layers.slice(-MAX_LAYERS).map(normalizeLayer);
}

function sameLayer(a: NavLayer, b: NavLayer): boolean {
  return a.kind === b.kind && a.key === b.key;
}

function sameLayers(
  a: readonly NavLayer[] | undefined,
  b: readonly NavLayer[] | undefined,
): boolean {
  const x = a && a.length > 0 ? a : undefined;
  const y = b && b.length > 0 ? b : undefined;
  if (x === undefined && y === undefined) return true;
  if (x === undefined || y === undefined || x.length !== y.length) return false;
  for (let i = 0; i < x.length; i += 1) {
    const ai = x[i];
    const bi = y[i];
    if (!ai || !bi || !sameLayer(ai, bi)) return false;
  }
  return true;
}

function matchesLayer(
  layer: NavLayer,
  kind: NavLayerKind,
  key?: string,
): boolean {
  if (layer.kind !== kind) return false;
  if (key === undefined) return true;
  return layer.key === key.slice(0, MAX_LAYER_KEY);
}

/** `history.state` is data from this page, but it is still read as untrusted input. */
export function isNavState(value: unknown): value is NavState {
  if (typeof value !== "object" || value === null) return false;
  const s = value as Record<string, unknown>;
  return (
    s.v === 1 &&
    isScreen(s.screen) &&
    (s.overlay === undefined || isOverlay(s.overlay)) &&
    (s.botId === undefined || typeof s.botId === "string") &&
    (s.conversationId === undefined || typeof s.conversationId === "string") &&
    (s.taskId === undefined || typeof s.taskId === "string") &&
    (s.section === undefined || typeof s.section === "string") &&
    (s.page === undefined || typeof s.page === "string") &&
    (s.image === undefined ||
      (typeof s.image === "string" && s.image.length <= MAX_IMAGE_KEY)) &&
    (s.layers === undefined ||
      (Array.isArray(s.layers) &&
        s.layers.length <= MAX_LAYERS &&
        s.layers.every(isNavLayer))) &&
    typeof s.index === "number" &&
    Number.isInteger(s.index) &&
    s.index >= 0
  );
}

/** A page slug from a `#wiki&page=…` fragment; the Hub validates it for real. */
function wikiPage(hash: string): string | undefined {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw === "") return undefined;
  const params = new URLSearchParams(raw);
  if (params.get("wiki") !== "" && params.get("tab") !== "wiki")
    return undefined;
  const page = params.get("page");
  if (page === null || page.length > 200) return undefined;
  // A fragment is user text: keep control characters out of a request.
  for (const char of page) {
    const code = char.codePointAt(0);
    if (code !== undefined && (code < 0x20 || code === 0x7f)) return undefined;
  }
  return page;
}

/**
 * The Settings section an address names, without deciding whether this user has it — that is
 * `SettingsPage`'s call. Only the URL's shape is read, so a refresh reopens the same section.
 */
export function settingsSectionInHash(hash: string): string | undefined {
  if (isBrainRoute(hash)) return "brains";
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const section = /^settings\/([a-z]+)$/.exec(raw)?.[1];
  if (section !== undefined) return section === "safety" ? "vault" : section;
  // OB-44: the old `#devices` and `#registry` links are Settings sections now.
  if (raw === "devices" || raw === "registry") return raw;
  return undefined;
}

/** The URL an entry shows: the app's existing fragment formats, unchanged. */
export function navUrl(state: NavState): string {
  if (state.overlay === "settings") {
    return state.section ? `#settings/${state.section}` : "#settings";
  }
  switch (state.screen) {
    case "chats":
      if (state.conversationId)
        return `#chats&conversation=${encodeURIComponent(state.conversationId)}`;
      if (state.botId) return `#chats&bot=${encodeURIComponent(state.botId)}`;
      return "#chats";
    case "wiki":
      return state.page
        ? `#wiki&page=${encodeURIComponent(state.page)}`
        : "#wiki";
    case "tasks":
      return state.taskId
        ? `#tasks&task=${encodeURIComponent(state.taskId)}`
        : "#tasks";
    default:
      return `#${state.screen}`;
  }
}

function withoutIndex(state: NavState): Omit<NavState, "index"> {
  const layers = normalizeLayers(state.layers);
  return {
    v: state.v,
    screen: state.screen,
    ...(state.botId !== undefined ? { botId: state.botId } : {}),
    ...(state.conversationId !== undefined
      ? { conversationId: state.conversationId }
      : {}),
    ...(state.taskId !== undefined ? { taskId: state.taskId } : {}),
    ...(state.overlay !== undefined ? { overlay: state.overlay } : {}),
    ...(state.section !== undefined ? { section: state.section } : {}),
    ...(state.page !== undefined ? { page: state.page } : {}),
    ...(state.image !== undefined ? { image: state.image } : {}),
    ...(layers !== undefined ? { layers } : {}),
  };
}

/** Two states a person cannot tell apart: pushing the second would make a dead Back step. */
export function sameNav(a: NavState, b: NavState): boolean {
  const x = withoutIndex(a);
  const y = withoutIndex(b);
  return (
    x.screen === y.screen &&
    x.botId === y.botId &&
    x.conversationId === y.conversationId &&
    x.taskId === y.taskId &&
    x.overlay === y.overlay &&
    x.section === y.section &&
    x.page === y.page &&
    x.image === y.image &&
    sameLayers(x.layers, y.layers)
  );
}

/** `base` with `patch` applied; an explicit `undefined` in the patch clears a field. */
export function mergeNav(base: NavState, patch: NavPatch): NavState {
  const next: NavState = {
    v: 1,
    screen: patch.screen ?? base.screen,
    index: base.index,
  };
  const botId = "botId" in patch ? patch.botId : base.botId;
  const conversationId =
    "conversationId" in patch ? patch.conversationId : base.conversationId;
  const taskId = "taskId" in patch ? patch.taskId : base.taskId;
  const overlay = "overlay" in patch ? patch.overlay : base.overlay;
  const section = "section" in patch ? patch.section : base.section;
  const page = "page" in patch ? patch.page : base.page;
  const layers = normalizeLayers(
    "layers" in patch ? patch.layers : base.layers,
  );
  if (botId !== undefined) next.botId = botId;
  if (conversationId !== undefined) next.conversationId = conversationId;
  if (next.screen === "tasks" && taskId !== undefined) next.taskId = taskId;
  if (overlay !== undefined) next.overlay = overlay;
  if (section !== undefined) next.section = section;
  if (page !== undefined) next.page = page;
  // The image belongs to a lightbox entry only: any other overlay (or none) drops it.
  const image = "image" in patch ? patch.image : base.image;
  if (overlay === "lightbox" && image !== undefined) next.image = image;
  if (layers !== undefined) next.layers = layers;
  return next;
}

/** The state an address names, for an external link, a popstate with no state, or a refresh. */
export function navFromHash(hash: string): NavState | undefined {
  if (isBrainRoute(hash)) {
    return {
      v: 1,
      screen: "chats",
      overlay: "settings",
      section: "brains",
      index: 0,
    };
  }
  const tab: Tab | undefined = fragmentTab(hash);
  if (tab === undefined) return undefined;
  if (tab === "settings" || tab === "devices" || tab === "registry") {
    const section = settingsSectionInHash(hash);
    return {
      v: 1,
      screen: "chats",
      overlay: "settings",
      ...(section !== undefined ? { section } : {}),
      index: 0,
    };
  }
  if (tab === "chats") {
    const deep = fragmentDeepLink(hash);
    return {
      v: 1,
      screen: "chats",
      ...(deep?.conversationId !== undefined
        ? { conversationId: deep.conversationId }
        : deep?.botId !== undefined
          ? { botId: deep.botId }
          : {}),
      index: 0,
    };
  }
  if (tab === "wiki") {
    const page = wikiPage(hash);
    return {
      v: 1,
      screen: "wiki",
      ...(page !== undefined ? { page } : {}),
      index: 0,
    };
  }
  if (tab === "tasks") {
    const deep = fragmentDeepLink(hash);
    return {
      v: 1,
      screen: "tasks",
      ...(deep?.taskId !== undefined ? { taskId: deep.taskId } : {}),
      index: 0,
    };
  }
  if (tab === "routines") return { v: 1, screen: tab, index: 0 };
  if (tab === "rooms") return { v: 1, screen: tab, index: 0 };
  return undefined;
}

/** What `App`'s props and the address say the page opens on. */
export function initialNavState(input: {
  initialTab?: Tab | undefined;
  initialConversationId?: string | undefined;
  initialBotId?: string | undefined;
  initialTaskId?: string | undefined;
  /** OB-77/OB-70 proof seeds: an overlay open on first paint. */
  overlay?: NavOverlay | undefined;
  hash?: string | undefined;
}): NavState {
  const hash = input.hash ?? "";
  const tab = input.initialTab ?? fragmentTab(hash);
  const settings =
    tab === "settings" || tab === "devices" || tab === "registry";
  const section = settings ? settingsSectionInHash(hash) : undefined;
  const page = tab === "wiki" ? wikiPage(hash) : undefined;
  /**
   * OB-81: a `#chats&conversation=…` or `#tasks&task=…` link is the page's first state,
   * not a push on top of an empty one — so Back on a link leaves BokyBot on the first
   * press, and a refresh keeps the target. Explicit props still win.
   */
  const deep =
    tab === "chats" || tab === "tasks" ? fragmentDeepLink(hash) : undefined;
  const fromProps =
    input.initialConversationId !== undefined ||
    input.initialBotId !== undefined;
  const conversationId =
    input.initialConversationId ??
    (fromProps ? undefined : deep?.conversationId);
  const botId =
    input.initialConversationId !== undefined
      ? undefined
      : (input.initialBotId ?? (fromProps ? undefined : deep?.botId));
  const taskId =
    tab === "tasks" ? (input.initialTaskId ?? deep?.taskId) : undefined;
  const screen: NavScreen = settings ? "chats" : (tab ?? "chats");
  return {
    v: 1,
    screen: screen as NavScreen,
    ...(conversationId !== undefined
      ? { conversationId }
      : botId !== undefined
        ? { botId }
        : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(settings
      ? { overlay: "settings" as const }
      : input.overlay !== undefined
        ? { overlay: input.overlay }
        : {}),
    ...(section !== undefined ? { section } : {}),
    ...(page !== undefined ? { page } : {}),
    index: 0,
  };
}

function browserEnv(): NavEnv | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as unknown as NavEnv);
}

const dialogRegistries = new WeakMap<
  NavController["openLayer"],
  Map<string, number>
>();

/** Internal helper for `useBackDismiss` to track live locally-controlled dialog layers. */
export function retainDialogLayer(nav: NavController, key: string): () => void {
  const map = dialogRegistries.get(nav.openLayer);
  if (!map) return () => {};
  const normalized = key.slice(0, MAX_LAYER_KEY);
  map.set(normalized, (map.get(normalized) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (map.get(normalized) ?? 1) - 1;
    if (next <= 0) map.delete(normalized);
    else map.set(normalized, next);
  };
}

const TRANSIENT_ON_LOAD_LAYERS: ReadonlySet<NavLayerKind> = new Set([
  "dialog",
  "palette",
  "takeover",
]);

function stripTransientLayersOnLoad(
  s: NavState,
  mounted: ReadonlyMap<string, number>,
): NavState {
  if (!s.layers || s.layers.length === 0) return s;
  const kept = s.layers.filter((entry) => {
    if (!TRANSIENT_ON_LOAD_LAYERS.has(entry.kind)) return true;
    return (
      entry.kind === "dialog" &&
      entry.key !== undefined &&
      (mounted.get(entry.key) ?? 0) > 0
    );
  });
  if (kept.length === s.layers.length) return s;
  const next: NavState = { ...s };
  if (kept.length > 0) next.layers = kept;
  else delete next.layers;
  return next;
}

function stripOrphanedDialogs(
  s: NavState,
  mounted: ReadonlyMap<string, number>,
): NavState {
  if (!s.layers || s.layers.length === 0) return s;
  const kept = s.layers.filter(
    (entry) =>
      entry.kind !== "dialog" ||
      (entry.key !== undefined && (mounted.get(entry.key) ?? 0) > 0),
  );
  if (kept.length === s.layers.length) return s;
  const next: NavState = { ...s };
  if (kept.length > 0) next.layers = kept;
  else delete next.layers;
  return next;
}

function stripTopmostLayer(
  layers: readonly NavLayer[] | undefined,
  kind: NavLayerKind,
  key?: string,
): readonly NavLayer[] | undefined {
  if (!layers || layers.length === 0) return undefined;
  let idx = -1;
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const entry = layers[i];
    if (entry && matchesLayer(entry, kind, key)) {
      idx = i;
      break;
    }
  }
  if (idx === -1) return layers;
  const remaining = [...layers.slice(0, idx), ...layers.slice(idx + 1)];
  return remaining.length > 0 ? remaining : undefined;
}

type PendingBackTarget =
  | { type: "back" }
  | { type: "overlay"; overlay: NavOverlay }
  | { type: "layer"; kind: NavLayerKind; key?: string | undefined };

interface PendingTraversal {
  fromIndex: number;
  target: PendingBackTarget;
  queue: (() => void)[];
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Owns the address bar for this page. Mounted once, by `App`; every screen reads the current
 * state from the context and calls `push`/`replace` through it. The environment is injectable
 * so the controller can be tested without a browser (OB-81).
 */
export function useNavHistory(
  initial: NavState,
  injected?: NavEnv | undefined,
): NavController {
  const [state, setState] = useState<NavState>(initial);
  const stateRef = useRef(state);
  stateRef.current = state;
  const initialRef = useRef(initial);
  const envRef = useRef<NavEnv | undefined>(injected ?? browserEnv());
  const mountedDialogsRef = useRef(new Map<string, number>());
  const pendingRef = useRef<PendingTraversal | null>(null);
  const consumingRef = useRef<{ kind: NavLayerKind; wrote: boolean } | null>(
    null,
  );

  const flush = useRef(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingRef.current = null;
    for (const task of pending.queue) {
      // An earlier queued task may start a new async `back()` and re-populate `pendingRef`.
      const rearmed = pendingRef.current as PendingTraversal | null;
      if (rearmed !== null) {
        rearmed.queue.push(task);
      } else {
        task();
      }
    }
  }).current;

  const write = useRef((next: NavState, mode: "push" | "replace") => {
    const env = envRef.current;
    if (env) {
      try {
        if (mode === "push") {
          // A child layout effect (e.g. `useBackDismiss` on initial mount) can push before
          // `useNavHistory`'s mount effect replaces entry 0. Seed entry 0 first so Back from
          // entry 1 lands on a typed `NavState` rather than an empty `null` browser entry.
          if (stateRef.current.index === 0 && !isNavState(env.history.state)) {
            env.history.replaceState(
              stateRef.current,
              "",
              navUrl(stateRef.current),
            );
          }
          env.history.pushState(next, "", navUrl(next));
        } else {
          env.history.replaceState(next, "", navUrl(next));
        }
      } catch {
        // An opaque origin or a sandboxed frame refuses the write; the app still moves, so a
        // click is never lost, and Back simply has nothing extra to do.
      }
    }
    stateRef.current = next;
    setState(next);
  }).current;

  useEffect(() => {
    const env = envRef.current;
    const first = initialRef.current;
    // The entry this page opened on carries the typed state, so Back can return to it. A
    // refresh keeps the browser's own entry, and its depth.
    const rawExisting =
      env && isNavState(env.history.state) ? env.history.state : undefined;
    const existing =
      rawExisting !== undefined
        ? stripTransientLayersOnLoad(rawExisting, mountedDialogsRef.current)
        : undefined;
    const strippedExisting =
      rawExisting !== undefined &&
      existing !== undefined &&
      !sameNav(rawExisting, existing);
    const fromHash = env ? navFromHash(env.location.hash) : undefined;
    /**
     * A screen's own mount effect can push before this one runs (child effects run first):
     * a deep link opens its chat that way. That entry is deeper than the page's first, so it
     * is adopted instead of being overwritten back to the first — the bug that lost an
     * `#chats&conversation=…` link (OB-81).
     */
    const adopted =
      existing !== undefined && existing.index > first.index
        ? existing
        : undefined;
    const adoptedLayers =
      existing !== undefined &&
      existing.layers !== undefined &&
      existing.layers.length > 0 &&
      existing.screen === first.screen &&
      existing.overlay === first.overlay
        ? normalizeLayers(existing.layers)
        : undefined;
    const start: NavState = adopted ?? {
      ...first,
      ...(first.overlay === "settings" &&
      fromHash?.section !== undefined &&
      first.section === undefined
        ? { section: fromHash.section }
        : {}),
      ...(adoptedLayers !== undefined ? { layers: adoptedLayers } : {}),
      index: existing?.index ?? 0,
    };
    stateRef.current = start;
    setState(start);
    if (env && (adopted === undefined || strippedExisting)) {
      try {
        env.history.replaceState(start, "", navUrl(start));
      } catch {
        // See `write`: the screen shown is the one that matters.
      }
    }

    /**
     * A popstate (Back, Forward, a phone gesture, the Android shell) restores the state that
     * entry carries, or reads the address when another page wrote it. It never pushes: that
     * would add the dead entry this card is about.
     */
    const restore = (eventState: unknown) => {
      const oursRaw = isNavState(eventState) ? eventState : undefined;
      if (oursRaw !== undefined) {
        const ours = stripOrphanedDialogs(oursRaw, mountedDialogsRef.current);
        const stripped = !sameNav(oursRaw, ours);
        if (stripped && env) {
          try {
            env.history.replaceState(ours, "", navUrl(ours));
          } catch {
            // Keep the cleaned in-memory state even if history refuses replaceState.
          }
        }
        // Adopt the restored browser index even when visual state matches (`sameNav`),
        // so `stateRef.current.index` never drifts out of sync with browser history.
        if (
          sameNav(stateRef.current, ours) &&
          stateRef.current.index === ours.index
        ) {
          return;
        }
        stateRef.current = ours;
        setState(ours);
        return;
      }
      const read = env ? navFromHash(env.location.hash) : undefined;
      if (read === undefined) return;
      // A hashchange after a popstate describes the same entry; keep its index.
      if (sameNav(stateRef.current, read)) return;
      // A fragment this build did not write (typed into the bar, a link, another page's
      // entry): the browser already made the entry, so adopt it one step deeper and write the
      // canonical address for it. Replace, not push: the entry exists.
      const next: NavState = {
        ...read,
        index: stateRef.current.index + 1,
      };
      stateRef.current = next;
      setState(next);
      if (env) {
        try {
          env.history.replaceState(next, "", navUrl(next));
        } catch {
          // The fragment stays as typed; the screen is still the one it names.
        }
      }
    };
    /**
     * A browser sends `hashchange` after the `popstate` of the same move when the two
     * fragments differ — in its own task, so no flag can pair them. The rule is the entry
     * itself: when its drawn state already describes this URL, the popstate restored it and
     * the hashchange must not read the address again. A drawer, a lightbox or the chat menu
     * is not in the URL, and re-reading it would drop the overlay and miscount the entry
     * (OB-81). A fragment typed by the person is a new browser entry, with no state of this
     * build, so it is still followed.
     */
    const onPop = (event: { state?: unknown }) => {
      restore(event.state);
      flush();
    };
    const onHash = () => {
      const current =
        env && isNavState(env.history.state) ? env.history.state : undefined;
      if (env && current !== undefined && navUrl(current) === env.location.hash)
        return;
      restore(undefined);
    };
    env?.addEventListener("popstate", onPop);
    env?.addEventListener("hashchange", onHash);
    return () => {
      if (pendingRef.current) {
        clearTimeout(pendingRef.current.timer);
        pendingRef.current = null;
      }
      env?.removeEventListener("popstate", onPop);
      env?.removeEventListener("hashchange", onHash);
    };
  }, [flush]);

  const startBack = useCallback(
    (target: PendingBackTarget): boolean => {
      if (pendingRef.current !== null) return true;
      const env = envRef.current;
      if (!env || stateRef.current.index <= 0) return false;
      pendingRef.current = {
        fromIndex: stateRef.current.index,
        target,
        queue: [],
        timer: setTimeout(flush, 600),
      };
      try {
        env.history.back();
        return true;
      } catch {
        flush();
        return false;
      }
    },
    [flush],
  );

  // Stable methods, so a screen's effect that names `nav` does not re-subscribe on every
  // render. They read the live state from the ref, never from this render's closure.
  const back = useCallback(() => startBack({ type: "back" }), [startBack]);

  const push = useCallback(
    (patch: NavPatch) => {
      if (pendingRef.current !== null) {
        pendingRef.current.queue.push(() => push(patch));
        return;
      }
      const now = stateRef.current;
      // Navigating away drops stacked transient layers unless the patch keeps/sets them.
      const effective: NavPatch =
        "layers" in patch ? patch : { ...patch, layers: undefined };
      const next = mergeNav(now, effective);
      const consuming = consumingRef.current;
      if (consuming !== null && !consuming.wrote) {
        const beneath = mergeNav(now, {
          layers: stripTopmostLayer(now.layers, consuming.kind),
        });
        // Destination matches the state already beneath the chooser: let `consumeLayer`
        // pop the chooser entry cleanly instead of writing a dead duplicate entry.
        if (sameNav(next, beneath)) return;
        consuming.wrote = true;
        if (sameNav(now, next)) return;
        write(next, "replace");
        return;
      }
      if (sameNav(now, next)) return;
      next.index = now.index + 1;
      write(next, "push");
    },
    [write],
  );

  const replace = useCallback(
    (patch: NavPatch) => {
      if (pendingRef.current !== null) {
        pendingRef.current.queue.push(() => replace(patch));
        return;
      }
      const now = stateRef.current;
      const consuming = consumingRef.current;
      if (consuming !== null && !consuming.wrote) {
        const effective: NavPatch =
          "layers" in patch
            ? patch
            : {
                ...patch,
                layers: stripTopmostLayer(now.layers, consuming.kind),
              };
        const next = mergeNav(now, effective);
        const beneath = mergeNav(now, {
          layers: stripTopmostLayer(now.layers, consuming.kind),
        });
        if (sameNav(next, beneath)) return;
        consuming.wrote = true;
        if (sameNav(now, next)) return;
        write(next, "replace");
        return;
      }
      const next = mergeNav(now, patch);
      if (sameNav(now, next)) return;
      write(next, "replace");
    },
    [write],
  );

  const replaceTopLayer = useCallback(
    (layer: NavLayer) => {
      if (pendingRef.current !== null) {
        pendingRef.current.queue.push(() => replaceTopLayer(layer));
        return;
      }
      const now = stateRef.current;
      const normalized = normalizeLayer(layer);
      const cur = now.layers ?? [];
      const nextLayers =
        cur.length > 0 ? [...cur.slice(0, -1), normalized] : [normalized];
      const next = mergeNav(now, { layers: nextLayers });
      if (sameNav(now, next)) return;
      write(next, "replace");
    },
    [write],
  );

  const openLayer = useCallback(
    (layer: NavLayer) => {
      if (pendingRef.current !== null) {
        pendingRef.current.queue.push(() => openLayer(layer));
        return;
      }
      const now = stateRef.current;
      const normalized = normalizeLayer(layer);
      const cur = now.layers ?? [];
      const consuming = consumingRef.current;
      if (consuming !== null && !consuming.wrote) {
        const base = stripTopmostLayer(cur, consuming.kind) ?? [];
        const baseTop = base.at(-1);
        const nextLayers =
          baseTop !== undefined &&
          isSplitLayerKind(baseTop.kind) &&
          isSplitLayerKind(normalized.kind)
            ? [...base.slice(0, -1), normalized]
            : baseTop !== undefined && sameLayer(baseTop, normalized)
              ? base
              : [...base, normalized].slice(-MAX_LAYERS);
        const next = mergeNav(now, { layers: nextLayers });
        const beneath = mergeNav(now, {
          layers: base.length > 0 ? base : undefined,
        });
        // Opening the layer already sitting beneath the chooser would duplicate it:
        // leave `consuming.wrote = false` so `consumeLayer` pops the chooser cleanly.
        if (sameNav(next, beneath)) return;
        consuming.wrote = true;
        if (sameNav(now, next)) return;
        write(next, "replace");
        return;
      }
      const top = cur.at(-1);
      if (
        top !== undefined &&
        isSplitLayerKind(top.kind) &&
        isSplitLayerKind(normalized.kind)
      ) {
        replaceTopLayer(normalized);
        return;
      }
      if (top !== undefined && sameLayer(top, normalized)) return;
      const nextLayers = [...cur, normalized].slice(-MAX_LAYERS);
      const next = mergeNav(now, { layers: nextLayers });
      if (sameNav(now, next)) return;
      next.index = now.index + 1;
      write(next, "push");
    },
    [replaceTopLayer, write],
  );
  dialogRegistries.set(openLayer, mountedDialogsRef.current);

  const closeLayer = useCallback(
    (kind: NavLayerKind, key?: string): boolean => {
      const now = stateRef.current;
      const cur = now.layers ?? [];
      let idx = -1;
      for (let i = cur.length - 1; i >= 0; i -= 1) {
        const entry = cur[i];
        if (entry && matchesLayer(entry, kind, key)) {
          idx = i;
          break;
        }
      }
      if (idx === -1) return false;
      const pending = pendingRef.current;
      if (pending !== null) {
        // Discard rapid duplicate close calls targeting the same entry that already has
        // an in-flight `back()` traversal (prevents popping a second underlying entry).
        const sameEntry = pending.fromIndex === now.index;
        const alreadyPoppingThis =
          sameEntry &&
          (pending.target.type === "back" ||
            pending.target.type === "overlay" ||
            (pending.target.type === "layer" &&
              pending.target.kind === kind &&
              (key === undefined ||
                pending.target.key === undefined ||
                pending.target.key === key.slice(0, MAX_LAYER_KEY))));
        if (alreadyPoppingThis) return false;
        const targetEntry = cur[idx];
        pending.queue.push(() => {
          if (
            targetEntry &&
            stateRef.current.layers?.some((e) =>
              matchesLayer(e, targetEntry.kind, targetEntry.key),
            )
          ) {
            closeLayer(kind, key);
          }
        });
        return false;
      }
      const consuming = consumingRef.current;
      if (consuming !== null && !consuming.wrote && kind !== consuming.kind) {
        // Closing a layer beneath an active chooser (e.g. "Close drawer" from palette):
        // strip both the target layer and the chooser in place so `consumeLayer` doesn't
        // follow up with `back()` and resurrect the closed drawer.
        const withoutTarget = [...cur.slice(0, idx), ...cur.slice(idx + 1)];
        const remaining = stripTopmostLayer(withoutTarget, consuming.kind);
        consuming.wrote = true;
        write(mergeNav(now, { layers: remaining }), "replace");
        return false;
      }
      if (idx === cur.length - 1) {
        if (now.index > 0 && startBack({ type: "layer", kind, key })) {
          return true;
        }
        const remaining = cur.slice(0, -1);
        write(
          mergeNav(now, {
            layers: remaining.length > 0 ? remaining : undefined,
          }),
          "replace",
        );
        return false;
      }
      const remaining = [...cur.slice(0, idx), ...cur.slice(idx + 1)];
      write(
        mergeNav(now, {
          layers: remaining.length > 0 ? remaining : undefined,
        }),
        "replace",
      );
      return false;
    },
    [startBack, write],
  );

  const consumeLayer = useCallback(
    (kind: NavLayerKind, run: () => void) => {
      const originIndex = stateRef.current.index;
      if (pendingRef.current !== null) {
        pendingRef.current.queue.push(() => {
          // Discard stale queued commands if the chooser was already closed or we moved off its entry.
          if (
            stateRef.current.index !== originIndex ||
            !stateRef.current.layers?.some((entry) => entry.kind === kind)
          ) {
            return;
          }
          consumeLayer(kind, run);
        });
        return;
      }
      const ctx = { kind, wrote: false };
      consumingRef.current = ctx;
      try {
        run();
      } finally {
        consumingRef.current = null;
      }
      if (
        !ctx.wrote &&
        stateRef.current.layers?.some((entry) => entry.kind === kind)
      ) {
        closeLayer(kind);
      }
    },
    [closeLayer],
  );

  const closeOverlay = useCallback(() => {
    const now = stateRef.current;
    if (now.overlay === undefined) return false;
    const pending = pendingRef.current;
    if (pending !== null) {
      // Discard rapid duplicate overlay closes while a `back()` for this entry is pending.
      if (
        pending.fromIndex === now.index &&
        (pending.target.type === "overlay" || pending.target.type === "back")
      ) {
        return false;
      }
      const originOverlay = now.overlay;
      pending.queue.push(() => {
        if (stateRef.current.overlay === originOverlay) {
          closeOverlay();
        }
      });
      return false;
    }
    const consuming = consumingRef.current;
    if (consuming !== null && !consuming.wrote) {
      consuming.wrote = true;
      write(
        mergeNav(now, { overlay: undefined, layers: undefined }),
        "replace",
      );
      return false;
    }
    // The entry beneath this one is the screen it opened over, unless this is the first
    // entry of the page (a refresh or a deep link): then replacing is all a close can do.
    if (startBack({ type: "overlay", overlay: now.overlay })) return true;
    write(mergeNav(now, { overlay: undefined, layers: undefined }), "replace");
    return false;
  }, [startBack, write]);

  const topLayer = state.layers?.at(-1);

  return useMemo(
    () => ({
      state,
      topLayer,
      push,
      replace,
      back,
      closeOverlay,
      openLayer,
      replaceTopLayer,
      closeLayer,
      consumeLayer,
    }),
    [
      state,
      topLayer,
      push,
      replace,
      back,
      closeOverlay,
      openLayer,
      replaceTopLayer,
      closeLayer,
      consumeLayer,
    ],
  );
}
