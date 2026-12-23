/**
 * Telegram-style automatic notification clearing across Web, PWA, Desktop, and Android WebView.
 *
 * - Reports the visibly open conversation (Main chat, Topic, Group/Bridge, or Task thread) to:
 *   1. Native Android via `BokyAndroid` (`conversation.active`) for 0ms local clear & suppression.
 *   2. The local browser Service Worker (`registration.getNotifications()` + SW `postMessage`)
 *      and sibling same-origin tabs via `BroadcastChannel`.
 *   3. The Hub (`conversation.read`) so every other connected device for this user clears its
 *      matching notifications immediately (even when the phone is locked).
 * - Listens to live Hub events (`notifications.cleared`, `approval.resolved`, `secret.resolved`,
 *   `browser.help`, `desktop.help`, `conversation.deleted`, `task.deleted`) to close matching
 *   browser/PWA notifications and notify the Android bridge locally as well.
 */
import { useHubClient } from "@bokybot/client/react";
import type { ConversationId, Event, TaskId } from "@bokybot/protocol";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useAndroidBridge } from "../android/android-bridge.ts";

export interface NotificationClearTarget {
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly approvalId?: string;
  readonly secretRequestId?: string;
  readonly browserHelpId?: string;
  readonly desktopHelpId?: string;
  readonly scope?: "conversation" | "approval" | "all";
}

export interface BrowserNotificationLike {
  readonly tag?: string;
  readonly data?: unknown;
  close(): void;
}

export interface ServiceWorkerRegistrationClearLike {
  getNotifications?: () => Promise<readonly BrowserNotificationLike[]>;
  active?: { postMessage(message: unknown): void } | null;
}

export interface NotificationClearEnv {
  getRegistration?:
    | (() => Promise<ServiceWorkerRegistrationClearLike | undefined>)
    | undefined;
  controller?: { postMessage(message: unknown): void } | null | undefined;
}

export const NOTIFICATION_BROADCAST_CHANNEL = "bokybot.notifications";

/**
 * Pure matching predicate shared in spirit with `public/sw.js`:
 * - Matches exact approval/secret/browser-help/desktop-help notification IDs or tags.
 * - Matches conversation/task notifications without touching unrelated conversations or
 *   still-pending approvals (unless `scope === "all"`, e.g. on deletion).
 */
export function matchesBrowserNotification(
  notification: Pick<BrowserNotificationLike, "tag" | "data">,
  target: NotificationClearTarget,
): boolean {
  const tag = typeof notification.tag === "string" ? notification.tag : "";
  const data =
    typeof notification.data === "object" && notification.data !== null
      ? (notification.data as Record<string, unknown>)
      : {};
  const notifId =
    typeof data.notificationId === "string" ? data.notificationId : undefined;

  const approvalKeys: string[] = [];
  if (target.approvalId) approvalKeys.push(`approval:${target.approvalId}`);
  if (target.secretRequestId)
    approvalKeys.push(`secret:${target.secretRequestId}`);
  if (target.browserHelpId)
    approvalKeys.push(`browser_help:${target.browserHelpId}`);
  if (target.desktopHelpId)
    approvalKeys.push(`desktop_help:${target.desktopHelpId}`);

  for (const key of approvalKeys) {
    if (notifId === key || tag === `bokybot-approval-${key}`) return true;
  }
  if (target.scope === "approval") return false;
  if (!target.conversationId && !target.taskId) return false;
  if (tag === "bokybot-wake") return true;

  const isApproval =
    data.kind === "approval" || tag.startsWith("bokybot-approval-");
  if (isApproval && target.scope !== "all") return false;

  if (target.conversationId) {
    if (
      data.conversationId === target.conversationId ||
      tag.endsWith(`-${target.conversationId}`)
    ) {
      return true;
    }
  }
  if (target.taskId) {
    if (data.taskId === target.taskId || tag.endsWith(`-${target.taskId}`)) {
      return true;
    }
  }
  return false;
}

/** Maps a live Hub event into a notification clear target, or `undefined` if it clears nothing. */
export function clearTargetForEvent(
  event: Event,
): NotificationClearTarget | undefined {
  switch (event.type) {
    case "notifications.cleared":
      return {
        ...(event.data.conversationId !== undefined
          ? { conversationId: event.data.conversationId }
          : {}),
        ...(event.data.taskId !== undefined
          ? { taskId: event.data.taskId }
          : {}),
        ...(event.data.approvalId !== undefined
          ? { approvalId: event.data.approvalId }
          : {}),
        ...(event.data.secretRequestId !== undefined
          ? { secretRequestId: event.data.secretRequestId }
          : {}),
        ...(event.data.browserHelpId !== undefined
          ? { browserHelpId: event.data.browserHelpId }
          : {}),
        ...(event.data.desktopHelpId !== undefined
          ? { desktopHelpId: event.data.desktopHelpId }
          : {}),
        ...(event.data.scope !== undefined ? { scope: event.data.scope } : {}),
      };
    case "approval.resolved":
      return { approvalId: event.data.approval.id, scope: "approval" };
    case "secret.resolved":
      return { secretRequestId: event.data.request.id, scope: "approval" };
    case "browser.help":
      return event.data.help.status !== "waiting"
        ? { browserHelpId: event.data.help.id, scope: "approval" }
        : undefined;
    case "desktop.help":
      return event.data.help.status !== "waiting"
        ? { desktopHelpId: event.data.help.id, scope: "approval" }
        : undefined;
    case "conversation.deleted":
      return { conversationId: event.data.conversationId, scope: "all" };
    case "task.deleted":
      return { taskId: event.data.taskId, scope: "all" };
    default:
      return undefined;
  }
}

