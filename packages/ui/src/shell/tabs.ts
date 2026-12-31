/**
 * The primary tabs, and the one piece of routing the web UI has (U-05).
 *
 * The screen is part of the URL's fragment (`#devices`, or `#tab=devices`), so a screen can be
 * bookmarked, shared and rendered without a click. The fragment is also where the Hub token
 * arrives (`hub-config.ts`), which is convenient: neither ever reaches a server. OB-81: the
 * address bar is written by `nav-history.ts`, which pushes a move and replaces a correction.
 */

export type Tab =
  | "chats"
  | "wiki"
  | "routines"
  | "tasks"
  | "rooms"
  | "devices"
  | "registry"
  | "settings";

/**
 * The screens a fragment can name. OB-44: Devices and Registry are Settings sections now; their
 * entries stay here so an old `#devices`/`#registry` link still parses, and `App` opens Settings
 * on the matching section (`screenTab`, `settingsSectionFromHash`).
 */
export const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: "chats", label: "Chats", icon: "💬" },
  { id: "wiki", label: "Wiki", icon: "📖" },
  { id: "routines", label: "Routines", icon: "⏰" },
  { id: "tasks", label: "Tasks", icon: "🗂" },
  { id: "rooms", label: "Rooms", icon: "👥" },
  { id: "devices", label: "Devices", icon: "🖥" },
  { id: "registry", label: "Registry", icon: "🧩" },
  { id: "settings", label: "Settings", icon: "⚙" },
];

function isTab(value: string | undefined): value is Tab {
  return value !== undefined && TABS.some((tab) => tab.id === value);
}

/**
 * The tab named in a fragment, if it names one. `#devices` and `#tab=devices` both work, and so
 * does `#devices&token=…` — the natural way to land on a screen while handing over a token,
 * where the tab is a bare key among others.
 */
export function fragmentTab(hash: string): Tab | undefined {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (BRAIN_ROUTES.has(raw)) return "settings";
  // OB-08b: a Settings section (`#settings/devices`) opens Settings; the page opens the section.
  if (/^settings\/[a-z]+$/.test(raw)) return "settings";
  if (raw === "") return undefined;
  const params = new URLSearchParams(raw);
  // A bare key (`#devices`) is a key with an empty value; `#token=…` has a value and is not one.
  const bare = [...params.keys()].find((key) => params.get(key) === "");
  const named = params.get("tab") ?? bare;
  if (named === "projects") return "tasks";
  return isTab(named) ? named : undefined;
}

/**
 * The URL for a screen. Pure, so the "a refresh stays put" promise is testable. OB-81: the
 * app's moves go through `nav-history.ts` now, which owns the address bar; this is only the
 * fragment a screen is named by (`boot.tsx` keeps it when it takes a token out of the bar).
 */
export function tabUrl(tab: Tab): string {
  return `#${tab}`;
}

/**
 * AA-02: a chat or task target native or a web push notification opens the page with:
 * `#chats&conversation=<id>`, `#chats&bot=<id>`, or `#tasks&task=<id>`. The ids are the
 * design doc's Hub id shape; anything else is ignored rather than handed to the store.
 */
export interface FragmentDeepLink {
  conversationId?: string;
  botId?: string;
  taskId?: string;
}

const HUB_ID = /^[a-z]{3}_[A-Za-z0-9_-]{1,64}$/;
const TASK_ID = /^tsk_[A-Za-z0-9_-]{1,64}$/;
const CONVERSATION_ID = /^cnv_[A-Za-z0-9_-]{1,64}$/;

function hubId(value: string | null): string | undefined {
  return value !== null && HUB_ID.test(value) ? value : undefined;
}

/**
 * The conversation, bot, or task a deep link names, if the fragment is a `chats` or
 * `tasks` screen carrying a well-formed id. A token in the same fragment is untouched:
 * `#token=…` still configures the Hub (`hub-config.ts`).
 */
export function fragmentDeepLink(hash: string): FragmentDeepLink | undefined {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw === "") return undefined;
  const params = new URLSearchParams(raw);
  const tabParam = params.get("tab");
  const onChats = params.get("chats") === "" || tabParam === "chats";
  if (onChats) {
    const conversation = hubId(params.get("conversation"));
    if (conversation !== undefined) return { conversationId: conversation };
    const bot = hubId(params.get("bot"));
    return bot === undefined ? undefined : { botId: bot };
  }
  const onTasks =
    params.get("tasks") === "" ||
    tabParam === "tasks" ||
    params.get("projects") === "" ||
    tabParam === "projects";
  if (onTasks) {
    const task = hubId(params.get("task"));
    return task === undefined ? undefined : { taskId: task };
  }
  return undefined;
}

/**
 * Extracts a validated deep-link target posted by `/sw.js` when a notification is clicked
 * while a window is already open.
 */
export function notificationOpenTarget(
  data: unknown,
): FragmentDeepLink | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const msg = data as Record<string, unknown>;
  if (msg.type !== "bokybot.notification.open") return undefined;
  if (typeof msg.taskId === "string" && TASK_ID.test(msg.taskId)) {
    return { taskId: msg.taskId };
  }
  if (
    typeof msg.conversationId === "string" &&
    CONVERSATION_ID.test(msg.conversationId)
  ) {
    return { conversationId: msg.conversationId };
  }
  return undefined;
}

/** DF-59: old bookmarks open the one Brains page. No credential is read or rewritten. */
const BRAIN_ROUTES = new Set([
  "brains",
  "provider-models",
  "providers",
  "runtimes",
  "settings/brains",
  "settings/providers",
  "settings/runtimes",
]);

/** DF-59/OB-81: a fragment that the old Brains routes still own. */
export function isBrainRoute(hash: string): boolean {
  return BRAIN_ROUTES.has(hash.replace(/^#/, ""));
}

export function redirectBrainRoute(
  location: { pathname: string; hash: string },
  replace: (url: string) => void = (url) =>
    window.history.replaceState(null, "", url),
): boolean {
  const path = location.pathname.replace(/\/+$/, "");
  if (
    !isBrainRoute(location.hash) &&
    !["/settings/providers", "/settings/runtimes", "/settings/brains"].includes(
      path,
    )
  )
    return false;
  try {
    replace("/#settings/brains");
  } catch {
    /* Opaque origins still open Settings. */
  }
  return true;
}
