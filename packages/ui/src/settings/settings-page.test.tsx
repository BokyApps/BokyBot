/** OB-08b: Settings in prototype (A)'s layout, with the working panels in its sections. */
import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { phoneViewport } from "../../testing/phone.ts";
import { setUiMode } from "../shared/ui-mode.tsx";
import { fragmentTab, TABS } from "../shell/tabs.ts";
import {
  SETTINGS_SECTIONS,
  SettingsPage,
  settingsSectionFromHash,
} from "./SettingsPage.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  setUiMode("basic");
  window.location.hash = "";
});

test("the prototypes are gone and one Settings tab is left; a section link opens Settings", () => {
  expect(TABS.filter((t) => t.label.startsWith("Settings"))).toEqual([
    { id: "settings", label: "Settings", icon: "⚙" },
  ]);
  expect(fragmentTab("#settings-a")).toBeUndefined();
  expect(fragmentTab("#settings/devices")).toBe("settings");
  expect(fragmentTab("#settings/brains")).toBe("settings");
  expect(settingsSectionFromHash("#settings/memory")).toBe("memory");
  expect(settingsSectionFromHash("#settings/registry")).toBe("registry");
  expect(settingsSectionFromHash("#settings/nope")).toBeUndefined();
});

test("OB-44: the old #devices and #registry links open those Settings sections", () => {
  // They were tabs of their own; their links (and a stored tab) must keep landing here.
  expect(settingsSectionFromHash("#devices")).toBe("devices");
  expect(settingsSectionFromHash("#registry")).toBe("registry");
  // App's `fragmentTab` still names the old screen, and `screenTab` opens Settings for it.
  expect(fragmentTab("#devices")).toBe("devices");
  expect(fragmentTab("#registry")).toBe("registry");
});

test("a #devices link shows the Devices section and the address is rewritten to #settings/devices", () => {
  window.location.hash = "#devices";
  const urls: string[] = [];
  const view = rtl.render(
    <SettingsPage
      sections={{
        devices: <p>devices panel</p>,
        registry: <p>registry panel</p>,
      }}
      replaceUrl={(url) => urls.push(url)}
    />,
  );
  const q = rtl.within(view.container);
  expect(q.getByRole("region", { name: "Devices" }).textContent).toContain(
    "devices panel",
  );
  expect(urls).toEqual(["#settings/devices"]);
});

test("one section shows at a time, a tap switches it and the address says which", async () => {
  const urls: string[] = [];
  const view = rtl.render(
    <SettingsPage
      sections={{
        bots: <p>the bots panel</p>,
        brains: <p>the brains panel</p>,
        account: <p>the account panel</p>,
      }}
      replaceUrl={(url) => urls.push(url)}
    />,
  );
  const q = rtl.within(view.container);
  // Default Basic mode uses friendly consumer labels.
  expect(q.getByRole("region", { name: "Assistants" }).textContent).toContain(
    "the bots panel",
  );
  expect(q.queryByText("the brains panel")).toBeNull();
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: /AI Accounts/ }));
  });
  expect(q.getByRole("region", { name: "AI Accounts" }).textContent).toContain(
    "the brains panel",
  );
  expect(q.queryByText("the bots panel")).toBeNull();
  expect(
    q.getByRole("button", { name: /AI Accounts/ }).getAttribute("aria-current"),
  ).toBe("page");
  expect(urls).toEqual(["#settings/brains"]);
});

test("Basic mode hides Registry and Features & labs until toggled to Advanced, and icons are unique", async () => {
  const view = rtl.render(
    <SettingsPage
      sections={{
        bots: <p>bots</p>,
        registry: <p>registry</p>,
        advanced: <p>advanced</p>,
      }}
      replaceUrl={() => {}}
    />,
  );
  const q = rtl.within(view.container);
  const nav = q.getByRole("navigation", { name: "Settings sections" });
  expect(
    rtl
      .within(nav)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["🤖Assistants"]);

  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Advanced" }));
  });
  expect(
    rtl
      .within(nav)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["🤖Bots", "🧩Registry", "⚙️Features & labs"]);
  expect(SETTINGS_SECTIONS.find((s) => s.id === "registry")?.icon).not.toBe(
    SETTINGS_SECTIONS.find((s) => s.id === "advanced")?.icon,
  );
});

