/** OB-08b: Settings in prototype (A)'s layout, with the working panels in its sections. */
import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { fragmentTab, TABS } from "../shell/tabs.ts";
import {
  SETTINGS_SECTIONS,
  SettingsPage,
  settingsSectionFromHash,
} from "./SettingsPage.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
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
        people: <p>the account panel</p>,
      }}
      replaceUrl={(url) => urls.push(url)}
    />,
  );
  const q = rtl.within(view.container);
  expect(q.getByRole("region", { name: "Bots" }).textContent).toContain(
    "the bots panel",
  );
  expect(q.queryByText("the brains panel")).toBeNull();
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: /Brains/ }));
  });
  expect(q.getByRole("region", { name: "Brains" }).textContent).toContain(
    "the brains panel",
  );
  expect(q.queryByText("the bots panel")).toBeNull();
  expect(
    q.getByRole("button", { name: /Brains/ }).getAttribute("aria-current"),
  ).toBe("page");
  expect(urls).toEqual(["#settings/brains"]);
});

test("a section with nothing for this user isn't offered, and a link to it opens the first one instead", () => {
  window.location.hash = "#settings/advanced";
  const view = rtl.render(
    <SettingsPage
      sections={{
        bots: <p>shared bots</p>,
        brains: null,
        advanced: null,
        people: <p>account</p>,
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
  ).toEqual(["🤖Bots", "👤You & people"]);
  expect(q.getByRole("region", { name: "Bots" })).toBeTruthy();
});

test("an old #settings/brains link lands on Brains, and following another section's link switches to it", async () => {
  window.location.hash = "#settings/brains";
  const view = rtl.render(
    <SettingsPage
      sections={{ bots: <p>bots</p>, brains: <p>brains</p> }}
      replaceUrl={() => {}}
    />,
  );
  const q = rtl.within(view.container);
  expect(q.getByRole("region", { name: "Brains" })).toBeTruthy();
  await rtl.act(async () => {
    window.location.hash = "#settings/bots";
    window.dispatchEvent(new window.Event("hashchange"));
  });
  expect(q.getByRole("region", { name: "Bots" })).toBeTruthy();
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
  expect(q.getByRole("region", { name: "Secret Vault" }).textContent).toContain(
    "the vault panel",
  );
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
  expect(nav.className).toContain("rounded-t-card");
});
