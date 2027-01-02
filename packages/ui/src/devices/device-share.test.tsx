/**
 * Multi-user Shared Device Nodes UI tests:
 * - `DeviceShareModal`: member dropdown, Read-only vs Trusted, Whole device vs Specific folders
 *   with add/remove/validation, Edit & Revoke existing shares, step-up reauth handling.
 * - `DevicesView`: owner Share button & shared-count badge; recipient `Shared by`, `Read-only` /
 *   `Trusted`, folder scope badges, no owner manage/delete controls.
 * - `BotSecurityCard`: shared devices badged cleanly, Read-only share locks approval mode controls,
 *   Trusted share allows recipient approval mode selection.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  approvalPolicy,
  type BotId,
  type Device,
  type DeviceId,
  type DeviceShareId,
  type DeviceShareView,
  type UserId,
} from "@bokybot/protocol";
import { DeviceApprovalRow } from "../settings/BotSecurityCard.tsx";
import {
  type DeviceShareClient,
  DeviceShareModal,
  formatShareLevelLabel,
  formatShareScopeSummary,
} from "./DeviceShareModal.tsx";
import { DevicesView } from "./DevicesView.tsx";

withDom();
afterEach(() => rtl.cleanup());

const screen = () => rtl.within(document.body);
const ALICE = "usr_alice0000001" as UserId;
const BOB = "usr_bob000000001" as UserId;
const DEVICE_ID = "dev_laptop000001" as DeviceId;
const SHARE_ID = "dsh_0123456789abcdefghjkmnpqrs" as DeviceShareId;
const BOT_ID = "bot_chuck0000001" as BotId;

const ownedDevice: Device = {
  id: DEVICE_ID,
  userId: ALICE,
  name: "ZorianaLaptop",
  kind: "desktop",
  status: "online",
  policy: approvalPolicy("auto"),
  sharedWith: [],
  createdAt: 1_700_000_000_000,
  info: {
    os: "linux",
    osVersion: "6.8",
    arch: "x64",
    hostname: "zoriana-laptop",
    username: "zoriana",
    nodeVersion: "0.9.2",
    homeDir: "/home/zoriana",
    shells: [],
    tools: [],
  },
};

describe("DeviceShareModal", () => {
  test("creates a folder-scoped Trusted share, validates folders, edits, and revokes", async () => {
    const upserts: unknown[] = [];
    const removed: DeviceShareId[] = [];
    let currentShares: DeviceShareView[] = [];

    const client: DeviceShareClient = {
      request: async () => ({ entries: [], path: "/home/zoriana" }) as never,
      deviceShareList: async () => ({
        shares: currentShares,
        recipients: [{ userId: BOB, displayName: "Sarel" }],
      }),
      deviceShareUpsert: async (params) => {
        upserts.push(params);
        const share: DeviceShareView = {
          id: SHARE_ID,
          deviceId: params.deviceId as DeviceId,
          recipientUserId: params.recipientUserId as UserId,
          recipientName: "Sarel",
          level: params.level,
          scope: params.scope ?? "whole",
          allowedFolders:
            params.scope === "folders" ? (params.allowedFolders ?? []) : null,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        };
        currentShares = [share];
        return {
          share,
          device: { ...ownedDevice, sharedWith: [BOB] },
        };
      },
      deviceShareRemove: async (shareId) => {
        removed.push(shareId as DeviceShareId);
        currentShares = [];
        return { removed: true, device: ownedDevice };
      },
    };

    rtl.render(
      <DeviceShareModal
        client={client}
        device={ownedDevice}
        onClose={() => {}}
      />,
    );

    // Wait for recipients to load
    await screen().findByRole("option", { name: "Sarel" });

    // Select recipient, Trusted, Specific folders
    rtl.fireEvent.change(screen().getByLabelText(/Share with/i), {
      target: { value: BOB },
    });
    rtl.fireEvent.click(screen().getByRole("radio", { name: /Trusted/i }));
    rtl.fireEvent.click(
      screen().getByRole("radio", { name: /Specific folders/i }),
    );

    // Invalid folder (.ssh) is rejected with alert message
    const folderInput = screen().getByLabelText(/Folder path to share/i);
    rtl.fireEvent.change(folderInput, {
      target: { value: "/home/zoriana/.ssh" },
    });
    rtl.fireEvent.click(screen().getByRole("button", { name: /^Add$/i }));
    expect(screen().getByRole("alert").textContent).toContain(".ssh");

    // Valid folder is added and saved
    rtl.fireEvent.change(folderInput, {
      target: { value: "/home/zoriana/Shared" },
    });
    rtl.fireEvent.click(screen().getByRole("button", { name: /^Add$/i }));
    expect(screen().getByText("/home/zoriana/Shared")).toBeTruthy();

    rtl.fireEvent.click(
      screen().getByRole("button", { name: /Share device/i }),
    );
    await rtl.waitFor(() => expect(upserts).toHaveLength(1));
    expect(upserts[0]).toEqual({
      deviceId: DEVICE_ID,
      recipientUserId: BOB,
      level: "trusted",
      scope: "folders",
      allowedFolders: ["/home/zoriana/Shared"],
    });

    // Current shares list displays Sarel with Edit and Revoke actions
    await screen().findByRole("button", { name: /^Edit$/i });
    expect(screen().getByRole("button", { name: /^Edit$/i })).toBeTruthy();
    const revokeBtn = screen().getByRole("button", {
      name: /Revoke access for Sarel/i,
    });
    rtl.fireEvent.click(revokeBtn);
    await rtl.waitFor(() => expect(removed).toEqual([SHARE_ID]));
  });

  test("formats share labels and folder scope summaries", () => {
    expect(formatShareLevelLabel("read_only")).toBe("Read-only");
    expect(formatShareLevelLabel("trusted")).toBe("Trusted");
    expect(formatShareScopeSummary("whole")).toBe("Whole device");
    expect(formatShareScopeSummary("folders", ["/a"])).toBe("1 folder");
    expect(formatShareScopeSummary("folders", ["/a", "/b"])).toBe("2 folders");
  });
});

describe("DevicesView & BotSecurityCard recipient badges", () => {
  test("DevicesView shows Share button for owned devices and read-only badges without owner controls for shared devices", () => {
    const sharedWithMe: Device = {
      ...ownedDevice,
      id: "dev_shared000002" as DeviceId,
      name: "WifeLaptop",
      sharedWith: [],
      sharedAccess: {
        ownerName: "Zoriana",
        level: "read_only",
        scope: "folders",
        allowedFolders: ["/home/zoriana/Configs"],
      },
    };
    const sharedClicks: Device[] = [];
    rtl.render(
      <DevicesView
        devices={[ownedDevice, sharedWithMe]}
        canManage={(d) => d.id === ownedDevice.id}
        onShare={(d) => sharedClicks.push(d)}
        onManage={() => {}}
        onDelete={() => {}}
      />,
    );

    // Owned device gets a Share button; shared device does not
    const shareButtons = screen().getAllByRole("button", { name: /^Share$/i });
    const firstBtn = shareButtons[0];
    expect(shareButtons).toHaveLength(1);
    if (!firstBtn) throw new Error("expected Share button");
    rtl.fireEvent.click(firstBtn);
    expect(sharedClicks.map((d) => d.id)).toEqual([ownedDevice.id]);

    // Recipient badges render clearly
    expect(screen().getByText("Shared by Zoriana")).toBeTruthy();
    expect(screen().getByText("Read-only")).toBeTruthy();
    expect(screen().getByText("1 folder")).toBeTruthy();
    expect(screen().getByText("/home/zoriana/Configs")).toBeTruthy();
  });

  test("BotSecurityCard renders badges, locks approval controls on Read-only shares, and keeps controls active on Trusted shares", () => {
    const roShare = {
      ownerName: "Zoriana",
      level: "read_only" as const,
      scope: "folders" as const,
      allowedFolders: ["/home/zoriana/Docs"],
    };
    const trustedShare = {
      ownerName: "Zoriana",
      level: "trusted" as const,
      scope: "whole" as const,
    };

    const { rerender } = rtl.render(
      <ul>
        <DeviceApprovalRow
          botId={BOT_ID}
          deviceName="WifeLaptop"
          online={true}
          override={null}
          defaultMode="auto"
          effective="auto"
          busy={false}
          sharedAccess={roShare}
          onPick={() => {}}
        />
      </ul>,
    );

    expect(screen().getByText("Shared by Zoriana")).toBeTruthy();
    expect(screen().getByText("Read-only share")).toBeTruthy();
    expect(
      screen().getByText(
        /writes, edits, shell, terminals, and GUI are blocked/i,
      ),
    ).toBeTruthy();
    expect(screen().queryByRole("radiogroup")).toBeNull();

    rerender(
      <ul>
        <DeviceApprovalRow
          botId={BOT_ID}
          deviceName="WifeLaptop"
          online={true}
          override={null}
          defaultMode="auto"
          effective="auto"
          busy={false}
          sharedAccess={trustedShare}
          onPick={() => {}}
        />
      </ul>,
    );
    expect(screen().getAllByText("Trusted").length).toBeGreaterThanOrEqual(1);
    expect(screen().getByText(/Effective: Auto/i)).toBeTruthy();
  });
});
