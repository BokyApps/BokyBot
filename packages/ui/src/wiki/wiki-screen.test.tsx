/**
 * OB-55: the wiki screen, through the real component and a stub Hub (the pattern
 * `knowledge-panel.test.tsx` uses): the tree from folders, search, opening a page, wikilinks,
 * backlinks, editing, moving, renaming, deleting and the phone layout.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { WikiPageMetaView } from "@bokybot/protocol";
import { WIKI_OPEN_KEY, WikiScreen } from "./WikiScreen.tsx";

withDom();
// These tests drive the screen through the page's text box; the visual editor has its own
// tests (OB-56), so the editor starts in Markdown here.
beforeEach(() => {
  window.localStorage.setItem("boky.wiki.editorMode", "markdown");
});
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  window.localStorage.clear();
});

const REV = `sha256:${"a".repeat(64)}`;
const REV2 = `sha256:${"b".repeat(64)}`;

const meta = (
  slug: string,
  title: string,
  folder?: string,
  over: Partial<WikiPageMetaView> = {},
): WikiPageMetaView => ({
  slug,
  title,
  summary: "",
  updated: "2026-11-10",
  ...(folder === undefined ? {} : { folder }),
  ...over,
});

const PAGES: WikiPageMetaView[] = [
  meta("car", "Car", undefined, { summary: "The blue wagon" }),
  meta("solar", "Solar", undefined, {
    summary: "The panels",
    links: ["router"],
  }),
  meta("homelab", "Homelab", "Projects/Home server", { summary: "The server" }),
  meta("router", "Router", "Projects/Home server", {
    summary: "Wi-Fi",
    links: ["homelab", "garage"],
  }),
  meta("budget", "Budget", "Money"),
  meta("bokybot-overview", "BokyBot overview", "BokyBot", {
    summary: "What BokyBot is",
    platform: true,
  }),
];

const pageOf = (p: WikiPageMetaView, body = "Body.") => ({
  page: { ...p, body, sources: [] },
  revision: REV,
});

function hub(
  answers: Record<string, (params: unknown) => unknown>,
  options: { fail?: Record<string, unknown> } = {},
) {
  const calls: [string, unknown][] = [];
  const client = {
    request: async (method: string, params: unknown) => {
      calls.push([method, params]);
      const failure = options.fail?.[method];
      if (failure !== undefined) throw failure;
      const answer =
        answers[method] ??
        // OB-64: every wiki screen asks for its waiting changes on open; a test that
        // doesn't care gets an empty list rather than an unexpected-method failure.
        (method === "wiki.pending" ? () => ({ writes: [] }) : undefined);
      if (!answer) throw new Error(`unexpected ${method}`);
      return answer(params);
    },
  } as never;
  return { client, calls };
}

const slugParam = (params: unknown) => (params as { slug: string }).slug;

/** A promise this test resolves by hand, to make a Hub answer arrive late on purpose. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

const pageView = (slug: string, body = "Body.") =>
  pageOf(PAGES.find((p) => p.slug === slug) as WikiPageMetaView, body);

/** The rows in the folder tree, in screen order, as text (folders by name, pages by title). */
function tree(view: ReturnType<typeof rtl.render>): string[] {
  const aside = view.getByRole("complementary", { name: "Wiki folders" });
  return rtl
    .within(aside)
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? "")
    .filter((label) => label !== "" && !label.startsWith("Rename "))
    .map((label) => label.replace(/ folder$/, ""));
}

