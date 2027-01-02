/**
 * OB-40's bots section. The markup tests pin what each role sees on a card; the DOM tests
 * click through the config's collapsed sections, because what a section offers and what Save
 * sends only show once it opens. The security tests (SB-08) keep their subjects: the
 * access confirmation, the re-auth retry and the delete dialog.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createStore, type HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  BotFields,
  type BotId,
  type Device,
  ErrorCode,
  LIMITS,
  ModelRef,
  type ProviderView,
  ReasoningEffort,
  RpcError,
  type SkillCuratorEntry,
  type UserId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { authApi, type Member } from "../settings/auth-api.ts";
import { avatarSizeLimit, validAvatarImage } from "./AvatarImagePicker.tsx";
import type { BotSection, ToolCatalogEntry } from "./BotConfig.tsx";
import { BotsPanel } from "./BotsPanel.tsx";
import { requestBotEdit } from "./bot-edit-request.ts";
import { encode, PRESETS } from "./pixel-avatar.ts";

withDom();

const api = authApi({ fetch: () => new Promise<never>(() => {}) });
const never = () => new Promise<never>(() => {});

const bot = (over: Partial<Bot> = {}): Bot => ({
  id: "bot_0123456789ab" as BotId,
  userId: "usr_owner00001" as Bot["userId"],
  name: "Boss",
  avatar: "preset:boss",
  instructions: "Run the household.",
  model: undefined,
  tools: ["shell", "files_read"],
  skills: ["disk-check"],
  allowedDevices: "all",
  visibility: "personal",
  sandbox: { mode: "sandboxed" },
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_000_000,
  ...over,
});

/** A provider with a model list already loaded, as `provider.list` returns one. */
const provider = (over: Partial<ProviderView> = {}): ProviderView => ({
  id: "prv_0123456789ab" as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  auth: "api_key",
  models: ["openai/gpt-5", "openai/gpt-5-mini"],
  enabled: true,
  createdAt: 1_791_000_000_000,
  mine: true,
  hasKey: true,
  ...over,
});

/** A skill the Hub has installed, as the curator reports it (K-03). */
const skill = (over: Partial<SkillCuratorEntry> = {}): SkillCuratorEntry => ({
  name: "disk-check",
  source: "learned",
  useCount: 3,
  lastUsedAt: null,
  pinned: false,
  disabled: false,
  wouldDisable: false,
  reviewable: true,
  ...over,
});

/** The curator's settings, as `skill.curatorStatus` answers with them. */
const curator = {
  enabled: true,
  unusedDays: 30,
  reviewEnabled: true,
  includeInstalled: false,
  includeBundled: false,
};

type Create = Parameters<HubClient["botCreate"]>[0];
type Update = Parameters<HubClient["botUpdate"]>[0];

interface PanelOptions {
  bots?: readonly Bot[];
  editing?: string;
  owner?: boolean;
  userId?: UserId;
  devices?: readonly Device[];
  providers?: readonly ProviderView[];
  skills?: readonly SkillCuratorEntry[];
  members?: readonly Member[];
  open?: readonly BotSection[];
  editingSection?: readonly BotSection[];
  toolCatalog?: readonly ToolCatalogEntry[];
  list?: () => Promise<{ bots: Bot[] }>;
  create?: (p: Create) => Promise<{ bot: Bot; warnings?: string[] }>;
  update?: (p: Update) => Promise<{ bot: Bot; warnings?: string[] }>;
  remove?: (id: BotId) => Promise<{ deleted: boolean }>;
  setPrimary?: (id: BotId) => Promise<{
    bot: Bot;
    primaryBotId: BotId;
    previousPrimaryBotId?: BotId;
  }>;
  request?: HubClient["request"];
  api?: ReturnType<typeof authApi>;
  store?: HubClient["store"];
}

/** A panel with a client that records every save; lists come from the props unless given. */
function panel(o: PanelOptions = {}) {
  const created: Create[] = [];
  const updated: Update[] = [];
  const deleted: BotId[] = [];
  const promoted: BotId[] = [];
  const skills = o.skills;
  const setPrimary = o.setPrimary;
  const view = rtl.render(
    <BotsPanel
      client={{
        botList: o.list ?? (async () => ({ bots: [...(o.bots ?? [])] })),
        botCreate: async (p) => {
          created.push(p);
          return o.create ? await o.create(p) : { bot: bot() };
        },
        botUpdate: async (p) => {
          updated.push(p);
          return o.update ? await o.update(p) : { bot: bot() };
        },
        botDelete: async (id) => {
          deleted.push(id);
          return o.remove ? await o.remove(id) : { deleted: true };
        },
        ...(setPrimary === undefined
          ? {}
          : {
              botSetPrimary: async (id: BotId) => {
                promoted.push(id);
                return await setPrimary(id);
              },
            }),
        skillCuratorStatus:
          skills === undefined
            ? never
            : async () => ({ skills: [...skills], config: curator }),
        providerList: async () => ({ providers: [...(o.providers ?? [])] }),
        providerTest: never,
        ...(o.request === undefined ? {} : { request: o.request }),
        ...(o.store === undefined ? {} : { store: o.store }),
      }}
      api={o.api ?? api}
      owner={o.owner ?? true}
      {...(o.userId === undefined ? {} : { userId: o.userId })}
      devices={o.devices ?? []}
      {...(o.bots === undefined ? {} : { initialBots: o.bots })}
      {...(o.editing === undefined ? {} : { initialEditing: o.editing })}
      {...(o.providers === undefined ? {} : { initialProviders: o.providers })}
      {...(o.skills === undefined ? {} : { initialSkills: o.skills })}
      {...(o.members === undefined ? {} : { initialMembers: o.members })}
      {...(o.open === undefined ? {} : { initialOpenSections: o.open })}
      {...(o.toolCatalog === undefined
        ? {}
        : { initialToolCatalog: o.toolCatalog })}
    />,
  );
  const q = rtl.within(view.container);
  const click = (name: string | RegExp) =>
    rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name }));
    });
  const save = () => click(/^Save$/);
  const tick = (name: string | RegExp) =>
    rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("checkbox", { name }));
    });
  const pick = (name: string | RegExp) =>
    rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("radio", { name }));
    });
  const open = (name: string) =>
    rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: `Configure ${name}` }));
    });
  return {
    view,
    q,
    created,
    updated,
    deleted,
    promoted,
    click,
    save,
    tick,
    pick,
    open,
  };
}

/** A panel whose list is already there: no effect runs in a static render. */
function withList(
  bots: readonly Bot[],
  opts: {
    owner?: boolean;
    editing?: string;
    providers?: readonly ProviderView[];
    skills?: readonly SkillCuratorEntry[];
    devices?: readonly Device[];
    open?: readonly BotSection[];
    members?: readonly Member[];
    toolCatalog?: readonly ToolCatalogEntry[];
  } = {},
) {
  return (
    <BotsPanel
      client={{
        botList: never,
        botCreate: never,
        botUpdate: never,
        botDelete: never,
        skillCuratorStatus: never,
        providerList: never,
        providerTest: never,
      }}
      api={api}
      owner={opts.owner ?? true}
      devices={opts.devices ?? []}
      initialBots={bots}
      {...(opts.editing === undefined ? {} : { initialEditing: opts.editing })}
      {...(opts.providers === undefined
        ? {}
        : { initialProviders: opts.providers })}
      {...(opts.skills === undefined ? {} : { initialSkills: opts.skills })}
      {...(opts.devices === undefined ? {} : { devices: opts.devices })}
      {...(opts.open === undefined ? {} : { initialOpenSections: opts.open })}
      {...(opts.members === undefined ? {} : { initialMembers: opts.members })}
      {...(opts.toolCatalog === undefined
        ? {}
        : { initialToolCatalog: opts.toolCatalog })}
    />
  );
}

/** A preset's parts (U-12). */
const look = (id: string) => PRESETS.find((p) => p.id === id)?.s ?? {};

describe("avatar image selection", () => {
  test("only nonempty supported raster images within the attachment limit are accepted", () => {
    expect(
      validAvatarImage(new File(["x"], "avatar.png", { type: "image/png" })),
    ).toBe(true);
    expect(
      validAvatarImage(
        new File(["x"], "avatar.svg", { type: "image/svg+xml" }),
      ),
    ).toBe(false);
    expect(
      validAvatarImage(new File([], "empty.png", { type: "image/png" })),
    ).toBe(false);
    expect(
      validAvatarImage(
        new File([new Uint8Array(LIMITS.attachmentBytes)], "limit.png", {
          type: "image/png",
        }),
      ),
    ).toBe(true);
    expect(
      validAvatarImage(
        new File([new Uint8Array(LIMITS.attachmentBytes + 1)], "large.png", {
          type: "image/png",
        }),
      ),
    ).toBe(false);
  });

  test("the size the picker names is the protocol's attachment limit", () => {
    expect(avatarSizeLimit).toBe(
      `${LIMITS.attachmentBytes / (1024 * 1024)} MiB`,
    );
  });

  test("an existing bot's Avatar section omits the preview-only image upload", () => {
    const b = bot();
    const view = rtl.render(withList([b], { editing: b.id, open: ["avatar"] }));
    const q = rtl.within(view.container);
    expect(q.getByRole("heading", { name: "Edit Boss" })).toBeTruthy();
    expect(q.queryByLabelText("Choose an image avatar")).toBeNull();
    expect(
      q.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
    ).toBe(false);
    view.unmount();
  });
});

