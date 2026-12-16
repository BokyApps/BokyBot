/**
 * OB-44 (Sarel 2026-11-10: "Right now there are two sidebars. They need to be combined. Put
 * the Usage monitor at the bottom of the bots bar, below that, an icon for settings."). Through
 * the real `App`, `HubClient` and fake Hub, so the bar, its foot and the pane behave as shipped.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { phoneViewport } from "../../testing/phone.ts";
import { App } from "../App.tsx";
import { BarFooter } from "./NavBar.tsx";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}`);
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

async function connect(user = f.owner) {
  const hub = await FakeHub.start({
    bots: [f.boss],
    devices: [f.pc],
    user,
    initialEvents: f.events.slice(0, 17) as never,
  });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 2000,
  });
  clients.push(client);
  client.botList = async () => ({ bots: [f.boss] });
  // The fake Hub has no usage method: answer it here, as the real one does for the owner.
  const request = client.request.bind(client);
  client.request = (async (method: string, params: unknown) =>
    method === "usage.subscriptions"
      ? {
          subscriptions: [
            {
              id: "commandcode",
              checkedAt: 1,
              accounts: [
                {
                  label: "sarel",
                  windows: [{ name: "Weekly", usedPercent: 40 }],
                },
              ],
            },
          ],
        }
      : request(method as never, params as never)) as typeof client.request;
  return client;
}

/** The bot bar, the app's one sidebar. */
function bar(view: ReturnType<typeof rtl.render>): HTMLElement {
  const el = view.container.querySelector("aside");
  if (!el) throw new Error("missing the bot bar");
  return el as HTMLElement;
}

describe("one sidebar: the bot bar", () => {
  test("on desktop there is no Primary navigation, and the bar's foot ends with the usage monitor then Settings", async () => {
    const client = await connect();
    const view = rtl.render(<App client={client} initialTab="chats" />);
    await until(() => client.connection.state === "live", "a live connection");
    expect(view.queryByRole("navigation", { name: "Primary" })).toBeNull();

    const usage = await until(
      () => rtl.within(view.container).queryByRole("button", { name: "Usage" }),
      "the owner's usage button",
    );
    const aside = bar(view);
    const footer = aside.lastElementChild as HTMLElement | null;
    expect(footer).not.toBeNull();
    // The list scrolls above the foot: the foot is outside the scroll box and bordered.
    expect(footer?.className).toContain("border-t");
    const settings = rtl
      .within(footer as HTMLElement)
      .getByRole("button", { name: "Settings" });
    expect(settings.getAttribute("title")).toBe("Settings");
    for (const el of [usage, settings]) expect(footer?.contains(el)).toBe(true);
    // The usage monitor comes first, Settings below it.
    const order = [...(footer?.querySelectorAll("button") ?? [])];
    const usageAt = order.indexOf(usage as HTMLButtonElement);
    const settingsAt = order.indexOf(settings as HTMLButtonElement);
    expect(usageAt).toBeGreaterThanOrEqual(0);
    expect(usageAt).toBeLessThan(settingsAt);
    expect(aside.contains(usage)).toBe(true);
  });

  test("a member sees no usage monitor, but does see Settings", async () => {
    const client = await connect(f.member);
    const view = rtl.render(<App client={client} initialTab="chats" />);
    await until(() => client.connection.state === "live", "a live connection");
    await until(
      () => view.queryByRole("button", { name: "Settings" }),
      "the Settings button",
    );
    // Give the usage poll a moment to answer, the way the owner's test does.
    await rtl.act(() => new Promise((r) => setTimeout(r, 30)));
    expect(view.queryByRole("button", { name: "Usage" })).toBeNull();
  });

  test("the Settings button opens Settings over the app, and Close settings gives the chat list back", async () => {
    const client = await connect();
    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        settings={<p>Settings body</p>}
      />,
    );
    await until(() => client.connection.state === "live", "a live connection");
    await until(
      () => view.queryByRole("button", { name: /^Boss/ }),
      "the bot list",
    );
    const settings = view.getByRole("button", { name: "Settings" });
    await rtl.act(async () => {
      settings.focus();
      rtl.fireEvent.click(settings);
    });
    // OB-77: Settings is a dialog now, and the bar behind it is still there but inert.
    expect(view.getByRole("dialog", { name: "Settings" })).toBeTruthy();
    expect(view.getByText("Settings body")).toBeTruthy();
    const main = view.container.querySelector("main");
    expect(main?.hasAttribute("inert")).toBe(true);
    expect(main?.contains(view.getByRole("button", { name: /^Boss/ }))).toBe(
      true,
    );
    expect(settings.getAttribute("aria-current")).toBe("page");
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Close settings" }));
    });
    expect(view.queryByText("Settings body")).toBeNull();
    expect(main?.hasAttribute("inert")).toBe(false);
    expect(view.queryByRole("button", { name: /^Boss/ })).toBeTruthy();
    expect(
      view
        .getByRole("button", { name: "Settings" })
        .getAttribute("aria-current"),
    ).toBeNull();
  });

  test("a phone closes Settings with its × and lands back on the chat that was open", async () => {
    const client = await connect();
    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        initialConversationId={f.conversation.id}
        settings={<p>Settings body</p>}
      />,
    );
    await until(() => client.connection.state === "live", "a live connection");
    await until(
      () => view.queryByRole("button", { name: "Chats" }),
      "the open chat",
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Settings" }));
    });
    expect(view.getByText("Settings body")).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Close settings" }));
    });
    expect(view.queryByText("Settings body")).toBeNull();
    // OB-77: closing does not clear the conversation, as the old "‹ Chats" back bar did.
    expect(view.queryByRole("textbox", { name: "Message" })).toBeTruthy();
  });
});