describe("OB-55 the wiki tree", () => {
  test("folders come from page labels, nested and collapsible, with top-level pages after them", async () => {
    const { client } = hub({ "wiki.list": () => ({ pages: PAGES }) });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(
        view.getByRole("button", { name: "Projects folder" }),
      ).toBeTruthy(),
    );

    // Collapsed to start: the folders, then the top-level pages. A nested folder is not yet.
    expect(tree(view)).toEqual([
      "Money",
      "Projects",
      "BokyBot",
      "Car",
      "Solar",
    ]);
    expect(
      view.queryByRole("button", { name: "Home server folder" }),
    ).toBeNull();

    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Projects folder" }),
      );
    });
    expect(tree(view)).toEqual([
      "Money",
      "Projects",
      "Home server",
      "BokyBot",
      "Car",
      "Solar",
    ]);
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Home server folder" }),
      );
    });
    expect(tree(view)).toEqual([
      "Money",
      "Projects",
      "Home server",
      "Homelab",
      "Router",
      "BokyBot",
      "Car",
      "Solar",
    ]);
    expect(view.getByRole("button", { name: "Homelab" })).toBeTruthy();
    expect(view.getByRole("button", { name: /^Router/ })).toBeTruthy();
  });

  test("BokyBot is last, says read-only, and offers no Rename", async () => {
    const { client } = hub({ "wiki.list": () => ({ pages: PAGES }) });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "BokyBot folder" })).toBeTruthy(),
    );
    expect(tree(view).at(2)).toBe("BokyBot");
    expect(view.getByText("read-only")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Rename BokyBot" })).toBeNull();
    expect(view.getByRole("button", { name: "Rename Projects" })).toBeTruthy();
  });

  test("search filters title, name and summary, and opens the folders above a match", async () => {
    const { client } = hub({ "wiki.list": () => ({ pages: PAGES }) });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(
        view.getByRole("button", { name: "Projects folder" }),
      ).toBeTruthy(),
    );
    const search = view.getByLabelText("Search wiki pages");

    rtl.fireEvent.change(search, { target: { value: "server" } });
    // Homelab's summary matches, so the folders above it open by themselves.
    expect(view.getByRole("button", { name: /^Homelab/ })).toBeTruthy();
    expect(view.queryByRole("button", { name: /^Car/ })).toBeNull();

    rtl.fireEvent.change(search, { target: { value: "budget" } });
    expect(view.getByRole("button", { name: /^Budget/ })).toBeTruthy();
    expect(view.queryByRole("button", { name: /^Homelab/ })).toBeNull();

    rtl.fireEvent.change(search, { target: { value: "solar" } });
    expect(view.getByRole("button", { name: /^Solar/ })).toBeTruthy();

    rtl.fireEvent.change(search, { target: { value: "no such page" } });
    expect(view.getByText("No pages match.")).toBeTruthy();
  });

  test("expansion is remembered on the device under boky.wiki.open", async () => {
    window.localStorage.setItem(WIKI_OPEN_KEY, JSON.stringify(["Projects"]));
    const { client } = hub({ "wiki.list": () => ({ pages: PAGES }) });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(
        view.getByRole("button", { name: "Projects folder" }),
      ).toBeTruthy(),
    );
    // Stored open, so its child folder is visible without a click.
    expect(
      view.getByRole("button", { name: "Home server folder" }),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Projects folder" }),
      );
    });
    expect(
      JSON.parse(window.localStorage.getItem(WIKI_OPEN_KEY) ?? "[]"),
    ).not.toContain("Projects");
  });
});

describe("OB-55 a wiki page", () => {
  test("opening a page shows its breadcrumb, title, summary, date, markdown and backlinks", async () => {
    const { client, calls } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.read": (params) => {
        const slug = slugParam(params);
        const page = PAGES.find((p) => p.slug === slug) as WikiPageMetaView;
        return pageOf(
          page,
          `# ${page.title}\n\nA sentence with [[homelab|Homelab]] and a table.\n\n| Part | State |\n| --- | --- |\n| Disk | **ok** |`,
        );
      },
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(
        view.getByRole("button", { name: "Projects folder" }),
      ).toBeTruthy(),
    );
    // Router lives in a collapsed folder: open the folder first, then the page.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Projects folder" }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Home server folder" }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Router/ }));
    });
    await rtl.waitFor(() =>
      expect(
        view.getByRole("heading", { name: "Router", level: 2 }),
      ).toBeTruthy(),
    );
    expect(calls.filter(([m]) => m === "wiki.read")).toEqual([
      ["wiki.read", { slug: "router" }],
    ]);
    const article = view.getByRole("article", { name: "Wiki page" });
    expect(rtl.within(article).getByText("Wi-Fi")).toBeTruthy();
    expect(view.getByText("Updated 2026-11-10")).toBeTruthy();
    expect(
      view.getByRole("heading", { name: "Router", level: 1 }),
    ).toBeTruthy();
    expect(view.getByRole("table")).toBeTruthy();
    expect(view.getByRole("heading", { name: "Linked from" })).toBeTruthy();
  });

  test("a wikilink opens its page, and a missing one offers to create it", async () => {
    const { client, calls } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.read": (params) => {
        const slug = slugParam(params);
        const page = PAGES.find((p) => p.slug === slug) as WikiPageMetaView;
        return pageOf(page, "See [[homelab|the server]] and [[garage]].");
      },
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: /^Car/ })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Car/ }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "the server" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "the server" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("heading", { name: "Homelab" })).toBeTruthy(),
    );
    expect(calls.filter(([m]) => m === "wiki.read").at(-1)).toEqual([
      "wiki.read",
      { slug: "homelab" },
    ]);

    // A link to a page that does not exist asks the screen to make it, in this page's folder.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "garage (create page)" }),
      );
    });
    expect(view.getByRole("form", { name: "New page" })).toBeTruthy();
    expect((view.getByLabelText("Title") as HTMLInputElement).value).toBe(
      "garage",
    );
    expect((view.getByLabelText("Folder") as HTMLInputElement).value).toBe(
      "Projects/Home server",
    );
  });

  test("a platform page is badged read-only and has no Edit or Delete", async () => {
    const { client, calls } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.read": () =>
        pageOf(
          PAGES.find((p) => p.slug === "bokybot-overview") as WikiPageMetaView,
        ),
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "BokyBot folder" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "BokyBot folder" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: /^BokyBot overview/ }),
      );
    });
    await rtl.waitFor(() =>
      expect(view.getByText("Ships with BokyBot · read-only")).toBeTruthy(),
    );
    expect(view.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(view.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(
      calls
        .filter(([m]) => m === "wiki.list" || m === "wiki.read")
        .map(([m]) => m),
    ).toEqual(["wiki.list", "wiki.read"]);
  });

  test("backlinks list the pages that link here, and each opens the page", async () => {
    const { client } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.read": (params) => {
        const slug = slugParam(params);
        const page = PAGES.find((p) => p.slug === slug) as WikiPageMetaView;
        return pageOf(page, `Body of ${page.title}.`);
      },
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(
        view.getByRole("button", { name: "Projects folder" }),
      ).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Projects folder" }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Home server folder" }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Router" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("region", { name: "Linked from" })).toBeTruthy(),
    );
    // Solar's body links to router, so it is the backlink; the section opens it.
    const section = view.getByRole("region", { name: "Linked from" });
    expect(
      rtl.within(section).getByRole("button", { name: "Solar" }),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(section).getByRole("button", { name: "Solar" }),
      );
    });
    await rtl.waitFor(() =>
      expect(
        view.getByRole("heading", { name: "Solar", level: 2 }),
      ).toBeTruthy(),
    );
  });
});

