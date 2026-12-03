/*
 * The web UI's push service worker (H-31, S-07).
 *
 * A plain browser asset, not a module: the browser loads this file itself, so it cannot be
 * TypeScript and it is copied as it is into the built UI (`public/`). The Hub serves it at
 * `/sw.js`, which gives it the whole origin's scope.
 *
 * A wake-up is content-free by default: it says "something happened" (INV-15), the real news
 * lives in the Hub behind the signed-in connection, and this shows a plain notice and lets
 * the person open the app. A subscription may opt in to a preview (AA-03), whose v1 JSON
 * carries the bot's name and a cleaned body; its fields are shown as notification text,
 * never as HTML.
 */

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  const preview = previewOf(event.data);
  event.waitUntil(
    self.registration.showNotification(preview?.title ?? "BokyBot", {
      body: preview?.body ?? "New activity",
      // One notice per conversation (or per wake-up kind): a burst collapses instead of
      // stacking up. `showNotification` draws both fields as plain text.
      tag: preview ? `bokybot-${preview.key}` : "bokybot-wake",
    }),
  );
});

/** The v1 preview in a push, if there is one; an unknown or broken payload shows the notice. */
function previewOf(data) {
  if (!data) return null;
  try {
    const value = data.json();
    if (
      value?.v === 1 &&
      typeof value.title === "string" &&
      typeof value.body === "string"
    ) {
      const key =
        typeof value.conversationId === "string"
          ? value.conversationId
          : typeof value.kind === "string"
            ? value.kind
            : "activity";
      return { title: value.title, body: value.body, key };
    }
  } catch {
    // Not JSON (an old content-free wake-up, or another sender): fall through.
  }
  return null;
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          if (typeof client.focus === "function") return client.focus();
        }
        return self.clients.openWindow("/");
      }),
  );
});
