import { describe, expect, test } from "bun:test";
import {
  classifyVersionBump,
  compareReleaseVersions,
  HubUpdateStatus,
  isAOnlyUpdate,
  isValidReleaseVersion,
  shouldNotifyInAppForUpdate,
} from "./index.ts";

describe("4-part release version helpers", () => {
  test("validates and compares 4-part vx.y.z.a and legacy 3-part vx.y.z tags", () => {
    expect(isValidReleaseVersion("v0.9.0.1")).toBe(true);
    expect(isValidReleaseVersion("0.8.2")).toBe(true);
    expect(isValidReleaseVersion("v0.9.0.1-rc.1+build.4")).toBe(true);
    expect(isValidReleaseVersion("main@abcdef1")).toBe(false);
    expect(isValidReleaseVersion("dev-1234567")).toBe(false);
    expect(isValidReleaseVersion("0.9.0.1.2")).toBe(false);

    expect(compareReleaseVersions("v0.8.2", "v0.8.2.0")).toBe(0);
    expect(compareReleaseVersions("v0.8.2.1", "v0.8.2")).toBe(1);
    expect(compareReleaseVersions("v0.9.0.0", "v0.9.0.1")).toBe(-1);
    expect(compareReleaseVersions("v0.9.0.10", "v0.9.0.2")).toBe(1);
    expect(compareReleaseVersions("v0.9.1.0", "v0.9.0.99")).toBe(1);
    expect(compareReleaseVersions("v0.9.0.0", "v0.9.0.0-rc.1")).toBe(1);
    expect(compareReleaseVersions("dev", "v0.9.0.1")).toBeNull();
  });

  test("classifies a, z, y, x, none, and non-semver version bumps accurately", () => {
    // a-only bumps (x, y, z identical; only a increased)
    expect(classifyVersionBump("v0.9.0.0", "v0.9.0.1")).toBe("a");
    expect(classifyVersionBump("0.9.0.1", "0.9.0.3")).toBe("a");
    expect(classifyVersionBump("v0.8.2", "v0.8.2.1")).toBe("a");
    expect(classifyVersionBump("0.8.2", "v0.8.2.4")).toBe("a");
    expect(classifyVersionBump("0.9.0.1-rc.1", "0.9.0.1")).toBe("a");

    expect(isAOnlyUpdate("v0.9.0.0", "v0.9.0.1")).toBe(true);
    expect(isAOnlyUpdate("0.8.2", "0.8.2.1")).toBe(true);
    expect(isAOnlyUpdate("v0.9.0.1", "v0.9.0.3")).toBe(true);

    // z, y, x bumps
    expect(classifyVersionBump("v0.9.0.1", "v0.9.1.0")).toBe("z");
    expect(classifyVersionBump("v0.9.0.2", "v0.9.1")).toBe("z");
    expect(classifyVersionBump("0.8.2", "0.8.3")).toBe("z");
    expect(classifyVersionBump("0.9.0-rc.1", "0.9.0")).toBe("z");
    expect(classifyVersionBump("v0.9.0.0", "v0.10.0.0")).toBe("y");
    expect(classifyVersionBump("v0.9.1.2", "v0.10.0.0")).toBe("y");
    expect(classifyVersionBump("v0.10.0.0", "v1.0.0.0")).toBe("x");

    expect(isAOnlyUpdate("v0.9.0.1", "v0.9.1.0")).toBe(false);
    expect(isAOnlyUpdate("v0.9.0.0", "v0.10.0.0")).toBe(false);
    expect(isAOnlyUpdate("v0.10.0.0", "v1.0.0.0")).toBe(false);

    // Same version or downgrade
    expect(classifyVersionBump("v0.9.0.0", "v0.9.0")).toBe("none");
    expect(classifyVersionBump("v0.9.0.1", "v0.9.0.1")).toBe("none");
    expect(classifyVersionBump("v0.9.0.2", "v0.9.0.1")).toBe("none");
    expect(isAOnlyUpdate("v0.9.0.2", "v0.9.0.1")).toBe(false);

    // Non-semver / branch-channel tracking
    expect(classifyVersionBump("dev-1234567", "main@abcdef1")).toBeNull();
    expect(classifyVersionBump("dev", "v0.9.0.1")).toBeNull();
    expect(classifyVersionBump(null, "v0.9.0.1")).toBeNull();
    expect(isAOnlyUpdate("dev-1234567", "main@abcdef1")).toBe(false);
  });

  test("shouldNotifyInAppForUpdate suppresses passive reminders only for a-level updates", () => {
    // Hub-supplied notifyInApp/bumpLevel
    expect(
      shouldNotifyInAppForUpdate({
        state: "available",
        channel: "release",
        currentVersion: "v0.9.0.0",
        latestVersion: "v0.9.0.1",
        bumpLevel: "a",
        notifyInApp: false,
      }),
    ).toBe(false);

    // Older Hub fallback omitting bumpLevel and notifyInApp
    expect(
      shouldNotifyInAppForUpdate({
        state: "available",
        channel: "release",
        currentVersion: "v0.8.2",
        latestVersion: "v0.8.2.1",
      }),
    ).toBe(false);

    // z, y, x release updates still remind
    expect(
      shouldNotifyInAppForUpdate({
        state: "available",
        channel: "release",
        currentVersion: "v0.9.0.2",
        latestVersion: "v0.9.1.0",
        bumpLevel: "z",
        notifyInApp: true,
      }),
    ).toBe(true);
    expect(
      shouldNotifyInAppForUpdate({
        state: "available",
        channel: "release",
        currentVersion: "v0.9.0.0",
        latestVersion: "v0.10.0.0",
        bumpLevel: "y",
        notifyInApp: true,
      }),
    ).toBe(true);

    // Branch channel commit tracking still reminds
    expect(
      shouldNotifyInAppForUpdate({
        state: "available",
        channel: "branch",
        currentVersion: "dev-1111111",
        latestVersion: "main@2222222",
        bumpLevel: null,
        notifyInApp: true,
      }),
    ).toBe(true);

    // Non-available states never trigger passive reminder
    expect(
      shouldNotifyInAppForUpdate({
        state: "idle",
        channel: "release",
        currentVersion: "v0.9.0.0",
        latestVersion: "v0.9.1.0",
      }),
    ).toBe(false);
  });

  test("HubUpdateStatus schema accepts additive bumpLevel and notifyInApp fields", () => {
    const base = {
      state: "available" as const,
      mode: "docker-compose" as const,
      channel: "release" as const,
      canApply: true,
      currentVersion: "v0.9.0.0",
      currentCommit: null,
      latestVersion: "v0.9.0.1",
      latestCommit: null,
      releaseNotes: "Typo fix",
      releaseUrl: "https://github.com/BokyApps/BokyBot/releases/tag/v0.9.0.1",
      publishedAt: 1_791_000_000_000,
      checkedAt: 1_791_000_060_000,
      dismissedVersion: null,
      error: null,
      progressMessage: null,
      requestId: null,
    };

    const withFields = HubUpdateStatus.parse({
      ...base,
      bumpLevel: "a",
      notifyInApp: false,
    });
    expect(withFields.bumpLevel).toBe("a");
    expect(withFields.notifyInApp).toBe(false);

    // Additive backwards compatibility: legacy payloads without bumpLevel/notifyInApp still parse
    const legacy = HubUpdateStatus.parse(base);
    expect(legacy.bumpLevel).toBeUndefined();
    expect(legacy.notifyInApp).toBeUndefined();
  });
});
