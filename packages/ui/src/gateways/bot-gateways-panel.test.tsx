/**
 * UI tests for Per-Bot Messaging Gateways (`BotGatewaysPanel`, `GatewayForm`,
 * `GatewayBindingCard`, `WhatsAppQrCard`, `AllowlistEditor`, `BlockedAttemptsCard`),
 * covering create/test/rotate/unpair/delete, live WhatsApp QR pairing, allowlist + wildcard
 * guard, 1-click blocked ID discovery, cross-bot Connectors mode, and no nested `<form>`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  type BotGatewayId,
  type BotGatewayView,
  BotId,
  type Event,
  type GatewayBlockedAttemptView,
  type GatewayQrResult,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { AllowlistEditor } from "./AllowlistEditor.tsx";
import { BlockedAttemptsCard } from "./BlockedAttemptsCard.tsx";
import {
  BotGatewaysPanel,
  type BotGatewaysPanelClient,
} from "./BotGatewaysPanel.tsx";
import { WhatsAppQrCard } from "./WhatsAppQrCard.tsx";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const T0 = 1_791_000_000_000;
const BOSS = BotId.parse("bot_boss000001");
const CODER = BotId.parse("bot_coder00001");
const GW_TG = "bgw_tg00000001" as BotGatewayId;
const GW_WA = "bgw_wa00000001" as BotGatewayId;
const SAMPLE_QR_DATA_URL =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==";

const bots: Bot[] = [
  { ...f.boss, id: BOSS, name: "Boss" },
  { ...f.boss, id: CODER, name: "Coder", primary: undefined },
];

function makeGateway(over: Partial<BotGatewayView> = {}): BotGatewayView {
  return {
    id: GW_TG,
    userId: f.ids.owner,
    botId: BOSS,
    platform: "telegram",
    label: "Family Telegram",
    enabled: true,
    status: "connected",
    hasCredentials: true,
    authHint: "••••9a1f",
    accountLabel: "@family_bot",
    config: { platform: "telegram", pollTimeoutSec: 30 },
    chatMode: "dm_only",
    groupTriggerMode: "mention_or_reply",
    allowedSenders: ["111222333"],
    approverSenders: ["111222333"],
    allowedGroups: [],
    readScopes: [],
    forwardOwnerReplies: true,
    allowPrivateHost: false,
    qrAvailable: false,
    qrUpdatedAt: null,
    qrExpiresAt: null,
    blockedCount: 0,
    threadCount: 1,
    lastConnectedAt: T0,
    lastMessageAt: T0,
    lastError: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function fakeGatewayClient(
  initial: BotGatewayView[] = [],
  options: {
    qr?: Partial<Record<BotGatewayId, GatewayQrResult>>;
    blocked?: Partial<Record<BotGatewayId, GatewayBlockedAttemptView[]>>;
  } = {},
) {
  let gateways = [...initial];
  const qrState: Partial<Record<BotGatewayId, GatewayQrResult>> = {
    ...(options.qr ?? {}),
  };
  const blockedState: Partial<
    Record<BotGatewayId, GatewayBlockedAttemptView[]>
  > = { ...(options.blocked ?? {}) };
  const listeners = new Set<(e: Event) => void>();
  const calls: [string, unknown][] = [];

  const client: BotGatewaysPanelClient = {
    user: { ...f.owner, id: f.ids.owner } as NonNullable<
      BotGatewaysPanelClient["user"]
    >,
    botList: (async () => ({ bots })) as never,
    subscribeEvents: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    gatewayList: async (botId) => {
      calls.push(["gateway.list", { botId }]);
      return {
        gateways: botId
          ? gateways.filter((g) => g.botId === botId)
          : [...gateways],
      };
    },
    gatewayCreate: async (input) => {
      calls.push(["gateway.create", input]);
      const id =
        input.config.platform === "whatsapp"
          ? GW_WA
          : (`bgw_${gateways.length + 1}` as BotGatewayId);
      const created = makeGateway({
        id,
        botId: input.botId as BotId,
        platform: input.config.platform,
        label: input.label,
        enabled: input.enabled ?? true,
        status: input.config.platform === "whatsapp" ? "qr_ready" : "connected",
        hasCredentials: input.config.platform !== "whatsapp",
        authHint: input.config.platform === "whatsapp" ? null : "••••abcd",
        accountLabel: input.config.platform === "whatsapp" ? null : "@new_bot",
        config: input.config,
        chatMode: input.chatMode ?? "dm_only",
        groupTriggerMode: input.groupTriggerMode ?? "mention_or_reply",
        allowedSenders: [...(input.allowedSenders ?? [])],
        approverSenders: [...(input.approverSenders ?? [])],
        allowedGroups: [...(input.allowedGroups ?? [])],
        readScopes: [...(input.readScopes ?? [])],
        forwardOwnerReplies: input.forwardOwnerReplies ?? true,
        allowPrivateHost: input.allowPrivateHost ?? false,
        qrAvailable: input.config.platform === "whatsapp",
      });
      gateways = [...gateways, created];
      if (created.platform === "whatsapp") {
        qrState[created.id] = {
          gatewayId: created.id,
          status: "qr_ready",
          qrSvgDataUrl: SAMPLE_QR_DATA_URL,
          updatedAt: T0,
          expiresAt: T0 + 20_000,
        };
      }
      return { gateway: created };
    },
    gatewayUpdate: async (input) => {
      calls.push(["gateway.update", input]);
      const cur = gateways.find((g) => g.id === input.id);
      if (!cur) throw new Error("not found");
      const next: BotGatewayView = {
        ...cur,
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.chatMode !== undefined ? { chatMode: input.chatMode } : {}),
        ...(input.groupTriggerMode !== undefined
          ? { groupTriggerMode: input.groupTriggerMode }
          : {}),
        ...(input.allowedSenders !== undefined
          ? { allowedSenders: [...input.allowedSenders] }
          : {}),
        ...(input.approverSenders !== undefined
          ? { approverSenders: [...input.approverSenders] }
          : {}),
        ...(input.allowedGroups !== undefined
          ? { allowedGroups: [...input.allowedGroups] }
          : {}),
        ...(input.readScopes !== undefined
          ? { readScopes: [...input.readScopes] }
          : {}),
        ...(input.forwardOwnerReplies !== undefined
          ? { forwardOwnerReplies: input.forwardOwnerReplies }
          : {}),
        ...(input.allowPrivateHost !== undefined
          ? { allowPrivateHost: input.allowPrivateHost }
          : {}),
      };
      gateways = gateways.map((g) => (g.id === next.id ? next : g));
      return { gateway: next };
    },
    gatewayRotateCredentials: async (input) => {
      calls.push(["gateway.rotateCredentials", input]);
      const cur = gateways.find((g) => g.id === input.id);
      if (!cur) throw new Error("not found");
      const next: BotGatewayView = {
        ...cur,
        hasCredentials: true,
        authHint: "••••NEW1",
      };
      gateways = gateways.map((g) => (g.id === next.id ? next : g));
      return { gateway: next };
    },
    gatewayClearCredentials: async (id) => {
      calls.push(["gateway.clearCredentials", { id }]);
      const cur = gateways.find((g) => g.id === id);
      if (!cur) throw new Error("not found");
      const next: BotGatewayView = {
        ...cur,
        hasCredentials: false,
        authHint: null,
        status: "disconnected",
        enabled: false,
        accountLabel: null,
      };
      gateways = gateways.map((g) => (g.id === next.id ? next : g));
      return { gateway: next };
    },
    gatewayDelete: async (id) => {
      calls.push(["gateway.delete", { id }]);
      gateways = gateways.filter((g) => g.id !== id);
      return { ok: true as const };
    },
    gatewayTest: async (input) => {
      calls.push(["gateway.test", input]);
      return { ok: true, accountLabel: "@tested_bot", latencyMs: 35 };
    },
    gatewayConnect: async (id) => {
      calls.push(["gateway.connect", { id }]);
      const cur = gateways.find((g) => g.id === id);
      if (!cur) throw new Error("not found");
      const next: BotGatewayView = {
        ...cur,
        enabled: true,
        status: cur.platform === "whatsapp" ? "qr_ready" : "connected",
        qrAvailable: cur.platform === "whatsapp",
      };
      gateways = gateways.map((g) => (g.id === next.id ? next : g));
      return { gateway: next };
    },
    gatewayDisconnect: async (id) => {
      calls.push(["gateway.disconnect", { id }]);
      const cur = gateways.find((g) => g.id === id);
      if (!cur) throw new Error("not found");
      const next: BotGatewayView = {
        ...cur,
        enabled: false,
        status: "disconnected",
        qrAvailable: false,
      };
      gateways = gateways.map((g) => (g.id === next.id ? next : g));
      return { gateway: next };
    },
    gatewayQr: async (id) => {
      calls.push(["gateway.qr", { id }]);
      return (
        qrState[id] ?? {
          gatewayId: id,
          status: "qr_ready",
          qrSvgDataUrl: SAMPLE_QR_DATA_URL,
          updatedAt: T0,
          expiresAt: T0 + 20_000,
        }
      );
    },
    gatewayBlockedList: async (id) => {
      calls.push(["gateway.blocked.list", { id }]);
      return { blocked: blockedState[id] ?? [] };
    },
    gatewayBlockedClear: async (id) => {
      calls.push(["gateway.blocked.clear", { id }]);
      const count = blockedState[id]?.length ?? 0;
      blockedState[id] = [];
      return { cleared: count };
    },
  };

  const emit = (event: Event) => {
    for (const fn of [...listeners]) fn(event);
  };

  return { client, calls, emit, qrState };
}

describe("BotGatewaysPanel", () => {
  test("creates a Telegram gateway with draft test, allowlist validation, and zero <form> nesting", async () => {
    const { client, calls } = fakeGatewayClient([]);
    const view = rtl.render(
      <BotGatewaysPanel botId={BOSS} botName="Boss" client={client} />,
    );
    const q = rtl.within(view.container);

    await rtl.waitFor(() =>
      expect(q.getByText(/No messaging gateways configured yet/i)).toBeTruthy(),
    );

    // Must never render a <form> element so BotConfig.tsx embeds cleanly.
    expect(view.container.querySelector("form")).toBeNull();

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add gateway" }));
    });
    expect(view.container.querySelector("form")).toBeNull();

    // Inputs use text-base (16px) to avoid mobile auto-zoom and buttons have min-h-11.
    const labelInput = q.getByLabelText("Gateway label") as HTMLInputElement;
    expect(labelInput.className).toContain("text-base");
    expect(labelInput.className).toContain("min-h-11");

    const tokenInput = q.getByLabelText("Telegram Bot Token");
    await rtl.act(async () => {
      rtl.fireEvent.change(labelInput, { target: { value: "Boss TG" } });
      rtl.fireEvent.change(tokenInput, {
        target: { value: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef" },
      });
    });

    // Rejects wildcard "*" in sender allowlist
    const senderInput = q.getByLabelText("Add allowed sender ID");
    await rtl.act(async () => {
      rtl.fireEvent.change(senderInput, { target: { value: "*" } });
      rtl.fireEvent.click(q.getByRole("button", { name: "Add sender" }));
    });
    expect(q.getByRole("alert").textContent).toContain("Wildcard '*'");

    // Add valid sender and approver
    await rtl.act(async () => {
      rtl.fireEvent.change(senderInput, { target: { value: "987654321" } });
      rtl.fireEvent.click(q.getByRole("button", { name: "Add sender" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Allow all senders to approve" }),
      );
    });

    // Draft test connection
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test connection" }));
    });
    expect(q.getByRole("status").textContent).toContain("@tested_bot");

    // Create gateway
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Create & Connect" }));
    });

    await rtl.waitFor(() => expect(q.getByText("Boss TG")).toBeTruthy());
    expect(q.getByText("Connected")).toBeTruthy();
    expect(calls.some(([m]) => m === "gateway.create")).toBe(true);
    view.unmount();
  });

  test("WhatsApp QR pairing renders live SVG data URL and updates to Connected on gateway.changed", async () => {
    const { client, emit } = fakeGatewayClient([]);
    const view = rtl.render(
      <BotGatewaysPanel botId={BOSS} botName="Boss" client={client} />,
    );
    const q = rtl.within(view.container);
    await rtl.waitFor(() =>
      expect(q.getByRole("button", { name: "Add gateway" })).toBeTruthy(),
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add gateway" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "WhatsApp" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Create & Generate QR" }),
      );
    });

    await rtl.waitFor(() => {
      const img = q.getByAltText(
        "WhatsApp pairing QR code",
      ) as HTMLImageElement;
      expect(img.src).toBe(SAMPLE_QR_DATA_URL);
    });

    // Simulate live gateway.changed event after phone scans QR
    await rtl.act(async () => {
      emit({
        type: "gateway.changed",
        seq: 100,
        ts: T0 + 1000,
        data: {
          gateway: makeGateway({
            id: GW_WA,
            platform: "whatsapp",
            label: "WhatsApp Gateway",
            status: "connected",
            hasCredentials: true,
            accountLabel: "+1 555 0100",
            qrAvailable: false,
          }),
        },
      } as Event);
    });

    await rtl.waitFor(() => {
      expect(q.getByText("Connected")).toBeTruthy();
      expect(q.getByText(/Account: \+1 555 0100/)).toBeTruthy();
    });
    expect(q.queryByAltText("WhatsApp pairing QR code")).toBeNull();
    view.unmount();
  });

  test("1-click Recent blocked IDs quick-allow adds sender and group, and Clear empties the list", async () => {
    const gw = makeGateway({ blockedCount: 2 });
    const blocked: GatewayBlockedAttemptView[] = [
      {
        id: "blk_1",
        gatewayId: GW_TG,
        senderId: "555000111",
        senderLabel: "Sarel Phone",
        externalChatId: "555000111",
        chatLabel: "Sarel Phone",
        chatKind: "dm",
        reason: "sender_not_allowed",
        attemptCount: 2,
        lastSeenAt: T0,
      },
      {
        id: "blk_2",
        gatewayId: GW_TG,
        senderId: "555000111",
        senderLabel: "Sarel Phone",
        externalChatId: "-100999888",
        chatLabel: "Household Group",
        chatKind: "group",
        reason: "groups_disabled",
        attemptCount: 1,
        lastSeenAt: T0,
      },
    ];
    const { client, calls } = fakeGatewayClient([gw], {
      blocked: { [GW_TG]: blocked },
    });
    const view = rtl.render(
      <BotGatewaysPanel botId={BOSS} botName="Boss" client={client} />,
    );
    const q = rtl.within(view.container);

    await rtl.waitFor(() =>
      expect(q.getByText("Recent blocked IDs")).toBeTruthy(),
    );
    expect(q.getAllByText(/555000111/).length).toBeGreaterThan(0);
    expect(q.getByText(/Household Group/)).toBeTruthy();

    const [allowSenderBtn] = q.getAllByRole("button", {
      name: "+ Allow sender",
    });
    expect(allowSenderBtn).toBeDefined();
    await rtl.act(async () => {
      if (allowSenderBtn) rtl.fireEvent.click(allowSenderBtn);
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "+ Allow group" }));
    });

    const updates = calls.filter(([m]) => m === "gateway.update");
    expect(updates.length).toBe(2);
    expect(updates[0]?.[1]).toEqual({
      id: GW_TG,
      allowedSenders: ["111222333", "555000111"],
    });
    expect(updates[1]?.[1]).toEqual({
      id: GW_TG,
      chatMode: "allowed_groups",
      allowedGroups: [{ chatId: "-100999888", label: "Household Group" }],
    });

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Clear" }));
    });
    expect(q.getByText(/No blocked attempts recorded/i)).toBeTruthy();
    view.unmount();
  });

  test("rotate credentials, clear credentials, delete confirmation, and cross-bot overview mode", async () => {
    const gw = makeGateway({ botId: CODER, label: "Coder TG" });
    const { client, calls } = fakeGatewayClient([gw]);
    const view = rtl.render(<BotGatewaysPanel client={client} owner={true} />);
    const q = rtl.within(view.container);

    await rtl.waitFor(() => expect(q.getByText("Coder TG")).toBeTruthy());
    expect(q.getByText("Bot: Coder")).toBeTruthy();

    // Rotate credentials
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Rotate credentials" }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("New Telegram Bot Token"), {
        target: { value: "999888777:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456" },
      });
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Save new credentials" }),
      );
    });
    await rtl.waitFor(() => expect(q.getByText(/••••NEW1/)).toBeTruthy());

    // Clear credentials requires confirmation
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Clear credentials" }));
    });
    const confirmClearGroup = q.getByRole("group", {
      name: "Confirm clear credentials",
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(confirmClearGroup)
          .getByRole("button", { name: "Clear credentials" }),
      );
    });
    await rtl.waitFor(() => expect(q.getByText("Disconnected")).toBeTruthy());

    // Delete requires confirmation
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Delete" }));
    });
    expect(
      q.getByRole("group", { name: "Confirm delete Coder TG" }),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Delete gateway" }));
    });
    await rtl.waitFor(() => expect(q.queryByText("Coder TG")).toBeNull());
    expect(calls.some(([m]) => m === "gateway.delete")).toBe(true);
    view.unmount();
  });

  test("switching Edit from Gateway A to Gateway B remounts GatewayForm and avoids cross-contamination", async () => {
    const gwA = makeGateway({
      id: "bgw_a" as BotGatewayId,
      label: "Gateway Alpha",
      allowedSenders: ["111111"],
      approverSenders: ["111111"],
      forwardOwnerReplies: true,
    });
    const gwB = makeGateway({
      id: "bgw_b" as BotGatewayId,
      label: "Gateway Beta",
      allowedSenders: ["222222"],
      approverSenders: ["222222"],
      forwardOwnerReplies: false,
    });
    const { client, calls } = fakeGatewayClient([gwA, gwB]);
    const view = rtl.render(
      <BotGatewaysPanel botId={BOSS} botName="Boss" client={client} />,
    );
    const q = rtl.within(view.container);

    await rtl.waitFor(() => expect(q.getByText("Gateway Alpha")).toBeTruthy());

    // Open Edit on Gateway A and modify its label draft
    const editButtons = q.getAllByRole("button", { name: "Edit" });
    await rtl.act(async () => {
      rtl.fireEvent.click(editButtons[0] as HTMLElement);
    });
    const labelInputA = q.getByLabelText("Gateway label") as HTMLInputElement;
    expect(labelInputA.value).toBe("Gateway Alpha");
    await rtl.act(async () => {
      rtl.fireEvent.change(labelInputA, { target: { value: "Dirty Alpha" } });
    });

    // Click Edit on Gateway B without closing the form first
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getAllByRole("button", { name: "Edit" })[1] as HTMLElement,
      );
    });
    const labelInputB = q.getByLabelText("Gateway label") as HTMLInputElement;
    expect(labelInputB.value).toBe("Gateway Beta");
    expect(
      q.getByRole("button", { name: "Remove allowed sender 222222" }),
    ).toBeTruthy();
    expect(
      q.queryByRole("button", { name: "Remove allowed sender 111111" }),
    ).toBeNull();

    // Save Gateway B and assert only Gateway B's state is sent
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save gateway" }));
    });
    const updateCall = calls.find(([m]) => m === "gateway.update");
    expect(updateCall?.[1]).toMatchObject({
      id: "bgw_b",
      label: "Gateway Beta",
      allowedSenders: ["222222"],
      approverSenders: ["222222"],
      forwardOwnerReplies: false,
    });
    view.unmount();
  });

  test("Enter inside GatewayForm, group inputs, and rotation inputs never submits a parent <form>", async () => {
    const gw = makeGateway({
      chatMode: "allowed_groups",
      allowedGroups: [],
    });
    const { client, calls } = fakeGatewayClient([gw]);
    let parentSubmissions = 0;
    const view = rtl.render(
      <form
        onSubmit={(e) => {
          e.preventDefault();
          parentSubmissions += 1;
        }}
      >
        <BotGatewaysPanel botId={BOSS} botName="Boss" client={client} />
      </form>,
    );
    const q = rtl.within(view.container);
    await rtl.waitFor(() =>
      expect(q.getByText("Family Telegram")).toBeTruthy(),
    );

    // Enter inside Edit form label & group inputs must not submit parent form
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Edit" }));
    });
    const labelInput = q.getByLabelText("Gateway label");
    await rtl.act(async () => {
      const notPrevented = rtl.fireEvent.keyDown(labelInput, { key: "Enter" });
      expect(notPrevented).toBe(false);
    });

    const groupIdInput = q.getByLabelText("Allowed group ID");
    await rtl.act(async () => {
      rtl.fireEvent.change(groupIdInput, { target: { value: "-100123456" } });
      const notPrevented = rtl.fireEvent.keyDown(groupIdInput, {
        key: "Enter",
      });
      expect(notPrevented).toBe(false);
    });
    expect(q.getByText("-100123456")).toBeTruthy();

    // Enter inside rotation input triggers rotate and does not submit parent form
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Rotate credentials" }),
      );
    });
    const rotInput = q.getByLabelText("New Telegram Bot Token");
    await rtl.act(async () => {
      rtl.fireEvent.change(rotInput, {
        target: { value: "999888777:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456" },
      });
      const notPrevented = rtl.fireEvent.keyDown(rotInput, { key: "Enter" });
      expect(notPrevented).toBe(false);
    });
    await rtl.waitFor(() =>
      expect(calls.some(([m]) => m === "gateway.rotateCredentials")).toBe(true),
    );
    expect(parentSubmissions).toBe(0);
    view.unmount();
  });

  test("WhatsApp AllowlistEditor normalizes bare phone digits to @s.whatsapp.net and keeps JIDs intact", async () => {
    let senders: string[] = [];
    let approvers: string[] = [];
    const view = rtl.render(
      <AllowlistEditor
        platform="whatsapp"
        chatMode="dm_only"
        groupTriggerMode="mention_or_reply"
        allowedSenders={senders}
        approverSenders={approvers}
        allowedGroups={[]}
        readScopes={[]}
        onChatModeChange={() => {}}
        onGroupTriggerModeChange={() => {}}
        onAllowedSendersChange={(next) => {
          senders = next;
        }}
        onApproverSendersChange={(next) => {
          approvers = next;
        }}
        onAllowedGroupsChange={() => {}}
        onReadScopesChange={() => {}}
      />,
    );
    const q = rtl.within(view.container);

    // Chat-mode radio name is scoped via useId(), not hardcoded.
    const dmRadio = q.getByLabelText(
      "Direct messages only",
    ) as HTMLInputElement;
    expect(dmRadio.name).not.toBe("gateway-chat-mode");
    expect(dmRadio.name.length).toBeGreaterThan(0);

    const senderInput = q.getByLabelText("Add allowed sender ID");
    await rtl.act(async () => {
      rtl.fireEvent.change(senderInput, { target: { value: "+15551234567" } });
      rtl.fireEvent.click(q.getByRole("button", { name: "Add sender" }));
    });
    expect(senders).toEqual(["15551234567@s.whatsapp.net"]);

    await rtl.act(async () => {
      rtl.fireEvent.change(senderInput, { target: { value: "99887766@lid" } });
      rtl.fireEvent.click(q.getByRole("button", { name: "Add sender" }));
    });
    expect(senders).toEqual(["99887766@lid"]);

    const approverInput = q.getByLabelText("Add approver sender ID");
    await rtl.act(async () => {
      rtl.fireEvent.change(approverInput, { target: { value: "15559876543" } });
      rtl.fireEvent.click(q.getByRole("button", { name: "Add approver" }));
    });
    expect(approvers).toEqual(["15559876543@s.whatsapp.net"]);
    view.unmount();
  });

  test("ntfy disables remote approvals in AllowlistEditor and BlockedAttemptsCard, and non-ntfy confirms approver ID", async () => {
    const ntfyView = rtl.render(
      <AllowlistEditor
        platform="ntfy"
        chatMode="dm_only"
        groupTriggerMode="mention_or_reply"
        allowedSenders={["owner"]}
        approverSenders={[]}
        allowedGroups={[]}
        readScopes={[]}
        onChatModeChange={() => {}}
        onGroupTriggerModeChange={() => {}}
        onAllowedSendersChange={() => {}}
        onApproverSendersChange={() => {}}
        onAllowedGroupsChange={() => {}}
        onReadScopesChange={() => {}}
      />,
    );
    const nq = rtl.within(ntfyView.container);
    expect(
      nq.getByText(
        /Remote approvals are disabled for ntfy because ntfy does not verify sender identities/i,
      ),
    ).toBeTruthy();
    expect(nq.queryByLabelText("Add approver sender ID")).toBeNull();
    expect(
      nq.queryByRole("button", { name: "Allow all senders to approve" }),
    ).toBeNull();
    ntfyView.unmount();

    const blockedItem: GatewayBlockedAttemptView = {
      id: "blk_apr",
      gatewayId: GW_WA,
      senderId: "15550009999@s.whatsapp.net",
      senderLabel: "Mom",
      externalChatId: "15550009999@s.whatsapp.net",
      chatLabel: "Mom",
      chatKind: "dm",
      reason: "approver_not_allowed",
      attemptCount: 1,
      lastSeenAt: T0,
    };

    const ntfyBlocked = rtl.render(
      <BlockedAttemptsCard
        platform="ntfy"
        blocked={[blockedItem]}
        allowedSenders={[]}
        approverSenders={[]}
        allowedGroupIds={[]}
        onRefresh={() => {}}
        onClear={() => {}}
        onAllowSender={() => {}}
        onAllowGroup={() => {}}
        onAllowApprover={() => {}}
      />,
    );
    expect(
      rtl
        .within(ntfyBlocked.container)
        .queryByRole("button", { name: "+ Allow approver" }),
    ).toBeNull();
    ntfyBlocked.unmount();

    let granted: string | undefined;
    const waBlocked = rtl.render(
      <BlockedAttemptsCard
        platform="whatsapp"
        blocked={[blockedItem]}
        allowedSenders={[blockedItem.senderId]}
        approverSenders={[]}
        allowedGroupIds={[]}
        onRefresh={() => {}}
        onClear={() => {}}
        onAllowSender={() => {}}
        onAllowGroup={() => {}}
        onAllowApprover={(id) => {
          granted = id;
        }}
      />,
    );
    const wq = rtl.within(waBlocked.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(wq.getByRole("button", { name: "+ Allow approver" }));
    });
    expect(granted).toBeUndefined();
    const confirmBox = wq.getByRole("group", {
      name: "Confirm approver 15550009999@s.whatsapp.net",
    });
    expect(confirmBox.textContent).toContain("15550009999@s.whatsapp.net");
    expect(confirmBox.textContent).toContain("Display names can be spoofed");

    await rtl.act(async () => {
      rtl.fireEvent.click(
        wq.getByRole("button", { name: "Grant approver rights" }),
      );
    });
    expect(granted).toBe("15550009999@s.whatsapp.net");
    waBlocked.unmount();
  });

  test("GatewayForm edit mode sends draft config and allowPrivateHost on Test connection and create defaults forwardOwnerReplies to false", async () => {
    const matrixGw = makeGateway({
      id: "bgw_mx" as BotGatewayId,
      platform: "matrix",
      label: "Home Matrix",
      config: { platform: "matrix", homeserverUrl: "https://old.example.org" },
      allowPrivateHost: false,
    });
    const { client, calls } = fakeGatewayClient([matrixGw]);
    const view = rtl.render(
      <BotGatewaysPanel botId={BOSS} botName="Boss" client={client} />,
    );
    const q = rtl.within(view.container);
    await rtl.waitFor(() => expect(q.getByText("Home Matrix")).toBeTruthy());

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Edit" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Matrix Homeserver URL"), {
        target: { value: "https://new.local.example" },
      });
      rtl.fireEvent.click(
        q.getByLabelText(/Allow private\/local network host/i),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test connection" }));
    });

    const testCall = calls.find(([m]) => m === "gateway.test");
    expect(testCall?.[1]).toEqual({
      id: "bgw_mx",
      config: {
        platform: "matrix",
        homeserverUrl: "https://new.local.example",
      },
      allowPrivateHost: true,
    });

    // Cancel and open create form to verify forwardOwnerReplies defaults to false
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add gateway" }));
    });
    const fwd = q.getByLabelText(
      "Forward your Hub chat replies back to this gateway",
    ) as HTMLInputElement;
    expect(fwd.checked).toBe(false);
    view.unmount();
  });

  test("WhatsAppQrCard auto-updates to expired state when expiresAt passes while idle", async () => {
    const now = Date.now();
    const qr: GatewayQrResult = {
      gatewayId: GW_WA,
      status: "qr_ready",
      qrSvgDataUrl: SAMPLE_QR_DATA_URL,
      updatedAt: now,
      expiresAt: now + 60,
    };
    const view = rtl.render(
      <WhatsAppQrCard
        status="qr_ready"
        accountLabel={null}
        qr={qr}
        onRefreshQr={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    expect(q.getByRole("status").textContent).toContain("Expires at");

    await rtl.waitFor(
      () => {
        expect(q.getByRole("status").textContent).toContain(
          "This QR code expired",
        );
      },
      { timeout: 1000 },
    );
    view.unmount();
  });

  test("AllowlistEditor and BlockedAttemptsCard clearly explain direct-Hub trust for Telegram vs tainted ntfy", () => {
    const tgView = rtl.render(
      <div>
        <AllowlistEditor
          platform="telegram"
          chatMode="dm_only"
          groupTriggerMode="mention_or_reply"
          allowedSenders={["123456789"]}
          approverSenders={[]}
          allowedGroups={[]}
          readScopes={[]}
          onChatModeChange={() => {}}
          onGroupTriggerModeChange={() => {}}
          onAllowedSendersChange={() => {}}
          onApproverSendersChange={() => {}}
          onAllowedGroupsChange={() => {}}
          onReadScopesChange={() => {}}
        />
        <BlockedAttemptsCard
          platform="telegram"
          blocked={[]}
          allowedSenders={[]}
          approverSenders={[]}
          allowedGroupIds={[]}
          onRefresh={() => {}}
          onClear={() => {}}
          onAllowSender={() => {}}
          onAllowGroup={() => {}}
          onAllowApprover={() => {}}
        />
      </div>,
    );
    expect(tgView.container.textContent).toContain(
      "same direct-Hub trust as chatting in BokyBot",
    );
    expect(tgView.container.textContent).toContain(
      "Approved Telegram user IDs run untainted",
    );
    expect(tgView.container.textContent).toContain(
      "Allowing a Telegram sender grants them direct-Hub (untainted) trust.",
    );
    tgView.unmount();

    const ntfyView = rtl.render(
      <AllowlistEditor
        platform="ntfy"
        chatMode="dm_only"
        groupTriggerMode="mention_or_reply"
        allowedSenders={[]}
        approverSenders={[]}
        allowedGroups={[]}
        readScopes={[]}
        onChatModeChange={() => {}}
        onGroupTriggerModeChange={() => {}}
        onAllowedSendersChange={() => {}}
        onApproverSendersChange={() => {}}
        onAllowedGroupsChange={() => {}}
        onReadScopesChange={() => {}}
      />,
    );
    expect(ntfyView.container.textContent).toContain(
      "Gateway turns run tainted.",
    );
    ntfyView.unmount();
  });
});
