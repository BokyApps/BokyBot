import { afterEach, expect, test } from "bun:test";
import { createStore, type HubClient, initialState } from "@bokybot/client";
import { HubProvider } from "@bokybot/client/react";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../App.tsx";
import { avatarParts, encode } from "../bots/pixel-avatar.ts";
import { ProfileCard } from "./ProfileCard.tsx";

withDom();
afterEach(() => rtl.cleanup());

function setup(avatar?: string, fail = false) {
  const listeners = new Set<() => void>();
  const saved: string[] = [];
  let connection = {
    state: "live",
    attempt: 0,
    retryAt: undefined,
    error: undefined,
    user: { ...f.owner, ...(avatar ? { avatar } : {}) },
    headSeq: 1,
  };
  const client = {
    store: createStore({
      ...initialState,
      conversations: { [f.conversation.id]: f.conversation },
      messages: {
        [f.conversation.id]: { all: [f.userMessage], final: [f.userMessage] },
      },
    }),
    get connection() {
      return connection;
    },
    subscribeConnection: (cb: () => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    connect: async () => {},
    close: async () => {},
    setAvatar: async (value: string) => {
      saved.push(value);
      if (fail) throw new Error("failed");
      connection = {
        ...connection,
        user: { ...connection.user, avatar: value },
      };
      for (const cb of listeners) cb();
      return { user: connection.user };
    },
  } as unknown as HubClient;
  return { client, saved };
}

test("Your avatar reuses the pixel builder, saves the chosen preset, and updates the profile card", async () => {
  const h = setup();
  const view = rtl.render(
    <HubProvider client={h.client} autoConnect={false}>
      <ProfileCard />
    </HubProvider>,
  );
  const dialog = view.container.querySelector("dialog");
  if (!dialog) throw new Error("missing dialog");
  // happy-dom has no native modal focus behaviour; Chromium proof covers that boundary.
  dialog.showModal = () => dialog.setAttribute("open", "");
  dialog.close = () => dialog.removeAttribute("open");
  rtl.fireEvent.click(view.getByText("Your avatar", { selector: "button" }));
  expect(dialog.open).toBe(true);
  expect(view.container.textContent).toContain(
    "Image uploads are not available yet",
  );
  expect(view.container.querySelector('input[type="file"]')).toBeNull();
  rtl.fireEvent.click(view.getByRole("button", { name: "Load preset Coder" }));
  rtl.fireEvent.click(view.getByRole("button", { name: "Save avatar" }));
  await rtl.waitFor(() => expect(dialog.open).toBe(false));
  const avatar = `preset:${encode(avatarParts("preset:coder"))}`;
  expect(h.saved).toEqual([avatar]);
  expect(
    view.container
      .querySelector('[aria-label="Profile"] [data-avatar]')
      ?.getAttribute("data-avatar"),
  ).toBe(encode(avatarParts(avatar)));
});

test("a failed avatar save stays open with a retry message and Cancel discards the change", async () => {
  const h = setup("preset:boss", true);
  const view = rtl.render(
    <HubProvider client={h.client} autoConnect={false}>
      <ProfileCard />
    </HubProvider>,
  );
  const dialog = view.container.querySelector("dialog");
  if (!dialog) throw new Error("missing dialog");
  dialog.showModal = () => dialog.setAttribute("open", "");
  dialog.close = () => dialog.removeAttribute("open");
  rtl.fireEvent.click(view.getByText("Your avatar", { selector: "button" }));
  rtl.fireEvent.click(view.getByRole("button", { name: "Load preset Coder" }));
  rtl.fireEvent.click(view.getByRole("button", { name: "Save avatar" }));
  await rtl.waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain("Could not save"),
  );
  expect(dialog.open).toBe(true);
  rtl.fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(dialog.open).toBe(false);
  expect(h.client.connection.user?.avatar).toBe("preset:boss");
});

test("a reloaded user's saved avatar is rendered on the profile card and on their chat messages", () => {
  const h = setup("preset:coder");
  const code = encode(avatarParts("preset:coder"));
  const profile = document.createElement("div");
  profile.innerHTML = renderToStaticMarkup(
    <HubProvider client={h.client} autoConnect={false}>
      <ProfileCard />
    </HubProvider>,
  );
  expect(
    profile.querySelector(`[aria-label="Profile"] [data-avatar="${code}"]`),
  ).not.toBeNull();

  const html = renderToStaticMarkup(
    <App
      client={h.client}
      initialConversationId={f.conversation.id}
      initialBots={[f.boss]}
    />,
  );
  const doc = document.createElement("div");
  doc.innerHTML = html;
  expect(
    doc.querySelector(`[aria-label="Messages"] [data-avatar="${code}"]`),
  ).not.toBeNull();
});
