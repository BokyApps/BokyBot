import { describe, expect, test } from "bun:test";
import {
  ANDROID_CAPABILITIES,
  activeCapabilities,
  capabilitiesFor,
  isAndroidTier,
  parseAndroidTierList,
  requiredTier,
} from "./tiers.ts";

describe("Android access tiers", () => {
  test("a fresh Android node unlocks only the sandbox capabilities, no elevated access", () => {
    const capabilities = capabilitiesFor([]);
    expect([...capabilities].sort()).toEqual([
      "intents",
      "notifications",
      "shared_files",
    ]);
    expect(capabilities.has("ui_control")).toBe(false);
    expect(capabilities.has("adb_shell")).toBe(false);
    expect(capabilities.has("full_shell")).toBe(false);
  });

  test("granting Accessibility unlocks UI control and nothing else", () => {
    const capabilities = capabilitiesFor(["accessibility"]);
    expect(capabilities.has("ui_control")).toBe(true);
    expect(capabilities.has("adb_shell")).toBe(false);
    expect(capabilities.has("full_shell")).toBe(false);
  });

  test("granting Shizuku unlocks the ADB shell, not Accessibility or a full shell", () => {
    const capabilities = capabilitiesFor(["shizuku"]);
    expect(capabilities.has("adb_shell")).toBe(true);
    expect(capabilities.has("ui_control")).toBe(false);
    expect(capabilities.has("full_shell")).toBe(false);
  });

  test("granting root unlocks the full shell but does not silently widen to Shizuku or Accessibility", () => {
    const capabilities = capabilitiesFor(["root"]);
    expect(capabilities.has("full_shell")).toBe(true);
    expect(capabilities.has("adb_shell")).toBe(false);
    expect(capabilities.has("ui_control")).toBe(false);
  });

  test("an unknown tier in stored settings grants nothing", () => {
    expect(parseAndroidTierList(["root", "sudo", "root ", ""])).toEqual([
      "root",
    ]);
    expect(parseAndroidTierList("root")).toEqual([]);
    expect(parseAndroidTierList(["none"])).toEqual([]);
  });

  test("a repeated grant is kept once and 'none' is not a grant", () => {
    expect(parseAndroidTierList(["shizuku", "shizuku", "none"])).toEqual([
      "shizuku",
    ]);
  });

  test("the foreground service must be running before an elevated capability is active", () => {
    const background = activeCapabilities({
      granted: ["root", "accessibility"],
      foregroundService: false,
    });
    expect(background.has("full_shell")).toBe(false);
    expect(background.has("ui_control")).toBe(false);
    // Sandbox capabilities need no visible service.
    expect(background.has("notifications")).toBe(true);

    const foreground = activeCapabilities({
      granted: ["root", "accessibility"],
      foregroundService: true,
    });
    expect(foreground.has("full_shell")).toBe(true);
    expect(foreground.has("ui_control")).toBe(true);
  });

  test("every capability names exactly one tier, base capabilities none", () => {
    expect(requiredTier("notifications")).toBe("none");
    expect(requiredTier("shared_files")).toBe("none");
    expect(requiredTier("intents")).toBe("none");
    expect(requiredTier("ui_control")).toBe("accessibility");
    expect(requiredTier("adb_shell")).toBe("shizuku");
    expect(requiredTier("full_shell")).toBe("root");
    expect(ANDROID_CAPABILITIES).toHaveLength(6);
  });

  test("isAndroidTier accepts the known tiers and refuses anything else", () => {
    expect(isAndroidTier("root")).toBe(true);
    expect(isAndroidTier("accessibility")).toBe(true);
    expect(isAndroidTier("rooted")).toBe(false);
    expect(isAndroidTier("")).toBe(false);
  });
});
