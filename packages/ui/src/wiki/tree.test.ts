/**
 * OB-55: the wiki's tree, search and naming, without rendering anything. The screen's tests
 * cover what a person clicks; these cover the shape underneath, including the order and the
 * points Sarel asked for (folders, top-level pages after them, BokyBot last).
 */
import { describe, expect, test } from "bun:test";
import type { WikiPageMetaView } from "@bokybot/protocol";
import { slugOf } from "./slug.ts";
import {
  allFolders,
  backlinksOf,
  buildTree,
  folderError,
  pinnedPagesOf,
  treeRows,
} from "./tree.ts";

const page = (
  slug: string,
  title: string,
  folder?: string,
  over: Partial<WikiPageMetaView> = {},
): WikiPageMetaView => ({
  slug,
  title,
  summary: "",
  updated: "2026-11-12",
  ...(folder === undefined ? {} : { folder }),
  ...over,
});

const labels = (rows: ReturnType<typeof treeRows>): string[] =>
  rows.map(
    (row) =>
      `${"  ".repeat(row.depth)}${
        row.kind === "folder"
          ? `${row.node.name} (${row.node.count})`
          : row.page.title
      }`,
  );

const PAGES = [
  page("solar", "Solar"),
  page("car", "Car"),
  page("homelab", "Homelab", "Projects/Home server"),
  page("router", "Router", "Projects/Home server"),
  page("budget", "Budget", "Money"),
  page("overview", "BokyBot overview", "BokyBot", { platform: true }),
];

describe("OB-55 the wiki tree", () => {
  test("folders come from page labels, nested, sorted by name, and count every page under them", () => {
    const root = buildTree(PAGES);
    // Folders first (deepest count rolled up), then the top-level pages, as Obsidian does.
    expect(
      labels(treeRows(root, new Set(["Projects", "Projects/Home server"]))),
    ).toEqual([
      "Money (1)",
      "Projects (2)",
      "  Home server (2)",
      "    Homelab",
      "    Router",
      "BokyBot (1)",
      "Car",
      "Solar",
    ]);
    expect(root.folders.map((folder) => folder.path)).toEqual([
      "Money",
      "Projects",
      "BokyBot",
    ]);
    expect(root.folders[2]?.readOnly).toBe(true);
  });

  test("BokyBot sorts last and says it is read-only, even though B comes first alphabetically", () => {
    const root = buildTree([
      page("zebra", "Zebra", "Zoo"),
      page("faq", "FAQ", "BokyBot", { platform: true }),
    ]);
    expect(root.folders.map((folder) => folder.name)).toEqual([
      "Zoo",
      "BokyBot",
    ]);
    expect(root.folders.at(-1)?.readOnly).toBe(true);
    expect(root.folders[0]?.readOnly).toBe(false);
  });

  test("a collapsed folder's pages are hidden until it opens, and a search opens it by itself", () => {
    const root = buildTree(PAGES);
    expect(labels(treeRows(root, new Set()))).toEqual([
      "Money (1)",
      "Projects (2)",
      "BokyBot (1)",
      "Car",
      "Solar",
    ]);
    expect(
      labels(treeRows(root, new Set(["Projects", "Projects/Home server"]))),
    ).toContain("    Router");

    const searched = buildTree(PAGES, [], "router");
    expect(labels(treeRows(searched, new Set(), "router"))).toEqual([
      "Projects (1)",
      "  Home server (1)",
      "    Router",
    ]);
  });

  test("search matches a title, a slug or a summary, and hides folders with no match", () => {
    const pages = [
      page("homelab", "Homelab", "Projects", { summary: "The home server" }),
      page("car", "Car", undefined, { summary: "Blue wagon" }),
    ];
    expect(
      labels(treeRows(buildTree(pages, [], "homelab"), new Set(), "homelab")),
    ).toEqual(["Projects (1)", "  Homelab"]);
    expect(
      labels(treeRows(buildTree(pages, [], "home"), new Set(), "home")),
    ).toEqual(["Projects (1)", "  Homelab"]);
    expect(
      labels(treeRows(buildTree(pages, [], "wagon"), new Set(), "wagon")),
    ).toEqual(["Car"]);
    expect(
      labels(treeRows(buildTree(pages, [], "nothing"), new Set())),
    ).toEqual([]);
  });

  test("a folder with no page exists only in the UI until a page is saved in it", () => {
    const root = buildTree([page("car", "Car")], ["Later/Ideas"]);
    expect(labels(treeRows(root, new Set(["Later", "Later/Ideas"])))).toEqual([
      "Later (0)",
      "  Ideas (0)",
      "Car",
    ]);
    // The datalist offers it, so the folder can be picked while making the page.
    expect(allFolders([page("car", "Car")], ["Later/Ideas"])).toEqual([
      "Later",
      "Later/Ideas",
    ]);
    // The read-only folder is never offered: the Hub would refuse the write.
    expect(
      allFolders([page("faq", "FAQ", "BokyBot", { platform: true })]),
    ).toEqual([]);
  });

  test("backlinks are the other pages whose links name the slug, in title order", () => {
    const pages = [
      page("homelab", "Homelab", undefined, { links: ["router"] }),
      page("network", "Network", undefined, { links: ["router", "homelab"] }),
      page("router", "Router", undefined, { links: ["router"] }),
    ];
    expect(backlinksOf(pages, "router").map((p) => p.title)).toEqual([
      "Homelab",
      "Network",
    ]);
  });

  test("a folder is refused by the protocol's own rule, and BokyBot has its own reason", () => {
    expect(folderError("")).toBeUndefined();
    expect(folderError("Projects/Home server")).toBeUndefined();
    expect(folderError("A/B/C/D")).toBeUndefined();
    expect(folderError("A/B/C/D/E")).toBeDefined();
    expect(folderError("/Leading")).toBeDefined();
    expect(folderError("Trailing ")).toBeDefined();
    expect(folderError("BokyBot")).toContain("BokyBot folder");
    expect(folderError("BokyBot/Inside")).toContain("BokyBot folder");
    for (const folder of ["", "Projects/Home server", "Café"]) {
      expect(folderError(folder)).toBeUndefined();
    }
  });
});

describe("OB-55 a page's name from its title", () => {
  test("letters, digits and dashes only, as the Hub's slugify keeps them", () => {
    expect(slugOf("  The -- Title!  ")).toBe("the-title");
    expect(slugOf("Café")).toBe("cafe");
    expect(slugOf("../../etc/passwd")).toBe("etc-passwd");
    expect(slugOf("!!!")).toBe("");
  });
});

describe("pinnedPagesOf", () => {
  test("returns pinned user pages sorted by title then slug, excluding platform pages, and respects query", () => {
    const pages = [
      page("zeta", "Zeta", "Projects", { pinned: true }),
      page("alpha", "Alpha", undefined, {
        pinned: true,
        summary: "Core notes",
      }),
      page("unpinned", "Unpinned"),
      page("bokybot-overview", "BokyBot overview", "BokyBot", {
        platform: true,
        pinned: true,
      }),
    ];
    expect(pinnedPagesOf(pages).map((p) => p.slug)).toEqual(["alpha", "zeta"]);
    expect(pinnedPagesOf(pages, "core").map((p) => p.slug)).toEqual(["alpha"]);
    expect(pinnedPagesOf(pages, "missing")).toEqual([]);
  });
});
