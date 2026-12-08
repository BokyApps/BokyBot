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
export type NavScreen = "chats" | "wiki" | "routines" | "tasks";

/** What can sit on top of a screen and be closed by Back. */
export type NavOverlay = "settings" | "chats" | "lightbox" | "more";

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
}

export interface NavController {
  state: NavState;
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

const SCREENS: readonly NavScreen[] = ["chats", "wiki", "routines", "tasks"];
const OVERLAYS: readonly NavOverlay[] = [
  "settings",
  "chats",
  "lightbox",
  "more",
];

function isScreen(value: unknown): value is NavScreen {
  return SCREENS.includes(value as NavScreen);
}

/** A lightbox entry's image key is short and opaque; anything longer is not ours. */
export const MAX_IMAGE_KEY = 200;

function isOverlay(value: unknown): value is NavOverlay {
  return OVERLAYS.includes(value as NavOverlay);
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
    x.image === y.image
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
  if (botId !== undefined) next.botId = botId;
  if (conversationId !== undefined) next.conversationId = conversationId;
  if (next.screen === "tasks" && taskId !== undefined) next.taskId = taskId;
  if (overlay !== undefined) next.overlay = overlay;
  if (section !== undefined) next.section = section;
  if (page !== undefined) next.page = page;
  // The image belongs to a lightbox entry only: any other overlay (or none) drops it.
  const image = "image" in patch ? patch.image : base.image;
  if (overlay === "lightbox" && image !== undefined) next.image = image;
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

  const write = useRef((next: NavState, mode: "push" | "replace") => {
    const env = envRef.current;
    if (env) {
      try {
        if (mode === "push") env.history.pushState(next, "", navUrl(next));
        else env.history.replaceState(next, "", navUrl(next));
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
    const existing =
      env && isNavState(env.history.state) ? env.history.state : undefined;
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
    const start: NavState = adopted ?? {
      ...first,
      ...(first.overlay === "settings" &&
      fromHash?.section !== undefined &&
      first.section === undefined
        ? { section: fromHash.section }
        : {}),
      index: existing?.index ?? 0,
    };
    stateRef.current = start;
    setState(start);
    if (env && adopted === undefined) {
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
      const ours = isNavState(eventState) ? eventState : undefined;
      const read = ours ?? (env ? navFromHash(env.location.hash) : undefined);
      if (read === undefined) return;
      // A hashchange after a popstate describes the same entry; keep its index.
      if (sameNav(stateRef.current, read)) return;
      if (ours !== undefined) {
        stateRef.current = ours;
        setState(ours);
        return;
      }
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
    const onPop = (event: { state?: unknown }) => restore(event.state);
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
      env?.removeEventListener("popstate", onPop);
      env?.removeEventListener("hashchange", onHash);
    };
  }, []);

  // Stable methods, so a screen's effect that names `nav` does not re-subscribe on every
  // render. They read the live state from the ref, never from this render's closure.
  const back = useCallback(() => {
    const env = envRef.current;
    if (env && stateRef.current.index > 0) {
      try {
        env.history.back();
        return true;
      } catch {
        // Fall through: the caller replaces the entry instead.
      }
    }
    return false;
  }, []);

  const push = useCallback(
    (patch: NavPatch) => {
      const now = stateRef.current;
      const next = mergeNav(now, patch);
      if (sameNav(now, next)) return;
      next.index = now.index + 1;
      write(next, "push");
    },
    [write],
  );

  const replace = useCallback(
    (patch: NavPatch) => {
      const now = stateRef.current;
      const next = mergeNav(now, patch);
      if (sameNav(now, next)) return;
      write(next, "replace");
    },
    [write],
  );

  const closeOverlay = useCallback(() => {
    const now = stateRef.current;
    if (now.overlay === undefined) return false;
    // The entry beneath this one is the screen it opened over, unless this is the first
    // entry of the page (a refresh or a deep link): then replacing is all a close can do.
    if (back()) return true;
    write(mergeNav(now, { overlay: undefined }), "replace");
    return false;
  }, [back, write]);

  return useMemo(
    () => ({ state, push, replace, back, closeOverlay }),
    [state, push, replace, back, closeOverlay],
  );
}
