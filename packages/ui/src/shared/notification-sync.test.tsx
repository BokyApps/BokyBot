import { describe, expect, mock, test } from "bun:test";
import { HubProvider } from "@bokybot/client/react";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  ApprovalId,
  BrowserHelpId,
  ConversationId,
  DesktopHelpId,
  type Event,
  SecretRequestId,
  TaskId,
} from "@bokybot/protocol";
import {
  type AndroidBridge,
  AndroidBridgeProvider,
} from "../android/android-bridge.ts";
import {
  clearBrowserNotifications,
  clearTargetForEvent,
  matchesBrowserNotification,
  NotificationSyncProvider,
  useReportActiveConversation,
} from "./notification-sync.tsx";

withDom();

const CNV_A = ConversationId.parse("cnv_conv0001");
const CNV_B = ConversationId.parse("cnv_conv0002");
const TASK_1 = TaskId.parse("tsk_task0001");
const APR_1 = ApprovalId.parse("apr_appr0001");
const SRQ_1 = SecretRequestId.parse("srq_secret0001");
const BHP_1 = BrowserHelpId.parse("bhp_help0001");
const DHF_1 = DesktopHelpId.parse("dhf_help0001");

describe("matchesBrowserNotification & clearTargetForEvent", () => {
  test("matches conversation notifications without touching other chats or pending approvals", () => {
    const msgA = {
      tag: `bokybot-message-${CNV_A}`,
      data: { kind: "message", conversationId: CNV_A },
    };
    const msgB = {
      tag: `bokybot-message-${CNV_B}`,
      data: { kind: "message", conversationId: CNV_B },
    };
    const aprA = {
      tag: `bokybot-approval-approval:${APR_1}`,
      data: {
        kind: "approval",
        conversationId: CNV_A,
        notificationId: `approval:${APR_1}`,
      },
    };
    const wake = { tag: "bokybot-wake", data: { kind: "wake" } };

    expect(
      matchesBrowserNotification(msgA, {
        conversationId: CNV_A,
        scope: "conversation",
      }),
    ).toBe(true);
    expect(
      matchesBrowserNotification(msgB, {
        conversationId: CNV_A,
        scope: "conversation",
      }),
    ).toBe(false);
    expect(
      matchesBrowserNotification(aprA, {
        conversationId: CNV_A,
        scope: "conversation",
      }),
    ).toBe(false);
    expect(
      matchesBrowserNotification(wake, {
        conversationId: CNV_A,
        scope: "conversation",
      }),
    ).toBe(true);
    expect(
      matchesBrowserNotification(aprA, {
        approvalId: APR_1,
        scope: "approval",
      }),
    ).toBe(true);
    expect(
      matchesBrowserNotification(msgA, {
        approvalId: APR_1,
        scope: "approval",
      }),
    ).toBe(false);
    expect(
      matchesBrowserNotification(aprA, {
        conversationId: CNV_A,
        scope: "all",
      }),
    ).toBe(true);
  });

  test("maps Hub clear & resolution events accurately", () => {
    expect(
      clearTargetForEvent({
        seq: 1,
        ts: 1000,
        type: "notifications.cleared",
        data: { conversationId: CNV_A, taskId: TASK_1, scope: "conversation" },
      } as Event),
    ).toEqual({
      conversationId: CNV_A,
      taskId: TASK_1,
      scope: "conversation",
    });

    expect(
      clearTargetForEvent({
        seq: 2,
        ts: 1001,
        type: "approval.resolved",
        data: { approval: { id: APR_1 } },
      } as unknown as Event),
    ).toEqual({ approvalId: APR_1, scope: "approval" });

    expect(
      clearTargetForEvent({
        seq: 3,
        ts: 1002,
        type: "secret.resolved",
        data: { request: { id: SRQ_1 } },
      } as unknown as Event),
    ).toEqual({ secretRequestId: SRQ_1, scope: "approval" });

    expect(
      clearTargetForEvent({
        seq: 4,
        ts: 1003,
        type: "browser.help",
        data: { help: { id: BHP_1, status: "waiting" } },
      } as unknown as Event),
    ).toBeUndefined();

    expect(
      clearTargetForEvent({
        seq: 5,
        ts: 1004,
        type: "browser.help",
        data: { help: { id: BHP_1, status: "done" } },
      } as unknown as Event),
    ).toEqual({ browserHelpId: BHP_1, scope: "approval" });

    expect(
      clearTargetForEvent({
        seq: 6,
        ts: 1005,
        type: "desktop.help",
        data: { help: { id: DHF_1, status: "cancelled" } },
      } as unknown as Event),
    ).toEqual({ desktopHelpId: DHF_1, scope: "approval" });

    expect(
      clearTargetForEvent({
        seq: 7,
        ts: 1006,
        type: "conversation.deleted",
        data: { conversationId: CNV_A },
      } as Event),
    ).toEqual({ conversationId: CNV_A, scope: "all" });

    expect(
      clearTargetForEvent({
        seq: 8,
        ts: 1007,
        type: "task.deleted",
        data: { taskId: TASK_1, userId: "usr_owner0001" },
      } as unknown as Event),
    ).toEqual({ taskId: TASK_1, scope: "all" });
  });
});

