/**
 * Service worker (`public/sw.js`) unit tests: payload rendering, legacy wake fallback,
 * per-kind/target tag separation, and click-to-open navigation with fail-closed URL checks.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const SW_SOURCE = readFileSync(
  join(import.meta.dir, "../../public/sw.js"),
  "utf8",
);

interface ShownNotification {
  title: string;
  options: {
    body?: string;
    tag?: string;
    data?: Record<string, unknown>;
  };
}

interface MockClient {
  postMessages: unknown[];
  navigated: string[];
  focused: number;
  postMessage?: (msg: unknown) => void;
  navigate?: (url: string) => Promise<void>;
  focus?: () => Promise<void>;
}

function loadSw(options: { clients?: MockClient[]; origin?: string } = {}) {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: ShownNotification[] = [];
  const openedWindows: string[] = [];
  const clientList = options.clients ?? [];

  const selfObj = {
    location: { origin: options.origin ?? "https://bokybot.example" },
    skipWaiting: async () => {},
    clients: {
      claim: async () => {},
      matchAll: async () => clientList,
      openWindow: async (url: string) => {
        openedWindows.push(url);
        return null;
      },
    },
    registration: {
      showNotification: async (
        title: string,
        opts: ShownNotification["options"],
      ) => {
        shown.push({ title, options: opts });
      },
    },
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, fn);
    },
  };

  vm.runInNewContext(SW_SOURCE, {
    self: selfObj,
    URL,
    Set,
  });

  const dispatchPush = async (raw: string | null) => {
    const handler = listeners.get("push");
    if (!handler) throw new Error("push listener missing");
    let promise: Promise<unknown> | undefined;
    handler({
      data:
        raw === null
          ? null
          : {
              json: () => JSON.parse(raw),
            },
      waitUntil: (p: Promise<unknown>) => {
        promise = p;
      },
    });
    await promise;
  };

  const dispatchClick = async (data: unknown) => {
    const handler = listeners.get("notificationclick");
    if (!handler) throw new Error("notificationclick listener missing");
    let closed = false;
    let promise: Promise<unknown> | undefined;
    handler({
      notification: {
        data,
        close: () => {
          closed = true;
        },
      },
      waitUntil: (p: Promise<unknown>) => {
        promise = p;
      },
    });
    await promise;
    return { closed };
  };

  return { shown, openedWindows, dispatchPush, dispatchClick };
}

describe("service worker (/sw.js)", () => {
  test("renders v1 summary/preview payloads with smart tags and deep-link data", async () => {
    const sw = loadSw();
    await sw.dispatchPush(
      JSON.stringify({
        v: 1,
        kind: "message",
        conversationId: "cnv_conv0001",
        title: "Boss · Server setup",
        body: "New message",
        at: 1,
      }),
    );
    await sw.dispatchPush(
      JSON.stringify({
        v: 1,
        kind: "approval",
        conversationId: "cnv_conv0001",
        title: "Approval needed — Boss",
        body: "Server setup · shell on laptop",
        at: 2,
      }),
    );
    await sw.dispatchPush(
      JSON.stringify({
        v: 1,
        kind: "task",
        conversationId: "cnv_task0001",
        taskId: "tsk_task0001",
        title: "Task completed — Boss",
        body: "Configure Caddy",
        at: 3,
      }),
    );

    expect(sw.shown).toEqual([
      {
        title: "Boss · Server setup",
        options: {
          body: "New message",
          tag: "bokybot-message-cnv_conv0001",
          data: {
            url: "/#chats&conversation=cnv_conv0001",
            conversationId: "cnv_conv0001",
          },
        },
      },
      {
        title: "Approval needed — Boss",
        options: {
          body: "Server setup · shell on laptop",
          tag: "bokybot-approval-cnv_conv0001",
          data: {
            url: "/#chats&conversation=cnv_conv0001",
            conversationId: "cnv_conv0001",
          },
        },
      },
      {
        title: "Task completed — Boss",
        options: {
          body: "Configure Caddy",
          tag: "bokybot-task-tsk_task0001",
          data: {
            url: "/#tasks&task=tsk_task0001",
            conversationId: "cnv_task0001",
            taskId: "tsk_task0001",
          },
        },
      },
    ]);
  });

  test("falls back to BokyBot / New activity for legacy v0 wake, missing, malformed, or blank payloads", async () => {
    const sw = loadSw();
    await sw.dispatchPush(null);
    await sw.dispatchPush('{"v":0,"t":"wake"}');
    await sw.dispatchPush("{broken json");
    await sw.dispatchPush(
      JSON.stringify({ v: 1, kind: "message", title: "   ", body: "x" }),
    );
    await sw.dispatchPush(
      JSON.stringify({ v: 1, kind: "message", title: "Boss", body: "" }),
    );

    expect(sw.shown).toHaveLength(5);
    for (const notice of sw.shown) {
      expect(notice.title).toBe("BokyBot");
      expect(notice.options.body).toBe("New activity");
      expect(notice.options.tag).toBe("bokybot-wake");
      expect(notice.options.data).toEqual({ url: "/" });
    }
  });

  test("notificationclick focuses existing window and posts deep-link target, or falls back to navigate", async () => {
    const withPostMessage: MockClient = {
      postMessages: [],
      navigated: [],
      focused: 0,
      postMessage(msg) {
        this.postMessages.push(msg);
      },
      focus: async () => {
        withPostMessage.focused++;
      },
    };
    const sw1 = loadSw({ clients: [withPostMessage] });
    const click1 = await sw1.dispatchClick({
      url: "/#tasks&task=tsk_task0001",
      taskId: "tsk_task0001",
      conversationId: "cnv_task0001",
    });
    expect(click1.closed).toBe(true);
    expect(withPostMessage.postMessages).toEqual([
      { type: "bokybot.notification.open", taskId: "tsk_task0001" },
    ]);
    expect(withPostMessage.focused).toBe(1);
    expect(sw1.openedWindows).toEqual([]);

    const withoutPostMessage: MockClient = {
      postMessages: [],
      navigated: [],
      focused: 0,
      navigate: async (url) => {
        withoutPostMessage.navigated.push(url);
      },
      focus: async () => {
        withoutPostMessage.focused++;
      },
    };
    const sw2 = loadSw({ clients: [withoutPostMessage] });
    await sw2.dispatchClick({
      url: "/#chats&conversation=cnv_conv0001",
    });
    expect(withoutPostMessage.navigated).toEqual([
      "/#chats&conversation=cnv_conv0001",
    ]);
    expect(withoutPostMessage.focused).toBe(1);
  });

  test("notificationclick opens a new window and rejects non-same-origin URLs fail-closed", async () => {
    const sw = loadSw({ clients: [] });
    await sw.dispatchClick({ url: "/#chats&conversation=cnv_conv0001" });
    await sw.dispatchClick({ url: "https://evil.example/#phish" });
    await sw.dispatchClick({ url: "//evil.example/steal" });
    await sw.dispatchClick({ url: "javascript:alert(1)" });

    expect(sw.openedWindows).toEqual([
      "/#chats&conversation=cnv_conv0001",
      "/",
      "/",
      "/",
    ]);
  });
});