describe("OB-55 editing", () => {
  const editPage = () => {
    const read = (params: unknown) => {
      const slug = slugParam(params);
      if (slug === "car") {
        return {
          page: {
            slug: "car",
            title: "Car",
            summary: "The blue wagon",
            updated: "2026-11-10",
            body: "Blue.",
            sources: [],
            folder: "Cars",
          },
          revision: REV,
        };
      }
      const page = PAGES.find((p) => p.slug === slug) as WikiPageMetaView;
      return pageOf(page);
    };
    const listed = () => ({ pages: PAGES });
    return { read, listed };
  };

  test("a save sends the base it read and the folder the picker chose", async () => {
    const { read, listed } = editPage();
    const { client, calls } = hub({
      "wiki.list": listed,
      "wiki.read": read,
      "wiki.write": () => ({ slug: "car", revision: REV2, created: false }),
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: /^Car/ })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Car/ }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Edit" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Edit" }));
    });
    rtl.fireEvent.change(view.getByLabelText("Page"), {
      target: { value: "A red car." },
    });
    rtl.fireEvent.change(view.getByLabelText("Folder"), {
      target: { value: "Vehicles/Blue" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByText("Save"));
    });
    await rtl.waitFor(() => expect(view.getByText("Saved.")).toBeTruthy());
    expect(calls.find(([m]) => m === "wiki.write")?.[1]).toEqual({
      slug: "car",
      title: "Car",
      summary: "The blue wagon",
      body: "A red car.",
      base: REV,
      folder: "Vehicles/Blue",
    });
    // The list is reloaded for the folder counts, and the page re-read for its new revision.
    expect(calls.filter(([m]) => m === "wiki.list")).toHaveLength(2);
    expect(calls.filter(([m]) => m === "wiki.read")).toHaveLength(2);
  });

  test("a stale save is not stored: the bot's version is shown and the base refreshed", async () => {
    const { read, listed } = editPage();
    const { client } = hub(
      {
        "wiki.list": listed,
        "wiki.read": read,
      },
      {
        fail: {
          "wiki.write": Object.assign(new Error("conflict"), { code: -32006 }),
        },
      },
    );
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: /^Car/ })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Car/ }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Edit" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByText("Save"));
    });
    await rtl.waitFor(() =>
      expect(view.getByText(/A bot changed this page/)).toBeTruthy(),
    );
    // The editor closed on the bot's version, so a retry can't conflict forever.
    expect(view.queryByLabelText("Page")).toBeNull();
    expect(view.getByRole("heading", { name: "Car" })).toBeTruthy();
  });

  test("a new page is named from its title, sends the folder, and has no base", async () => {
    const { client, calls } = hub({
      "wiki.list": () => ({ pages: [] }),
      "wiki.write": () => ({
        slug: "home-network",
        revision: REV,
        created: true,
      }),
      "wiki.read": () => ({
        page: {
          slug: "home-network",
          title: "Home network!",
          summary: "",
          updated: "2026-11-10",
          body: "",
          sources: [],
          folder: "House",
        },
        revision: REV,
      }),
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByText(/No pages yet/)).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New folder" }));
    });
    rtl.fireEvent.change(view.getByLabelText("New folder name"), {
      target: { value: "House" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Create folder" }));
    });
    expect(
      view.getByText(/exists here until you save a page in it/),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New page" }));
    });
    // The UI-only folder is the selected one, so the form starts in it.
    expect((view.getByLabelText("Folder") as HTMLInputElement).value).toBe(
      "House",
    );
    rtl.fireEvent.change(view.getByLabelText("Title"), {
      target: { value: "Home network!" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByText("Save"));
    });
    await rtl.waitFor(() => expect(view.getByText("Saved.")).toBeTruthy());
    expect(calls.find(([m]) => m === "wiki.write")?.[1]).toEqual({
      slug: "home-network",
      title: "Home network!",
      summary: "",
      body: "",
      folder: "House",
    });
  });

  test("a new folder is checked with the protocol's own rule before anything is made", async () => {
    const { client } = hub({ "wiki.list": () => ({ pages: [] }) });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByText(/No pages yet/)).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New folder" }));
    });
    rtl.fireEvent.change(view.getByLabelText("New folder name"), {
      target: { value: "A/B/C/D/E" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Create folder" }));
    });
    expect(view.getByRole("status").textContent).toContain(
      "up to 4 folder levels",
    );
    // The form stays open, and the too-deep folder is not in the tree or the picker.
    expect(view.getByLabelText("New folder name")).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New page" }));
    });
    expect((view.getByLabelText("Folder") as HTMLInputElement).value).toBe("");
  });

  test("the BokyBot folder is refused with a message and nothing is sent", async () => {
    const { client, calls } = hub({
      "wiki.list": () => ({ pages: [] }),
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByText(/No pages yet/)).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New page" }));
    });
    rtl.fireEvent.change(view.getByLabelText("Title"), {
      target: { value: "Sneaky" },
    });
    rtl.fireEvent.change(view.getByLabelText("Folder"), {
      target: { value: "BokyBot" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByText("Save"));
    });
    expect(view.getByRole("status").textContent).toContain(
      "ships with the app",
    );
    expect(calls.filter(([m]) => m !== "wiki.pending").map(([m]) => m)).toEqual(
      ["wiki.list"],
    );
  });

  test("renaming a folder calls wiki.folder.rename and refreshes the pages", async () => {
    let folder = "Projects";
    const { client, calls } = hub({
      "wiki.list": () => ({
        pages: [meta("homelab", "Homelab", `${folder}/Home server`)],
      }),
      "wiki.folder.rename": (params) => {
        folder = (params as { to: string }).to;
        return { moved: 1 };
      },
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(
        view.getByRole("button", { name: "Rename Projects" }),
      ).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Rename Projects" }),
      );
    });
    rtl.fireEvent.change(view.getByLabelText("New name for Projects"), {
      target: { value: "Work" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Rename folder" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByText(/1 page moved/)).toBeTruthy(),
    );
    expect(calls.find(([m]) => m === "wiki.folder.rename")?.[1]).toEqual({
      from: "Projects",
      to: "Work",
    });
    expect(calls.filter(([m]) => m === "wiki.list")).toHaveLength(2);
    expect(view.getByRole("button", { name: "Work folder" })).toBeTruthy();
  });

  test("deleting asks first, then sends the revision it read", async () => {
    const { client, calls } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.read": () =>
        pageOf(PAGES.find((p) => p.slug === "car") as WikiPageMetaView),
      "wiki.delete": () => ({ ok: true }),
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: /^Car/ })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Car/ }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Delete" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Delete" }));
    });
    // Nothing is gone until the confirmation says so.
    expect(calls.some(([m]) => m === "wiki.delete")).toBe(false);
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Delete page" }));
    });
    await rtl.waitFor(() => expect(view.getByText("Deleted.")).toBeTruthy());
    expect(calls.find(([m]) => m === "wiki.delete")?.[1]).toEqual({
      slug: "car",
      base: REV,
    });
    expect(view.queryByRole("heading", { name: "Car" })).toBeNull();
    expect(view.getByRole("button", { name: /^Car/ })).toBeTruthy();
  });

  test("a delete conflict keeps the page and shows the bot's version", async () => {
    const { client, calls } = hub(
      {
        "wiki.list": () => ({ pages: PAGES }),
        "wiki.read": () => ({
          page: {
            slug: "car",
            title: "Car",
            summary: "The blue wagon",
            updated: "2026-11-10",
            body: "The bot changed it.",
            sources: [],
          },
          revision: REV,
        }),
      },
      {
        fail: {
          "wiki.delete": Object.assign(new Error("conflict"), { code: -32006 }),
        },
      },
    );
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: /^Car/ })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Car/ }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Delete" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Delete page" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByText(/it was not deleted/)).toBeTruthy(),
    );
    expect(view.getByRole("heading", { name: "Car" })).toBeTruthy();
    expect(calls.filter(([m]) => m === "wiki.read")).toHaveLength(2);
  });

  test("a new page whose name is taken says so instead of overwriting", async () => {
    const { client } = hub(
      { "wiki.list": () => ({ pages: PAGES }) },
      {
        fail: {
          "wiki.write": Object.assign(new Error("conflict"), { code: -32006 }),
        },
      },
    );
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "New page" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New page" }));
    });
    rtl.fireEvent.change(view.getByLabelText("Title"), {
      target: { value: "Car" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByText("Save"));
    });
    await rtl.waitFor(() =>
      expect(view.getByText(/already exists/)).toBeTruthy(),
    );
    // The editor stays, so the person can pick another title.
    expect(view.getByLabelText("Title")).toBeTruthy();
  });
});