for (const user of [f.owner, f.member]) {
  test(`MobileTabBar gates Tasks and keeps Usage in the footer for ${user.role}`, async () => {
    const restore = phoneViewport();
    window.history.replaceState(null, "", "/");
    try {
      const client = await connect(user);
      const view = rtl.render(<App client={client} initialTab="chats" />);
      await until(() => client.connection.state === "live", "live connection");
      const nav = view.getByRole("navigation", { name: "Primary" });
      const owner = user.role === "owner";
      if (owner)
        await until(
          () => nav.textContent?.includes("Tasks"),
          "the Tasks feature",
        );
      expect(
        rtl
          .within(nav)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(
        owner
          ? ["Chats", "Wiki", "Tasks", "Settings"]
          : ["Chats", "Wiki", "Settings"],
      );
      const foot = rtl.within(bar(view));
      expect(
        foot.queryByRole("button", { name: /^(Wiki|Tasks|Settings)$/ }),
      ).toBeNull();
      if (owner)
        expect(await foot.findByRole("button", { name: "Usage" })).toBeTruthy();
      else expect(foot.queryByRole("button", { name: "Usage" })).toBeNull();
      // Owner with Tasks enabled sees no duplicate Routines button in BarFooter; member does.
      if (owner) {
        expect(foot.queryByRole("button", { name: "Routines" })).toBeNull();
      } else {
        expect(
          await foot.findByRole("button", { name: "Routines" }),
        ).toBeTruthy();
      }
    } finally {
      restore();
    }
  });
}

describe("BarFooter and MobileTabBar Routines deduplication", () => {
  const noop = () => {};

  test("BarFooter hides Routines whenever Tasks is reachable (owner + projectsOn) and highlights Tasks on activeTab='routines'", async () => {
    const client = await connect(f.owner);
    const desktopOwner = rtl.render(
      <BarFooter
        client={client}
        isOwner
        rail={false}
        phone={false}
        activeTab="routines"
        routinesOn
        projectsOn
        onOpenWiki={noop}
        onOpenRoutines={noop}
        onOpenTasks={noop}
        onOpenSettings={noop}
      />,
    );
    expect(desktopOwner.queryByRole("button", { name: "Routines" })).toBeNull();
    const tasksBtn = desktopOwner.getByRole("button", { name: "Tasks" });
    expect(tasksBtn.getAttribute("aria-current")).toBe("page");
    desktopOwner.unmount();

    const phoneOwner = rtl.render(
      <BarFooter
        client={client}
        isOwner
        rail={false}
        phone
        activeTab="chats"
        routinesOn
        projectsOn
        onOpenWiki={noop}
        onOpenRoutines={noop}
        onOpenTasks={noop}
        onOpenSettings={noop}
      />,
    );
    expect(phoneOwner.queryByRole("button", { name: "Routines" })).toBeNull();
    phoneOwner.unmount();

    // Owner with projectsOn=false still gets Routines in BarFooter (desktop & phone).
    const tasksOff = rtl.render(
      <BarFooter
        client={client}
        isOwner
        rail={false}
        phone={false}
        activeTab="routines"
        routinesOn
        projectsOn={false}
        onOpenWiki={noop}
        onOpenRoutines={noop}
        onOpenTasks={noop}
        onOpenSettings={noop}
      />,
    );
    expect(
      tasksOff
        .getByRole("button", { name: "Routines" })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(tasksOff.queryByRole("button", { name: "Tasks" })).toBeNull();
    tasksOff.unmount();

    // Non-owner (member) cannot reach Tasks, so Routines stays in BarFooter (desktop & phone).
    const memberDesktop = rtl.render(
      <BarFooter
        client={client}
        isOwner={false}
        rail={false}
        phone={false}
        activeTab="chats"
        routinesOn
        projectsOn
        onOpenWiki={noop}
        onOpenRoutines={noop}
        onOpenTasks={noop}
        onOpenSettings={noop}
      />,
    );
    expect(
      memberDesktop.getByRole("button", { name: "Routines" }),
    ).toBeTruthy();
    expect(memberDesktop.queryByRole("button", { name: "Tasks" })).toBeNull();
    memberDesktop.unmount();

    const memberPhone = rtl.render(
      <BarFooter
        client={client}
        isOwner={false}
        rail={false}
        phone
        activeTab="chats"
        routinesOn
        projectsOn
        onOpenWiki={noop}
        onOpenRoutines={noop}
        onOpenTasks={noop}
        onOpenSettings={noop}
      />,
    );
    expect(memberPhone.getByRole("button", { name: "Routines" })).toBeTruthy();
    memberPhone.unmount();
  });

  test("MobileTabBar keeps Tasks active when viewing #routines", async () => {
    const restore = phoneViewport();
    window.history.replaceState(null, "", "/");
    try {
      const client = await connect(f.owner);
      const view = rtl.render(<App client={client} initialTab="routines" />);
      await until(() => client.connection.state === "live", "live connection");
      const nav = await until(
        () => view.queryByRole("navigation", { name: "Primary" }),
        "mobile nav",
      );
      await until(() => nav.textContent?.includes("Tasks"), "Tasks tab");
      const tasksTab = rtl.within(nav).getByRole("button", { name: /^Tasks/ });
      expect(tasksTab.getAttribute("aria-current")).toBe("page");
    } finally {
      restore();
    }
  });
});