describe("the bots list (OB-40)", () => {
  test("each bot is a card naming its brain, security, devices and instructions", () => {
    const html = renderToStaticMarkup(
      withList(
        [
          bot(),
          bot({
            id: "bot_0123456789ac" as BotId,
            name: "Coder",
            avatar: "preset:coder",
            allowedDevices: [],
            visibility: "shared",
          }),
        ],
        { devices: [f.vm] },
      ),
    );
    expect(html).toContain("Boss");
    expect(html).toContain("Coder");
    // The three lines the owner reads at a glance, with their bold labels.
    expect(html).toContain("Brain:");
    expect(html).toContain("Security:");
    expect(html).toContain("Device Access:");
    expect(html).toContain("No brain: pick one");
    expect(html).toContain("Sandboxed");
    expect(html).toContain("VM");
    expect(html).toContain("Instructions:");
    expect(html).toContain("Run the household.");
    expect(html).toContain("New bot");
    // The auxiliary controls are gone from the list: they live in the config.
    expect(html).not.toContain("Choose skills");
    expect(html).not.toMatch(/>Edit<\/button>/);
    expect(html).not.toMatch(/>Delete<\/button>/);
  });

  test("the owner's card is one button named Configure <name>; a member's card is not a button", () => {
    const owner = rtl.render(withList([bot()]));
    const oq = rtl.within(owner.container);
    const card = oq.getByRole("button", { name: "Configure Boss" });
    expect(card.getAttribute("id")).toBe(`bot-edit-${bot().id}`);
    expect(card.getAttribute("type")).toBe("button");
    owner.unmount();

    const member = renderToStaticMarkup(withList([bot()], { owner: false }));
    expect(member).not.toContain('aria-label="Configure');
    expect(member).not.toContain('id="bot-edit-');
  });

  test("a member sees the same cards and none of the management", () => {
    const html = renderToStaticMarkup(
      withList([bot({ visibility: "shared" })], { owner: false }),
    );
    expect(html).toContain("Boss");
    expect(html).toContain("Run the household.");
    expect(html).not.toContain("shared with you");
    expect(html).toContain("The ones other people share with you");
    expect(html).not.toContain("New bot");
    expect(html).not.toContain("Configure");
    expect(html).not.toContain("Delete");
  });

  test("a member creates, edits and deletes their own bot, while a shared one stays read-only", async () => {
    const me = f.member.id;
    const mine = bot({
      id: "bot_mine00000001" as BotId,
      userId: me,
      name: "Mine",
    });
    const shared = bot({ visibility: "shared", sharedWith: [me] });
    const p = panel({
      owner: false,
      userId: me,
      bots: [mine, shared],
      providers: [],
    });
    expect(p.q.getByRole("button", { name: "Configure Mine" })).toBeTruthy();
    expect(p.q.queryByRole("button", { name: "Configure Boss" })).toBeNull();
    expect(p.q.getByRole("button", { name: /New bot/ })).toBeTruthy();

    await p.open("Mine");
    // Sharing stays with the Hub owner: not shown, and never sent.
    expect(p.q.queryByRole("button", { name: /^Sharing/ })).toBeNull();
    expect(p.q.getByRole("button", { name: /^Delete/ })).toBeTruthy();
    await p.save();
    expect(p.updated).toHaveLength(1);
    expect(p.updated[0]?.botId).toBe(mine.id);
    expect(p.updated[0]).not.toHaveProperty("sharedWith");
    expect(p.updated[0]).not.toHaveProperty("visibility");
  });

  test("a long unbroken name wraps inside its card instead of widening the page", () => {
    const long = "B".repeat(120);
    const html = renderToStaticMarkup(withList([bot({ name: long })]));
    expect(html).toMatch(
      new RegExp(`class="[^"]*\\bwrap-anywhere\\b[^"]*"[^>]*>${long}<`),
    );
  });

  test("a bot with no model of its own says it has no brain yet (OB-89)", () => {
    const picked = renderToStaticMarkup(withList([bot({ model: undefined })]));
    expect(picked).toContain("No brain: pick one");
    const withModel = renderToStaticMarkup(
      withList(
        [
          bot({
            model: {
              providerId: "prv_0123456789ab" as NonNullable<
                Bot["model"]
              >["providerId"],
              model: "gpt-5",
            },
            reasoningEffort: "high",
          }),
        ],
        { devices: [f.vm] },
      ),
    );
    expect(withModel).toContain("gpt-5 (High)");
    expect(withModel).not.toContain("No brain: pick one");
  });

  test("RA-24: a full-access bot's picker shows every device tool ticked and untickable, with the note", () => {
    const full = bot({
      safetyPreset: "full_access",
      sandbox: { mode: "host" },
      tools: ["shell"],
    });
    const view = rtl.render(
      withList([full], { editing: full.id, open: ["tools"] }),
    );
    expect(
      view.getByText(
        "Full access: this bot gets every device tool, including new ones.",
      ),
    ).toBeTruthy();
    for (const name of [
      "shell",
      "terminal_open",
      "app_open",
      "gui_screenshot",
    ]) {
      const box = view.getByLabelText(name) as HTMLInputElement;
      expect(box.checked).toBe(true);
      expect(box.disabled).toBe(true);
    }
    view.unmount();
  });

  test("RA-24: a balanced bot's picker shows only the tools it stores, and they stay editable", () => {
    const balanced = bot({
      safetyPreset: "balanced",
      sandbox: { mode: "host" },
      tools: ["shell", "files_read"],
    });
    const view = rtl.render(
      withList([balanced], { editing: balanced.id, open: ["tools"] }),
    );
    expect(
      view.queryByText(/Full access: this bot gets every device tool/),
    ).toBeNull();
    const shell = view.getByLabelText("shell") as HTMLInputElement;
    const files = view.getByLabelText("files_read") as HTMLInputElement;
    const terminal = view.getByLabelText("terminal_open") as HTMLInputElement;
    expect(shell.checked).toBe(true);
    expect(files.checked).toBe(true);
    expect(terminal.checked).toBe(false);
    expect(shell.disabled).toBe(false);
    expect(terminal.disabled).toBe(false);
    view.unmount();
  });

  test("each bot in the list shows its pixel avatar", () => {
    const html = renderToStaticMarkup(
      withList([
        bot(),
        bot({ id: "bot_0123456789ac" as BotId, avatar: "preset:coder" }),
      ]),
    );
    expect(html).toContain(`data-avatar="${encode(look("boss"))}"`);
    expect(html).toContain(`data-avatar="${encode(look("coder"))}"`);
  });

  test("a card whose model is disabled in the provider's settings says so", () => {
    const p = provider({
      modelFilter: { mode: "only", ids: [] },
    });
    const html = renderToStaticMarkup(
      withList(
        [
          bot({
            model: { providerId: p.id, model: "openai/gpt-5" },
          }),
        ],
        { providers: [p] },
      ),
    );
    expect(html).toContain("model disabled in provider settings");
  });

  test("a member opens their own bot, but not one shared with them, and can make another", () => {
    const me = "usr_member00001" as Bot["userId"];
    const own = bot({
      id: "bot_mine00000001" as BotId,
      userId: me,
      name: "Mine",
    });
    const view = rtl.render(
      <BotsPanel
        client={{
          botList: never,
          botCreate: never,
          botUpdate: never,
          botDelete: never,
          skillCuratorStatus: never,
          providerList: never,
          providerTest: never,
        }}
        api={api}
        owner={false}
        me={me}
        initialBots={[bot(), own]}
      />,
    );
    const names = rtl
      .within(view.container)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label") ?? b.textContent);
    rtl.cleanup();
    expect(names).toContain("Configure Mine");
    expect(names).not.toContain("Configure Boss");
    expect(names).toContain("New bot");
  });

  test("the New bot button is the owner's alone", () => {
    expect(renderToStaticMarkup(withList([bot()]))).toContain("New bot");
    expect(
      renderToStaticMarkup(withList([bot()], { owner: false })),
    ).not.toContain("New bot");
  });
});

