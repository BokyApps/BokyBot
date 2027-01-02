import { describe, expect, test } from "bun:test";
import type { Bot, Device, DeviceId, UserId } from "@bokybot/protocol";
import { hubRuntimeFolders, hubSendFolders } from "./folders.ts";

const HUB = "dev_hub" as DeviceId;
const OWNER = "usr_owner" as UserId;
const MEMBER = "usr_member" as UserId;

/** The Hub's device: the owner's, shared with whoever `sharedWith` names. */
const hub = (sharedWith: UserId[] = []) => ({
  deviceId: HUB as DeviceId | undefined,
  getAccessible: (userId: UserId, id: DeviceId) =>
    id === HUB && (userId === OWNER || sharedWith.includes(userId))
      ? ({ id: HUB, userId: OWNER } as Device)
      : null,
});
const bot = (
  allowedDevices: Bot["allowedDevices"] = "all",
): Pick<Bot, "id" | "allowedDevices" | "sandbox"> => ({
  id: "bot_helper" as Bot["id"],
  allowedDevices,
  sandbox: {
    mode: "scoped",
    paths: [
      { device: HUB, path: "/home/owner/bots/helper", ro: false },
      { device: HUB, path: "/home/owner/notes", ro: true },
      { device: "dev_laptop" as DeviceId, path: "/home/owner/x", ro: false },
    ],
  } as Bot["sandbox"],
});

describe("runtime folders on the Hub's own device (DF-35)", () => {
  test("the owner's run gets the bot's writable Hub folders", () => {
    expect(hubRuntimeFolders(hub(), OWNER, bot())).toEqual({
      deviceId: HUB,
      cwd: "/home/owner/bots/helper",
      roots: ["/home/owner/bots/helper"],
    });
  });

  test("a member using a shared bot gets no folders when the Hub's device is not shared with them (INV-04)", () => {
    expect(hubRuntimeFolders(hub(), MEMBER, bot())).toBeNull();
    expect(hubRuntimeFolders(hub([MEMBER]), MEMBER, bot())).not.toBeNull();
  });

  test("a bot not allowed on the Hub's device gets no folders, even for its owner (INV-12)", () => {
    expect(
      hubRuntimeFolders(hub(), OWNER, bot(["dev_laptop" as DeviceId])),
    ).toBeNull();
    expect(hubRuntimeFolders(hub(), OWNER, bot([HUB]))).not.toBeNull();
  });

  test("a delegation or handoff whose run excludes the Hub's device gets no folders, though the bot allows it (INV-16)", () => {
    expect(
      hubRuntimeFolders(hub(), OWNER, bot("all"), ["dev_laptop" as DeviceId]),
    ).toBeNull();
    expect(hubRuntimeFolders(hub(), OWNER, bot("all"), [HUB])).not.toBeNull();
  });

  test("a Hub node with a sandboxed ceiling still receives folders now that sandboxing is off", () => {
    expect(
      hubRuntimeFolders({ ...hub(), ceiling: () => "sandboxed" }, OWNER, bot()),
    ).not.toBeNull();
    expect(
      hubRuntimeFolders({ ...hub(), ceiling: () => "scoped" }, OWNER, bot()),
    ).not.toBeNull();
  });

  test("without a Hub device, all owner bots get their Hub workspace (even restricted to external nodes) while members get none", () => {
    const workspace = (id: string) => `/data/bots/${id}/workspace`;
    const starter = (id: string, allowed: Bot["allowedDevices"] = "all") => ({
      id: id as Bot["id"],
      userId: OWNER,
      allowedDevices: allowed,
      sandbox: { mode: "host" } as Bot["sandbox"],
    });
    expect(
      hubRuntimeFolders(
        { ...hub(), deviceId: undefined, ownerId: OWNER, workspace },
        OWNER,
        { ...bot(), userId: OWNER },
      ),
    ).toEqual({
      cwd: "/data/bots/bot_helper/workspace",
      roots: ["/data/bots/bot_helper/workspace"],
      workspace: "/data/bots/bot_helper/workspace",
    });
    expect(
      hubRuntimeFolders(
        { ...hub(), deviceId: undefined, ownerId: OWNER, workspace },
        OWNER,
        starter("bot_a"),
      ),
    ).toEqual({
      cwd: "/data/bots/bot_a/workspace",
      roots: ["/data/bots/bot_a/workspace"],
      workspace: "/data/bots/bot_a/workspace",
    });
    expect(
      hubRuntimeFolders(
        { ...hub(), deviceId: undefined, ownerId: OWNER, workspace },
        MEMBER,
        starter("bot_a"),
      ),
    ).toBeNull();
    expect(
      hubRuntimeFolders(
        { ...hub(), deviceId: undefined, ownerId: OWNER, workspace },
        OWNER,
        starter("bot_a", ["dev_laptop" as DeviceId]),
      ),
    ).toEqual({
      cwd: "/data/bots/bot_a/workspace",
      roots: ["/data/bots/bot_a/workspace"],
      workspace: "/data/bots/bot_a/workspace",
    });
    expect(
      hubRuntimeFolders(
        { ...hub(), deviceId: undefined, ownerId: OWNER, workspace },
        OWNER,
        starter("bot_a", []),
        ["dev_laptop" as DeviceId],
      ),
    ).toEqual({
      cwd: "/data/bots/bot_a/workspace",
      roots: ["/data/bots/bot_a/workspace"],
      workspace: "/data/bots/bot_a/workspace",
    });
  });

  test("a bot with no folders works in its own workspace; a scoped bot keeps only its own folders (PR-355)", () => {
    const workspace = (id: string) => `/data/bots/${id}/workspace`;
    const starter = (id: string) => ({
      id: id as Bot["id"],
      allowedDevices: "all" as const,
      sandbox: { mode: "sandboxed" } as Bot["sandbox"],
    });
    expect(
      hubRuntimeFolders({ ...hub(), workspace }, OWNER, starter("bot_a")),
    ).toEqual({
      deviceId: HUB,
      cwd: "/data/bots/bot_a/workspace",
      roots: ["/data/bots/bot_a/workspace"],
      workspace: "/data/bots/bot_a/workspace",
    });
    expect(
      hubRuntimeFolders({ ...hub(), workspace }, OWNER, starter("bot_b"))?.cwd,
    ).toBe("/data/bots/bot_b/workspace");
    expect(hubRuntimeFolders({ ...hub(), workspace }, OWNER, bot())).toEqual({
      deviceId: HUB,
      cwd: "/home/owner/bots/helper",
      roots: ["/home/owner/bots/helper"],
    });
    expect(
      hubRuntimeFolders(
        { ...hub(), workspace, ceiling: () => "sandboxed" },
        OWNER,
        starter("bot_a"),
      ),
    ).toEqual({
      deviceId: HUB,
      cwd: "/data/bots/bot_a/workspace",
      roots: ["/data/bots/bot_a/workspace"],
      workspace: "/data/bots/bot_a/workspace",
    });
    expect(hubRuntimeFolders(hub(), OWNER, starter("bot_a"))).toBeNull();
  });
});

