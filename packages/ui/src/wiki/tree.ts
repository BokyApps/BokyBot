/**
 * OB-55: the wiki's folder tree, built from each page's `folder` label.
 *
 * Sarel (2026-11-12): "Think 'Obsidian Vault'." A folder is not a directory on the Hub: it is
 * the `folder` frontmatter of a page, names joined by `/` (`Projects/Home server`), so the tree
 * here is only a view of those labels. Pure and framework-free, so the tree's shape, order and
 * search can be tested without rendering anything.
 */
import {
  WIKI_PLATFORM_FOLDER,
  WikiFolder,
  type WikiPageMetaView,
} from "@bokybot/protocol";

export interface FolderNode {
  /** The last segment: what the row shows. */
  name: string;
  /** The whole path from the top, e.g. `Projects/Home server`. */
  path: string;
  /** OB-54: the Hub's own BokyBot folder, which sorts last and cannot be changed. */
  readOnly: boolean;
  folders: FolderNode[];
  pages: WikiPageMetaView[];
  /** All pages at or under this folder. */
  count: number;
}

export interface WikiPageLink {
  title: string;
  slug: string;
}

/** A page's folder, with the protocol's absent-means-top-level rule. */
export function folderOf(page: WikiPageMetaView): string {
  return page.folder ?? "";
}

/** OB-54: `BokyBot` itself or anything below it: the Hub refuses writes there. */
export function isPlatformFolder(folder: string): boolean {
  return (
    folder === WIKI_PLATFORM_FOLDER ||
    folder.startsWith(`${WIKI_PLATFORM_FOLDER}/`)
  );
}

/** The path split into names; `""` has none. Invalid empty segments are dropped. */
export function segmentsOf(folder: string): string[] {
  return folder === "" ? [] : folder.split("/").filter((name) => name !== "");
}

/** `Projects/Home server` → `Projects`; a top-level folder's parent is the root (`""`). */
export function parentOf(folder: string): string {
  const names = segmentsOf(folder);
  return names.slice(0, -1).join("/");
}

/** Every folder on the way, shallowest first: `A/B` → [`A`, `A/B`]. */
export function ancestorsOf(folder: string): string[] {
  const names = segmentsOf(folder);
  return names.map((_, i) => names.slice(0, i + 1).join("/"));
}

