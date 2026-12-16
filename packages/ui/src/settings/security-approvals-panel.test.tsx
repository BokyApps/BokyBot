/**
 * Settings → Security and Approvals (decisions.md 2026-12-16): the default mode, per-bot,
 * per-device overrides for full-access bots, instant saves and live sync.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ApprovalSettings } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type ApprovalMode,
  type BotId,
  type DeviceId,
  ErrorCode,
  type Event,
  RpcError,
} from "@bokybot/protocol";
import { SANDBOXED_ALWAYS_YOLO } from "./approval-modes.ts";
import {
  devicesFor,
  SecurityApprovalsPanel,
  type SecurityClient,
} from "./SecurityApprovalsPanel.tsx";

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
});

test("Automatic shows eligible brains and links directly to Brains",async()=>{
  const h=hub();
  h.client.request=async method=>{
    expect(method).toBe("brain.approval.get");
    return {brain:null} as never;
  };
  const q=await mount(h);
  expect(q.getByText(/Automatic .*skips Antigravity/)).toBeTruthy();
  expect(q.getByText(/Google's Terms of Service/)).toBeTruthy();
  expect(q.getByText(/Approval brain reviews high-risk actions/)).toBeTruthy();
  const previous=window.location.hash;
  rtl.fireEvent.click(q.getByRole("button",{name:"Change in Brains"}));
  expect(window.location.hash).toBe("#settings/brains");
  window.location.hash=previous;
});

test("a configured Approval brain is named",async()=>{
  const h=hub();
  h.client.request=async()=>({brain:{kind:"harness",runtimeId:"grok",accountId:"default",model:"grok-4.7"}} as never);
  const q=await mount(h);
  expect(q.getByText("Grok · Default account · grok-4.7")).toBeTruthy();
});