describe("folders send_file may read from (OB-31)", () => {
  test("read-only folders count too, writable ones first; a bot with only read-only ones can still send (Sol, #422)", () => {
    expect(hubSendFolders(hub(), OWNER, bot())).toEqual({
      deviceId: HUB,
      cwd: "/home/owner/bots/helper",
      roots: ["/home/owner/bots/helper", "/home/owner/notes"],
    });
    const readOnly = {
      ...bot(),
      sandbox: {
        mode: "scoped",
        paths: [{ device: HUB, path: "/home/owner/notes", ro: true }],
      } as Bot["sandbox"],
    };
    // The runtime gets no folders (it needs somewhere to write), but sending is reading.
    expect(hubRuntimeFolders(hub(), OWNER, readOnly)).toBeNull();
    expect(hubSendFolders(hub(), OWNER, readOnly)).toEqual({
      deviceId: HUB,
      cwd: "/home/owner/notes",
      roots: ["/home/owner/notes"],
    });
  });

  test("the same gate as the runtime's: a member or a run whose devices leave out the Hub gets none", () => {
    expect(hubSendFolders(hub(), MEMBER, bot())).toBeNull();
    // A handoff's or delegation's narrower set wins over the bot's own (INV-16).
    expect(hubSendFolders(hub(), OWNER, bot("all"), [])).toBeNull();
    expect(
      hubSendFolders({ ...hub(), ceiling: () => "sandboxed" }, OWNER, bot()),
    ).not.toBeNull();
  });

  test("a Sandboxed owner bot can send from its isolated Hub scratch folder even with zero devices, while members cannot", () => {
    const workspace = (id: string) => `/data/bots/${id}/workspace`;
    const sandboxed = {
      id: "bot_sb" as Bot["id"],
      userId: OWNER,
      allowedDevices: [] as Bot["allowedDevices"],
      sandbox: { mode: "sandboxed" } as Bot["sandbox"],
    };
    expect(
      hubSendFolders({ ...hub(), ownerId: OWNER, workspace }, OWNER, sandboxed),
    ).toEqual({
      cwd: "/data/bots/bot_sb/workspace",
      roots: ["/data/bots/bot_sb/workspace"],
      workspace: "/data/bots/bot_sb/workspace",
    });
    expect(
      hubSendFolders(
        { ...hub(), ownerId: OWNER, workspace },
        MEMBER,
        sandboxed,
      ),
    ).toBeNull();
  });

  test("a host-mode owner bot can send from its own Hub workspace even when Hub device is not in allowedDevices, while members cannot", () => {
    const workspace = (id: string) => `/data/bots/${id}/workspace`;
    const hostBot = {
      id: "bot_scorsese" as Bot["id"],
      userId: OWNER,
      allowedDevices: ["dev_asus" as DeviceId] as Bot["allowedDevices"],
      sandbox: { mode: "host" } as Bot["sandbox"],
    };
    expect(
      hubSendFolders({ ...hub(), ownerId: OWNER, workspace }, OWNER, hostBot),
    ).toEqual({
      cwd: "/data/bots/bot_scorsese/workspace",
      roots: ["/data/bots/bot_scorsese/workspace"],
      workspace: "/data/bots/bot_scorsese/workspace",
    });
    expect(
      hubSendFolders({ ...hub(), ownerId: OWNER, workspace }, MEMBER, hostBot),
    ).toBeNull();
  });
});