describe("OB-55 the phone layout", () => {
  test("the tree is the first view; a page opens over it and Back returns to the tree", async () => {
    const { client } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.read": () =>
        pageOf(PAGES.find((p) => p.slug === "car") as WikiPageMetaView),
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: /^Car/ })).toBeTruthy(),
    );
    const folders = view.getByRole("complementary", { name: "Wiki folders" });
    expect(folders.className).toContain("flex");
    expect(folders.className).not.toContain("hidden");

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Car/ }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("heading", { name: "Car" })).toBeTruthy(),
    );
    // The same aside is hidden on a phone while the page shows (md+ keeps both).
    expect(
      view.getByRole("complementary", { name: "Wiki folders" }).className,
    ).toContain("hidden");
    const back = view.getByRole("button", { name: "Back" });
    expect(back.className).toContain("md:hidden");
    await rtl.act(async () => {
      rtl.fireEvent.click(back);
    });
    expect(view.queryByRole("heading", { name: "Car" })).toBeNull();
    expect(
      view.getByRole("complementary", { name: "Wiki folders" }).className,
    ).not.toContain("hidden");
  });

  test("a breadcrumb selects that folder in the tree and returns to it", async () => {
    const { client } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.read": () =>
        pageOf(PAGES.find((p) => p.slug === "homelab") as WikiPageMetaView),
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(
        view.getByRole("button", { name: "Projects folder" }),
      ).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Projects folder" }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Home server folder" }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: /^Homelab/ }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("heading", { name: "Homelab" })).toBeTruthy(),
    );
    const crumbs = view.getByRole("navigation", { name: "Folder path" });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(crumbs).getByRole("button", { name: "Projects" }),
      );
    });
    // The page closes and Projects is the selected folder for New page.
    expect(view.queryByRole("heading", { name: "Homelab" })).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New page" }));
    });
    expect((view.getByLabelText("Folder") as HTMLInputElement).value).toBe(
      "Projects",
    );
  });
});

