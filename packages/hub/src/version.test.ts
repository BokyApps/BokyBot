import { describe, expect, test } from "bun:test";
import {
  extractDevSha,
  resolveHubCommit,
  resolveHubVersion,
} from "./version.ts";

describe("hub version resolution", () => {
  test("keeps explicit release versions ahead of fallback app version", () => {
    expect(resolveHubVersion("v0.9.1.0", "v0.9.0.0")).toBe("v0.9.1.0");
    expect(resolveHubVersion("0.9.0.0", "v0.8.3.0")).toBe("0.9.0.0");
    expect(resolveHubVersion("v0.9.0.0-rc.1", "v0.8.3.0")).toBe(
      "v0.9.0.0-rc.1",
    );
  });

  test("falls back to baked release version when BOKY_VERSION is dev-<sha>, dev, 0.0.0, or empty", () => {
    expect(resolveHubVersion("dev-f294382", "v0.9.0.0")).toBe("v0.9.0.0");
    expect(resolveHubVersion("dev-f294382d92b7624e", "0.9.0.0")).toBe(
      "v0.9.0.0",
    );
    expect(resolveHubVersion("dev", "v0.9.0.0")).toBe("v0.9.0.0");
    expect(resolveHubVersion("0.0.0", "v0.9.0.0")).toBe("v0.9.0.0");
    expect(resolveHubVersion("", "v0.9.0.0")).toBe("v0.9.0.0");
    expect(resolveHubVersion(undefined, "v0.9.0.0")).toBe("v0.9.0.0");
  });

  test("preserves dev-<sha> when no valid baked fallback version exists", () => {
    expect(resolveHubVersion("dev-f294382", null)).toBe("dev-f294382");
    expect(resolveHubVersion("dev-f294382", "not-a-version")).toBe(
      "dev-f294382",
    );
    expect(resolveHubVersion(undefined, null)).toBeNull();
  });

  test("extracts commit SHA from dev-<sha> when BOKY_COMMIT is absent", () => {
    expect(extractDevSha("dev-F294382")).toBe("f294382");
    expect(extractDevSha("v0.9.0.0")).toBeNull();
    expect(resolveHubCommit("abc1234dead", "dev-f294382")).toBe("abc1234dead");
    expect(resolveHubCommit(undefined, "dev-f294382")).toBe("f294382");
    expect(resolveHubCommit("", "v0.9.0.0")).toBeNull();
  });
});