describe("a bot's config (OB-40)", () => {
  test("opening a bot shows section headers without Security, all collapsed, plus a link to Security and Approvals", () => {
    const b = bot();
    const view = rtl.render(withList([b], { editing: b.id }));
    const q = rtl.within(view.container);
    for (const title of [
      "Instructions and Personality",
      "Brain",
      "Proactive & Follow-ups",
      "Email",
      "Tools and Skills",
      "Avatar",
    ]) {
      const header = q.getByRole("button", { name: title });
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(q.queryByRole("group", { name: title })).toBeNull();
    }
    expect(q.queryByRole("button", { name: "Security" })).toBeNull();
    expect(q.queryByLabelText("Instructions")).toBeNull();
    expect(q.queryByRole("radiogroup", { name: "Tool safety" })).toBeNull();
    expect(
      q.getByRole("button", {
        name: /Manage access & approvals in Security and Approvals/,
      }),
    ).toBeTruthy();
    // The list is replaced, not kept underneath.
    expect(q.queryByRole("button", { name: "Configure Boss" })).toBeNull();
    view.unmount();
  });

  test("section headers keep titles intact and truncate long summaries cleanly on mobile", () => {
    const longModel = "openuncensored/deepseek-v4.1-flash-1214-uncensored";
    const b = bot({
      name: "Ogre",
      model: {
        providerId: "prv_0123456789ab" as NonNullable<
          Bot["model"]
        >["providerId"],
        model: longModel,
      },
    });
    const view = rtl.render(withList([b], { editing: b.id }));
    const q = rtl.within(view.container);

    const brainHeader = q.getByRole("button", { name: "Brain" });
    const labelGroup = brainHeader.firstElementChild as HTMLElement | null;
    const caret = brainHeader.lastElementChild as HTMLElement | null;
    expect(labelGroup).toBeTruthy();
    expect(labelGroup?.className).toContain("min-w-0");
    expect(labelGroup?.className).toContain("flex-1");
    expect(labelGroup?.className).toContain("flex-col");
    expect(labelGroup?.className).toContain("sm:flex-row");

    const titleEl = labelGroup?.children[0] as HTMLElement | undefined;
    const summaryEl = labelGroup?.children[1] as HTMLElement | undefined;
    expect(titleEl?.textContent).toBe("Brain");
    expect(titleEl?.className).toContain("shrink-0");
    expect(titleEl?.className).not.toContain("wrap-anywhere");

    expect(summaryEl?.getAttribute("aria-hidden")).toBe("true");
    expect(summaryEl?.textContent).toContain(longModel);
    expect(summaryEl?.className).toContain("min-w-0");
    expect(summaryEl?.className).toContain("truncate");
    expect(summaryEl?.className).not.toContain("wrap-anywhere");

    expect(caret?.getAttribute("aria-hidden")).toBe("true");
    expect(caret?.className).toContain("shrink-0");
    view.unmount();
  });

  test("expanding one section renders its content and leaves the others shut", async () => {
    const b = bot();
    const { q, click } = panel({ bots: [b], editing: b.id });
    await click("Tools and Skills");
    expect(q.getByRole("group", { name: "Tools and Skills" })).toBeTruthy();
    expect(q.queryByRole("group", { name: "Brain" })).toBeNull();
    expect(
      q
        .getByRole("button", { name: "Tools and Skills" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
  });

  test("security controls moved out of Bot Settings into Security and Approvals", () => {
    const b = bot({
      sandbox: {
        mode: "scoped",
        paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: true }],
      },
      allowedDevices: [f.vm.id],
      safetyPreset: "cautious",
    });
    const html = renderToStaticMarkup(
      withList([b], {
        editing: b.id,
        open: [
          "instructions",
          "brain",
          "proactive",
          "email",
          "tools",
          "avatar",
        ],
      }),
    );
    for (const removed of [
      "Tool safety",
      "Device access",
      "Repository access",
      "Browse folders",
      "Vault access — coming soon",
    ]) {
      expect(html).not.toContain(removed);
    }
    expect(html).toContain(
      "Manage access &amp; approvals in Security and Approvals",
    );
  });

  test("the back button returns to the list", async () => {
    const { q, open, click } = panel({ bots: [bot()] });
    await open("Boss");
    expect(q.getByRole("heading", { name: "Edit Boss" })).toBeTruthy();
    await click("‹ Bots");
    expect(q.getByRole("button", { name: "Configure Boss" })).toBeTruthy();
  });

  test("New bot opens the config on a new bot with an always-visible Name field", async () => {
    const { q, click } = panel({ bots: [bot()] });
    await click("New bot");
    expect(q.getByRole("heading", { name: "New bot" })).toBeTruthy();
    expect(q.getByLabelText("Name")).toBeTruthy();
    expect(q.queryByRole("button", { name: "Configure Boss" })).toBeNull();
  });

  test("there is no Hub reasoning default anywhere", () => {
    const html = renderToStaticMarkup(withList([bot()]));
    expect(html).not.toContain("Hub reasoning default");
    expect(html).not.toContain("reasoningDefault");
  });

  test("no per-bot image or search capability fields remain in the config", () => {
    const b = bot();
    const html = renderToStaticMarkup(
      withList([b], {
        editing: b.id,
        open: ["instructions", "brain", "tools", "avatar"],
      }),
    );
    for (const label of [
      "Image generation provider",
      "Image generation model",
      "X search",
      "Text to speech provider",
    ])
      expect(html).not.toContain(label);
  });

  test("the instructions section says the bot's text is added to the brain's prompt", () => {
    const b = bot();
    const html = renderToStaticMarkup(
      withList([b], { editing: b.id, open: ["instructions"] }),
    );
    expect(html).toContain(
      "They&#x27;re added to the brain&#x27;s own system prompt, never replace it.",
    );
  });
});

describe("what Save sends", () => {
  test("capabilities `{}` and the chosen skills, while preserving existing security/folder/repo/device config untouched", async () => {
    const b = bot({
      skills: ["disk-check"],
      sandbox: {
        mode: "scoped",
        paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: true }],
      },
      allowedDevices: [f.vm.id],
      safetyPreset: "balanced",
      repos: [
        {
          accountId: "git_0123456789ab" as never,
          provider: "github",
          baseUrl: "https://github.com",
          owner: "acme",
          name: "app",
          permission: "branch_pr",
        },
      ],
    });
    const { save, tick, updated } = panel({
      bots: [b],
      editing: b.id,
      devices: [f.vm],
      skills: [skill(), skill({ name: "weekly-report" })],
      open: ["tools"],
    });
    await tick("weekly-report");
    await save();
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      botId: b.id,
      capabilities: {},
      skills: ["disk-check", "weekly-report"],
    });
    // Saving in Bot Settings must NEVER send or wipe security, folders, devices, repos, or safetyPreset.
    expect(updated[0]).not.toHaveProperty("sandbox");
    expect(updated[0]).not.toHaveProperty("allowedDevices");
    expect(updated[0]).not.toHaveProperty("repos");
    expect(updated[0]).not.toHaveProperty("safetyPreset");
  });

  test("a new bot requires a brain and starts Sandboxed with no devices", async () => {
    const prov = provider({ models: ["deepseek-chat"] });
    const { q, save, created } = panel({
      bots: [],
      editing: "new",
      devices: [f.vm],
      providers: [prov],
      skills: [skill()],
      open: ["brain", "tools"],
    });
    rtl.fireEvent.change(q.getByPlaceholderText("Boss"), {
      target: { value: "Helper" },
    });
    // OB-89: without a brain picked, Save refuses and asks for one.
    await save();
    expect(created).toHaveLength(0);
    expect(q.getByRole("alert").textContent).toContain("Pick a brain");
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByRole("combobox", { name: "Brain" }), {
        target: { value: `api:${prov.id}` },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "deepseek-chat" },
      });
    });
    await save();
    expect(created[0]).toMatchObject({
      capabilities: {},
      skills: [],
      sandbox: { mode: "sandboxed" },
      allowedDevices: [],
      brain: { kind: "api", providerId: prov.id, model: "deepseek-chat" },
    });
    expect(created[0]).not.toHaveProperty("safetyPreset");
  });
});

