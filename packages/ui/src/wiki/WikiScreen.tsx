/**
 * OB-55: the wiki as a vault (Sarel 2026-11-12: "It just shows all the individual files one by
 * one. Create directories and stuff. Think 'Obsidian Vault'. Needs to be easy to browse for
 * humans also.").
 *
 * A folder tree on the left (desktop) and the page on the right; on a phone the tree is the
 * screen until a page is picked, then the page has a Back button. Everything shown — a title,
 * summary, folder, body, wikilink label — came from the Hub or a model and is rendered as text
 * (INV-21): the body goes through `WikiMarkdown`, which builds no HTML.
 *
 * The page holds the Hub calls (`wiki.list`, `wiki.read`, `wiki.write`, `wiki.delete`,
 * `wiki.folder.rename`) the way `RoutinesPanel` does, so a test can render a tree that is
 * already there and click through the rest; `App.tsx` only decides when the tab is on.
 */
import type { HubClient } from "@bokybot/client";
import {
  ErrorCode,
  type WikiPageMetaView,
  type WikiPageView,
  type WikiPendingWrite,
} from "@bokybot/protocol";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNav } from "../shell/nav-history.ts";
import { slugOf } from "./slug.ts";
import {
  allFolders,
  ancestorsOf,
  backlinksOf,
  buildTree,
  type FolderNode,
  folderError,
  folderOf,
  parentOf,
  pinnedPagesOf,
  treeRows,
} from "./tree.ts";
import { WikiBodyEditor } from "./WikiBodyEditor.tsx";
import { WikiMarkdown } from "./WikiMarkdown.tsx";
import { WikiPendingList } from "./WikiPending.tsx";

type Client = Pick<HubClient, "request">;

const input =
  "min-h-11 min-w-0 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const button =
  "min-h-11 shrink-0 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const primary =
  "min-h-11 shrink-0 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const danger =
  "min-h-11 shrink-0 rounded-card border border-danger px-3 py-2 text-sm text-danger disabled:opacity-60";
const card =
  "flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-3";
/** The folder tree's hierarchy, as classes: Tailwind cannot build a padding string at runtime. */
const INDENT = ["pl-0", "pl-3", "pl-6", "pl-9", "pl-12"] as const;
const indent = (depth: number) =>
  INDENT[Math.min(depth, INDENT.length - 1)] ?? "pl-0";

const codeOf = (e: unknown) =>
  typeof (e as { code?: unknown })?.code === "number"
    ? (e as { code: number }).code
    : undefined;

/** OB-55: the open tree state is remembered on the device, under this key. */
export const WIKI_OPEN_KEY = "boky.wiki.open";

/** This browser's storage, or undefined where there is no window or it is refused. */
function deviceStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function storedOpenFolders(): string[] {
  try {
    const raw = deviceStorage()?.getItem(WIKI_OPEN_KEY);
    const parsed: unknown =
      raw === null || raw === undefined ? [] : JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    // A browser that refuses storage still gets a working tree this session.
    return [];
  }
}

function storeOpenFolders(folders: ReadonlySet<string>): void {
  try {
    deviceStorage()?.setItem(WIKI_OPEN_KEY, JSON.stringify([...folders]));
  } catch {
    // Nothing to do: the tree's expansion is a convenience, not data.
  }
}

/** A new page, or a page open for editing. `slug` is fixed when a wikilink made it. */
export interface WikiDraft {
  slug: string;
  title: string;
  summary: string;
  body: string;
  folder: string;
  pinned?: boolean;
  /** The revision it was read at; absent for a page that does not exist yet. */
  base?: string;
}

type Pane =
  | { kind: "empty" }
  | { kind: "view"; page: WikiPageView; revision: string }
  | {
      kind: "edit";
      draft: WikiDraft;
      /** What the editor opened with: a draft that differs from it is dirty. */
      initial: WikiDraft;
      /** What Cancel goes back to: the page it was opened from, if any. */
      from?: { page: WikiPageView; revision: string };
    };

/** Every way the pane can be replaced, so the dirty-draft guard covers all of them. */
type WikiNav =
  | { kind: "page"; slug: string }
  | { kind: "new"; seed?: { slug?: string; title?: string; folder?: string } }
  | { kind: "folder"; folder: string }
  | { kind: "empty" }
  | { kind: "new-folder" };

/** OB-55 review: a draft with edits that leaving would throw away. */
function isDirty(pane: Pane): boolean {
  if (pane.kind !== "edit") return false;
  const { draft, initial } = pane;
  return (
    draft.title !== initial.title ||
    draft.summary !== initial.summary ||
    draft.folder !== initial.folder ||
    draft.body !== initial.body ||
    Boolean(draft.pinned) !== Boolean(initial.pinned)
  );
}

/** What the visual proof and tests seed, so a screen exists without a click or an effect. */
export interface WikiSeed {
  initialPages?: readonly WikiPageMetaView[];
  initialPage?: { page: WikiPageView; revision: string };
  initialEditing?: WikiDraft;
  initialFolder?: string;
  initialQuery?: string;
  initialOpenFolders?: readonly string[];
  /** OB-64: the changes waiting for the user, so the review list renders without effects. */
  initialPending?: readonly WikiPendingWrite[];
}

export interface WikiScreenProps extends WikiSeed {
  client: Client;
}

