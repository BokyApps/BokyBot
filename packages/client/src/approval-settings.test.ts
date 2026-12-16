import { describe, expect, test } from "bun:test";
import type { BotId, DeviceId, Event } from "@bokybot/protocol";
import {
  type ApprovalSettings,
  applyApprovalSettingsEvent,
  effectiveModeFor,
  overrideFor,
  withOverride,
} from "./approval-settings.ts";

const terry = "bot_terry0001" as BotId;
const chuck = "bot_chuck0001" as BotId;
const devbox = "dev_devbox001" as DeviceId;
const hilda = "dev_hilda0001" as DeviceId;

const settings: ApprovalSettings = {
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
      sandboxMode: "scoped",
      allowedDevices: [hilda],
    },
  ],
  devices: [
    { id: devbox, name: "Devbox", status: "online" },
    { id: hilda, name: "Hilda", status: "offline" },
  ],
};

const ev = (data: Event extends infer E ? E : never): Event => data;

describe("Security and Approvals settings, folded live", () => {
  test("the effective mode matches the Hub: override, else default; sandboxed and scoped are Yolo", () => {
    expect(
      effectiveModeFor(settings, { id: terry, sandboxMode: "host" }, devbox),
    ).toBe("yolo");
    expect(
      effectiveModeFor(settings, { id: terry, sandboxMode: "host" }, hilda),
    ).toBe("auto");
    expect(
      effectiveModeFor(
        { ...settings, defaultMode: "paranoid" },
        { id: chuck, sandboxMode: "scoped" },
        hilda,
      ),
    ).toBe("yolo");
    expect(
      effectiveModeFor(
        { ...settings, defaultMode: "paranoid" },
        { id: chuck, sandboxMode: "sandboxed" },
        hilda,
      ),
    ).toBe("yolo");
    expect(overrideFor(settings, terry, hilda)).toBeNull();
  });

  test("approval.botDeviceMode.changed sets, replaces and clears one override", () => {
    const set = applyApprovalSettingsEvent(
      settings,
      ev({
        seq: 1,
        ts: 1,
        type: "approval.botDeviceMode.changed",
        data: { botId: terry, deviceId: hilda, mode: "paranoid" },
      }),
      () => 7,
    );
    expect(overrideFor(set, terry, hilda)).toBe("paranoid");
    expect(set.overrides).toHaveLength(2);
    const replaced = applyApprovalSettingsEvent(
      set,
      ev({
        seq: 2,
        ts: 2,
        type: "approval.botDeviceMode.changed",
        data: { botId: terry, deviceId: hilda, mode: "yolo" },
      }),
    );
    expect(
      replaced.overrides.filter(
        (o) => o.botId === terry && o.deviceId === hilda,
      ),
    ).toHaveLength(1);
    const cleared = applyApprovalSettingsEvent(
      replaced,
      ev({
        seq: 3,
        ts: 3,
        type: "approval.botDeviceMode.changed",
        data: { botId: terry, deviceId: hilda, mode: null },
      }),
    );
    expect(overrideFor(cleared, terry, hilda)).toBeNull();
    expect(overrideFor(cleared, terry, devbox)).toBe("yolo");
  });

  test("user.approvalMode.changed moves the default; other events change nothing", () => {
    const moved = applyApprovalSettingsEvent(
      settings,
      ev({
        seq: 1,
        ts: 1,
        type: "user.approvalMode.changed",
        data: { mode: "paranoid" },
      }),
    );
    expect(moved.defaultMode).toBe("paranoid");
    expect(
      applyApprovalSettingsEvent(
        settings,
        ev({
          seq: 1,
          ts: 1,
          type: "user.approvalMode.changed",
          data: { mode: "auto" },
        }),
      ),
    ).toBe(settings);
    expect(
      applyApprovalSettingsEvent(
        settings,
        ev({
          seq: 1,
          ts: 1,
          type: "bot.deleted",
          data: { botId: terry },
        } as never),
      ),
    ).toBe(settings);
  });

  test("withOverride never duplicates a pair", () => {
    const twice = withOverride(
      withOverride([], terry, hilda, "auto"),
      terry,
      hilda,
      "yolo",
    );
    expect(twice.map((o) => o.mode)).toEqual(["yolo"]);
  });
});