describe("building an avatar", () => {
  afterEach(() => rtl.cleanup());

  test("a preset with one part changed is saved as a `preset:px1-` code the schema accepts", async () => {
    const prov = provider({ models: ["deepseek-chat"] });
    const { q, click, save, created } = panel({
      bots: [],
      editing: "new",
      providers: [prov],
      open: ["avatar", "brain"],
    });
    rtl.fireEvent.change(q.getByPlaceholderText("Boss"), {
      target: { value: "Helper" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByRole("combobox", { name: "Brain" }), {
        target: { value: `api:${prov.id}` },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "deepseek-chat" },
      });
    });
    await click("Load preset Coder");
    await click("Hairstyle: Long");
    await save();
    const avatar = created[0]?.avatar;
    expect(avatar).toBe(`preset:${encode({ ...look("coder"), hair: "long" })}`);
    expect(BotFields.safeParse({ name: "x", avatar }).success).toBe(true);
  });

  test("the pixel builder takes no upload: a V1 avatar is the parts it draws", () => {
    const { view } = panel({ bots: [], editing: "new", open: ["avatar"] });
    // The config's Avatar section and the builder's own legend share the name; the builder
    // is the fieldset that draws the parts.
    const legend = [...view.container.querySelectorAll("legend")].find(
      (l) => l.textContent === "Avatar",
    );
    const builder = legend?.closest("fieldset");
    expect(builder).toBeTruthy();
    expect(builder?.querySelector('input[type="file"]')).toBeNull();
  });

  test("renaming a bot without touching the builder sends no avatar, so a key this build can't draw survives", async () => {
    const odd = bot({ avatar: "preset:robot-7" });
    const { q, save, updated } = panel({ bots: [odd], editing: odd.id });
    rtl.fireEvent.change(q.getByPlaceholderText("Boss"), {
      target: { value: "Renamed" },
    });
    await save();
    expect(updated[0]?.name).toBe("Renamed");
    expect(updated[0] && "avatar" in updated[0]).toBe(false);
  });

  test("a robot head turns off the parts robots don't have and uses robot chassis colors", async () => {
    const { q, click } = panel({ bots: [], editing: "new", open: ["avatar"] });
    await click("Head type: Robot");
    expect(
      (q.getByRole("button", { name: "Hairstyle: Long" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (q.getByRole("button", { name: "Freckles" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(q.getAllByText("Robots skip this part.").length).toBe(3);
    // Picking a robot chassis color keeps the bot as a robot.
    await click("Chassis: Rust");
    expect(
      (q.getByRole("button", { name: "Hairstyle: Long" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    // Switching back to Human restores human skin tones and hair.
    await click("Head type: Human");
    await click("Skin tone: Umber");
    expect(
      (q.getByRole("button", { name: "Hairstyle: Long" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  test("editing SysAdmin opens the builder on SysAdmin's look", () => {
    const sysadmin = bot({ name: "SysAdmin", avatar: "preset:sysadmin" });
    const html = renderToStaticMarkup(
      withList([sysadmin], { editing: sysadmin.id, open: ["avatar"] }),
    );
    expect(html).toContain(`data-avatar="${encode(look("sysadmin"))}"`);
    expect(html).toMatch(
      /aria-label="Load preset SysAdmin" aria-pressed="true"/,
    );
  });

  test("the form is the pixel builder: preview, state sheet, a drawer per part and the presets", () => {
    const html = renderToStaticMarkup(
      withList([], { editing: "new", open: ["avatar"] }),
    );
    expect(html).toContain('aria-label="States"');
    for (const state of ["Idle", "Thinking", "Working"])
      expect(html).toContain(`>${state}</li>`);
    for (const part of ["Head", "Hair", "Eyes", "Mouth", "Headwear", "Extras"])
      expect(html).toMatch(new RegExp(`<summary[^>]*>${part}`));
    for (const p of PRESETS)
      expect(html).toContain(`aria-label="Load preset ${p.n}"`);
    expect(html).not.toContain('type="file"');
    expect(html).not.toContain("preview only");
    // The builder's parts are buttons; access radios now live in Security and Approvals.
    expect(html.match(/type="radio"/g)?.length ?? 0).toBe(0);
  });

  test("the form stops at the schema's lengths, so a long paste is cut here and not refused by the Hub", () => {
    const html = renderToStaticMarkup(
      withList([], { editing: "new", open: ["instructions"] }),
    );
    expect(html).toContain(`maxLength="${LIMITS.name}"`);
    expect(html).toContain(`maxLength="${LIMITS.instructions}"`);
    expect(LIMITS.name).toBe(200);
    expect(LIMITS.instructions).toBe(32_000);
  });
});

describe("the edit form's brain (DF-57)", () => {
  test("the edit form offers the bot's model on its provider, so a change can be picked", () => {
    const model: ModelRef = {
      providerId: "prv_0123456789ab" as ModelRef["providerId"],
      model: "openai/gpt-5",
    };
    const b = bot({ model });
    const html = renderToStaticMarkup(
      withList([b], {
        editing: b.id,
        providers: [provider()],
        open: ["brain"],
      }),
    );
    expect(html).toContain("Brain");
    expect(html).toContain("Model");
    expect(html).toContain("OpenRouter (API)");
    expect(html).toContain("openai/gpt-5-mini");
  });

  test("a new bot's form offers the brain picker, with the providers to choose from", () => {
    const html = renderToStaticMarkup(
      withList([], {
        editing: "new",
        providers: [provider()],
        open: ["brain"],
      }),
    );
    expect(html).toContain("Brain");
    expect(html).toContain("Pick a brain");
    expect(html).toContain("OpenRouter (API)");
  });

  test("editing a bot on the Claude Code brain labels it Experimental; an API-brain bot's form does not (review 347)", () => {
    const coder = bot({
      name: "Coder",
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    });
    const html = renderToStaticMarkup(
      withList([coder], { editing: coder.id, open: ["brain"] }),
    );
    // OB-58: the Brain select names it while the brain list is still being read.
    expect(html).toContain("Claude Code (loading…)");
    expect(html).toContain("<strong>Experimental</strong>");
    const plain = bot({ name: "Plain" });
    expect(
      renderToStaticMarkup(
        withList([plain], { editing: plain.id, open: ["brain"] }),
      ),
    ).not.toContain("Experimental");
  });
});

describe("OB-41 a bot's personality", () => {
  afterEach(() => rtl.cleanup());

  test("the card and the config show it, and Save sends the typed text", async () => {
    const b = bot({ personality: "Talks like a butler." });
    const card = renderToStaticMarkup(withList([b]));
    expect(card).toContain("Personality:");
    expect(card).toContain("Talks like a butler.");

    const { q, save, updated } = panel({
      bots: [b],
      editing: b.id,
      open: ["instructions"],
    });
    const field = q.getByLabelText("Personality") as HTMLTextAreaElement;
    expect(field.value).toBe("Talks like a butler.");
    // The schema's own cap, so a long paste is cut here rather than refused by the Hub.
    expect(field.maxLength).toBe(LIMITS.personality);
    await rtl.act(async () => {
      rtl.fireEvent.change(field, {
        target: { value: "Dry, quick, never stiff." },
      });
    });
    await save();
    expect(updated[0]?.personality).toBe("Dry, quick, never stiff.");
  });

  test("clearing it sends an empty string, so the Hub can drop it", async () => {
    const b = bot({ personality: "Talks like a butler." });
    const { q, save, updated } = panel({
      bots: [b],
      editing: b.id,
      open: ["instructions"],
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Personality"), {
        target: { value: "" },
      });
    });
    await save();
    expect(updated[0]?.personality).toBe("");
  });
});

describe("OB-41 a bot's backup brain", () => {
  afterEach(() => rtl.cleanup());

  const p = provider();
  const main: ModelRef = { providerId: p.id, model: "openai/gpt-5" };
  const backup: ModelRef = { providerId: p.id, model: "openai/gpt-5-mini" };

  test("a backup can be chosen and is sent; None clears it; untouched sends nothing", async () => {
    const b = bot({ model: main });
    const { q, save, updated } = panel({
      bots: [b],
      editing: b.id,
      providers: [p],
      open: ["brain"],
    });
    const section = q.getByRole("group", { name: "Backup brain" });
    expect(
      q.getByText(
        "Used when the main brain is unavailable. You can also pick a different model on the same brain.",
      ),
    ).toBeTruthy();
    const picker = rtl.within(section).getByRole("combobox", {
      name: "Backup brain",
    }) as HTMLSelectElement;
    // "None" is no backup, unlike the main picker's "Pick a brain" placeholder.
    expect(picker.value).toBe("");
    expect(picker.options[0]?.textContent).toBe("None");
    await rtl.act(async () => {
      rtl.fireEvent.change(picker, { target: { value: `api:${p.id}` } });
    });
    const model = rtl
      .within(section)
      .getByLabelText("Model") as HTMLSelectElement;
    await rtl.act(async () => {
      rtl.fireEvent.change(model, { target: { value: backup.model } });
    });
    await save();
    expect(updated[0]?.backupBrain).toEqual({
      kind: "api",
      providerId: p.id,
      model: backup.model,
    });
  });

  test("None clears a stored backup, while a rename leaves it alone", async () => {
    const withBackup = bot({
      model: main,
      backupBrain: { kind: "api", providerId: p.id, model: backup.model },
    });
    const cleared = panel({
      bots: [withBackup],
      editing: withBackup.id,
      providers: [p],
      open: ["brain"],
    });
    const section = cleared.q.getByRole("group", { name: "Backup brain" });
    const picker = rtl.within(section).getByRole("combobox", {
      name: "Backup brain",
    }) as HTMLSelectElement;
    expect(picker.value).toBe(`api:${p.id}`);
    await rtl.act(async () => {
      rtl.fireEvent.change(picker, { target: { value: "" } });
    });
    await cleared.save();
    expect(cleared.updated[0]).toMatchObject({ backupBrain: null });
    expect("backupBrain" in (cleared.updated[0] ?? {})).toBe(true);

    const renamed = panel({
      bots: [withBackup],
      editing: withBackup.id,
      providers: [p],
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(renamed.q.getByPlaceholderText("Boss"), {
        target: { value: "Renamed" },
      });
    });
    await renamed.save();
    expect(renamed.updated[0]?.name).toBe("Renamed");
    const sent = renamed.updated[0] ?? {};
    expect("backupBrain" in sent).toBe(false);
    expect("brain" in sent).toBe(false);
  });

  test("a backup equal to the main brain is refused here, with the reason and no save", async () => {
    const b = bot({
      model: main,
      backupBrain: { kind: "api", providerId: p.id, model: backup.model },
    });
    const { q, save, updated } = panel({
      bots: [b],
      editing: b.id,
      providers: [p],
      open: ["brain"],
    });
    const section = q.getByRole("group", { name: "Backup brain" });
    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(section).getByLabelText("Model"), {
        target: { value: main.model },
      });
    });
    expect(q.getByRole("alert").textContent).toBe(
      "Same brain and model as the main brain — pick a different model or another brain.",
    );
    await save();
    expect(updated).toHaveLength(0);
  });

  test("allows Antigravity as backup brain on another brain and with a different model on Antigravity, while blocking same brain+model", async () => {
    const agyBrainList = {
      brains: [
        {
          id: "harness:claude-code:default",
          ref: {
            kind: "harness",
            runtimeId: "claude-code",
            accountId: "default",
          },
          label: "Claude Code",
          ready: true,
          models: [
            {
              id: "claude-opus-4-6",
              label: "Claude Opus",
              reasoning: ["low", "high"],
            },
          ],
        },
        {
          id: "harness:antigravity:default",
          ref: {
            kind: "harness",
            runtimeId: "antigravity",
            accountId: "default",
          },
          label: "Antigravity",
          account: "Personal",
          ready: true,
          models: [
            {
              id: "gemini-4-neon",
              label: "Gemini Neon",
              reasoning: ["low", "high"],
            },
            {
              id: "claude-opus-5-5",
              label: "Claude Opus 5.5",
              reasoning: ["low", "high"],
            },
          ],
        },
      ],
      default: null,
    };
    const request = (async (method: string) => {
      if (method !== "brain.list") throw new Error("not served");
      return agyBrainList;
    }) as HubClient["request"];

    // 1. Non-Antigravity bot selecting Antigravity as Backup brain.
    const claudeBot = bot({
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "claude-opus-4-6",
        reasoning: "high",
      },
    });
    const nonAgy = panel({
      bots: [claudeBot],
      editing: claudeBot.id,
      providers: [p],
      open: ["brain"],
      request,
    });
    const nonAgyBackup = nonAgy.q.getByRole("group", { name: "Backup brain" });
    await rtl.waitFor(() => {
      const sel = rtl
        .within(nonAgyBackup)
        .getByLabelText("Backup brain") as HTMLSelectElement;
      expect([...sel.options].map((o) => o.value)).toContain(
        "harness:antigravity:default",
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(
        rtl.within(nonAgyBackup).getByLabelText("Backup brain"),
        { target: { value: "harness:antigravity:default" } },
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(nonAgyBackup).getByLabelText("Model"), {
        target: { value: "gemini-4-neon" },
      });
    });
    await nonAgy.save();
    expect(nonAgy.updated).toHaveLength(1);
    expect(nonAgy.updated[0]?.backupBrain).toEqual({
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-neon",
      reasoning: "high",
    });

    rtl.cleanup();

    // 2. Antigravity primary picking same Antigravity model (even different reasoning) is blocked,
    // while picking a different model on Antigravity saves cleanly.
    const agyBot = bot({
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
        reasoning: "high",
      },
    });
    const sameAgy = panel({
      bots: [agyBot],
      editing: agyBot.id,
      providers: [p],
      open: ["brain"],
      request,
    });
    const backupGroup = sameAgy.q.getByRole("group", { name: "Backup brain" });
    await rtl.waitFor(() => {
      const sel = rtl
        .within(backupGroup)
        .getByLabelText("Backup brain") as HTMLSelectElement;
      expect([...sel.options].map((o) => o.value)).toContain(
        "harness:antigravity:default",
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(
        rtl.within(backupGroup).getByLabelText("Backup brain"),
        { target: { value: "harness:antigravity:default" } },
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(backupGroup).getByLabelText("Model"), {
        target: { value: "gemini-4-neon" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(
        rtl.within(backupGroup).getByLabelText("Reasoning"),
        { target: { value: "low" } },
      );
    });
    expect(sameAgy.q.getByRole("alert").textContent).toBe(
      "Same brain and model as the main brain — pick a different model or another brain.",
    );
    await sameAgy.save();
    expect(sameAgy.updated).toHaveLength(0);

    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(backupGroup).getByLabelText("Model"), {
        target: { value: "claude-opus-5-5" },
      });
    });
    expect(sameAgy.q.queryByRole("alert")).toBeNull();
    await sameAgy.save();
    expect(sameAgy.updated).toHaveLength(1);
    expect(sameAgy.updated[0]?.backupBrain).toEqual({
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "claude-opus-5-5",
      reasoning: "low",
    });
  });

  test("defaulting the backup's level marks only the backup touched, never the main brain", async () => {
    const b = bot({
      model: main,
      backupBrain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "opus",
      },
    });
    const { q, save, updated } = panel({
      bots: [b],
      editing: b.id,
      providers: [p],
      open: ["brain"],
      request: (async (method: string) => {
        if (method !== "brain.list") throw new Error("not served");
        return {
          brains: [
            {
              id: "harness:claude-code:default",
              ref: {
                kind: "harness",
                runtimeId: "claude-code",
                accountId: "default",
              },
              label: "Claude Code",
              ready: true,
              models: [
                {
                  id: "opus",
                  label: "Opus",
                  reasoning: ["low", "medium", "high"],
                },
              ],
            },
          ],
          default: null,
        };
      }) as HubClient["request"],
    });
    const section = q.getByRole("group", { name: "Backup brain" });
    // The picked-for-it level arrives once `brain.list` names the model.
    await rtl.waitFor(() =>
      expect(
        (rtl.within(section).getByLabelText("Reasoning") as HTMLSelectElement)
          .value,
      ).toBe("medium"),
    );
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByPlaceholderText("Boss"), {
        target: { value: "Renamed" },
      });
    });
    await save();
    expect(updated[0]?.name).toBe("Renamed");
    expect(updated[0] && "brain" in updated[0]).toBe(false);
    expect(updated[0]?.backupBrain).toEqual({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus",
      reasoning: "medium",
    });
  });

  test("shows and saves default reasoning pickers for both Gemini Helium (Antigravity) and Command Code backup brain", async () => {
    const b = bot({
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-helium",
      },
      backupBrain: {
        kind: "harness",
        runtimeId: "commandcode",
        accountId: "default",
        model: "deepseek/deepseek-v4.1-flash",
      },
    });
    const { q, save, updated } = panel({
      bots: [b],
      editing: b.id,
      providers: [p],
      open: ["brain"],
      request: (async (method: string) => {
        if (method !== "brain.list") throw new Error("not served");
        return {
          brains: [
            {
              id: "harness:antigravity:default",
              ref: {
                kind: "harness",
                runtimeId: "antigravity",
                accountId: "default",
              },
              label: "Antigravity",
              account: "Personal",
              ready: true,
              models: [
                {
                  id: "gemini-helium",
                  label: "Gemini Helium",
                  reasoning: ["low", "medium", "high", "xhigh"],
                },
              ],
            },
            {
              id: "harness:commandcode:default",
              ref: {
                kind: "harness",
                runtimeId: "commandcode",
                accountId: "default",
              },
              label: "Command Code",
              account: "default",
              ready: true,
              models: [
                {
                  id: "deepseek/deepseek-v4.1-flash",
                  label: "deepseek/deepseek-v4.1-flash",
                  reasoning: ["off", "low", "high", "max"],
                },
              ],
            },
          ],
          default: null,
        };
      }) as HubClient["request"],
    });

    const backupSection = q.getByRole("group", { name: "Backup brain" });
    await rtl.waitFor(() => {
      const selects = q.getAllByLabelText("Reasoning") as HTMLSelectElement[];
      expect(selects).toHaveLength(2);
      expect([...(selects[0]?.options ?? [])].map((o) => o.value)).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
      ]);
      expect(selects[0]?.value).toBe("high");
      const backupSelect = rtl
        .within(backupSection)
        .getByLabelText("Reasoning") as HTMLSelectElement;
      expect([...backupSelect.options].map((o) => o.value)).toEqual([
        "off",
        "low",
        "high",
        "max",
      ]);
      expect(backupSelect.value).toBe("high");
    });

    const primaryReasoning = q.getAllByLabelText(
      "Reasoning",
    )[0] as HTMLSelectElement;
    const backupReasoning = rtl
      .within(backupSection)
      .getByLabelText("Reasoning") as HTMLSelectElement;
    await rtl.act(async () => {
      rtl.fireEvent.change(primaryReasoning, { target: { value: "medium" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(backupReasoning, { target: { value: "low" } });
    });
    await rtl.waitFor(() => {
      expect(primaryReasoning.value).toBe("medium");
      expect(backupReasoning.value).toBe("low");
    });
    await save();
    expect(updated[0]?.brain).toEqual({
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-helium",
      reasoning: "medium",
    });
    expect(updated[0]?.backupBrain).toEqual({
      kind: "harness",
      runtimeId: "commandcode",
      accountId: "default",
      model: "deepseek/deepseek-v4.1-flash",
      reasoning: "low",
    });
  });
});

describe("OB-41b the tools catalogue", () => {
  afterEach(() => rtl.cleanup());

  const catalog: readonly ToolCatalogEntry[] = [
    { name: "shell", summary: "Run a command on a device." },
    { name: "files_read", summary: "Read a file on a device." },
    { name: "web_search", summary: "Search the web." },
    { name: "memory", summary: "Remember what the owner said." },
  ];

  test("Other tools lists the catalogue minus the device tools, with their summaries", () => {
    const b = bot({ tools: ["shell", "files_read"] });
    const { q } = panel({
      bots: [b],
      editing: b.id,
      open: ["tools"],
      toolCatalog: catalog,
    });
    expect(q.getByText("Search the web.")).toBeTruthy();
    expect(q.getByText("Remember what the owner said.")).toBeTruthy();
    // The device tools are offered once, by the checklist above, never a second time here.
    expect(q.queryByText("Run a command on a device.")).toBeNull();
    expect(q.queryByText("Read a file on a device.")).toBeNull();
    const web = q.getByRole("checkbox", {
      name: /^web_search/,
    }) as HTMLInputElement;
    expect(web.checked).toBe(false);
    const memory = q.getByRole("checkbox", {
      name: /^memory/,
    }) as HTMLInputElement;
    expect(memory.checked).toBe(false);
  });

  test("ticking an other tool sends it in tools alongside the device tools", async () => {
    const b = bot({ tools: ["shell", "files_read"] });
    const { q, save, updated } = panel({
      bots: [b],
      editing: b.id,
      open: ["tools"],
      toolCatalog: catalog,
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("checkbox", { name: /^web_search/ }));
    });
    await save();
    expect(updated[0]?.tools).toEqual(["shell", "files_read", "web_search"]);
  });

  test("a full-access bot's device tools stay fixed while its other tools stay editable", async () => {
    const full = bot({
      safetyPreset: "full_access",
      sandbox: { mode: "host" },
      tools: ["shell", "files_read"],
    });
    const { q, save, updated } = panel({
      bots: [full],
      editing: full.id,
      open: ["tools"],
      toolCatalog: catalog,
    });
    const device = q.getByLabelText("shell") as HTMLInputElement;
    expect(device.checked).toBe(true);
    expect(device.disabled).toBe(true);
    const web = q.getByRole("checkbox", {
      name: /^web_search/,
    }) as HTMLInputElement;
    expect(web.disabled).toBe(false);
    await rtl.act(async () => {
      rtl.fireEvent.click(web);
    });
    await save();
    // The stored device tools go back unchanged, so the preset's union still covers them.
    expect(updated[0]?.tools).toEqual(["shell", "files_read", "web_search"]);
  });

  test("the catalogue shows Reading tools… until it arrives", () => {
    const b = bot();
    const { q } = panel({
      bots: [b],
      editing: b.id,
      open: ["tools"],
      request: (() => new Promise<never>(() => {})) as HubClient["request"],
    });
    expect(q.getByText("Reading tools…")).toBeTruthy();
  });

  test("a catalogue that answers after another section was toggled still fills Other tools, asked once (Sol, #442)", async () => {
    const b = bot();
    let answer: (v: { tools: { name: string; summary: string }[] }) => void =
      () => {};
    let asked = 0;
    const { q } = panel({
      bots: [b],
      editing: b.id,
      open: ["tools"],
      request: ((method: string) => {
        if (method !== "tool.catalog") return new Promise<never>(() => {});
        asked += 1;
        return new Promise((r) => {
          answer = r;
        });
      }) as unknown as HubClient["request"],
    });
    expect(q.getByText("Reading tools…")).toBeTruthy();
    // Opening another section changes the open set while the read is in flight.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: /^Avatar/ }));
    });
    await rtl.act(async () => {
      answer({
        tools: [{ name: "web_search", summary: "Search the web." }],
      });
    });
    await rtl.waitFor(() =>
      expect(q.getByLabelText(/web_search/)).toBeTruthy(),
    );
    expect(q.queryByText("Reading tools…")).toBeNull();
    expect(asked).toBe(1);
  });

  test("a catalogue the Hub refuses says so and leaves the saved tools unchanged", async () => {
    const b = bot({ tools: ["shell", "files_read"] });
    const { q, save, updated } = panel({
      bots: [b],
      editing: b.id,
      open: ["tools"],
      request: (async () => {
        throw new RpcError(ErrorCode.Forbidden, "owner only");
      }) as HubClient["request"],
    });
    await rtl.waitFor(() =>
      expect(q.getByText("The Hub's tools couldn't be read.")).toBeTruthy(),
    );
    await save();
    expect(updated[0]?.tools).toEqual(["shell", "files_read"]);
  });
});

describe("DA-08 tool safety removed from Bot Settings", () => {
  test("Tool safety controls are no longer duplicated in Bot Settings", () => {
    const b = bot({ safetyPreset: "cautious" });
    const html = renderToStaticMarkup(
      withList([b], {
        editing: b.id,
        open: ["instructions", "brain", "tools", "avatar"],
      }),
    );
    expect(html).not.toContain('aria-label="Tool safety"');
    expect(html).toContain(
      "Manage access &amp; approvals in Security and Approvals",
    );
  });
});

describe("deleting a bot", () => {
  afterEach(() => rtl.cleanup());

  test("the confirmation opens on the bot it is for, and says members' conversations go too", async () => {
    const coder = bot({
      id: "bot_0123456789ac" as BotId,
      name: "Coder",
      visibility: "shared",
    });
    const { q, open, click } = panel({ bots: [bot(), coder] });
    await open("Coder");
    await click("Delete");
    const dialog = q.getByRole("group", { name: "Delete Coder" });
    expect(dialog.textContent).toContain("every member's it is shared with");
    expect(dialog.textContent).not.toContain("keep what they");
  });

  test("confirming deletes that bot and reads the list again", async () => {
    const b = bot();
    let list: Bot[] = [b];
    const { q, open, click, deleted } = panel({
      bots: [b],
      list: async () => ({ bots: [...list] }),
      remove: async (id) => {
        list = list.filter((x) => x.id !== id);
        return { deleted: true };
      },
    });
    await open("Boss");
    await click("Delete");
    await click("Delete it");
    expect(deleted).toEqual([b.id]);
    expect(q.queryByRole("heading", { name: "Edit Boss" })).toBeNull();
    expect(q.getByText("No bots yet. Make one and it is here.")).toBeTruthy();
  });

  test("D-03: the primary bot cannot be deleted, and a bot merely called Boss can", () => {
    const chief = bot({ name: "Chief", primary: true });
    const primary = renderToStaticMarkup(
      withList([chief], { editing: chief.id }),
    );
    expect(primary).toContain("Your primary bot can&#x27;t be deleted.");
    expect(primary).not.toMatch(/>Delete<\/button>/);
    const plain = bot({ id: "bot_0123456789ac" as BotId, name: "Boss" });
    const deletable = renderToStaticMarkup(
      withList([plain], { editing: plain.id }),
    );
    expect(deletable).toMatch(/>Delete<\/button>/);
  });
});

describe("picking a bot's model", () => {
  afterEach(() => rtl.cleanup());

  test("saving the form sends the model the person picked on the provider they picked it from", async () => {
    const existing: ModelRef = {
      providerId: "prv_0123456789ab" as ModelRef["providerId"],
      model: "openai/gpt-5",
    };
    const b = bot({ model: existing });
    const updates: Array<{ botId: string; brain?: unknown }> = [];
    const view = rtl.render(
      <BotsPanel
        client={{
          botList: async () => ({ bots: [b] }),
          botCreate: never,
          botUpdate: async (p) => {
            updates.push(p);
            return { bot: b };
          },
          botDelete: never,
          skillCuratorStatus: never,
          providerList: async () => ({ providers: [provider()] }),
          providerTest: never,
        }}
        api={api}
        owner
        initialBots={[b]}
        initialProviders={[provider()]}
        initialEditing={b.id}
        initialOpenSections={["brain"]}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "openai/gpt-5-mini" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.botId).toBe(b.id);
    expect(updates[0]?.brain).toEqual({
      kind: "api",
      providerId: "prv_0123456789ab" as ModelRef["providerId"],
      model: "openai/gpt-5-mini",
    });
  });
});

describe("a bot's skills (U-31)", () => {
  afterEach(() => rtl.cleanup());

  test("only the owner is offered the config: a member's bot is read-only", () => {
    const owner = renderToStaticMarkup(
      withList([bot()], {
        skills: [skill()],
        editing: bot().id,
        open: ["tools"],
      }),
    );
    expect(owner).toContain("disk-check");
    const member = renderToStaticMarkup(withList([bot()], { owner: false }));
    expect(member).not.toContain("Choose skills");
    expect(member).not.toContain('aria-label="Configure');
  });

  test("the tools section lists the Hub's skills, with the bot's own ticked", () => {
    const b = bot({ skills: ["disk-check"] });
    const { q } = panel({
      bots: [b],
      editing: b.id,
      skills: [skill(), skill({ name: "weekly-report", disabled: true })],
      open: ["tools"],
    });
    expect(
      (q.getByRole("checkbox", { name: "disk-check" }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(
      (q.getByRole("checkbox", { name: /weekly-report/ }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    expect(q.getByText("turned off by the curator")).toBeTruthy();
  });

  test("a skill's description shows under its name and describes the checkbox without renaming it", () => {
    const b = bot({ skills: [] });
    const { q } = panel({
      bots: [b],
      editing: b.id,
      skills: [
        skill({ description: "Checks free disk space on each device." }),
        skill({ name: "weekly-report" }),
      ],
      open: ["tools"],
    });
    expect(
      q.getByText(
        "Installed on this Hub — enable the ones this bot should use.",
      ),
    ).toBeTruthy();
    const box = q.getByRole("checkbox", { name: "disk-check" });
    const description = q.getByText("Checks free disk space on each device.");
    expect(description.id).not.toBe("");
    expect(box.getAttribute("aria-describedby")).toBe(description.id);
    const plain = q.getByRole("checkbox", { name: "weekly-report" });
    expect(plain.hasAttribute("aria-describedby")).toBe(false);
  });

  test("the skills are read again when the config opens, so one approved a moment ago is there", async () => {
    let reads = 0;
    const b = bot({ skills: [] });
    const view = rtl.render(
      <BotsPanel
        client={{
          botList: async () => ({ bots: [b] }),
          botCreate: never,
          botUpdate: never,
          botDelete: never,
          skillCuratorStatus: async () => {
            reads += 1;
            return {
              skills:
                reads > 1 ? [skill(), skill({ name: "just-approved" })] : [],
              config: curator,
            };
          },
          providerList: never,
          providerTest: never,
        }}
        api={api}
        owner
        initialBots={[b]}
        initialSkills={[]}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Configure Boss" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Tools and Skills" }));
    });
    expect(q.getByRole("checkbox", { name: "just-approved" })).toBeTruthy();
  });

  test("a skill the Hub refuses is reported on Save, and nothing is pretended", async () => {
    const b = bot({ skills: [] });
    const { q, tick, save } = panel({
      bots: [b],
      editing: b.id,
      skills: [skill()],
      open: ["tools"],
      update: async () => {
        throw new RpcError(ErrorCode.InvalidParams, "skills: not a skill");
      },
    });
    await tick("disk-check");
    await save();
    // The save carries every field, so the Hub's refusal is the generic one, but its own
    // error text (which may name a credential or an internal rule) is never echoed.
    const status = q.getByRole("status").textContent ?? "";
    expect(status).toContain("The Hub refused that");
    expect(status).not.toContain("not a skill");
  });
});

describe("a bot's access (SB-08)", () => {
  afterEach(() => rtl.cleanup());

  test("the list's Security line says what each bot may reach", () => {
    const html = renderToStaticMarkup(
      withList(
        [
          bot(),
          bot({
            id: "bot_0123456789ac" as BotId,
            name: "SysAdmin",
            sandbox: { mode: "host" },
          }),
          bot({
            id: "bot_0123456789ad" as BotId,
            name: "Coder",
            sandbox: {
              mode: "scoped",
              paths: [
                { device: f.vm.id, path: "/home/boky/projects", ro: true },
              ],
            },
          }),
        ],
        { devices: [f.vm] },
      ),
    );
    expect(html).toContain("Sandboxed");
    expect(html).toMatch(/Security:<\/strong> Full access/);
    expect(html).toMatch(/Security:<\/strong> Folders/);
  });

  test("clicking the Security and Approvals link navigates to #settings/security", async () => {
    const b = bot();
    const { click } = panel({ bots: [b], editing: b.id });
    window.location.hash = "#settings/bots";
    await click("Manage access & approvals in Security and Approvals");
    expect(window.location.hash).toBe("#settings/security");
  });

  test("a warning the Hub attaches to a save is shown", async () => {
    const b = bot();
    const { q, save } = panel({
      bots: [b],
      editing: b.id,
      update: async () => ({
        bot: b,
        warnings: ["model: check the provider"],
      }),
    });
    await save();
    expect(q.getByRole("status").textContent).toContain("check the provider");
  });

  test("OB-96 a Full access bot on a free model saves at once, with no tick and no warning", async () => {
    const free: ModelRef = {
      providerId: "prv_0123456789ab" as ModelRef["providerId"],
      model: "poolside/laguna-s-2.1:free",
    };
    const b = bot({ model: free, sandbox: { mode: "host" } });
    const { q, save, updated } = panel({ bots: [b], editing: b.id });
    await save();
    expect(updated).toHaveLength(1);
    expect(updated[0]).not.toHaveProperty("acceptUntrustedModel");
    expect(q.queryByRole("checkbox", { name: /I understand/ })).toBeNull();
    expect(q.queryByText(/This bot reaches the folders/)).toBeNull();
  });
});

describe("W-02 / OB-89 new bot requires picking a brain while editing keeps the bot's own model", () => {
  afterEach(() => rtl.cleanup());
  test("a new bot starts with Pick a brain (never reads brain.default.get) while editing keeps the bot's own model", async () => {
    const saved: ModelRef = {
      providerId: provider().id,
      model: "openai/gpt-5-mini",
    };
    const calls: string[] = [];
    const client = {
      botList: never,
      botCreate: never,
      botUpdate: never,
      botDelete: never,
      skillCuratorStatus: never,
      providerList: async () => ({ providers: [provider()] }),
      providerTest: never,
      request: (async (method: string) => {
        calls.push(method);
        if (method === "brain.list") return { brains: [] };
        throw new Error(`unexpected ${method}`);
      }) as HubClient["request"],
    };
    const props = { client, api, owner: true, initialProviders: [provider()] };
    const view = rtl.render(
      <BotsPanel
        {...props}
        initialBots={[]}
        initialEditing="new"
        initialOpenSections={["brain"]}
      />,
    );
    const q = rtl.within(view.container);
    expect(
      (q.getByRole("combobox", { name: "Brain" }) as HTMLSelectElement).value,
    ).toBe("");
    expect(calls).not.toContain("brain.default.get");
    await rtl.act(async () => {
      view.unmount();
    });
    const existing = bot({ model: { ...saved, model: "openai/gpt-5" } });
    const edit = rtl.render(
      <BotsPanel
        {...props}
        initialBots={[existing]}
        initialEditing={existing.id}
        initialOpenSections={["brain"]}
      />,
    );
    expect(
      (rtl.within(edit.container).getByLabelText("Model") as HTMLSelectElement)
        .value,
    ).toBe(existing.model?.model ?? "");
    expect(calls).not.toContain("brain.default.get");
    await rtl.act(async () => {
      edit.unmount();
    });
  });
});

describe("D-06 sharing a bot with chosen people", () => {
  afterEach(() => rtl.cleanup());

  test("the owner selects a member and saves, then removes their access without changing the model", async () => {
    const chosen = f.member.id;
    let current = bot({ model: { providerId: f.ids.provider, model: "m1" } });
    const updates: Update[] = [];
    const client = {
      botList: async () => ({ bots: [current] }),
      botCreate: never,
      botDelete: never,
      skillCuratorStatus: never,
      providerList: never,
      providerTest: never,
      botUpdate: async (p: Update) => {
        updates.push(p);
        current = {
          ...current,
          sharedWith: (p.sharedWith ?? []).map((id) => id as Bot["userId"]),
          visibility: p.sharedWith?.length ? "shared" : "personal",
        };
        return { bot: current };
      },
    };
    const view = rtl.render(
      <BotsPanel
        client={client}
        api={api}
        owner
        initialBots={[current]}
        initialEditing={current.id}
        initialOpenSections={["sharing"]}
        initialMembers={[
          {
            userId: chosen,
            loginName: "Anna",
            role: "member",
            disabled: false,
            createdAt: 1,
          },
        ]}
        initialProviders={[provider({ id: f.ids.provider, models: ["m1"] })]}
      />,
    );
    const q = rtl.within(view.container);
    expect(
      q.getByRole("group", { name: "Share this bot" }).textContent,
    ).toContain("you pay");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("checkbox", { name: "Anna" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: /^Save$/ }));
    });
    expect(updates[0]).toMatchObject({
      botId: current.id,
      sharedWith: [chosen],
      ownerCanRead: false,
      sharedMemory: false,
    });
    // DF-57: sharing sends no brain, so the bot's model stays as it is.
    expect(updates[0]).not.toHaveProperty("brain");
    expect(updates[0]).not.toHaveProperty("model");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Configure Boss" }));
    });
    // The config starts with the section it was given open.
    expect(
      (q.getByRole("checkbox", { name: "Anna" }) as HTMLInputElement).checked,
    ).toBe(true);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("checkbox", { name: "Anna" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: /^Save$/ }));
    });
    expect(updates[1]).toMatchObject({
      sharedWith: [],
      ownerCanRead: false,
      sharedMemory: false,
    });
  });

  test("a member sees who pays and no sharing or editing controls", () => {
    const html = renderToStaticMarkup(
      withList([bot({ visibility: "shared" })], { owner: false }),
    );
    expect(html).toContain("The owner of a shared bot pays for its model");
    expect(html).not.toContain("Share this bot");
    expect(html).not.toContain(">Edit<");
  });
});

