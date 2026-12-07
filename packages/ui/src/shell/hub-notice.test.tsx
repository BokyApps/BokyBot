import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { hubNoticeFor, screenTab } from "./hub-notice.tsx";

describe("screenTab (OB-44)", () => {
  test("the old Devices and Registry screens open Settings instead", () => {
    expect(screenTab("devices")).toBe("settings");
    expect(screenTab("registry")).toBe("settings");
  });

  test("a screen of its own is unchanged, and no tab at all lands on the chats", () => {
    for (const tab of [
      "chats",
      "wiki",
      "routines",
      "tasks",
      "settings",
    ] as const)
      expect(screenTab(tab)).toBe(tab);
    expect(screenTab(undefined)).toBe("chats");
  });
});

describe("hubNoticeFor", () => {
  test("names the tab that was asked for and the one reason there is no Hub", () => {
    const html = renderToStaticMarkup(hubNoticeFor("no-token", "wiki"));
    expect(html).toContain("Wiki");
    expect(html).toContain("No Hub token for this tab yet");
    expect(html).toContain("#token=");
    expect(renderToStaticMarkup(hubNoticeFor("no-token", "tasks"))).toContain(
      "Tasks",
    );
  });

  test("the leaked-token notice warns about the query string, never shows a token", () => {
    const html = renderToStaticMarkup(hubNoticeFor("token-in-query", "chats"));
    expect(html).toContain("has already leaked");
    expect(html).toContain("query string");
    expect(html).toContain("should be rotated");
  });

  test("a tab with no Hub shows under its own heading, not the chats'", () => {
    const html = renderToStaticMarkup(hubNoticeFor("bad-origin", "settings"));
    expect(html).toContain("<h1");
    expect(html).toContain("Settings");
    expect(html).not.toContain("Chats</h1>");
  });
});