function defaultClearEnv(): NotificationClearEnv {
  const sw =
    typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker
      : undefined;
  return {
    getRegistration:
      typeof sw?.getRegistration === "function"
        ? () =>
            sw.getRegistration() as Promise<
              ServiceWorkerRegistrationClearLike | undefined
            >
        : undefined,
    controller: sw?.controller ?? null,
  };
}

/**
 * Closes matching browser/PWA notifications both directly through the Service Worker registration
 * (`getNotifications()` -> `.close()`) and via a `bokybot.notifications.clear` message to the
 * active worker. Never throws if Service Workers or Notifications are unsupported.
 */
export async function clearBrowserNotifications(
  target: NotificationClearTarget,
  env: NotificationClearEnv = defaultClearEnv(),
): Promise<number> {
  const swMessage = {
    type: "bokybot.notifications.clear",
    ...target,
  };
  let closed = 0;
  let posted = false;

  try {
    const registration = await env.getRegistration?.();
    if (registration?.getNotifications) {
      const notifications = await registration.getNotifications();
      for (const notification of notifications) {
        if (matchesBrowserNotification(notification, target)) {
          notification.close();
          closed++;
        }
      }
    }
    if (registration?.active?.postMessage) {
      registration.active.postMessage(swMessage);
      posted = true;
    }
  } catch {
    // Service Worker unavailable or opaque origin; fall through to controller message.
  }

  if (!posted) {
    try {
      env.controller?.postMessage(swMessage);
    } catch {
      // Ignore controller messaging failures.
    }
  }

  return closed;
}

function isPageActive(inAndroidWebView: boolean): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState !== "visible") return false;
  if (inAndroidWebView) return true;
  if (typeof document.hasFocus === "function") {
    return document.hasFocus();
  }
  return true;
}

interface ActiveConversationState {
  readonly conversationId?: ConversationId;
  readonly taskId?: TaskId;
}

type ActiveReporter = (
  source: string,
  state: ActiveConversationState | null,
) => void;

const ActiveConversationContext = createContext<ActiveReporter | null>(null);

/**
 * Reports which conversation (and optional task) a screen currently has visibly open.
 * Automatically clears its report on unmount.
 */
export function useReportActiveConversation(
  source: string,
  conversationId: ConversationId | undefined,
  taskId?: TaskId | undefined,
): void {
  const report = useContext(ActiveConversationContext);
  useEffect(() => {
    if (!report) return;
    if (conversationId === undefined) {
      report(source, null);
      return;
    }
    report(source, {
      conversationId,
      ...(taskId !== undefined ? { taskId } : {}),
    });
    return () => {
      report(source, null);
    };
  }, [report, source, conversationId, taskId]);
}

function isConversationNewsEvent(
  event: Event,
  conversationId: ConversationId,
): boolean {
  if (
    event.type === "run.finished" &&
    event.data.run.conversationId === conversationId
  ) {
    return true;
  }
  if (
    event.type === "message.created" &&
    event.data.message.conversationId === conversationId &&
    event.data.message.role === "assistant" &&
    event.data.message.final
  ) {
    return true;
  }
  return false;
}

/**
 * Coordinates automatic Telegram-style notification clearing for the mounted app shell.
 * Must be rendered inside `<HubProvider>`.
 */