describe("D-09 reasoning settings", () => {
  afterEach(() => rtl.cleanup());

  test("a bot's effort is saved per bot, with no default option", async () => {
    const p = provider({
      baseUrl: "https://api.openai.com/v1",
      models: ["gpt-5.2"],
      reasoning: { "gpt-5.2": { levels: ["none", "low", "medium", "high"] } },
    });
    const b = bot({
      model: { providerId: p.id, model: "gpt-5.2" },
      reasoningEffort: "high",
    });
    const writes: unknown[] = [];
    const view = rtl.render(
      <BotsPanel
        client={{
          botList: never,
          botCreate: never,
          botDelete: never,
          providerList: never,
          providerTest: never,
          skillCuratorStatus: never,
          botUpdate: async (patch) => {
            writes.push(patch);
            return { bot: b };
          },
        }}
        api={api}
        owner={true}
        initialBots={[b]}
        initialEditing={b.id}
        initialProviders={[p]}
        initialOpenSections={["brain"]}
      />,
    );
    const q = rtl.within(view.container);
    const effort = q.getByLabelText("Reasoning effort") as HTMLSelectElement;
    expect(effort.value).toBe("high");
    // OB-40: no "Hub default" option; the bot always carries a level.
    expect([...effort.options].map((o) => o.value)).toEqual([
      "none",
      "low",
      "medium",
      "high",
    ]);
    rtl.fireEvent.change(effort, { target: { value: "low" } });
    await rtl.act(async () => {
      rtl.fireEvent.submit(
        q
          .getByRole("button", { name: "Save" })
          .closest("form") as HTMLFormElement,
      );
    });
    expect(writes[0]).toMatchObject({
      botId: b.id,
      brain: {
        kind: "api",
        providerId: p.id,
        model: "gpt-5.2",
        reasoning: "low",
      },
    });
  });

  test("a model with no levels hides the reasoning control and drops the saved level", async () => {
    const p = provider({
      models: ["openai/gpt-6-luna", "openai/gpt-4o"],
      reasoning: { "openai/gpt-6-luna": { levels: ["low", "high", "max"] } },
    });
    const b = bot({
      model: { providerId: p.id, model: p.models[0] ?? "" },
      reasoningEffort: "max",
    });
    const writes: unknown[] = [];
    const view = rtl.render(
      <BotsPanel
        client={{
          botList: never,
          botCreate: never,
          botDelete: never,
          providerList: never,
          providerTest: never,
          skillCuratorStatus: never,
          botUpdate: async (patch) => {
            writes.push(patch);
            return { bot: b };
          },
        }}
        api={api}
        owner={true}
        initialBots={[b]}
        initialEditing={b.id}
        initialProviders={[p]}
        initialOpenSections={["brain"]}
      />,
    );
    const q = rtl.within(view.container);
    rtl.fireEvent.change(q.getByLabelText("Model"), {
      target: { value: "openai/gpt-4o" },
    });
    expect(q.queryByLabelText("Reasoning effort")).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.submit(
        q
          .getByRole("button", { name: "Save" })
          .closest("form") as HTMLFormElement,
      );
    });
    expect(writes[0]).toMatchObject({
      brain: {
        kind: "api",
        providerId: p.id,
        model: "openai/gpt-4o",
      },
    });
    expect(writes[0]).not.toHaveProperty("brain.reasoning");
  });

  test("DF-23 one Save persists the provider, model, reasoning and avatar across reload", async () => {
    const p = provider({
      name: "ChatGPT",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      auth: "oauth",
      subscription: "openai",
      models: ["gpt-6-luna"],
      reasoning: { "gpt-6-luna": { levels: ["low", "medium", "high"] } },
    });
    const oldProvider = provider({
      id: "prv_previous0001" as ProviderView["id"],
    });
    const b = bot({
      model: { providerId: oldProvider.id, model: "openai/gpt-5" },
    });
    let saved = b;
    const writes: Update[] = [];
    const client = {
      botList: never,
      botCreate: never,
      botDelete: never,
      providerList: never,
      providerTest: never,
      skillCuratorStatus: never,
      botUpdate: async (patch: Parameters<HubClient["botUpdate"]>[0]) => {
        writes.push(patch);
        // DF-57: the Hub stores an API brain as the bot's model and effort.
        const brain = patch.brain;
        saved = {
          ...b,
          ...(brain?.kind === "api" && brain.providerId && brain.model
            ? {
                model: ModelRef.parse({
                  providerId: brain.providerId,
                  model: brain.model,
                }),
              }
            : {}),
          ...(patch.avatar ? { avatar: patch.avatar } : {}),
          ...(brain?.kind === "api" && brain.reasoning
            ? { reasoningEffort: ReasoningEffort.parse(brain.reasoning) }
            : {}),
        };
        return { bot: saved };
      },
    };
    const open = (initial: Bot) => {
      const view = rtl.render(
        <BotsPanel
          client={client}
          api={api}
          owner={true}
          initialBots={[initial]}
          initialEditing={initial.id}
          initialProviders={[oldProvider, p]}
          initialOpenSections={["brain", "avatar"]}
        />,
      );
      const q = rtl.within(view.container);
      return { q };
    };
    const first = open(b);
    await rtl.act(async () => {
      rtl.fireEvent.change(first.q.getByRole("combobox", { name: "Brain" }), {
        target: { value: `api:${p.id}` },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(first.q.getByLabelText("Model"), {
        target: { value: "gpt-6-luna" },
      });
    });
    const effort = first.q.getByLabelText(
      "Reasoning effort",
    ) as HTMLSelectElement;
    expect(effort.disabled).toBe(false);
    // OB-40: a bot's level is picked for it: the middle of the model's levels here.
    expect(effort.value).toBe("medium");
    await rtl.act(async () => {
      rtl.fireEvent.change(effort, { target: { value: "high" } });
      rtl.fireEvent.click(
        first.q.getByRole("button", { name: "Load preset Coder" }),
      );
    });
    expect(writes).toHaveLength(0);
    await rtl.act(async () => {
      rtl.fireEvent.submit(
        first.q
          .getByRole("button", { name: "Save" })
          .closest("form") as HTMLFormElement,
      );
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      botId: b.id,
      brain: {
        kind: "api",
        providerId: p.id,
        model: "gpt-6-luna",
        reasoning: "high",
      },
      avatar: `preset:${encode(look("coder"))}`,
    });
    rtl.cleanup();
    // A reload renders what the Hub returned, not the form's local state.
    const reloaded = open(saved);
    expect(
      (reloaded.q.getByLabelText("Reasoning effort") as HTMLSelectElement)
        .value,
    ).toBe("high");
    expect(
      (reloaded.q.getByRole("combobox", { name: "Brain" }) as HTMLSelectElement)
        .value,
    ).toBe(`api:${p.id}`);
    expect(
      (reloaded.q.getByLabelText("Model") as HTMLSelectElement).value,
    ).toBe("gpt-6-luna");
    expect(
      reloaded.q
        .getByRole("button", { name: "Load preset Coder" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });
});

describe("OB-03: a bot Boss makes or changes", () => {
  test("a bot.changed re-reads the list, and an open config keeps what the owner typed", async () => {
    const store = createStore();
    const boss = bot();
    const made = bot({ id: "bot_0123456789cd" as BotId, name: "SysAdmin" });
    let hubBots: Bot[] = [boss];
    let listed = 0;
    const view = rtl.render(
      <BotsPanel
        client={{
          botList: async () => {
            listed++;
            return { bots: [...hubBots] };
          },
          botCreate: never,
          botUpdate: never,
          botDelete: never,
          skillCuratorStatus: never,
          providerList: never,
          providerTest: never,
          store,
        }}
        api={api}
        owner={true}
        initialEditing={boss.id}
      />,
    );
    await rtl.waitFor(() => expect(listed).toBe(1));
    const name = (await view.findByLabelText("Name")) as HTMLInputElement;
    await rtl.act(async () => {
      rtl.fireEvent.change(name, { target: { value: "Boss, typed" } });
    });
    hubBots = [boss, made];
    await rtl.act(async () => {
      store.applyEvents([
        { seq: 1, ts: 1, type: "bot.changed", data: { bot: made } },
      ]);
    });
    await rtl.waitFor(() => expect(listed).toBe(2));
    expect((view.getByLabelText("Name") as HTMLInputElement).value).toBe(
      "Boss, typed",
    );
    // The list was re-read even though the config replaced it: Cancel shows the new bot.
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    });
    expect(view.getAllByText("SysAdmin").length).toBeGreaterThan(0);
    view.unmount();
  });
});

describe("OB-08b: Edit from Brains opens the bot's config in Bots", () => {
  afterEach(async () => {
    await rtl.act(async () => rtl.cleanup());
  });

  const live = (list: () => Promise<{ bots: Bot[] }>) => (
    <BotsPanel
      client={{
        botList: list,
        botCreate: never,
        botUpdate: never,
        botDelete: never,
        skillCuratorStatus: never,
        providerList: never,
        providerTest: never,
      }}
      api={api}
      owner
    />
  );

  test("however long the list takes to load, the requested bot's config opens when it arrives", async () => {
    let arrive: (v: { bots: Bot[] }) => void = () => {};
    const slow = new Promise<{ bots: Bot[] }>((r) => {
      arrive = r;
    });
    requestBotEdit(bot().id);
    expect(window.location.hash).toBe("#settings/bots");
    const view = rtl.render(live(() => slow));
    // Well past the old 30-frame retry.
    await rtl.act(async () => {
      await Bun.sleep(700);
    });
    expect(view.queryByRole("heading", { name: "Edit Boss" })).toBeNull();
    await rtl.act(async () => {
      arrive({ bots: [bot()] });
      await slow;
    });
    expect(view.getByRole("heading", { name: "Edit Boss" })).toBeTruthy();
  });

  test("a Bots panel already on screen opens it at once; a bot that isn't in the list opens nothing", async () => {
    const view = rtl.render(live(async () => ({ bots: [bot()] })));
    await rtl.act(async () => {});
    await rtl.act(async () => {
      requestBotEdit("bot_notmineatall" as string);
    });
    expect(view.queryByRole("heading", { name: /^Edit / })).toBeNull();
    await rtl.act(async () => {
      requestBotEdit(bot().id);
    });
    expect(view.getByRole("heading", { name: "Edit Boss" })).toBeTruthy();
  });
});

describe("Proactive & Follow-ups section", () => {
  afterEach(async () => {
    await rtl.act(async () => rtl.cleanup());
  });

  test("configures proactive check-ins, validates paired quiet hours, and clears with off", async () => {
    const b = bot();
    const { q, updated, click, save } = panel({ bots: [b], editing: b.id });
    const header = q.getByRole("button", { name: /Proactive & Follow-ups/ });
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(header.textContent).toContain("Off");

    await click(/Proactive & Follow-ups/);
    const mode = q.getByLabelText("Proactive mode") as HTMLSelectElement;
    await rtl.act(async () => {
      rtl.fireEvent.change(mode, { target: { value: "proactive" } });
    });

    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Check-in interval"), {
        target: { value: "120" },
      });
      rtl.fireEvent.change(q.getByLabelText("Max per day"), {
        target: { value: "5" },
      });
      rtl.fireEvent.change(q.getByLabelText("Quiet hours start"), {
        target: { value: "22:00" },
      });
      rtl.fireEvent.change(q.getByLabelText("Proactive timezone"), {
        target: { value: "Asia/Phnom_Penh" },
      });
      rtl.fireEvent.change(q.getByLabelText("Proactive guidance"), {
        target: { value: "Notify only about failing checks" },
      });
    });

    // Unpaired quiet hours should show validation alert and block save.
    await save();
    expect(q.getByRole("alert").textContent).toContain("quiet hours");
    expect(updated).toHaveLength(0);

    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Quiet hours end"), {
        target: { value: "07:00" },
      });
    });
    await save();
    expect(updated).toHaveLength(1);
    expect(updated[0]?.proactive).toEqual({
      mode: "proactive",
      checkInIntervalMinutes: 120,
      maxPerDay: 5,
      quietHoursStart: "22:00",
      quietHoursEnd: "07:00",
      timezone: "Asia/Phnom_Penh",
      guidance: "Notify only about failing checks",
    });

    // Re-open with saved proactive config and switch back to off -> sends null.
    const b2 = bot({ proactive: updated[0]?.proactive ?? undefined });
    const p2 = panel({
      bots: [b2],
      editing: b2.id,
      open: ["proactive"],
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(p2.q.getByLabelText("Proactive mode"), {
        target: { value: "off" },
      });
    });
    await p2.save();
    expect(p2.updated[0]?.proactive).toBeNull();
  });
});