/** A stable name order that does not depend on the browser's locale. */
export function compareText(a: string, b: string): number {
  const lowerA = a.toLowerCase();
  const lowerB = b.toLowerCase();
  if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function emptyNode(name: string, path: string, readOnly: boolean): FolderNode {
  return { name, path, readOnly, folders: [], pages: [], count: 0 };
}

/** Sort bottom-up: folders by name with BokyBot last, pages by title, and count them all. */
function finish(node: FolderNode): number {
  node.folders.sort((a, b) =>
    a.readOnly === b.readOnly
      ? compareText(a.name, b.name)
      : a.readOnly
        ? 1
        : -1,
  );
  node.pages.sort(
    (a, b) => compareText(a.title, b.title) || compareText(a.slug, b.slug),
  );
  let count = node.pages.length;
  for (const child of node.folders) count += finish(child);
  node.count = count;
  return count;
}

function filterNode(node: FolderNode, query: string): FolderNode | undefined {
  const pages = node.pages.filter((page) => pageMatches(page, query));
  const folders = node.folders
    .map((child) => filterNode(child, query))
    .filter((child): child is FolderNode => child !== undefined);
  if (pages.length === 0 && folders.length === 0) return undefined;
  return {
    ...node,
    folders,
    pages,
    count: folders.reduce((sum, child) => sum + child.count, pages.length),
  };
}

/** Whether a page's title, name or summary contains the search text (lowercased). */
export function pageMatches(
  page: WikiPageMetaView,
  lowerQuery: string,
): boolean {
  return (
    page.title.toLowerCase().includes(lowerQuery) ||
    page.slug.toLowerCase().includes(lowerQuery) ||
    page.summary.toLowerCase().includes(lowerQuery)
  );
}

/**
 * The whole tree. `extraFolders` is the UI's own "New folder": a folder with no page exists
 * only in this render (and in localStorage's expansion set) until a page is saved into it,
 * because a Hub folder is a page's label, not a directory (OB-54). With a `query`, only the
 * matching pages and the folders above them survive, and their counts are the matches.
 */
export function buildTree(
  pages: readonly WikiPageMetaView[],
  extraFolders: readonly string[] = [],
  query = "",
): FolderNode {
  const root = emptyNode("", "", false);
  const byPath = new Map<string, FolderNode>([["", root]]);

  const ensure = (folder: string): FolderNode => {
    const names = segmentsOf(folder);
    let node = root;
    let path = "";
    for (const name of names) {
      path = path === "" ? name : `${path}/${name}`;
      let child = byPath.get(path);
      if (child === undefined) {
        child = emptyNode(name, path, isPlatformFolder(path));
        byPath.set(path, child);
        node.folders.push(child);
      }
      node = child;
    }
    return node;
  };

  for (const page of pages) ensure(folderOf(page)).pages.push(page);
  for (const folder of extraFolders) ensure(folder);
  finish(root);

  const text = query.trim().toLowerCase();
  if (text === "") return root;
  return filterNode(root, text) ?? emptyNode("", "", false);
}

export interface FolderRow {
  kind: "folder";
  node: FolderNode;
  depth: number;
}

export interface PageRow {
  kind: "page";
  page: WikiPageMetaView;
  depth: number;
}

export type TreeRow = FolderRow | PageRow;

/**
 * The rows on screen, in order: folders (a folder's own children before its pages, and the
 * top level's folders before the top-level pages, as Obsidian does), then the pages that are
 * not in a folder. A folder is open when the user opened it; a search opens every folder that
 * still has a match, so a hit inside a collapsed folder is never hidden.
 */
export function treeRows(
  root: FolderNode,
  openFolders: ReadonlySet<string>,
  query = "",
): TreeRow[] {
  const rows: TreeRow[] = [];
  const searching = query.trim() !== "";
  const walk = (node: FolderNode, depth: number) => {
    for (const folder of node.folders) {
      rows.push({ kind: "folder", node: folder, depth });
      if (searching || openFolders.has(folder.path)) walk(folder, depth + 1);
    }
    for (const page of node.pages) rows.push({ kind: "page", page, depth });
  };
  walk(root, 0);
  return rows;
}

/** Every folder that holds a page (plus the UI's empty ones), sorted, for the picker. */
export function allFolders(
  pages: readonly WikiPageMetaView[],
  extraFolders: readonly string[] = [],
): string[] {
  const paths = new Set<string>();
  const add = (folder: string) => {
    for (const path of ancestorsOf(folder)) paths.add(path);
  };
  for (const page of pages) add(folderOf(page));
  for (const folder of extraFolders) add(folder);
  return [...paths].filter((path) => !isPlatformFolder(path)).sort(compareText);
}

/** The pages whose `links` include `slug`, in title order (OB-54's backlinks). */
export function backlinksOf(
  pages: readonly WikiPageMetaView[],
  slug: string,
): WikiPageMetaView[] {
  return pages
    .filter((page) => page.slug !== slug && page.links?.includes(slug))
    .sort((a, b) => compareText(a.title, b.title));
}

/** User-pinned pages, optionally filtered by the search query, in title order. */
export function pinnedPagesOf(
  pages: readonly WikiPageMetaView[],
  query = "",
): WikiPageMetaView[] {
  const text = query.trim().toLowerCase();
  return pages
    .filter(
      (page) =>
        page.pinned === true &&
        !page.platform &&
        (text === "" || pageMatches(page, text)),
    )
    .sort(
      (a, b) => compareText(a.title, b.title) || compareText(a.slug, b.slug),
    );
}

/**
 * Why a folder is refused, or undefined when the protocol's `WikiFolder` accepts it. Never
 * quotes the value: it is the user's text, and a refusal should not echo it back.
 */
export function folderError(folder: string): string | undefined {
  if (isPlatformFolder(folder))
    return "The BokyBot folder ships with the app; changes there are refused.";
  if (WikiFolder.safeParse(folder).success) return undefined;
  return "Use up to 4 folder levels, each up to 40 characters, with no leading or trailing spaces.";
}