export function WikiScreen({
  client,
  initialPages,
  initialPage,
  initialEditing,
  initialFolder,
  initialQuery,
  initialOpenFolders,
  initialPending,
}: WikiScreenProps) {
  const [pages, setPages] = useState<WikiPageMetaView[] | undefined>(() =>
    initialPages === undefined ? undefined : [...initialPages],
  );
  const [waiting, setWaiting] = useState<WikiPendingWrite[] | undefined>(() =>
    initialPending === undefined ? undefined : [...initialPending],
  );
  const [waitingTexts, setWaitingTexts] = useState<Record<string, string>>({});
  const [waitingBusy, setWaitingBusy] = useState<string>();
  const [waitingError, setWaitingError] = useState<{
    id: string;
    message: string;
  }>();
  const [query, setQuery] = useState(initialQuery ?? "");
  const [openFolders, setOpenFolders] = useState<Set<string>>(
    () => new Set(initialOpenFolders ?? storedOpenFolders()),
  );
  const [selectedFolder, setSelectedFolder] = useState(initialFolder ?? "");
  const [extraFolders, setExtraFolders] = useState<string[]>([]);
  const [pane, setPane] = useState<Pane>(() =>
    initialPage !== undefined
      ? { kind: "view", page: initialPage.page, revision: initialPage.revision }
      : initialEditing !== undefined
        ? { kind: "edit", draft: initialEditing, initial: initialEditing }
        : { kind: "empty" },
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState<WikiNav>();
  const [folderForm, setFolderForm] = useState<
    { kind: "new" } | { kind: "rename"; node: FolderNode }
  >();
  const [folderName, setFolderName] = useState("");
  const foldersId = useId();
  // OB-81: the open page is a history entry (`#wiki&page=…`), so Back leaves the page for
  // the tree and Forward reopens it. A dirty draft is never thrown away by a pop: the pane
  // stays until the person answers the Save/Discard prompt.
  const nav = useNav();
  const appliedPage = useRef<string | undefined>(initialPage?.page.slug);
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const firstNav = useRef(true);

  const load = useCallback(async () => {
    try {
      const { pages: listed } = await client.request("wiki.list", {});
      setPages(listed);
    } catch {
      setPages([]);
      setMessage("The wiki couldn't be read.");
    }
  }, [client]);

  /** OB-64: the changes waiting for this user, read when the screen opens. */
  const loadWaiting = useCallback(async () => {
    try {
      const { writes } = await client.request("wiki.pending", {});
      setWaiting(writes);
    } catch {
      // A list that can't be read is not a wiki that can't be read: keep the pages usable.
      setWaiting((current) => current ?? []);
    }
  }, [client]);

  useEffect(() => {
    if (initialPages !== undefined) return;
    void load();
  }, [initialPages, load]);

  useEffect(() => {
    if (initialPending !== undefined) return;
    void loadWaiting();
  }, [initialPending, loadWaiting]);

  // Remembering which folders are open is the one thing the screen keeps on the device.
  useEffect(() => {
    storeOpenFolders(openFolders);
  }, [openFolders]);

  const reveal = useCallback((folder: string) => {
    const paths = ancestorsOf(folder);
    if (paths.length === 0) return;
    setOpenFolders((current) => {
      if (paths.every((path) => current.has(path))) return current;
      const next = new Set(current);
      for (const path of paths) next.add(path);
      return next;
    });
  }, []);

  /**
   * OB-55 review: every page selection, new draft and Back bumps this. A `wiki.read` that
   * comes back for an older generation is a late answer to a question nobody is asking any
   * more, so it is dropped rather than allowed to replace what the person now sees.
   */
  const generation = useRef(0);

  /** A page read without touching the status line: a conflict's message must survive it. */
  const readInto = useCallback(
    async (slug: string, gen: number) => {
      const { page, revision } = await client.request("wiki.read", { slug });
      if (generation.current !== gen) return;
      setPane({ kind: "view", page, revision });
      setSelectedFolder(folderOf(page));
      reveal(folderOf(page));
    },
    [client, reveal],
  );

  const openPage = useCallback(
    async (slug: string) => {
      const gen = ++generation.current;
      setMessage(undefined);
      setConfirmDelete(false);
      try {
        await readInto(slug, gen);
      } catch {
        if (generation.current !== gen) return;
        setMessage("That page couldn't be opened.");
      }
    },
    [readInto],
  );

  const selectFolder = (folder: string) => {
    generation.current += 1;
    setSelectedFolder(folder);
    reveal(folder);
    setPane({ kind: "empty" });
    setConfirmDelete(false);
  };

  const closePane = () => {
    generation.current += 1;
    setPane({ kind: "empty" });
    setConfirmDelete(false);
  };

  // OB-81: Back and Forward out of a page. The entry is already the target state, so this
  // only draws it: close the pane for `#wiki`, read the page for `#wiki&page=…`. A dirty
  // draft is kept rather than thrown away by a pop; the person can still save it.
  const navPage = nav?.state.screen === "wiki" ? nav.state.page : undefined;
  const navScreen = nav?.state.screen;
  useEffect(() => {
    if (navScreen !== "wiki") return;
    if (firstNav.current) {
      firstNav.current = false;
      if (initialPage !== undefined) {
        appliedPage.current = navPage;
        return;
      }
    }
    if (navPage === appliedPage.current) return;
    appliedPage.current = navPage;
    const current = paneRef.current;
    if (navPage === undefined) {
      if (isDirty(current)) return;
      if (current.kind !== "empty") {
        generation.current += 1;
        setPane({ kind: "empty" });
        setConfirmDelete(false);
      }
      return;
    }
    if (current.kind === "view" && current.page.slug === navPage) return;
    if (isDirty(current)) return;
    void openPage(navPage);
  }, [initialPage, navPage, navScreen, openPage]);

  const toggleFolder = (path: string) => {
    setSelectedFolder(path);
    setOpenFolders((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const startNew = (seed?: {
    slug?: string;
    title?: string;
    folder?: string;
  }) => {
    generation.current += 1;
    setMessage(undefined);
    setConfirmDelete(false);
    const folder = seed?.folder ?? selectedFolder;
    const draft: WikiDraft = {
      slug: seed?.slug ?? "",
      title: seed?.title ?? "",
      summary: "",
      body: "",
      folder,
      pinned: false,
    };
    setPane({ kind: "edit", draft, initial: draft });
    setSelectedFolder(folder);
    reveal(folder);
  };

  const startEdit = (page: WikiPageView, revision: string) => {
    if (page.platform) return;
    setMessage(undefined);
    setConfirmDelete(false);
    const draft: WikiDraft = {
      slug: page.slug,
      title: page.title,
      summary: page.summary,
      body: page.body,
      folder: folderOf(page),
      pinned: page.pinned === true,
      base: revision,
    };
    setPane({
      kind: "edit",
      draft,
      initial: draft,
      from: { page, revision },
    });
  };

  const openNewFolderForm = () => {
    generation.current += 1;
    setMessage(undefined);
    setFolderName("");
    setFolderForm({ kind: "new" });
    // The form lives in the tree, which a phone hides behind an open page.
    setPane({ kind: "empty" });
    setConfirmDelete(false);
  };

  const cancelEdit = () => {
    setPane((current) =>
      current.kind === "edit" && current.from !== undefined
        ? {
            kind: "view",
            page: current.from.page,
            revision: current.from.revision,
          }
        : { kind: "empty" },
    );
  };

  const updateDraft = (patch: Partial<WikiDraft>) => {
    setPane((current) =>
      current.kind === "edit"
        ? { ...current, draft: { ...current.draft, ...patch } }
        : current,
    );
  };

  /** Do the navigation; the dirty check already happened (or was waived by Save). */
  const perform = (next: WikiNav) => {
    switch (next.kind) {
      // OB-81: opening a page is a move of its own, so Back returns to the page (or the
      // folder) that was showing.
      case "page":
        nav?.push({ screen: "wiki", overlay: undefined, page: next.slug });
        appliedPage.current = next.slug;
        void openPage(next.slug);
        return;
      // Everything else edits the same entry: a folder is not a screen, the tree is where
      // Back lands, and the pane simply draws it. The effect must not read this as a pop.
      case "new":
        settleTree();
        startNew(next.seed);
        return;
      case "folder":
        settleTree();
        selectFolder(next.folder);
        return;
      case "empty":
        // OB-81: closing a page Back opened goes back to the tree it came from (the same
        // entry), so the phone's "‹ Back" and the device's Back leave no dead copy of the
        // tree between them. A page that is the first entry (a link) has nothing beneath it,
        // so the address is replaced instead.
        if (
          nav?.state.screen === "wiki" &&
          nav.state.page !== undefined &&
          nav.back()
        ) {
          appliedPage.current = undefined;
          closePane();
          return;
        }
        settleTree();
        closePane();
        return;
      case "new-folder":
        settleTree();
        openNewFolderForm();
        return;
    }
  };

  /** The tree is the entry's own place: no page, no new Back step. */
  const settleTree = () => {
    appliedPage.current = undefined;
    nav?.replace({ screen: "wiki", page: undefined });
  };

  /**
   * OB-55 review: nothing may throw away typed text without being asked. Every pane-replacing
   * action goes through here, and a dirty draft stops at the inline Save/Discard/Keep editing
   * prompt instead.
   */
  const navigate = (nav: WikiNav) => {
    if (isDirty(pane)) {
      setPending(nav);
      return;
    }
    setPending(undefined);
    perform(nav);
  };

  /** True when the write was stored; false keeps the editor where it was. */
  const save = async (): Promise<boolean> => {
    if (pane.kind !== "edit") return false;
    const draft = pane.draft;
    const slug = draft.slug.trim() === "" ? slugOf(draft.title) : draft.slug;
    if (slug === "") {
      setMessage("Give the page a title with letters or numbers.");
      return false;
    }
    const folder = draft.folder.trim();
    const refused = folderError(folder);
    if (refused !== undefined) {
      setMessage(refused);
      return false;
    }
    const gen = ++generation.current;
    setBusy(true);
    setMessage(undefined);
    const includePinned =
      draft.pinned === true ||
      Boolean(draft.pinned) !== Boolean(pane.initial.pinned);
    try {
      const out = await client.request("wiki.write", {
        slug,
        title: draft.title,
        summary: draft.summary,
        body: draft.body,
        ...(draft.base === undefined ? {} : { base: draft.base }),
        folder,
        ...(includePinned ? { pinned: draft.pinned === true } : {}),
      });
      setMessage("Saved.");
      await load();
      reveal(folder);
      setSelectedFolder(folder);
      try {
        await readInto(out.slug, gen);
      } catch {
        // The write succeeded; only reading the fresh page failed. Keep the editor, with
        // the new revision, so a retry doesn't conflict with the save just made.
        setPane((current) =>
          current.kind === "edit" && current.draft.base === draft.base
            ? {
                ...current,
                draft: { ...current.draft, slug: out.slug, base: out.revision },
                initial: {
                  ...current.draft,
                  slug: out.slug,
                  base: out.revision,
                },
              }
            : current,
        );
      }
      return true;
    } catch (e) {
      if (codeOf(e) === ErrorCode.Conflict) {
        if (draft.base === undefined) {
          // No base: the Hub only writes a page that does not exist, so the name is taken.
          setMessage(
            "A page with this title already exists. Open it to change it instead.",
          );
          await load();
        } else {
          setMessage(
            "A bot changed this page since you opened it. Your save was not stored; this is the bot's version.",
          );
          try {
            await readInto(slug, gen);
          } catch {
            // The page went away too; the message is still the truth.
          }
        }
      } else {
        setMessage("The page couldn't be saved.");
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** Save from the prompt, then continue the navigation it interrupted. */
  const saveAndGo = async (nav: WikiNav) => {
    const saved = await save();
    setPending(undefined);
    if (saved) perform(nav);
  };

  const togglePin = async () => {
    if (pane.kind !== "view" || pane.page.platform) return;
    const { page, revision } = pane;
    const nextPinned = page.pinned !== true;
    const gen = ++generation.current;
    setBusy(true);
    setMessage(undefined);
    try {
      const out = await client.request("wiki.pin", {
        slug: page.slug,
        pinned: nextPinned,
        base: revision,
      });
      if (generation.current !== gen) return;
      const updatedPage: WikiPageView = out.pinned
        ? { ...page, pinned: true }
        : (() => {
            const { pinned: _pinned, ...rest } = page;
            return rest;
          })();
      setPane({ kind: "view", page: updatedPage, revision: out.revision });
      setMessage(
        out.pinned
          ? "Pinned. Bots auto-load this page into context."
          : "Unpinned.",
      );
      await load();
    } catch (e) {
      if (generation.current !== gen) return;
      if (codeOf(e) === ErrorCode.Conflict) {
        setMessage(
          "A bot changed this page since you opened it. Your change was not stored; this is the bot's version.",
        );
        try {
          await readInto(page.slug, gen);
        } catch {
          // The page went away too; the list refreshes below.
        }
        await load();
      } else {
        setMessage(
          nextPinned
            ? "The page couldn't be pinned."
            : "The page couldn't be unpinned.",
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (pane.kind !== "view" || pane.page.platform) return;
    const { page, revision } = pane;
    const gen = ++generation.current;
    setBusy(true);
    try {
      await client.request("wiki.delete", { slug: page.slug, base: revision });
      setMessage("Deleted.");
      setConfirmDelete(false);
      setSelectedFolder(folderOf(page));
      // OB-81: the page the entry names is gone, so the entry stops naming it (a refresh
      // must not reopen a deleted page).
      settleTree();
      setPane({ kind: "empty" });
      await load();
    } catch (e) {
      if (codeOf(e) === ErrorCode.Conflict) {
        setMessage(
          "A bot changed this page since you opened it, so it was not deleted. This is the bot's version.",
        );
        try {
          await readInto(page.slug, gen);
        } catch {
          // It may have been deleted by that bot; the list will catch up below.
          await load();
          settleTree();
          setPane({ kind: "empty" });
        }
      } else {
        setMessage("The page couldn't be deleted.");
      }
    } finally {
      setBusy(false);
    }
  };

  /** OB-64: ask the Hub for the whole text of one waiting change, once. */
  const readWaitingText = async (write: WikiPendingWrite) => {
    if (waitingTexts[write.id] !== undefined) return;
    try {
      const { text } = await client.request("wiki.pendingText", {
        id: write.id,
      });
      setWaitingTexts((current) => ({ ...current, [write.id]: text }));
    } catch {
      setWaitingTexts((current) => ({
        ...current,
        [write.id]: "The whole text couldn't be read.",
      }));
    }
  };

  /**
   * OB-64: apply or drop one waiting change. An approve after the page changed is a
   * Conflict: nothing was written, and the change stays so the user can discard it.
   */
  const decideWaiting = async (
    write: WikiPendingWrite,
    decision: "approve" | "discard",
  ) => {
    setWaitingBusy(write.id);
    setWaitingError(undefined);
    try {
      if (decision === "approve") {
        await client.request("wiki.approve", { id: write.id });
        setMessage(
          write.kind === "write" ? "Approved and saved." : "Approved and kept.",
        );
        await load();
        if (pane.kind === "view" && pane.page.slug === write.slug) {
          try {
            await readInto(pane.page.slug, ++generation.current);
          } catch {
            // The write succeeded; a failed reread only leaves the old view up.
          }
        }
      } else {
        const { discarded } = await client.request("wiki.discard", {
          id: write.id,
        });
        setMessage(
          discarded ? "Discarded." : "That change was already decided.",
        );
      }
      setWaiting((current) => current?.filter((p) => p.id !== write.id));
    } catch (e) {
      const code = codeOf(e);
      if (code === ErrorCode.Conflict) {
        setWaitingError({
          id: write.id,
          message:
            "This page changed since the bot saved the change, so nothing was applied. Read the page, then discard this if you still want it.",
        });
      } else if (code === ErrorCode.NotFound) {
        setWaiting((current) => current?.filter((p) => p.id !== write.id));
        setMessage("That change is no longer waiting.");
      } else {
        setWaitingError({
          id: write.id,
          message:
            decision === "approve"
              ? "This change couldn't be approved."
              : "This change couldn't be discarded.",
        });
      }
    } finally {
      setWaitingBusy(undefined);
    }
  };

  const remapPath = (path: string, from: string, to: string) =>
    path === from || path.startsWith(`${from}/`)
      ? `${to}${path.slice(from.length)}`
      : path;

  const submitFolder = async () => {
    if (folderForm === undefined) return;
    const name = folderName.trim();
    if (folderForm.kind === "new") {
      if (name === "") {
        setMessage("Give the folder a name.");
        return;
      }
      const path = selectedFolder === "" ? name : `${selectedFolder}/${name}`;
      const refused = folderError(path);
      if (refused !== undefined) {
        setMessage(refused);
        return;
      }
      setExtraFolders((current) =>
        current.includes(path) ? current : [...current, path],
      );
      reveal(path);
      setSelectedFolder(path);
      setFolderForm(undefined);
      setFolderName("");
      setMessage("Folder added. It exists here until you save a page in it.");
      return;
    }

    const from = folderForm.node.path;
    const parent = parentOf(from);
    const to = name === "" ? "" : parent === "" ? name : `${parent}/${name}`;
    const refused = to === "" ? "Give the folder a name." : folderError(to);
    if (refused !== undefined) {
      setMessage(refused);
      return;
    }
    if (to === from) {
      setFolderForm(undefined);
      setFolderName("");
      return;
    }
    setBusy(true);
    try {
      const { moved } = await client.request("wiki.folder.rename", {
        from,
        to,
      });
      setExtraFolders((current) =>
        current.map((path) => remapPath(path, from, to)),
      );
      setOpenFolders((current) => {
        const next = new Set<string>();
        for (const path of current) next.add(remapPath(path, from, to));
        return next;
      });
      setSelectedFolder((current) => remapPath(current, from, to));
      setPane((current) => {
        if (current.kind === "view") {
          return {
            ...current,
            page: {
              ...current.page,
              folder: remapPath(folderOf(current.page), from, to),
            },
          };
        }
        if (current.kind === "edit") {
          const folder = remapPath(current.draft.folder, from, to);
          return {
            ...current,
            draft: { ...current.draft, folder },
            // A rename the screen itself did is not an edit to warn about.
            initial: { ...current.initial, folder },
          };
        }
        return current;
      });
      setFolderForm(undefined);
      setFolderName("");
      setMessage(
        moved === 1
          ? "Folder renamed; 1 page moved."
          : `Folder renamed; ${moved} pages moved.`,
      );
      await load();
    } catch {
      setMessage("The folder couldn't be renamed.");
    } finally {
      setBusy(false);
    }
  };

  const tree = useMemo(
    () => buildTree(pages ?? [], extraFolders, query),
    [pages, extraFolders, query],
  );
  const pinnedPages = useMemo(
    () => pinnedPagesOf(pages ?? [], query),
    [pages, query],
  );
  const rows = treeRows(tree, openFolders, query);
  const folders = useMemo(
    () => allFolders(pages ?? [], extraFolders),
    [pages, extraFolders],
  );
  const knownSlugs = useMemo(() => {
    const slugs = new Set((pages ?? []).map((page) => page.slug));
    if (pane.kind === "view") slugs.add(pane.page.slug);
    if (pane.kind === "edit" && pane.draft.slug !== "")
      slugs.add(pane.draft.slug);
    return slugs;
  }, [pages, pane]);
  const searching = query.trim() !== "";
  const selectedSlug =
    pane.kind === "view"
      ? pane.page.slug
      : pane.kind === "edit"
        ? pane.draft.slug
        : undefined;

  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Wiki">
      <div
        className={`${pane.kind === "empty" ? "flex" : "hidden"} min-w-0 flex-wrap items-start justify-between gap-2 md:flex`}
      >
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">Wiki</h1>
          <p className="text-sm text-muted">
            Pages your bots keep about what they learn, filed in folders and
            linked with [[page names]]. The BokyBot folder ships with the app.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            className={primary}
            onClick={() => navigate({ kind: "new" })}
            disabled={busy}
          >
            New page
          </button>
          <button
            type="button"
            className={button}
            onClick={() => navigate({ kind: "new-folder" })}
            disabled={busy}
          >
            New folder
          </button>
        </div>
      </div>

      {waiting !== undefined && waiting.length > 0 ? (
        <WikiPendingList
          writes={waiting}
          busyId={waitingBusy}
          error={waitingError}
          texts={waitingTexts}
          onReadText={(write) => void readWaitingText(write)}
          onApprove={(write) => void decideWaiting(write, "approve")}
          onDiscard={(write) => void decideWaiting(write, "discard")}
        />
      ) : null}

      <div className="grid min-w-0 gap-3 md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <aside
          aria-label="Wiki folders"
          className={`${pane.kind === "empty" ? "flex" : "hidden"} min-w-0 flex-col gap-2 md:flex`}
        >
          <input
            className={input}
            type="search"
            placeholder="Search pages"
            aria-label="Search wiki pages"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />

          {folderForm !== undefined ? (
            <form
              className="flex flex-col gap-2 rounded-card border border-border bg-surface p-2"
              onSubmit={(event) => {
                event.preventDefault();
                void submitFolder();
              }}
            >
              <label className="flex flex-col gap-1 text-sm">
                {folderForm.kind === "new"
                  ? "New folder name"
                  : `New name for ${folderForm.node.path}`}
                <input
                  className={input}
                  aria-label={
                    folderForm.kind === "new"
                      ? "New folder name"
                      : `New name for ${folderForm.node.path}`
                  }
                  value={folderName}
                  maxLength={4 * 41}
                  disabled={busy}
                  onChange={(event) => setFolderName(event.target.value)}
                />
              </label>
              {folderForm.kind === "new" ? (
                <p className="text-xs text-muted">
                  A new folder exists only here until you save a page in it: a
                  folder is a page's label, not a directory.
                </p>
              ) : null}
              <div className="flex gap-2">
                <button type="submit" className={button} disabled={busy}>
                  {folderForm.kind === "new"
                    ? "Create folder"
                    : "Rename folder"}
                </button>
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={() => {
                    setFolderForm(undefined);
                    setFolderName("");
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : null}

          {pages !== undefined && pinnedPages.length > 0 ? (
            <section
              aria-label="Pinned pages"
              className="flex min-w-0 flex-col gap-1 rounded-card border border-border bg-surface p-2"
            >
              <div className="flex items-center justify-between px-1 text-xs font-medium text-muted">
                <span className="flex items-center gap-1">
                  <PinIcon filled />
                  Pinned
                </span>
                <span>{pinnedPages.length}/10</span>
              </div>
              {pinnedPages.length > 10 ? (
                <p className="px-1 text-xs text-muted">
                  Only the first 10 pinned pages auto-load into context.
                </p>
              ) : null}
              <ul className="flex min-w-0 flex-col gap-0.5">
                {pinnedPages.map((page) => (
                  <li key={`pinned:${page.slug}`}>
                    <button
                      type="button"
                      aria-label={`Pinned: ${page.title}`}
                      aria-current={
                        selectedSlug === page.slug ? "page" : undefined
                      }
                      onClick={() =>
                        navigate({ kind: "page", slug: page.slug })
                      }
                      className={`flex min-h-10 w-full min-w-0 flex-col items-start rounded-card px-2 py-1 text-left ${
                        selectedSlug === page.slug
                          ? "bg-surface-2 text-accent"
                          : "text-fg hover:bg-surface-2"
                      }`}
                    >
                      <span
                        className="w-full truncate text-sm font-medium"
                        dir="auto"
                      >
                        {page.title}
                      </span>
                      {page.folder ? (
                        <span
                          className="w-full truncate text-xs text-muted"
                          dir="auto"
                        >
                          {page.folder}
                        </span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {pages === undefined ? (
            <p className="text-sm text-muted">Reading the wiki…</p>
          ) : rows.length === 0 ? (
            <p className="text-sm text-muted">
              {searching
                ? "No pages match."
                : "No pages yet. Bots add them as they learn things worth keeping."}
            </p>
          ) : (
            <ul className="flex min-w-0 flex-col gap-0.5">
              {rows.map((row) =>
                row.kind === "folder" ? (
                  <li
                    key={`folder:${row.node.path}`}
                    className={`flex min-w-0 items-center gap-1 ${indent(row.depth)}`}
                  >
                    <button
                      type="button"
                      aria-expanded={
                        searching || openFolders.has(row.node.path)
                      }
                      aria-label={`${row.node.name} folder`}
                      onClick={() => toggleFolder(row.node.path)}
                      className={`flex min-h-11 min-w-0 flex-1 items-center gap-1 rounded-card px-1 text-left text-sm ${
                        selectedFolder === row.node.path
                          ? "bg-surface-2 text-accent"
                          : "text-fg hover:bg-surface-2"
                      }`}
                    >
                      <Chevron
                        open={searching || openFolders.has(row.node.path)}
                      />
                      <span className="min-w-0 truncate" dir="auto">
                        {row.node.name}
                      </span>
                      <span className="ml-auto shrink-0 text-xs text-muted">
                        {row.node.count}
                      </span>
                      {row.node.readOnly ? (
                        <span className="shrink-0 rounded-full border border-border px-1.5 text-[10px] text-muted">
                          read-only
                        </span>
                      ) : null}
                    </button>
                    {row.node.readOnly ? null : (
                      <button
                        type="button"
                        aria-label={`Rename ${row.node.path}`}
                        title={`Rename ${row.node.path}`}
                        className="min-h-11 shrink-0 rounded-card px-1 text-xs text-muted hover:bg-surface-2"
                        onClick={() => {
                          setMessage(undefined);
                          setFolderName(row.node.name);
                          setFolderForm({ kind: "rename", node: row.node });
                        }}
                      >
                        Rename
                      </button>
                    )}
                  </li>
                ) : (
                  <li key={`page:${row.page.slug}`}>
                    <button
                      type="button"
                      aria-label={row.page.title}
                      aria-current={
                        selectedSlug === row.page.slug ? "page" : undefined
                      }
                      onClick={() =>
                        navigate({ kind: "page", slug: row.page.slug })
                      }
                      className={`flex min-h-11 w-full min-w-0 flex-col items-start rounded-card pr-2 py-1 text-left ${
                        selectedSlug === row.page.slug
                          ? "bg-surface-2 text-accent"
                          : "text-fg hover:bg-surface-2"
                      } ${indent(row.depth + 1)}`}
                    >
                      <span
                        className="flex w-full min-w-0 items-center gap-1 font-medium"
                        dir="auto"
                      >
                        <span className="min-w-0 truncate">
                          {row.page.title}
                        </span>
                        {row.page.pinned ? (
                          <span
                            className="ml-auto shrink-0 text-accent"
                            title="Pinned — auto-loaded into bots' context"
                            aria-hidden="true"
                          >
                            <PinIcon filled />
                          </span>
                        ) : null}
                      </span>
                      {row.page.summary !== "" ? (
                        <span
                          className="w-full truncate text-xs text-muted"
                          dir="auto"
                        >
                          {row.page.summary}
                        </span>
                      ) : null}
                    </button>
                  </li>
                ),
              )}
            </ul>
          )}
        </aside>

        <div
          className={`${pane.kind === "empty" ? "hidden" : "flex"} min-w-0 flex-col gap-3 md:flex`}
        >
          {pane.kind !== "empty" ? (
            <button
              type="button"
              aria-label="Back"
              className="min-h-11 self-start rounded-card px-2 text-sm text-accent md:hidden"
              onClick={() => navigate({ kind: "empty" })}
            >
              ‹ Back
            </button>
          ) : null}

          {pane.kind === "empty" ? (
            <div className="flex min-h-32 items-center justify-center rounded-card border border-dashed border-border p-6 text-sm text-muted">
              Choose a page, or make one with New page.
            </div>
          ) : pane.kind === "view" ? (
            <article
              aria-label="Wiki page"
              className="flex min-w-0 flex-col gap-3"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <nav
                  aria-label="Folder path"
                  className="flex min-w-0 flex-wrap items-center gap-1 text-sm text-muted"
                >
                  <button
                    type="button"
                    className="rounded px-1 hover:text-accent"
                    onClick={() => navigate({ kind: "folder", folder: "" })}
                  >
                    Wiki
                  </button>
                  {ancestorsOf(folderOf(pane.page)).map((path) => (
                    <span
                      key={path}
                      className="flex min-w-0 items-center gap-1"
                    >
                      <span aria-hidden="true">/</span>
                      <button
                        type="button"
                        className="min-w-0 truncate rounded px-1 hover:text-accent"
                        dir="auto"
                        onClick={() =>
                          navigate({ kind: "folder", folder: path })
                        }
                      >
                        {segmentsOfPath(path).at(-1)}
                      </button>
                    </span>
                  ))}
                </nav>
                {pane.page.platform ? null : (
                  <div className="ml-auto flex gap-2">
                    <button
                      type="button"
                      className={pane.page.pinned ? primary : button}
                      aria-pressed={pane.page.pinned === true}
                      title="Pinned pages auto-load into your bots' context as a compact hot cache."
                      disabled={busy}
                      onClick={() => void togglePin()}
                    >
                      <span className="inline-flex items-center gap-1">
                        <PinIcon filled={pane.page.pinned === true} />
                        {pane.page.pinned ? "Unpin" : "Pin"}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={button}
                      disabled={busy}
                      onClick={() => startEdit(pane.page, pane.revision)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className={button}
                      disabled={busy}
                      onClick={() => setConfirmDelete(true)}
                    >
                      Delete
                    </button>
                  </div>
                )}
              </div>

              <header className="flex min-w-0 flex-col gap-1">
                <h2 className="min-w-0 text-xl font-semibold" dir="auto">
                  {pane.page.title}
                </h2>
                {pane.page.summary !== "" ? (
                  <p className="min-w-0 text-sm text-muted" dir="auto">
                    {pane.page.summary}
                  </p>
                ) : null}
                <p className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  <span>Updated {pane.page.updated}</span>
                  {pane.page.pinned ? (
                    <span className="rounded-full border border-accent/40 px-2 py-0.5 text-accent">
                      Pinned · auto-loaded
                    </span>
                  ) : null}
                  {pane.page.platform ? (
                    <span className="rounded-full border border-border px-2 py-0.5">
                      Ships with BokyBot · read-only
                    </span>
                  ) : null}
                </p>
                {pane.page.pinned && pane.page.body.length > 2_500 ? (
                  <p className="text-xs text-muted">
                    Over 2,500 chars ({pane.page.body.length.toLocaleString()}):
                    only the first 2,500 chars auto-load into context; bots can
                    still read the full page on demand.
                  </p>
                ) : null}
              </header>

              {confirmDelete ? (
                <fieldset
                  aria-label="Confirm delete"
                  className="flex flex-col gap-2 rounded-card border border-danger/40 bg-surface p-3"
                >
                  <legend className="px-1 text-sm">
                    Delete “{pane.page.title}” for good? This cannot be undone.
                  </legend>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className={danger}
                      disabled={busy}
                      onClick={() => void remove()}
                    >
                      Delete page
                    </button>
                    <button
                      type="button"
                      className={button}
                      disabled={busy}
                      onClick={() => setConfirmDelete(false)}
                    >
                      Cancel
                    </button>
                  </div>
                </fieldset>
              ) : null}

              <WikiMarkdown
                text={pane.page.body}
                knownSlugs={knownSlugs}
                onOpenPage={(slug) => navigate({ kind: "page", slug })}
                onCreatePage={(slug, title) =>
                  navigate({
                    kind: "new",
                    seed: { slug, title, folder: folderOf(pane.page) },
                  })
                }
              />

              <section
                aria-label="Linked from"
                className="flex min-w-0 flex-col gap-1 border-t border-border pt-3"
              >
                <h3 className="text-sm font-semibold">Linked from</h3>
                {backlinksOf(pages ?? [], pane.page.slug).length === 0 ? (
                  <p className="text-sm text-muted">No pages link here yet.</p>
                ) : (
                  <ul className="flex flex-col gap-1">
                    {backlinksOf(pages ?? [], pane.page.slug).map((page) => (
                      <li key={page.slug}>
                        <button
                          type="button"
                          className="min-h-11 md:min-h-9 w-full min-w-0 truncate rounded px-1 text-left text-sm text-accent hover:bg-surface-2"
                          dir="auto"
                          onClick={() =>
                            navigate({ kind: "page", slug: page.slug })
                          }
                        >
                          {page.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </article>
          ) : (
            <form
              className={card}
              aria-label={
                pane.draft.base === undefined ? "New page" : "Edit page"
              }
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <label className="flex flex-col gap-1 text-sm">
                Title
                <input
                  className={input}
                  aria-label="Title"
                  value={pane.draft.title}
                  maxLength={120}
                  disabled={busy}
                  onChange={(event) =>
                    updateDraft({ title: event.target.value })
                  }
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                Summary
                <input
                  className={input}
                  aria-label="Summary"
                  value={pane.draft.summary}
                  maxLength={200}
                  disabled={busy}
                  onChange={(event) =>
                    updateDraft({ summary: event.target.value })
                  }
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                Folder
                <input
                  className={input}
                  aria-label="Folder"
                  list={foldersId}
                  value={pane.draft.folder}
                  maxLength={4 * 41}
                  placeholder="e.g. Projects/Home server"
                  disabled={busy}
                  onChange={(event) =>
                    updateDraft({ folder: event.target.value })
                  }
                />
              </label>
              <datalist id={foldersId}>
                {folders.map((folder) => (
                  <option key={folder} value={folder} />
                ))}
              </datalist>
              <p className="text-xs text-muted">
                Empty is the top level. Pick an existing folder or type a new
                one; folders are labels, so a page can move without breaking its
                links.
              </p>
              <label className="flex items-start gap-2 rounded-card border border-border bg-bg px-3 py-2 text-sm">
                <input
                  type="checkbox"
                  aria-label="Pin page"
                  className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                  checked={pane.draft.pinned === true}
                  disabled={busy}
                  onChange={(event) =>
                    updateDraft({ pinned: event.target.checked })
                  }
                />
                <span className="flex flex-col">
                  <span className="font-medium">Pin page</span>
                  <span className="text-xs text-muted">
                    Auto-load this page into your bots' compact hot cache on
                    every turn. Pin sparingly for short, high-signal evergreen
                    pages.
                  </span>
                  {pane.draft.pinned && pane.draft.body.length > 2_500 ? (
                    <span className="mt-1 text-xs text-muted">
                      Over 2,500 chars (
                      {pane.draft.body.length.toLocaleString()}
                      ): only the first 2,500 chars auto-load into context.
                    </span>
                  ) : null}
                </span>
              </label>
              <WikiBodyEditor
                label="Page"
                value={pane.draft.body}
                onChange={(body) => updateDraft({ body })}
                disabled={busy}
                knownSlugs={knownSlugs}
              />
              {pending !== undefined ? (
                <fieldset
                  aria-label="Unsaved changes"
                  className="flex flex-col gap-2 rounded-card border border-border bg-surface-2 p-3"
                >
                  <legend className="px-1 text-sm">
                    Save your changes to “
                    {pane.draft.title.trim() === ""
                      ? "this page"
                      : pane.draft.title}
                    ” before leaving?
                  </legend>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className={primary}
                      disabled={busy}
                      onClick={() => void saveAndGo(pending)}
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      className={button}
                      disabled={busy}
                      onClick={() => {
                        const nav = pending;
                        setPending(undefined);
                        perform(nav);
                      }}
                    >
                      Discard
                    </button>
                    <button
                      type="button"
                      className={button}
                      disabled={busy}
                      onClick={() => setPending(undefined)}
                    >
                      Keep editing
                    </button>
                  </div>
                </fieldset>
              ) : (
                <div className="sticky bottom-0 z-10 flex gap-2 bg-surface py-2 md:static md:py-0">
                  <button type="submit" className={primary} disabled={busy}>
                    {busy ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    className={button}
                    disabled={busy}
                    onClick={cancelEdit}
                  >
                    Cancel
                  </button>
                </div>
              )}
            </form>
          )}
        </div>
      </div>

      <p role="status" className="min-h-5 text-sm">
        {message}
      </p>
    </section>
  );
}

/** The `A/B` path's segment list, for a breadcrumb's visible name. */
function segmentsOfPath(path: string): string[] {
  return path.split("/").filter((name) => name !== "");
}

function PinIcon({ filled }: { filled: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0"
    >
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </svg>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
    >
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}