describe("Per-bot background task routing toggles in Brain section", () => {
  afterEach(async () => {
    await rtl.act(async () => rtl.cleanup());
  });

  test("renders Allow subtask models and Allow other brains in Brain section, defaults off, reflects saved values, and sends only touched fields", async () => {
    const b = bot();
    const { q, updated, save } = panel({
      bots: [b],
      editing: b.id,
      open: ["brain"],
    });

    const modelsSwitch = q.getByRole("switch", {
      name: /Allow subtask models/i,
    });
    const brainsSwitch = q.getByRole("switch", {
      name: /Allow other brains/i,
    });
    expect(modelsSwitch.getAttribute("aria-checked")).toBe("false");
    expect(brainsSwitch.getAttribute("aria-checked")).toBe("false");
    expect(modelsSwitch.className).toContain("text-start");
    expect(modelsSwitch.className).toContain("min-h-11");
    expect(modelsSwitch.innerHTML).toContain("rtl:-translate-x-0.5");

    // Saving without touching either toggle omits them from bot.update
    await save();
    expect(updated).toHaveLength(1);
    expect("allowSubtaskModels" in (updated[0] ?? {})).toBe(false);
    expect("allowOtherBrains" in (updated[0] ?? {})).toBe(false);

    // Toggle both ON and save
    await rtl.act(async () => rtl.cleanup());
    const p2 = panel({ bots: [b], editing: b.id, open: ["brain"] });
    const m2 = p2.q.getByRole("switch", { name: /Allow subtask models/i });
    const br2 = p2.q.getByRole("switch", { name: /Allow other brains/i });
    await rtl.act(async () => {
      rtl.fireEvent.click(m2);
      rtl.fireEvent.click(br2);
    });
    expect(m2.getAttribute("aria-checked")).toBe("true");
    expect(br2.getAttribute("aria-checked")).toBe("true");
    expect(m2.innerHTML).toContain("rtl:-translate-x-6");
    await p2.save();
    expect(p2.updated[0]?.allowSubtaskModels).toBe(true);
    expect(p2.updated[0]?.allowOtherBrains).toBe(true);

    // Re-open bot with both flags persisted ON, then turn Allow other brains OFF
    await rtl.act(async () => rtl.cleanup());
    const enabledBot = bot({
      allowSubtaskModels: true,
      allowOtherBrains: true,
    });
    const p3 = panel({
      bots: [enabledBot],
      editing: enabledBot.id,
      open: ["brain"],
    });
    const m3 = p3.q.getByRole("switch", { name: /Allow subtask models/i });
    const br3 = p3.q.getByRole("switch", { name: /Allow other brains/i });
    expect(m3.getAttribute("aria-checked")).toBe("true");
    expect(br3.getAttribute("aria-checked")).toBe("true");
    await rtl.act(async () => {
      rtl.fireEvent.click(br3);
    });
    await p3.save();
    expect("allowSubtaskModels" in (p3.updated[0] ?? {})).toBe(false);
    expect(p3.updated[0]?.allowOtherBrains).toBe(false);
  });

  test("Primary badge and Set as primary bot button transfer primary role on private owned bots only", async () => {
    const ownerId = f.boss.userId;
    const otherId = "usr_member_other" as UserId;
    const boss = bot({
      id: "bot_boss0001" as BotId,
      userId: ownerId,
      name: "Boss",
      primary: true,
      visibility: "personal",
      sharedWith: [],
    });
    const chuck = bot({
      id: "bot_chuck001" as BotId,
      userId: ownerId,
      name: "Chuck",
      primary: undefined,
      visibility: "personal",
      sharedWith: [],
    });
    const sharedOwned = bot({
      id: "bot_share001" as BotId,
      userId: ownerId,
      name: "FamilyHelper",
      primary: undefined,
      visibility: "shared",
      sharedWith: [otherId],
    });
    const foreignBot = bot({
      id: "bot_other001" as BotId,
      userId: otherId,
      name: "SharedFromMember",
      primary: undefined,
      visibility: "shared",
      sharedWith: [ownerId],
    });

    let currentBots: Bot[] = [boss, chuck, sharedOwned, foreignBot];
    const p = panel({
      userId: ownerId,
      owner: true,
      bots: currentBots,
      list: async () => ({ bots: currentBots }),
      setPrimary: async (id) => {
        currentBots = currentBots.map((b) =>
          b.userId !== ownerId
            ? b
            : b.id === id
              ? { ...b, primary: true }
              : { ...b, primary: undefined },
        );
        const promotedBot = currentBots.find((b) => b.id === id) as Bot;
        return {
          bot: promotedBot,
          primaryBotId: promotedBot.id,
          previousPrimaryBotId: boss.id,
        };
      },
    });

    expect(p.q.getByText("Primary")).toBeDefined();
    const setPrimaryButtons = p.q.getAllByRole("button", {
      name: "Set as primary bot",
    });
    expect(setPrimaryButtons).toHaveLength(1);
    const firstButton = setPrimaryButtons[0];
    expect(firstButton?.id).toBe(`bot-set-primary-${chuck.id}`);

    await rtl.act(async () => {
      if (firstButton) rtl.fireEvent.click(firstButton);
    });
    expect(p.q.getByText('Make "Chuck" your primary bot?')).toBeDefined();
    expect(p.q.getByText(/"Boss" will become a regular bot/)).toBeDefined();

    await rtl.act(async () => {
      rtl.fireEvent.click(p.q.getByRole("button", { name: "Make primary" }));
    });
    expect(p.promoted).toEqual([chuck.id]);
    expect(p.q.getByText('"Chuck" is now your primary bot.')).toBeDefined();
    const nextButtons = p.q.getAllByRole("button", {
      name: "Set as primary bot",
    });
    expect(nextButtons).toHaveLength(1);
    expect(nextButtons[0]?.id).toBe(`bot-set-primary-${boss.id}`);
  });

  test("BotConfig disables sharing on the active primary bot and explains how to delete or promote", () => {
    const boss = bot({
      id: "bot_boss0002" as BotId,
      name: "Boss",
      primary: true,
    });
    const m: Member = {
      userId: "usr_member_1" as UserId,
      loginName: "maya",
      displayName: "Maya",
      role: "member",
      disabled: false,
      createdAt: 1,
    };
    const p = panel({
      bots: [boss],
      editing: boss.id,
      open: ["sharing"],
      members: [m],
    });
    expect(
      p.q.getByText(
        "Your primary bot can't be shared. Set another bot as primary first.",
      ),
    ).toBeDefined();
    const cb = p.q.getByLabelText("maya") as HTMLInputElement;
    expect(cb.disabled).toBe(true);
    expect(
      p.q.getByText(
        "Your primary bot can't be deleted. Set another bot as primary first.",
      ),
    ).toBeDefined();
  });

  test("Member's own private non-primary bot shows both Set as primary bot and Share", () => {
    const memberId = "usr_member_self" as UserId;
    const memberBoss = bot({
      id: "bot_mboss001" as BotId,
      userId: memberId,
      name: "Boss",
      primary: true,
      visibility: "personal",
      sharedWith: [],
    });
    const memberChuck = bot({
      id: "bot_mchuck01" as BotId,
      userId: memberId,
      name: "Chuck",
      primary: undefined,
      visibility: "personal",
      sharedWith: [],
    });
    const p = panel({
      userId: memberId,
      owner: false,
      bots: [memberBoss, memberChuck],
      setPrimary: async () => ({
        bot: { ...memberChuck, primary: true },
        primaryBotId: memberChuck.id,
        previousPrimaryBotId: memberBoss.id,
      }),
    });
    expect(p.q.getByText("Primary")).toBeDefined();
    expect(
      p.q.getByRole("button", { name: "Set as primary bot" }),
    ).toBeDefined();
    expect(p.q.getByRole("button", { name: "Share" })).toBeDefined();
  });
});
