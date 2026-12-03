/**
 * SEC-50 / N-30: the Android node's least-privilege tiers are denied by default
 * and never chain. A compromised or mis-configured node must not be able to turn
 * one grant into another, or run an elevated capability while it has nothing
 * visibly running (PLAN §7; threat-model INV-09 "deny by default").
 *
 * The policy is pure (packages/node/src/android/tiers.ts), so these are the
 * observable consequences a caller sees, not that a function was called.
 */
import { describe, expect, test } from "bun:test";
import {
  activeCapabilities,
  capabilitiesFor,
  parseAndroidTierList,
} from "@bokybot/node";

describe("Android node tiers (abuse cases)", () => {
  test("a stored settings blob cannot invent a tier: unknown entries grant nothing", () => {
    const tampered = parseAndroidTierList(["root", "sudo", "shizuku ", 42]);
    expect(tampered).toEqual(["root"]);
    const capabilities = capabilitiesFor(tampered);
    expect(capabilities.has("full_shell")).toBe(true);
    expect(capabilities.has("adb_shell")).toBe(false);
    expect(capabilities.has("ui_control")).toBe(false);
  });

  test("a Shizuku grant cannot be reused as Accessibility: the tiers do not chain", () => {
    const capabilities = capabilitiesFor(["shizuku"]);
    expect(capabilities.has("adb_shell")).toBe(true);
    expect(capabilities.has("ui_control")).toBe(false);
  });

  test("root is not a shortcut to UI control or the ADB shell", () => {
    const capabilities = capabilitiesFor(["root"]);
    expect(capabilities.has("full_shell")).toBe(true);
    expect(capabilities.has("ui_control")).toBe(false);
    expect(capabilities.has("adb_shell")).toBe(false);
  });

  test("an elevated capability stays denied while the foreground service is down", () => {
    const hidden = activeCapabilities({
      granted: ["accessibility", "shizuku", "root"],
      foregroundService: false,
    });
    expect(hidden.has("ui_control")).toBe(false);
    expect(hidden.has("adb_shell")).toBe(false);
    expect(hidden.has("full_shell")).toBe(false);
  });
});