describe("OB-55 unsaved drafts", () => {
  /** Open Car, click Edit and type into its body: a draft that differs from what was read. */
  async function dirtyCar(view: ReturnType<typeof rtl.render>) {
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Car" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Car" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Edit" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Edit" }));
    });
    rtl.fireEvent.change(view.getByLabelText("Page"), {
      target: { value: "A red car." },
    });
  }

  const carHub = () => {
    const written: unknown[] = [];
    const { client, calls } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.read": (params) => pageView(slugParam(params)),
      "wiki.write": (params) => {
        written.push(params);
        return { slug: "car", revision: REV2, created: false };
      },
    });
    return { client, calls, written };
  };

  test("clicking another page asks, and Keep editing leaves the draft alone", async () => {
    const { client, calls } = carHub();
    const view = rtl.render(<WikiScreen client={client} />);
    await dirtyCar(view);

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Solar" }));
    });
    // Nothing was read for Solar while the question waits, and the editor is still there.
    expect(calls.filter(([m]) => m === "wiki.read")).toHaveLength(1);
    expect(view.getByRole("group", { name: "Unsaved changes" })).toBeTruthy();
    expect((view.getByLabelText("Page") as HTMLTextAreaElement).value).toBe(
      "A red car.",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Keep editing" }));
    });
    expect(view.queryByRole("group", { name: "Unsaved changes" })).toBeNull();
    expect(view.queryByRole("heading", { name: "Solar" })).toBeNull();
    expect((view.getByLabelText("Page") as HTMLTextAreaElement).value).toBe(
      "A red car.",
    );
  });

  test("Discard throws the draft away and opens the page that was picked", async () => {
    const { client } = carHub();
    const view = rtl.render(<WikiScreen client={client} />);
    await dirtyCar(view);

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Solar" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Discard" }));
    });
    await rtl.waitFor(() =>
      expect(
        view.getByRole("heading", { name: "Solar", level: 2 }),
      ).toBeTruthy(),
    );
    expect(view.queryByLabelText("Page")).toBeNull();
  });

  test("Save stores the draft first, then opens the page that was picked", async () => {
    const { client, calls, written } = carHub();
    const view = rtl.render(<WikiScreen client={client} />);
    await dirtyCar(view);

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Solar" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));
    });
    await rtl.waitFor(() =>
      expect(
        view.getByRole("heading", { name: "Solar", level: 2 }),
      ).toBeTruthy(),
    );
    // The writer ran for Car before Solar was read, and carried the typed body.
    expect(written).toEqual([
      {
        slug: "car",
        title: "Car",
        summary: "The blue wagon",
        body: "A red car.",
        base: REV,
        folder: "",
      },
    ]);
    expect(
      calls
        .filter(([m]) => m === "wiki.read")
        .map(([, params]) => slugParam(params)),
    ).toEqual(["car", "car", "solar"]);
  });

  test("a save that conflicts does not navigate, and shows the bot's version", async () => {
    const { client, calls } = hub(
      {
        "wiki.list": () => ({ pages: PAGES }),
        "wiki.read": (params) => pageView(slugParam(params)),
      },
      {
        fail: {
          "wiki.write": Object.assign(new Error("conflict"), { code: -32006 }),
        },
      },
    );
    const view = rtl.render(<WikiScreen client={client} />);
    await dirtyCar(view);

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Solar" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByText(/A bot changed this page/)).toBeTruthy(),
    );
    // The bot's version is shown instead (the old conflict behaviour), not Solar.
    expect(view.getByRole("heading", { name: "Car", level: 2 })).toBeTruthy();
    expect(view.queryByLabelText("Page")).toBeNull();
    expect(view.queryByRole("heading", { name: "Solar" })).toBeNull();
    expect(
      calls.filter(([m]) => m === "wiki.read").map(([, p]) => slugParam(p)),
    ).toEqual(["car", "car"]);
  });

  test("a save error keeps the draft on screen and does not navigate", async () => {
    const { client } = hub(
      {
        "wiki.list": () => ({ pages: PAGES }),
        "wiki.read": (params) => pageView(slugParam(params)),
      },
      { fail: { "wiki.write": new Error("boom") } },
    );
    const view = rtl.render(<WikiScreen client={client} />);
    await dirtyCar(view);

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Solar" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByText("The page couldn't be saved.")).toBeTruthy(),
    );
    // Still editing Car, with the typed text intact, and no prompt left over.
    expect((view.getByLabelText("Page") as HTMLTextAreaElement).value).toBe(
      "A red car.",
    );
    expect(view.queryByRole("group", { name: "Unsaved changes" })).toBeNull();
    expect(view.queryByRole("heading", { name: "Solar" })).toBeNull();
  });

  test("an edit with no changes leaves without asking", async () => {
    const { client } = carHub();
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Car" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Car" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Edit" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Edit" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Solar" }));
    });
    await rtl.waitFor(() =>
      expect(
        view.getByRole("heading", { name: "Solar", level: 2 }),
      ).toBeTruthy(),
    );
    expect(view.queryByRole("group", { name: "Unsaved changes" })).toBeNull();
  });

  test("phone Back on a dirty draft asks before hiding the editor", async () => {
    const { client } = carHub();
    const view = rtl.render(<WikiScreen client={client} />);
    await dirtyCar(view);

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Back" }));
    });
    expect(view.getByRole("group", { name: "Unsaved changes" })).toBeTruthy();
    expect(view.getByLabelText("Page")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Discard" }));
    });
    expect(view.queryByLabelText("Page")).toBeNull();
    expect(
      view.getByRole("complementary", { name: "Wiki folders" }).className,
    ).not.toContain("hidden");
  });

  test("New page and New folder use the same guard as a page click", async () => {
    const { client } = carHub();
    const view = rtl.render(<WikiScreen client={client} />);
    await dirtyCar(view);

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New page" }));
    });
    expect(view.getByRole("group", { name: "Unsaved changes" })).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Discard" }));
    });
    expect(view.getByRole("form", { name: "New page" })).toBeTruthy();

    rtl.fireEvent.change(view.getByLabelText("Title"), {
      target: { value: "A second draft" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New folder" }));
    });
    expect(view.getByRole("group", { name: "Unsaved changes" })).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Discard" }));
    });
    expect(view.getByLabelText("New folder name")).toBeTruthy();
  });
});