describe("clearBrowserNotifications", () => {
  test("closes matching registration notifications and posts clear message to active worker", async () => {
    const closeA = mock(() => {});
    const closeB = mock(() => {});
    const postMessage = mock(() => {});

    const closed = await clearBrowserNotifications(
      { conversationId: CNV_A, scope: "conversation" },
      {
        getRegistration: async () => ({
          getNotifications: async () => [
            {
              tag: `bokybot-message-${CNV_A}`,
              data: { kind: "message", conversationId: CNV_A },
              close: closeA,
            },
            {
              tag: `bokybot-message-${CNV_B}`,
              data: { kind: "message", conversationId: CNV_B },
              close: closeB,
            },
          ],
          active: { postMessage },
        }),
      },
    );

    expect(closed).toBe(1);
    expect(closeA).toHaveBeenCalledTimes(1);
    expect(closeB).toHaveBeenCalledTimes(0);
    expect(postMessage).toHaveBeenCalledWith({
      type: "bokybot.notifications.clear",
      conversationId: CNV_A,
      scope: "conversation",
    });
  });
});

describe("NotificationSyncProvider", () => {
  function makeMockClient() {
    const listeners = new Set<(event: Event) => void>();
    const conversationRead = mock(async (_id: ConversationId) => ({
      ok: true as const,
      cleared: true,
    }));
    const client = {
      connect: async () => {},
      disconnect: () => {},
      conversationRead,
      subscribeEvents: (fn: (event: Event) => void) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      emit(event: Event) {
        for (const fn of listeners) fn(event);
      },
    };
    return { client, conversationRead };
  }

  function makeMockAndroid() {
    const posted: unknown[] = [];
    const bridge = {
      snapshot: () => ({
        features: new Set(["notifications", "push", "open"] as const),
        helloed: true,
      }),
      subscribe: () => () => {},
      post: (msg: unknown) => {
        posted.push(msg);
        return true;
      },
      start: () => {},
      dispose: () => {},
      pushRegister: async () => null,
      pushUnregister: async () => true,
      pinWidget: async () => false,
      requestReauth: async () => ({ ok: true as const }),
      openPhoneControls: () => false,
      onOpen: () => () => {},
      onShare: () => () => {},
    } as unknown as AndroidBridge;
    return { bridge, posted };
  }

  function Reporter({
    conversationId,
    taskId,
  }: {
    conversationId?: ConversationId | undefined;
    taskId?: TaskId | undefined;
  }) {
    useReportActiveConversation("chats", conversationId, taskId);
    return null;
  }

  test("calls conversationRead and notifies Android bridge when a conversation is opened in foreground", async () => {
    const { client, conversationRead } = makeMockClient();
    const { bridge, posted } = makeMockAndroid();

    const { rerender } = rtl.render(
      <AndroidBridgeProvider value={bridge}>
        <HubProvider client={client as never} autoConnect={false}>
          <NotificationSyncProvider>
            <Reporter conversationId={CNV_A} />
          </NotificationSyncProvider>
        </HubProvider>
      </AndroidBridgeProvider>,
    );

    expect(conversationRead).toHaveBeenCalledWith(CNV_A);
    expect(posted).toContainEqual({
      type: "conversation.active",
      conversationId: CNV_A,
    });

    // Live approval resolution from another device forwards notifications.clear to Android.
    rtl.act(() => {
      client.emit({
        seq: 10,
        ts: 2000,
        type: "approval.resolved",
        data: { approval: { id: APR_1 } },
      } as unknown as Event);
    });
    expect(posted).toContainEqual({
      type: "notifications.clear",
      approvalId: APR_1,
      scope: "approval",
    });

    // Navigating away clears Android's active conversation so new alerts are no longer suppressed.
    rerender(
      <AndroidBridgeProvider value={bridge}>
        <HubProvider client={client as never} autoConnect={false}>
          <NotificationSyncProvider>
            <Reporter conversationId={undefined} />
          </NotificationSyncProvider>
        </HubProvider>
      </AndroidBridgeProvider>,
    );
    expect(posted).toContainEqual({
      type: "conversation.active",
      conversationId: null,
    });
  });

  test("does not mark read when browser window is blurred/unfocused", () => {
    const origHasFocus = document.hasFocus;
    document.hasFocus = () => false;
    try {
      const { client, conversationRead } = makeMockClient();
      rtl.render(
        <HubProvider client={client as never} autoConnect={false}>
          <NotificationSyncProvider>
            <Reporter conversationId={CNV_A} />
          </NotificationSyncProvider>
        </HubProvider>,
      );
      expect(conversationRead).toHaveBeenCalledTimes(0);

      // Focusing the window immediately marks the open conversation read.
      document.hasFocus = () => true;
      rtl.act(() => {
        window.dispatchEvent(new window.Event("focus"));
      });
      expect(conversationRead).toHaveBeenCalledWith(CNV_A);
    } finally {
      document.hasFocus = origHasFocus;
    }
  });

  test("retries conversation.read when Hub connection transitions to live", () => {
    const connListeners = new Set<() => void>();
    let state = "connecting";
    const conversationRead = mock(async (_id: ConversationId) => {
      if (state !== "live") throw new Error("not connected");
      return { ok: true as const, cleared: true };
    });
    const client = {
      connect: async () => {},
      disconnect: () => {},
      get connection() {
        return { state };
      },
      subscribeConnection: (fn: () => void) => {
        connListeners.add(fn);
        return () => {
          connListeners.delete(fn);
        };
      },
      subscribeEvents: () => () => {},
      conversationRead,
    };

    rtl.render(
      <HubProvider client={client as never} autoConnect={false}>
        <NotificationSyncProvider>
          <Reporter conversationId={CNV_A} />
        </NotificationSyncProvider>
      </HubProvider>,
    );
    expect(conversationRead).toHaveBeenCalledTimes(1);

    state = "live";
    rtl.act(() => {
      for (const fn of connListeners) fn();
    });
    expect(conversationRead).toHaveBeenCalledTimes(2);
    expect(conversationRead).toHaveBeenLastCalledWith(CNV_A);
  });
});
