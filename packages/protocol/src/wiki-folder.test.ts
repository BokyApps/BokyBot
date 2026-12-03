import { describe, expect, test } from "bun:test";
import { ClientToHub, WikiFolder, WikiPageMetaView } from "./index.ts";

describe("OB-54: a wiki folder is a safe label, never a path", () => {
  test("the top level, plain names and nested names up to four deep are accepted", () => {
    for (const ok of [
      "",
      "Projects",
      "Projects/Home server",
      "People/Family/Café notes",
      "a/b/c/d",
      "x".repeat(40),
      "v1.2",
    ])
      expect(WikiFolder.safeParse(ok).success).toBe(true);
  });

  test("anything that could read as a path or hide text is refused", () => {
    for (const bad of [
      "/Projects", // leading slash: an empty name
      "Projects/", // trailing slash
      "a//b",
      ".",
      "..",
      "Projects/../secrets",
      "a\\b", // a backslash separator
      " Projects", // padding
      "Projects ",
      "a\nb",
      "a\u0000b",
      "a‮b", // right-to-left override
      "a​b", // zero-width space
      "a/b/c/d/e", // five deep
      "x".repeat(41),
    ])
      expect(WikiFolder.safeParse(bad).success).toBe(false);
  });

  test("a page's folder and links are optional, so an older Hub's list still parses", () => {
    const page = { slug: "a", title: "A", summary: "", updated: "2026-11-12" };
    expect(WikiPageMetaView.safeParse(page).success).toBe(true);
    expect(
      WikiPageMetaView.safeParse({
        ...page,
        folder: "Projects",
        links: ["b", "c"],
      }).success,
    ).toBe(true);
    expect(
      WikiPageMetaView.safeParse({ ...page, folder: "../x" }).success,
    ).toBe(false);
  });

  test("wiki.write's folder is optional and wiki.delete needs the revision it read", () => {
    const write = ClientToHub["wiki.write"].params;
    const base = `sha256:${"0".repeat(64)}`;
    expect(
      write.safeParse({ slug: "a", title: "A", summary: "", body: "" }).success,
    ).toBe(true);
    expect(
      write.safeParse({
        slug: "a",
        title: "A",
        summary: "",
        body: "",
        folder: "Notes",
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["wiki.delete"].params.safeParse({ slug: "a" }).success,
    ).toBe(false);
    expect(
      ClientToHub["wiki.delete"].params.safeParse({ slug: "a", base }).success,
    ).toBe(true);
    expect(
      ClientToHub["wiki.folder.rename"].params.safeParse({
        from: "Old",
        to: "New/Place",
      }).success,
    ).toBe(true);
  });
});