describe("OB-55 late reads", () => {
  test("responses that arrive out of order leave the newest page on screen", async () => {
    const car = deferred<ReturnType<typeof pageView>>();
    const solar = deferred<ReturnType<typeof pageView>>();
    const { client } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.read": (params) =>
        slugParam(params) === "car" ? car.promise : solar.promise,
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Car" })).toBeTruthy(),
    );
    // Pick Car, then Solar before either answer exists.
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Car" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Solar" }));
    });

    // Solar (the newer pick) arrives first...
    await rtl.act(async () => {
      solar.resolve(pageView("solar"));
    });
    await rtl.waitFor(() =>
      expect(
        view.getByRole("heading", { name: "Solar", level: 2 }),
      ).toBeTruthy(),
    );
    // ...then Car's older answer arrives and must not take the screen back.
    await rtl.act(async () => {
      car.resolve(pageView("car"));
    });
    expect(view.getByRole("heading", { name: "Solar", level: 2 })).toBeTruthy();
    expect(view.queryByRole("heading", { name: "Car", level: 2 })).toBeNull();
  });

  test("a read still in flight cannot replace a new draft started after it", async () => {
    const car = deferred<ReturnType<typeof pageView>>();
    const { client } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.read": () => car.promise,
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Car" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Car" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New page" }));
    });
    await rtl.act(async () => {
      car.resolve(pageView("car"));
    });
    // The old answer is dropped: the blank draft is still the screen.
    expect(view.getByRole("form", { name: "New page" })).toBeTruthy();
    expect(view.queryByRole("heading", { name: "Car", level: 2 })).toBeNull();
    expect((view.getByLabelText("Title") as HTMLInputElement).value).toBe("");
  });
});

