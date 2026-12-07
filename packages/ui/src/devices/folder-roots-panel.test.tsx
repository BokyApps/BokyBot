import { afterEach, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { ErrorCode, RpcError } from "@bokybot/protocol";
import type { AuthApi } from "../settings/auth-api.ts";
import { FolderRootsPanel } from "./FolderRootsPanel.tsx";

withDom();
afterEach(() => rtl.cleanup());

test("Settings adds and removes roots, shows pending permission warnings, and offers the Hub folder browser", async () => {
  let roots = ["/home/hub"];
  const settings = () => ({
    roots,
    home: roots[0],
    user: "hub-user",
    unreadable: roots.filter((r) => r === "/home/alex"),
    deviceId: "dev_hub",
  });
  const calls: string[] = [];
  const client = {
    request: async (method: string, params: { roots?: string[] }) => {
      calls.push(method);
      if (method === "folder.roots.set") roots = params.roots ?? [];
      return settings();
    },
  } as unknown as Pick<HubClient, "request">;
  const view = rtl.render(
    <FolderRootsPanel client={client} api={{} as AuthApi} totp={false} />,
  );
  await rtl.act(async () => {});
  const q = rtl.within(view.container);
  expect(q.getByRole("button", { name: "Browse for root" })).toBeTruthy();
  expect(
    (
      q.getByRole("button", {
        name: "Remove root /home/hub",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  await rtl.act(async () => {
    rtl.fireEvent.change(q.getByLabelText("Absolute root path"), {
      target: { value: "/home/alex" },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Add root" }));
  });
  expect(roots).toEqual(["/home/hub", "/home/alex"]);
  expect(view.container.textContent).toContain(
    "Hub can't read this folder (permission). Hub Unix user: hub-user",
  );
  await rtl.act(async () => {
    rtl.fireEvent.click(
      q.getByRole("button", { name: "Remove root /home/alex" }),
    );
  });
  expect(roots).toEqual(["/home/hub"]);
  expect(calls).toEqual([
    "folder.roots.get",
    "folder.roots.set",
    "folder.roots.set",
  ]);
});

test("a stale session opens the existing sign-in confirmation instead of claiming the root was saved", async () => {
  const client = {
    request: async (method: string) => {
      if (method === "folder.roots.set")
        throw new RpcError(ErrorCode.ReauthRequired, "confirm");
      return {
        roots: ["/home/hub"],
        home: "/home/hub",
        user: "hub-user",
        unreadable: [],
        deviceId: "dev_hub",
      };
    },
  } as unknown as Pick<HubClient, "request">;
  const view = rtl.render(
    <FolderRootsPanel client={client} api={{} as AuthApi} totp={false} />,
  );
  await rtl.act(async () => {});
  const q = rtl.within(view.container);
  await rtl.act(async () => {
    rtl.fireEvent.change(q.getByLabelText("Absolute root path"), {
      target: { value: "/home/alex/projects" },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Add root" }));
  });
  expect(view.container.textContent).toContain(
    "Changing Hub folder roots needs a recent sign-in.",
  );
  expect(
    q.queryByRole("button", { name: "Remove root /home/alex/projects" }),
  ).toBeNull();
});

test("renders nothing when the Hub has no built-in deviceId (e.g. containerized Hub)", async () => {
  const client = {
    request: async () => ({
      roots: ["/home/hub"],
      home: "/home/hub",
      user: "hub-user",
      unreadable: [],
    }),
  } as unknown as Pick<HubClient, "request">;
  const view = rtl.render(
    <FolderRootsPanel client={client} api={{} as AuthApi} totp={false} />,
  );
  await rtl.act(async () => {});
  expect(view.container.innerHTML).toBe("");
});
