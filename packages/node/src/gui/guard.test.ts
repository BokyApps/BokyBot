/**
 * SEC-40 unit tests for the GUI-control guardrails. The abuse cases live in
 * `tests/security/gui-control.test.ts`; these pin the matching rules.
 */
import { describe, expect, test } from "bun:test";
import { appIsDenied, DEFAULT_DENY_APPS, windowIsProtected } from "./guard.ts";

describe("SEC-40: the per-app deny-list", () => {
  test("a password manager is denied by name, bundle id and platform suffix", () => {
    expect(appIsDenied("1Password")).toBe(true);
    expect(appIsDenied("com.agilebits.onepassword")).toBe(true);
    expect(appIsDenied("KeePassXC.exe")).toBe(true);
    expect(appIsDenied("Bitwarden.app")).toBe(true);
  });

  test("a banking app is denied", () => {
    expect(appIsDenied("Bank of America")).toBe(true);
    expect(appIsDenied("PayPal")).toBe(true);
  });

  test("an ordinary editor is not denied", () => {
    expect(appIsDenied("Visual Studio Code")).toBe(false);
    expect(appIsDenied("TextEdit")).toBe(false);
  });

  test("the entry is `protonpass`, not `proton`: Proton Mail/Drive/VPN stay controllable (#150)", () => {
    expect(appIsDenied("Proton Pass")).toBe(true);
    expect(appIsDenied("Proton Mail")).toBe(false);
    expect(appIsDenied("Proton Drive")).toBe(false);
    expect(appIsDenied("Proton VPN")).toBe(false);
  });

  test("an empty or whitespace app name is denied: we don't drive what we can't name", () => {
    expect(appIsDenied("")).toBe(true);
    expect(appIsDenied("   ")).toBe(true);
  });

  test("a caller can add denials but never empty the code-resident default", () => {
    // An added entry applies on top of the default, so both are denied.
    expect(appIsDenied("Photoshop", ["photoshop"])).toBe(true);
    expect(appIsDenied("1Password", ["photoshop"])).toBe(true);
    expect(DEFAULT_DENY_APPS).toContain("1password");
    // The exported default is never mutated by a caller's own list.
    expect(appIsDenied("1Password")).toBe(true);
  });
});

describe("SEC-40: which windows are protected", () => {
  test("a browser tab is protected by its title, since banking and web vaults live there", () => {
    expect(
      windowIsProtected({ app: "firefox", title: "Bitwarden Web Vault" }),
    ).toBe(true);
    expect(
      windowIsProtected({ app: "chrome", title: "Online Banking - Sign in" }),
    ).toBe(true);
    expect(windowIsProtected({ app: "firefox", title: "Weather" })).toBe(false);
  });

  test("an empty title adds nothing; an unnamed app still fails closed", () => {
    expect(windowIsProtected({ app: "code", title: "" })).toBe(false);
    expect(windowIsProtected({ app: "", title: "Weather" })).toBe(true);
  });
});