test("a section with nothing for this user isn't offered, and a link to it opens the first one instead", () => {
  window.location.hash = "#settings/users";
  const view = rtl.render(
    <SettingsPage
      sections={{
        bots: <p>shared bots</p>,
        brains: null,
        users: null,
        advanced: null,
        account: <p>account</p>,
      }}
      replaceUrl={() => {}}
    />,
  );
  const q = rtl.within(view.container);
  const nav = q.getByRole("navigation", { name: "Settings sections" });
  expect(
    rtl
      .within(nav)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["🤖Assistants", "👤My account"]);
  expect(q.getByRole("region", { name: "Assistants" })).toBeTruthy();
});

test("My account replaces You & people, #settings/people redirects to #settings/account, and Users is owner-gated", () => {
  const ids = SETTINGS_SECTIONS.map((s) => s.id);
  expect(ids).not.toContain("people");
  expect(ids).toContain("account");
  expect(ids).toContain("users");
  expect(SETTINGS_SECTIONS.find((s) => s.id === "account")).toMatchObject({
    label: "My account",
  });
  expect(SETTINGS_SECTIONS.find((s) => s.id === "users")).toMatchObject({
    label: "Users",
  });
  expect(settingsSectionFromHash("#settings/people")).toBe("account");
  expect(settingsSectionFromHash("#settings/account")).toBe("account");
  expect(settingsSectionFromHash("#settings/users")).toBe("users");

  window.location.hash = "#settings/people";
  const urls: string[] = [];
  const view = rtl.render(
    <SettingsPage
      sections={{
        account: <p>my account panel</p>,
        users: <p>users panel</p>,
      }}
      replaceUrl={(url) => urls.push(url)}
    />,
  );
  const q = rtl.within(view.container);
  expect(q.getByRole("region", { name: "My account" }).textContent).toContain(
    "my account panel",
  );
  expect(urls).toEqual(["#settings/account"]);
});

test("an old #settings/brains link lands on AI Accounts / Brains, and following another section's link switches to it", async () => {
  window.location.hash = "#settings/brains";
  const view = rtl.render(
    <SettingsPage
      sections={{ bots: <p>bots</p>, brains: <p>brains</p> }}
      replaceUrl={() => {}}
    />,
  );
  const q = rtl.within(view.container);
  expect(q.getByRole("region", { name: "AI Accounts" })).toBeTruthy();
  await rtl.act(async () => {
    window.location.hash = "#settings/bots";
    window.dispatchEvent(new window.Event("hashchange"));
  });
  expect(q.getByRole("region", { name: "Assistants" })).toBeTruthy();
});

test("SV-03: the old #settings/safety link opens the Secret Vault and rewrites the address", () => {
  expect(settingsSectionFromHash("#settings/safety")).toBe("vault");
  window.location.hash = "#settings/safety";
  const urls: string[] = [];
  const view = rtl.render(
    <SettingsPage
      sections={{ bots: <p>bots</p>, vault: <p>the vault panel</p> }}
      replaceUrl={(url) => urls.push(url)}
    />,
  );
  const q = rtl.within(view.container);
  expect(
    q.getByRole("region", { name: "Privacy & Vault" }).textContent,
  ).toContain("the vault panel");
  expect(urls).toEqual(["#settings/vault"]);
  window.location.hash = "";
});

test("SV-03: Safety is gone from the sections and the Vault is there in its place", () => {
  const ids = SETTINGS_SECTIONS.map((s) => s.id);
  expect(ids).not.toContain("safety");
  expect(ids).toContain("vault");
  expect(SETTINGS_SECTIONS.find((s) => s.id === "vault")).toMatchObject({
    label: "Secret Vault",
    icon: "🔐",
  });
});

