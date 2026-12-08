/*
 * The web UI's push service worker (H-31, S-07).
 *
 * A plain browser asset, not a module: the browser loads this file itself, so it cannot be
 * TypeScript and it is copied as it is into the built UI (`public/`). The Hub serves it at
 * `/sw.js`, which gives it the whole origin's scope.
 *
 * A wake-up is content-free by default: it says "something happened" (INV-15), the real news
 * lives in the Hub behind the signed-in connection, and this shows a plain notice and lets
 * the person open the app. A subscription may opt in to `"summary"` (privacy-safe metadata:
 * event type, bot name, chat/task title) or `"preview"`, whose v1 JSON carries `title`,
 * `body`, `kind`, and optional target IDs; all text fields are shown as notification text,
 * never as HTML, and target IDs/URLs are strictly validated before navigation.
 */

const TASK_ID = /^tsk_[A-Za-z0-9_-]{1,64}$/;
const CONVERSATION_ID = /^cnv_[A-Za-z0-9_-]{1,64}$/;
const VALID_KINDS = new Set([
  "message",
  "approval",
  "routine",
  "note",
  "error",
  "task",
]);

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  const notice = parsePushPayload(event.data);
  const data = { url: notice?.url ?? "/" };
  if (notice?.conversationId) data.conversationId = notice.conversationId;
  if (notice?.taskId) data.taskId = notice.taskId;
  event.waitUntil(
    self.registration.showNotification(notice?.title ?? "BokyBot", {
      body: notice?.body ?? "New activity",
      // Separate tags per notification kind + target so an approval doesn't overwrite a
      // message or task notice while rapid repeats of the same conversation/kind collapse.
      tag: notice?.tag ?? "bokybot-wake",
      data,
    }),
  );
});

/** The v1 payload in a push, if valid; an unknown, empty, or broken payload falls back. */
function parsePushPayload(data) {
  if (!data) return null;
  try {
    const value = data.json();
    if (
      value?.v === 1 &&
      typeof value.title === "string" &&
      typeof value.body === "string" &&
      value.title.trim() !== "" &&
      value.body.trim() !== ""
    ) {
      const kind =
        typeof value.kind === "string" && VALID_KINDS.has(value.kind)
          ? value.kind
          : "activity";
      const taskId =
        typeof value.taskId === "string" && TASK_ID.test(value.taskId)
          ? value.taskId
          : undefined;
      const conversationId =
        typeof value.conversationId === "string" &&
        CONVERSATION_ID.test(value.conversationId)
          ? value.conversationId
          : undefined;
      const targetKey = taskId ?? conversationId ?? "activity";
      const url = taskId
        ? `/#tasks&task=${taskId}`
        : conversationId
          ? `/#chats&conversation=${conversationId}`
          : "/";
      return {
        title: value.title,
        body: value.body,
        kind,
        taskId,
        conversationId,
        tag: `bokybot-${kind}-${targetKey}`,
        url,
      };
    }
  } catch {
    // Not JSON (an old content-free wake-up, or another sender): fall through.
  }
  return null;
}

/** Fail-closed check ensuring notification click targets stay on the same origin. */
function safeTargetUrl(raw) {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//")) {
    return "/";
  }
  try {
    const base = self.location?.origin || "https://localhost";
    const resolved = new URL(raw, base);
    if (self.location?.origin && resolved.origin !== self.location.origin) {
      return "/";
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}` || "/";
  } catch {
    return "/";
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification?.data;
  const url = safeTargetUrl(data?.url);
  const taskId =
    typeof data?.taskId === "string" && TASK_ID.test(data.taskId)
      ? data.taskId
      : undefined;
  const conversationId =
    typeof data?.conversationId === "string" &&
    CONVERSATION_ID.test(data.conversationId)
      ? data.conversationId
      : undefined;

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(async (clients) => {
        for (const client of clients) {
          if (typeof client.focus !== "function") continue;
          if (
            (taskId || conversationId) &&
            typeof client.postMessage === "function"
          ) {
            client.postMessage({
              type: "bokybot.notification.open",
              ...(taskId ? { taskId } : { conversationId }),
            });
            return client.focus();
          }
          if (url !== "/" && typeof client.navigate === "function") {
            try {
              await client.navigate(url);
            } catch {
              // Ignore navigation errors on older clients; still focus the tab.
            }
          }
          return client.focus();
        }
        return self.clients.openWindow(url);
      }),
  );
});
