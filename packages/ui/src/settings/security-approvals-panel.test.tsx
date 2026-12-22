/**
 * Settings → Security and Approvals (decisions.md 2026-12-16): the default mode, per-bot,
 * per-device overrides for full-access bots, instant saves and live sync.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ApprovalSettings } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type ApprovalMode,
  type Bot,
  type BotId,
  type Device,
  type DeviceId,
  ErrorCode,
  type Event,
  type GitAccountId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { SANDBOXED_ALWAYS_YOLO } from "./approval-modes.ts";
import {
  devicesFor,
  SecurityApprovalsPanel,
  type SecurityClient,
} from "./SecurityApprovalsPanel.tsx";
import { requestSecurityBot } from "./security-bot-request.ts";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const terry = "bot_terry0001" as BotId;
const chuck = "bot_chuck0001" as BotId;
const sol = "bot_sol000001" as BotId;
const devbox = "dev_devbox001" as DeviceId;
const hilda = "dev_hilda0001" as DeviceId;

function initial(): ApprovalSettings {
  return {
    defaultMode: "auto",
    overrides: [{ botId: terry, deviceId: devbox, mode: "yolo", updatedAt: 1 }],
    bots: [
      {
        id: terry,
        name: "Terry",
        avatar: "preset:boss",
        sandboxMode: "host",
        allowedDevices: "all",
      },
      {
        id: chuck,
        name: "Chuck",
        avatar: "preset:coder",
        sandboxMode: "host",
        allowedDevices: [hilda],
      },
      {
        id: sol,
        name: "<b>Sol</b>",
        avatar: "preset:boss",
        sandboxMode: "scoped",
        allowedDevices: "all",
      },
    ],
    devices: [
      { id: devbox, name: "Devbox", status: "online" },
      { id: hilda, name: "Hilda", status: "offline" },
    ],
  };
}

function hub(settings = initial()) {
  const calls: unknown[][] = [];
  const listeners = new Set<(e: Event) => void>();
  const client: SecurityClient & {
    fail?: unknown;
  } = {
    getApprovalSettings: async () => structuredClone(settings),
    setApprovalMode: async (mode: ApprovalMode) => {
      calls.push(["setApprovalMode", mode]);
      if (client.fail) throw client.fail;
      return {} as never;
    },
    setBotDeviceApprovalMode: async (botId, deviceId, mode) => {
      calls.push(["setBotDeviceApprovalMode", botId, deviceId, mode]);
      if (client.fail) throw client.fail;
      return { botId, deviceId, mode, overrides: [] };
    },
    subscribeEvents: (fn: (e: Event) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const emit = async (event: Event) => {
    await rtl.act(async () => {
      for (const fn of listeners) fn(event);
    });
  };
  return { client, calls, emit };
}

async function mount(h: ReturnType<typeof hub>) {
  const view = rtl.render(<SecurityApprovalsPanel client={h.client} />);
  await rtl.act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return Object.assign(rtl.within(view.container), {
    container: view.container,
  });
}

const checked = (group: HTMLElement) =>
  rtl
    .within(group)
    .getAllByRole("radio")
    .filter((r) => r.getAttribute("aria-checked") === "true")
    .map((r) => r.textContent);

describe("SecurityApprovalsPanel", () => {
  test("shows the default, the helper line, full-access bots per device with effective modes, and sandboxed bots as always Yolo", async () => {
    const q = await mount(hub());
    expect(
      checked(q.getByRole("radiogroup", { name: "Default approval mode" })),
    ).toEqual(["Auto"]);
    expect(q.getByText(SANDBOXED_ALWAYS_YOLO)).toBeTruthy();
    const groups = q.getAllByRole("radiogroup", {
      name: /^Approval mode on /,
    });
    // Terry on Devbox and Hilda; Chuck only on Hilda; Sol (scoped) has no controls.
    expect(groups).toHaveLength(3);
    for (const group of groups)
      expect(group.classList.contains("grid-cols-2")).toBe(true);
    expect(checked(groups[0] as HTMLElement)).toEqual(["Yolo"]);
    expect(checked(groups[1] as HTMLElement)).toEqual(["Default (Auto)"]);
    expect(q.getAllByText(/^Effective: /).map((e) => e.textContent)).toEqual([
      "Effective: Yolo",
      "Effective: Auto",
      "Effective: Auto",
    ]);
    // An untrusted bot name is text, never markup.
    expect(q.getByText("<b>Sol</b>")).toBeTruthy();
    expect(q.getByText("Always Yolo")).toBeTruthy();
    expect(q.queryByText(/Save/)).toBeNull();
  });

  test("a tap saves at once: default mode and a per-device override, no Save button", async () => {
    const h = hub();
    const q = await mount(h);
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(q.getByRole("radiogroup", { name: "Default approval mode" }))
          .getByRole("radio", { name: "Paranoid" }),
      );
    });
    expect(h.calls).toEqual([["setApprovalMode", "paranoid"]]);
    expect(
      checked(q.getByRole("radiogroup", { name: "Default approval mode" })),
    ).toEqual(["Paranoid"]);
    const hildaRows = q.getAllByRole("radiogroup", {
      name: "Approval mode on Hilda",
    });
    // Default now reads Paranoid on rows that follow it.
    expect(checked(hildaRows[0] as HTMLElement)).toEqual([
      "Default (Paranoid)",
    ]);
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(hildaRows[1] as HTMLElement).getByRole("radio", {
          name: "Yolo",
        }),
      );
    });
    expect(h.calls.at(-1)).toEqual([
      "setBotDeviceApprovalMode",
      chuck,
      hilda,
      "yolo",
    ]);
    expect(checked(hildaRows[1] as HTMLElement)).toEqual(["Yolo"]);
    // Back to Default sends null.
    const devboxRow = q.getByRole("radiogroup", {
      name: "Approval mode on Devbox",
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(devboxRow).getByRole("radio", { name: /^Default/ }),
      );
    });
    expect(h.calls.at(-1)).toEqual([
      "setBotDeviceApprovalMode",
      terry,
      devbox,
      null,
    ]);
    expect(q.getByRole("status").textContent).toContain("back to Default");
  });

  test("a failed save rolls back and shows a fixed sentence, never the Hub's text", async () => {
    const h = hub();
    h.client.fail = new RpcError(ErrorCode.Internal, "sqlite leaked detail");
    const q = await mount(h);
    const devboxRow = q.getByRole("radiogroup", {
      name: "Approval mode on Devbox",
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(devboxRow).getByRole("radio", { name: "Paranoid" }),
      );
    });
    expect(checked(devboxRow)).toEqual(["Yolo"]);
    expect(q.getByRole("status").textContent).toBe(
      "Couldn't save that. Try again.",
    );
    expect(q.container.textContent).not.toContain("sqlite");
  });

  test("changes from another device arrive live", async () => {
    const h = hub();
    const q = await mount(h);
    await h.emit({
      seq: 1,
      ts: 1,
      type: "approval.botDeviceMode.changed",
      data: { botId: terry, deviceId: hilda, mode: "paranoid" },
    });
    const terryHilda = q.getAllByRole("radiogroup", {
      name: "Approval mode on Hilda",
    })[0] as HTMLElement;
    expect(checked(terryHilda)).toEqual(["Paranoid"]);
    await h.emit({
      seq: 2,
      ts: 2,
      type: "user.approvalMode.changed",
      data: { mode: "yolo" },
    });
    expect(
      checked(q.getByRole("radiogroup", { name: "Default approval mode" })),
    ).toEqual(["Yolo"]);
    expect(h.calls).toEqual([]);
  });

  test("no full-access bot: says so instead of an empty matrix", async () => {
    const s = initial();
    s.bots = s.bots.filter((b) => b.sandboxMode !== "host");
    const q = await mount(hub(s));
    expect(
      q.queryAllByRole("radiogroup", { name: /^Approval mode on / }),
    ).toHaveLength(0);
    expect(
      q.getByText(/None of your bots has full system access/),
    ).toBeTruthy();
  });

  test("phone-friendly: no fixed widths, 44px pill targets, names truncate", async () => {
    const q = await mount(hub());
    const pills = q.getAllByRole("radio");
    expect(pills.every((p) => p.className.includes("min-h-11"))).toBe(true);
    expect(q.container.innerHTML).not.toMatch(/\bw-\[\d|width:/);
    expect(q.getByText("Terry").className).toContain("truncate");
  });

  test("devicesFor keeps a bot to its allowed devices", () => {
    const s = initial();
    expect(devicesFor({ allowedDevices: "all" }, s.devices)).toHaveLength(2);
    expect(
      devicesFor({ allowedDevices: [hilda] }, s.devices).map((d) => d.id),
    ).toEqual([hilda]);
  });

  test("replays live mode events that arrive while the initial snapshot fetch is in flight", async () => {
    const h = hub();
    let resolveLoad!: (s: ApprovalSettings) => void;
    const client: SecurityClient = {
      ...h.client,
      getApprovalSettings: () =>
        new Promise<ApprovalSettings>((r) => {
          resolveLoad = r;
        }),
    };
    const q = rtl.render(<SecurityApprovalsPanel client={client} />);
    // Live event arrives before the initial snapshot (where Terry on Devbox is Yolo) resolves.
    await rtl.act(async () => {
      h.emit({
        seq: 1,
        ts: 2,
        type: "approval.botDeviceMode.changed",
        data: { botId: terry, deviceId: devbox, mode: "paranoid" },
      });
    });
    await rtl.act(async () => {
      resolveLoad(initial());
      await Promise.resolve();
    });
    const row = q.getByRole("radiogroup", { name: "Approval mode on Devbox" });
    expect(
      rtl
        .within(row)
        .getByRole("radio", { name: "Paranoid" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  test("unified bot security: configures Access, Folders, Device access, inline per-device modes, Repos, Approval brain summary, and deep-links", async () => {
    const ownerId = "usr_owner0001" as UserId;
    const ownedDevices: Device[] = [
      {
        id: devbox,
        userId: ownerId,
        name: "Devbox",
        kind: "desktop",
        status: "online",
        sharedWith: [],
        policy: {
          read: "auto",
          write: "auto",
          exec: "auto",
          destructive: "ask",
          autoWhenTainted: [],
          judge: true,
        },
        createdAt: 1,
      },
      {
        id: hilda,
        userId: ownerId,
        name: "Hilda",
        kind: "desktop",
        status: "offline",
        sharedWith: [],
        policy: {
          read: "auto",
          write: "auto",
          exec: "auto",
          destructive: "ask",
          autoWhenTainted: [],
          judge: true,
        },
        createdAt: 1,
      },
    ];
    let bots: Bot[] = [
      {
        id: terry,
        userId: ownerId,
        name: "Terry",
        avatar: "preset:boss",
        instructions: "",
        tools: [],
        skills: [],
        allowedDevices: "all",
        visibility: "personal",
        sandbox: { mode: "host" },
        repos: [],
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: sol,
        userId: ownerId,
        name: "Sol",
        avatar: "preset:coder",
        instructions: "",
        tools: [],
        skills: [],
        allowedDevices: [hilda],
        visibility: "personal",
        sandbox: { mode: "sandboxed" },
        repos: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    let settings: ApprovalSettings = {
      defaultMode: "auto",
      overrides: [
        { botId: terry, deviceId: devbox, mode: "yolo", updatedAt: 1 },
      ],
      bots: bots.map((b) => ({
        id: b.id,
        name: b.name,
        avatar: b.avatar,
        sandboxMode: b.sandbox.mode,
        allowedDevices: b.allowedDevices,
      })),
      devices: [
        { id: devbox, name: "Devbox", status: "online" },
        { id: hilda, name: "Hilda", status: "offline" },
      ],
    };
    const updates: unknown[] = [];
    const overrideCalls: unknown[][] = [];
    const accountId = "git_0123456789ab" as GitAccountId;
    const client: SecurityClient = {
      getApprovalSettings: async () => structuredClone(settings),
      setApprovalMode: async () => ({}) as never,
      setBotDeviceApprovalMode: async (botId, deviceId, mode) => {
        overrideCalls.push([botId, deviceId, mode]);
        return { botId, deviceId, mode, overrides: [] };
      },
      subscribeEvents: () => () => {},
      botList: async () => ({ bots: structuredClone(bots) }),
      botUpdate: async (params) => {
        updates.push(structuredClone(params));
        bots = bots.map((b) =>
          b.id === params.botId
            ? {
                ...b,
                ...(params.sandbox
                  ? { sandbox: params.sandbox as Bot["sandbox"] }
                  : {}),
                ...(params.allowedDevices
                  ? {
                      allowedDevices:
                        params.allowedDevices as Bot["allowedDevices"],
                    }
                  : {}),
                ...(params.repos
                  ? { repos: params.repos as Bot["repos"] }
                  : {}),
              }
            : b,
        );
        settings = {
          ...settings,
          bots: bots.map((b) => ({
            id: b.id,
            name: b.name,
            avatar: b.avatar,
            sandboxMode: b.sandbox.mode,
            allowedDevices: b.allowedDevices,
          })),
        };
        const updatedBot = bots.find((b) => b.id === params.botId) as Bot;
        return { bot: updatedBot };
      },
      gitAccountList: async () => ({
        accounts: [
          {
            id: accountId,
            provider: "github",
            baseUrl: "https://github.com",
            label: "GitHub",
            username: "sarel",
            status: "connected",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
      gitRepos: async () => ({
        repos: [
          {
            accountId,
            provider: "github",
            baseUrl: "https://github.com",
            owner: "BokyApps",
            name: "BokyBot",
            fullName: "BokyApps/BokyBot",
            private: true,
            defaultBranch: "main",
            htmlUrl: "https://github.com/BokyApps/BokyBot",
            cloneUrl: "https://github.com/BokyApps/BokyBot.git",
          },
        ],
        hasMore: false,
      }),
      request: (async (method: string, params?: { path?: string }) => {
        if (method === "brain.approval.get") {
          return {
            brain: {
              kind: "harness",
              runtimeId: "codex",
              accountId: "default",
              model: "gpt-6.3-astra",
            },
          };
        }
        return {
          path: params?.path ?? "/",
          parent: null,
          entries: [],
          truncated: false,
        };
      }) as NonNullable<SecurityClient["request"]>,
    };

    // Deep-link from Bot Settings should auto-expand Sol's card.
    requestSecurityBot(sol);
    const view = rtl.render(
      <SecurityApprovalsPanel client={client} owner devices={ownedDevices} />,
    );
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const q = rtl.within(view.container);

    // Approval brain summary + Antigravity ToS note are rendered.
    expect(q.getByRole("heading", { name: "Approval brain" })).toBeTruthy();
    expect(
      q.getByText(/Codex · Default account · gpt-6\.3-astra/),
    ).toBeTruthy();
    expect(q.getByText(/Terms of Service/)).toBeTruthy();

    // Sol is expanded automatically via deep-link and starts Sandboxed (Always Yolo).
    expect(
      q
        .getByRole("button", { name: "Close Sol security" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(q.getByText(/Sandboxed bots always run in Yolo mode/)).toBeTruthy();

    // Switch Sol to Folders, add a folder (read-only), add a repo, and widen via confirmation.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("radio", { name: /Folders/ }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Folder"), {
        target: { value: "/home/sarel/work" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add folder" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add repository" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByPlaceholderText(/owner\/repo/i), {
        target: { value: "BokyApps/BokyBot" },
      });
    });
    await rtl.act(async () => {
      const addButtons = q.getAllByRole("button", {
        name: /^Add$/,
      });
      rtl.fireEvent.click(addButtons.at(-1) as HTMLElement);
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save changes" }));
    });
    // Widening asks for confirmation first.
    expect(updates).toHaveLength(0);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Let it reach them" }));
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      botId: sol,
      sandbox: {
        mode: "scoped",
        paths: [{ device: devbox, path: "/home/sarel/work", ro: true }],
      },
      repos: [
        expect.objectContaining({
          owner: "BokyApps",
          name: "BokyBot",
          permission: "branch_pr",
        }),
      ],
    });
    // Partial patch: allowedDevices was unchanged so it must not be sent.
    expect(updates[0]).not.toHaveProperty("allowedDevices");

    // Switch Sol to Full access, allow Devbox: before saving, live approval pills stay hidden
    // with a prompt to save first so Reset never leaves orphaned overrides.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("radio", { name: /Full access/ }));
    });
    const solCard = view.container.querySelector(
      `#security-bot-${sol}`,
    ) as HTMLElement;
    const inSol = rtl.within(solCard);
    await rtl.act(async () => {
      rtl.fireEvent.click(inSol.getByRole("checkbox", { name: /Devbox/ }));
    });
    expect(
      inSol.getAllByText(/Save changes to configure per-device approval modes/)
        .length,
    ).toBeGreaterThan(0);

    await rtl.act(async () => {
      rtl.fireEvent.click(inSol.getByRole("button", { name: "Save changes" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        inSol.getByRole("button", { name: "Give it full access" }),
      );
    });
    await rtl.waitFor(() => {
      expect(
        inSol.getByRole("radiogroup", { name: "Approval mode on Devbox" }),
      ).toBeTruthy();
    });
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({
      botId: sol,
      sandbox: { mode: "host" },
      allowedDevices: [hilda, devbox],
    });

    // After saving, inline per-device approval controls appear for Devbox and save on tap.
    const devboxGroup = inSol.getByRole("radiogroup", {
      name: "Approval mode on Devbox",
    });
    expect(devboxGroup.className).toContain("grid-cols-2");
    expect(devboxGroup.className).toContain("sm:grid-cols-4");
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(devboxGroup).getByRole("radio", { name: "Paranoid" }),
      );
    });
    expect(overrideCalls.at(-1)).toEqual([sol, devbox, "paranoid"]);

    // Mobile friendliness: no fixed pixel widths anywhere in the expanded security editor.
    expect(view.container.innerHTML).not.toMatch(/\bw-\[\d|width:/);
  });

  test("non-owner members see read-only security summary without Configure controls", async () => {
    const h = hub();
    const client: SecurityClient = {
      ...h.client,
      botList: async () => ({ bots: [] }),
      botUpdate: async () => ({ bot: {} as Bot }),
    };
    const view = rtl.render(<SecurityApprovalsPanel client={client} />);
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const q = rtl.within(view.container);
    expect(
      q.queryByRole("button", { name: /Configure .* security/ }),
    ).toBeNull();
  });

  test("botList failure clears stale bot details and reports a fixed error", async () => {
    const h = hub();
    let failBots = false;
    const client: SecurityClient = {
      ...h.client,
      botList: async () => {
        if (failBots) throw new RpcError(ErrorCode.Internal, "raw db error");
        return {
          bots: [
            {
              id: terry,
              userId: "usr_owner0001" as UserId,
              name: "Terry",
              avatar: "preset:boss",
              instructions: "",
              tools: [],
              skills: [],
              allowedDevices: "all",
              visibility: "personal",
              sandbox: { mode: "host" },
              repos: [],
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        };
      },
      botUpdate: async () => ({ bot: {} as Bot }),
    };
    const view = rtl.render(<SecurityApprovalsPanel client={client} owner />);
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const q = rtl.within(view.container);
    expect(
      q.getByRole("button", { name: "Configure Terry security" }),
    ).toBeTruthy();

    failBots = true;
    await h.emit({
      seq: 10,
      ts: 10,
      type: "bot.changed",
      data: { bot: {} as Bot },
    });
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(
      q.queryByRole("button", { name: "Configure Terry security" }),
    ).toBeNull();
    expect(q.getByRole("status").textContent).toBe(
      "Couldn't load full bot access details. Try again.",
    );
    expect(view.container.textContent).not.toContain("raw db error");
  });
});

test("Automatic shows eligible brains and links directly to Brains", async () => {
  const h = hub();
  h.client.request = async (method) => {
    expect(String(method)).toBe("brain.approval.get");
    return { brain: null } as never;
  };
  const q = await mount(h);
  expect(q.getByText(/Automatic .*skips Antigravity/)).toBeTruthy();
  expect(q.getByText(/Google's Terms of Service/)).toBeTruthy();
  expect(q.getByText(/Approval brain reviews high-risk actions/)).toBeTruthy();
  const previous = window.location.hash;
  rtl.fireEvent.click(q.getByRole("button", { name: "Change in Brains" }));
  expect(window.location.hash).toBe("#settings/brains");
  window.location.hash = previous;
});

test("a configured Approval brain is named", async () => {
  const h = hub();
  h.client.request = async () =>
    ({
      brain: {
        kind: "harness",
        runtimeId: "grok",
        accountId: "default",
        model: "grok-4.7",
      },
    }) as never;
  const q = await mount(h);
  expect(q.getByText("Grok · Default account · grok-4.7")).toBeTruthy();
});

test("an unavailable configured Approval brain is labelled as falling back to Automatic", async () => {
  const h = hub();
  h.client.request = async (method) => {
    if (String(method) === "brain.approval.get") {
      return {
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "removed-acct",
        },
      } as never;
    }
    if (String(method) === "brain.list") {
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
            models: [],
          },
        ],
      } as never;
    }
    return {} as never;
  };
  const q = await mount(h);
  await rtl.waitFor(() => {
    expect(
      q.getByText(
        "Claude Code · removed-acct (unavailable — using Automatic fallback)",
      ),
    ).toBeTruthy();
  });
});

test("SecurityApprovalsPanel preserves `this` binding when calling class-based client.request", async () => {
  const h = hub();
  class BoundClient {
    private readonly tag = "bound-ok";
    constructor() {
      Object.assign(this, h.client);
    }
    async request(method: string) {
      if (this?.tag !== "bound-ok") {
        throw new TypeError(
          "Cannot read properties of undefined (reading 'tag')",
        );
      }
      if (method === "brain.approval.get") {
        return { brain: null };
      }
      return { brains: [] };
    }
  }
  h.client = new BoundClient() as unknown as typeof h.client;
  const q = await mount(h);
  await rtl.waitFor(() => {
    expect(q.getByText(/Automatic/)).toBeTruthy();
  });
});

test("SecurityApprovalsPanel displays the chosen Approval model for both harness and API brains, plus Auto (recommended)", async () => {
  // Harness brain with explicit model resolved against brain.list label + model display name.
  const h1 = hub();
  h1.client.request = async (method) => {
    if (String(method) === "brain.approval.get") {
      return {
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "a-work",
          model: "haiku",
        },
      } as never;
    }
    if (String(method) === "brain.list") {
      return {
        brains: [
          {
            id: "harness:claude-code:a-work",
            ref: {
              kind: "harness",
              runtimeId: "claude-code",
              accountId: "a-work",
            },
            label: "Claude Code – Claude Work",
            ready: true,
            models: [{ id: "haiku", label: "Haiku", reasoning: [] }],
          },
        ],
      } as never;
    }
    return {} as never;
  };
  const q1 = await mount(h1);
  await rtl.waitFor(() => {
    expect(q1.getByText("Claude Code – Claude Work · Haiku")).toBeTruthy();
  });

  // API brain with Auto (recommended) model omitted.
  await rtl.act(async () => rtl.cleanup());
  const h2 = hub();
  h2.client.request = async (method) => {
    if (String(method) === "brain.approval.get") {
      return {
        brain: {
          kind: "api",
          providerId: "prv_gemini00001",
        },
      } as never;
    }
    if (String(method) === "brain.list") {
      return {
        brains: [
          {
            id: "api:prv_gemini00001",
            ref: { kind: "api", providerId: "prv_gemini00001" },
            label: "Google Gemini",
            ready: true,
            models: [{ id: "models/gemini-3.5-flash-lite", reasoning: [] }],
          },
        ],
      } as never;
    }
    return {} as never;
  };
  const q2 = await mount(h2);
  await rtl.waitFor(() => {
    expect(q2.getByText("Google Gemini · Auto (recommended)")).toBeTruthy();
  });
});