test("SettingsPage outer container does not clip dropdown menus with overflow-hidden", () => {
  const view = rtl.render(
    <SettingsPage
      sections={{
        vault: <p>short vault</p>,
      }}
      replaceUrl={() => {}}
    />,
  );
  const q = rtl.within(view.container);
  const nav = q.getByRole("navigation", { name: "Settings sections" });
  const outer = nav.parentElement as HTMLElement;
  expect(outer.className).not.toContain("overflow-hidden");
  expect(nav.className).toContain("rounded-l-card");
});

test("Security and Approvals is a section in Basic and Advanced, and #settings/security opens it", () => {
  const security = SETTINGS_SECTIONS.find((s) => s.id === "security");
  expect(security).toMatchObject({ label: "Security and Approvals" });
  expect(security?.advancedOnly).toBeUndefined();
  expect(settingsSectionFromHash("#settings/security")).toBe("security");
  window.location.hash = "#settings/security";
  const view = rtl.render(
    <SettingsPage
      sections={{
        devices: <p>devices panel</p>,
        security: <p>approvals panel</p>,
      }}
      replaceUrl={() => {}}
    />,
  );
  const q = rtl.within(view.container);
  expect(
    q.getByRole("region", { name: "Security and Approvals" }).textContent,
  ).toContain("approvals panel");
  window.location.hash = "";
});

test("the phone index describes each row and opens only the requested panel", () => {
  const restore = phoneViewport();
  try {
    const urls: string[] = [];
    const q = rtl.render(
      <SettingsPage
        sections={{
          bots: "bots panel",
          security: "approval panel",
          registry: "registry panel",
        }}
        replaceUrl={(url) => urls.push(url)}
      />,
    );
    expect(q.queryByText("bots panel")).toBeNull();
    expect(q.queryByRole("button", { name: "Registry" })).toBeNull();
    rtl.fireEvent.click(q.getByRole("button", { name: "Advanced" }));
    expect(q.getByRole("button", { name: "Registry" })).toBeTruthy();
    const row = q.getByRole("button", { name: "Security and Approvals" });
    expect(row.className).toContain("min-h-14");
    expect(
      document.getElementById(row.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toContain("approval mode");
    rtl.fireEvent.click(row);
    expect(q.getByText("approval panel")).toBeTruthy();
    expect(q.queryByRole("group", { name: "Settings mode" })).toBeNull();
    rtl.fireEvent.click(q.getByRole("button", { name: "Back to Settings" }));
    expect(urls).toEqual(["#settings/security", "#settings"]);
  } finally {
    restore();
  }
});

test("the phone index rounds first and last row hover backgrounds inside the card border", () => {
  const restore = phoneViewport();
  try {
    const view = rtl.render(
      <SettingsPage
        sections={{
          bots: "bots panel",
          brains: "brains panel",
          security: "approval panel",
        }}
        replaceUrl={() => {}}
      />,
    );
    const nav = rtl
      .within(view.container)
      .getByRole("navigation", { name: "Settings sections" });
    expect(nav.className).not.toContain("overflow-hidden");
    const buttons = rtl.within(nav).getAllByRole("button");
    expect(buttons.length).toBe(3);
    expect(buttons[0]?.className).toContain(
      "rounded-t-[calc(var(--radius)-1px)]",
    );
    expect(buttons[0]?.className).not.toContain(
      "rounded-b-[calc(var(--radius)-1px)]",
    );
    expect(buttons[1]?.className).not.toContain(
      "rounded-t-[calc(var(--radius)-1px)]",
    );
    expect(buttons[1]?.className).not.toContain(
      "rounded-b-[calc(var(--radius)-1px)]",
    );
    expect(buttons[2]?.className).toContain(
      "rounded-b-[calc(var(--radius)-1px)]",
    );
    expect(buttons[2]?.className).not.toContain(
      "rounded-t-[calc(var(--radius)-1px)]",
    );
    for (const btn of buttons) {
      expect(btn.className).toContain("focus-visible:ring-2");
    }
  } finally {
    restore();
  }
});
