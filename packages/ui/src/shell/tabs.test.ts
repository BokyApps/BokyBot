/**
 * U-05: the screen named in the URL. Small, but it is what makes a screen reachable without a
 * click — and what let the before/after screenshots render both states. OB-81: writing the
 * address bar moved to `nav-history.ts` (the move pushes, the correction replaces), so this
 * file pins only how a fragment is read.
 */
import { describe, expect, test } from "bun:test";
import {
  fragmentDeepLink,
  fragmentTab,
  isBrainRoute,
  notificationOpenTarget,
  tabUrl,
} from "./tabs.ts";

describe("fragmentTab", () => {
  test("names a screen, with or without the hash and either spelling", () => {
    expect(fragmentTab("#devices")).toBe("devices");
    expect(fragmentTab("devices")).toBe("devices");
    expect(fragmentTab("#tab=settings")).toBe("settings");
    expect(fragmentTab("#tab=chats&token=abc123")).toBe("chats");
    expect(fragmentTab("#routines")).toBe("routines");
    expect(fragmentTab("#tasks")).toBe("tasks");
    expect(fragmentTab("#projects")).toBe("tasks");
    expect(fragmentTab("#tab=projects&token=abc123")).toBe("tasks");
    expect(fragmentTab("#wiki")).toBe("wiki");
  });

  test("ignores a fragment that names nothing it knows", () => {
    for (const hash of [
      "",
      "#",
      "#nope",
      "#tab=",
      "#token=abc123",
      "#tab=nope",
    ]) {
      expect({ hash, tab: fragmentTab(hash) }).toEqual({
        hash,
        tab: undefined,
      });
    }
  });

  test("a screen survives an accompanying token in the same fragment", () => {
    // The natural URL for "open this screen with this token" is one fragment with both.
    expect(fragmentTab("#devices&token=abc123")).toBe("devices");
    expect(fragmentTab("#token=abc123&devices")).toBe("devices");
    expect(fragmentTab("#tab=settings&token=abc123")).toBe("settings");
    // A fragment that carries only a token names no screen.
    expect(fragmentTab("#token=abc123")).toBeUndefined();
  });
});

describe("fragmentDeepLink (AA-02)", () => {
  test("a chats fragment names the conversation or the bot native wants opened", () => {
    expect(fragmentDeepLink("#chats&conversation=cnv_conv0001")).toEqual({
      conversationId: "cnv_conv0001",
    });
    expect(fragmentDeepLink("#chats&bot=bot_boss0001")).toEqual({
      botId: "bot_boss0001",
    });
    // `tab=chats` is the other spelling the app already accepts.
    expect(fragmentDeepLink("#tab=chats&conversation=cnv_conv0001")).toEqual({
      conversationId: "cnv_conv0001",
    });
    // A token in the same fragment is still a token, not a target.
    expect(
      fragmentDeepLink("#token=abc123&chats&conversation=cnv_conv0001"),
    ).toEqual({ conversationId: "cnv_conv0001" });
  });

  test("an id outside the Hub's shape is ignored rather than handed to the store", () => {
    for (const hash of [
      "#chats&conversation=javascript:alert(1)",
      "#chats&conversation=cnv_",
      "#chats&conversation=CNV_conv0001",
      "#chats&conversation=cnv_conv0001%0A",
      "#chats&bot=",
      "#settings&conversation=cnv_conv0001",
      "#devices&bot=bot_boss0001",
      "#token=abc123",
    ]) {
      expect({ hash, link: fragmentDeepLink(hash) }).toEqual({
        hash,
        link: undefined,
      });
    }
  });

  test("both valid targets prefer the conversation, as the page's own open does", () => {
    expect(
      fragmentDeepLink("#chats&conversation=cnv_conv0001&bot=bot_boss0001"),
    ).toEqual({ conversationId: "cnv_conv0001" });
  });

  test("the chats screen still wins for a deep link", () => {
    expect(fragmentTab("#chats&conversation=cnv_conv0001")).toBe("chats");
    expect(fragmentTab("#chats&bot=bot_boss0001")).toBe("chats");
  });

  test("a tasks fragment names a task id and rejects malformed task ids", () => {
    expect(fragmentDeepLink("#tasks&task=tsk_task0001")).toEqual({
      taskId: "tsk_task0001",
    });
    expect(fragmentDeepLink("#tab=tasks&task=tsk_task0001")).toEqual({
      taskId: "tsk_task0001",
    });
    expect(fragmentDeepLink("#projects&task=tsk_task0001")).toEqual({
      taskId: "tsk_task0001",
    });
    expect(fragmentTab("#tasks&task=tsk_task0001")).toBe("tasks");
    expect(fragmentDeepLink("#tasks&task=tsk_")).toBeUndefined();
    expect(fragmentDeepLink("#chats&task=tsk_task0001")).toBeUndefined();
  });

  test("notificationOpenTarget validates service worker click payloads", () => {
    expect(
      notificationOpenTarget({
        type: "bokybot.notification.open",
        taskId: "tsk_task0001",
      }),
    ).toEqual({ taskId: "tsk_task0001" });
    expect(
      notificationOpenTarget({
        type: "bokybot.notification.open",
        conversationId: "cnv_conv0001",
      }),
    ).toEqual({ conversationId: "cnv_conv0001" });
    expect(
      notificationOpenTarget({
        type: "other",
        taskId: "tsk_task0001",
      }),
    ).toBeUndefined();
    expect(
      notificationOpenTarget({
        type: "bokybot.notification.open",
        taskId: "cnv_wrongprefix",
      }),
    ).toBeUndefined();
    expect(
      notificationOpenTarget({
        type: "bokybot.notification.open",
        conversationId: "javascript:alert(1)",
      }),
    ).toBeUndefined();
  });
});

describe("tabUrl and the brain routes", () => {
  test("a screen's fragment is written the way the app reads it", () => {
    expect(tabUrl("settings")).toBe("#settings");
    expect(tabUrl("tasks")).toBe("#tasks");
    expect(fragmentTab(tabUrl("wiki"))).toBe("wiki");
    expect(fragmentTab(tabUrl("tasks"))).toBe("tasks");
  });

  test("an old Brains fragment is still recognised as one", () => {
    for (const hash of ["#brains", "#providers", "#settings/brains"]) {
      expect(isBrainRoute(hash)).toBe(true);
      expect(fragmentTab(hash)).toBe("settings");
    }
    expect(isBrainRoute("#chats")).toBe(false);
  });
});