describe("Pinned wiki pages UI", () => {
  test("shows a Pinned section at the top of the sidebar when pinned pages exist, filtered by search, and hides it when none are pinned", async () => {
    const withPinned: WikiPageMetaView[] = [
      meta("car", "Car", undefined, {
        summary: "The blue wagon",
        pinned: true,
      }),
      meta("solar", "Solar", "Energy", { summary: "The panels", pinned: true }),
      meta("budget", "Budget", "Money"),
      meta("bokybot-overview", "BokyBot overview", "BokyBot", {
        platform: true,
      }),
    ];
    const { client } = hub({
      "wiki.list": () => ({ pages: withPinned }),
      "wiki.read": (params) => {
        const found = withPinned.find((p) => p.slug === slugParam(params));
        return pageOf(found as WikiPageMetaView);
      },
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("region", { name: "Pinned pages" })).toBeTruthy(),
    );
    const pinnedSection = view.getByRole("region", { name: "Pinned pages" });
    expect(rtl.within(pinnedSection).getByText("2/10")).toBeTruthy();
    expect(
      rtl.within(pinnedSection).getByRole("button", { name: "Pinned: Car" }),
    ).toBeTruthy();
    expect(
      rtl.within(pinnedSection).getByRole("button", { name: "Pinned: Solar" }),
    ).toBeTruthy();

    // Filtering narrows the Pinned section too.
    rtl.fireEvent.change(view.getByLabelText("Search wiki pages"), {
      target: { value: "solar" },
    });
    expect(
      rtl.within(pinnedSection).queryByRole("button", { name: "Pinned: Car" }),
    ).toBeNull();
    expect(
      rtl.within(pinnedSection).getByRole("button", { name: "Pinned: Solar" }),
    ).toBeTruthy();

    // Clicking a pinned item opens the page.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(pinnedSection)
          .getByRole("button", { name: "Pinned: Solar" }),
      );
    });
    await rtl.waitFor(() =>
      expect(
        view.getByRole("heading", { name: "Solar", level: 2 }),
      ).toBeTruthy(),
    );
    expect(view.getByText("Pinned · auto-loaded")).toBeTruthy();
  });

  test("viewer Pin/Unpin button calls wiki.pin with base, handles conflicts, and is omitted on platform pages", async () => {
    let pinnedState = false;
    const currentPages = () => [
      meta("car", "Car", undefined, {
        summary: "The blue wagon",
        ...(pinnedState ? { pinned: true } : {}),
      }),
      meta("bokybot-overview", "BokyBot overview", "BokyBot", {
        platform: true,
      }),
    ];
    const { client, calls } = hub({
      "wiki.list": () => ({ pages: currentPages() }),
      "wiki.read": (params) => {
        const slug = slugParam(params);
        const found = currentPages().find((p) => p.slug === slug);
        return pageOf(found as WikiPageMetaView);
      },
      "wiki.pin": (params) => {
        const p = params as { slug: string; pinned: boolean; base?: string };
        pinnedState = p.pinned;
        return { slug: p.slug, pinned: p.pinned, revision: REV2 };
      },
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Car" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Car" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Pin" })).toBeTruthy(),
    );
    const pinBtn = view.getByRole("button", { name: "Pin" });
    expect(pinBtn.getAttribute("aria-pressed")).toBe("false");

    await rtl.act(async () => {
      rtl.fireEvent.click(pinBtn);
    });
    await rtl.waitFor(() =>
      expect(
        view.getByText("Pinned. Bots auto-load this page into context."),
      ).toBeTruthy(),
    );
    expect(calls.find(([m]) => m === "wiki.pin")?.[1]).toEqual({
      slug: "car",
      pinned: true,
      base: REV,
    });
    const unpinBtn = view.getByRole("button", { name: "Unpin" });
    expect(unpinBtn.getAttribute("aria-pressed")).toBe("true");

    // Platform page has no Pin button.
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "BokyBot folder" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "BokyBot overview" }),
      );
    });
    await rtl.waitFor(() =>
      expect(
        view.getByRole("heading", { name: "BokyBot overview", level: 2 }),
      ).toBeTruthy(),
    );
    expect(view.queryByRole("button", { name: "Pin" })).toBeNull();
    expect(view.queryByRole("button", { name: "Unpin" })).toBeNull();
  });

  test("viewer Pin conflict reloads the bot's latest page version", async () => {
    let reads = 0;
    const { client } = hub(
      {
        "wiki.list": () => ({ pages: PAGES }),
        "wiki.read": () => {
          reads++;
          return pageOf(
            PAGES[0] as WikiPageMetaView,
            reads === 1 ? "Old body." : "Bot updated body.",
          );
        },
      },
      {
        fail: {
          "wiki.pin": Object.assign(new Error("conflict"), { code: -32006 }),
        },
      },
    );
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Car" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Car" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "Pin" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Pin" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByText(/A bot changed this page/)).toBeTruthy(),
    );
    expect(view.getByText("Bot updated body.")).toBeTruthy();
  });

  test("Edit form Pin page checkbox sends pinned in wiki.write", async () => {
    const { client, calls } = hub({
      "wiki.list": () => ({ pages: [] }),
      "wiki.write": () => ({
        slug: "core-prefs",
        revision: REV,
        created: true,
      }),
      "wiki.read": () => ({
        page: {
          slug: "core-prefs",
          title: "Core prefs",
          summary: "Prefs",
          updated: "2026-12-22",
          pinned: true,
          body: "Short.",
          sources: [],
        },
        revision: REV,
      }),
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: "New page" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New page" }));
    });
    rtl.fireEvent.change(view.getByLabelText("Title"), {
      target: { value: "Core prefs" },
    });
    rtl.fireEvent.change(view.getByLabelText("Summary"), {
      target: { value: "Prefs" },
    });
    rtl.fireEvent.click(view.getByLabelText("Pin page"));
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByText("Save"));
    });
    await rtl.waitFor(() => expect(view.getByText("Saved.")).toBeTruthy());
    expect(calls.find(([m]) => m === "wiki.write")?.[1]).toEqual({
      slug: "core-prefs",
      title: "Core prefs",
      summary: "Prefs",
      body: "",
      folder: "",
      pinned: true,
    });
  });

  test("shows subtle hints when more than 10 pages are pinned or when a pinned page exceeds 2,500 chars", async () => {
    const elevenPinned: WikiPageMetaView[] = Array.from(
      { length: 11 },
      (_, i) =>
        meta(`pin-${i + 1}`, `Pin ${i + 1}`, undefined, {
          pinned: true,
        }),
    );
    const longBody = "x".repeat(2_600);
    const { client } = hub({
      "wiki.list": () => ({ pages: elevenPinned }),
      "wiki.read": (params) => {
        const found = elevenPinned.find((p) => p.slug === slugParam(params));
        return pageOf(found as WikiPageMetaView, longBody);
      },
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(view.getByRole("region", { name: "Pinned pages" })).toBeTruthy(),
    );
    const pinnedSection = view.getByRole("region", { name: "Pinned pages" });
    expect(rtl.within(pinnedSection).getByText("11/10")).toBeTruthy();
    expect(
      rtl
        .within(pinnedSection)
        .getByText(/Only the first 10 pinned pages auto-load/),
    ).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(pinnedSection)
          .getByRole("button", { name: "Pinned: Pin 1" }),
      );
    });
    await rtl.waitFor(() =>
      expect(view.getByText(/Over 2,500 chars/)).toBeTruthy(),
    );
  });
});