export function NotificationSyncProvider({
  children,
}: {
  children: ReactNode;
}) {
  const client = useHubClient();
  const android = useAndroidBridge();
  const inAndroid = android !== null;

  const [sources, setSources] = useState<
    Readonly<Record<string, ActiveConversationState>>
  >({});
  const [pageActive, setPageActive] = useState<boolean>(() =>
    isPageActive(inAndroid),
  );
  const [activityEpoch, setActivityEpoch] = useState(0);

  const report = useCallback<ActiveReporter>((source, next) => {
    setSources((prev) => {
      const cur = prev[source];
      if (next === null) {
        if (cur === undefined) return prev;
        const copy = { ...prev };
        delete copy[source];
        return copy;
      }
      if (
        cur?.conversationId === next.conversationId &&
        cur?.taskId === next.taskId
      ) {
        return prev;
      }
      return { ...prev, [source]: next };
    });
  }, []);

  // TasksTab takes precedence when mounted and showing a task thread; otherwise ChatTab.
  const active = sources.tasks ?? sources.chats;
  const activeConversationId = pageActive ? active?.conversationId : undefined;
  const activeTaskId = pageActive ? active?.taskId : undefined;
  const activeConvRef = useRef<ConversationId | undefined>(
    activeConversationId,
  );
  activeConvRef.current = activeConversationId;

  // Track foreground visibility + focus.
  useEffect(() => {
    const sync = () => setPageActive(isPageActive(inAndroid));
    sync();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", sync);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", sync);
      window.addEventListener("blur", sync);
    }
    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", sync);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", sync);
        window.removeEventListener("blur", sync);
      }
    };
  }, [inAndroid]);

  // Multi-tab BroadcastChannel for same-origin PWA/browser tabs.
  const channelRef = useRef<BroadcastChannel | null>(null);
  const tabNonceRef = useRef(
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  );
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    let channel: BroadcastChannel;
    try {
      channel = new BroadcastChannel(NOTIFICATION_BROADCAST_CHANNEL);
    } catch {
      return;
    }
    channelRef.current = channel;
    channel.onmessage = (event: MessageEvent) => {
      const data = event.data as
        | { sender?: string; target?: NotificationClearTarget }
        | undefined;
      if (!data || data.sender === tabNonceRef.current || !data.target) return;
      void clearBrowserNotifications(data.target);
    };
    return () => {
      channelRef.current = null;
      try {
        channel.close();
      } catch {
        // Ignore close errors.
      }
    };
  }, []);

  // Notify native Android bridge immediately whenever the visibly open conversation changes.
  const lastAndroidConvRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!android) return;
    const nextConv = activeConversationId ?? null;
    if (lastAndroidConvRef.current === nextConv) return;
    lastAndroidConvRef.current = nextConv;
    android.bridge.post({
      type: "conversation.active",
      conversationId: nextConv,
    });
  }, [android, activeConversationId]);

  // Track connection transitions so a conversation opened before the socket goes live
  // retries `conversation.read` as soon as the Hub connection becomes live.
  const [liveEpoch, setLiveEpoch] = useState(0);
  useEffect(() => {
    const connClient = client as {
      subscribeConnection?: (fn: () => void) => () => void;
      connection?: { state?: string };
      state?: string;
    };
    if (typeof connClient.subscribeConnection !== "function") return;
    const readLive = () =>
      (connClient.connection?.state ?? connClient.state) === "live";
    let wasLive = readLive();
    return connClient.subscribeConnection(() => {
      const live = readLive();
      if (live && !wasLive) {
        setLiveEpoch((n) => n + 1);
      }
      wasLive = live;
    });
  }, [client]);

  // Clear local browser/SW notifications and inform the Hub whenever a conversation is actively viewed.
  const lastLocalClearKeyRef = useRef<string | undefined>(undefined);
  const lastHubReadKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!activeConversationId) {
      lastLocalClearKeyRef.current = undefined;
      lastHubReadKeyRef.current = undefined;
      return;
    }
    const localKey = `${activeConversationId}:${activityEpoch}`;
    if (lastLocalClearKeyRef.current !== localKey) {
      lastLocalClearKeyRef.current = localKey;
      const target: NotificationClearTarget = {
        conversationId: activeConversationId,
        ...(activeTaskId !== undefined ? { taskId: activeTaskId } : {}),
        scope: "conversation",
      };
      void clearBrowserNotifications(target);
      try {
        channelRef.current?.postMessage({
          sender: tabNonceRef.current,
          target,
        });
      } catch {
        // Ignore BroadcastChannel postMessage failures.
      }
    }
    const hubKey = `${activeConversationId}:${activityEpoch}:${liveEpoch}`;
    if (
      lastHubReadKeyRef.current !== hubKey &&
      typeof client.conversationRead === "function"
    ) {
      lastHubReadKeyRef.current = hubKey;
      void client.conversationRead(activeConversationId).catch(() => {
        // Allow retry when connection goes live or activity updates; ignore older Hubs.
        if (lastHubReadKeyRef.current === hubKey) {
          lastHubReadKeyRef.current = undefined;
        }
      });
    }
  }, [client, activeConversationId, activeTaskId, activityEpoch, liveEpoch]);

  // Listen to live Hub events for cross-device clears, approval resolutions, and active-chat arrivals.
  useEffect(() => {
    if (typeof client.subscribeEvents !== "function") return;
    return client.subscribeEvents((event) => {
      const currentConv = activeConvRef.current;
      if (currentConv && isConversationNewsEvent(event, currentConv)) {
        setActivityEpoch((n) => n + 1);
      }
      const target = clearTargetForEvent(event);
      if (!target) return;
      void clearBrowserNotifications(target);
      if (android) {
        android.bridge.post({
          type: "notifications.clear",
          ...target,
        });
      }
    });
  }, [client, android]);

  return (
    <ActiveConversationContext.Provider value={report}>
      {children}
    </ActiveConversationContext.Provider>
  );
}
