import { afterEach, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { ErrorCode, RpcError } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { BotAccess } from "../bots/BotAccess.tsx";
import { FolderPicker } from "./FolderPicker.tsx";

withDom();
afterEach(() => rtl.cleanup());
const home = "/home/boky";
const device = { ...fixtures.vm, info: { ...fixtures.vmInfo, homeDir: home } };

function client() {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const paths = new Set([home, `${home}/projects`, `${home}/projects/demo`]);
  const rpc = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      const path = params.path === "~" ? home : String(params.path);
      if (method === "fs.mkdir") {
        const created = `${params.parent}/${params.name}`;
        paths.add(created);
        return { path: created };
      }
      if (!paths.has(path)) throw new Error("not allowed");
      return {
        path,
        parent: path === home ? null : path.slice(0, path.lastIndexOf("/")),
        entries: [...paths]
          .filter(
            (p) =>
              p.startsWith(`${path}/`) &&
              !p.slice(path.length + 1).includes("/"),
          )
          .map((p) => ({ name: p.slice(p.lastIndexOf("/") + 1), path: p })),
        truncated: false,
      };
    },
  } as unknown as Pick<HubClient, "request">;
  return { rpc, requests };
}

test("browse, Up, hidden folders and New folder use the selected device, and Select returns a validated path", async () => {
  const { rpc, requests } = client();
  const selected: string[] = [];
  const view = rtl.render(
    <FolderPicker
      client={rpc}
      device={device}
      initialPath=""
      onSelect={(path) => selected.push(path)}
      onClose={() => {}}
    />,
  );
  await rtl.act(async () => {});
  const q = rtl.within(view.container);
  expect(q.getByRole("dialog").getAttribute("aria-labelledby")).toBeTruthy();
  expect(
    (q.getByRole("button", { name: "Up" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "projects" }));
  });
  expect((q.getByLabelText("Folder path") as HTMLInputElement).value).toBe(
    `${home}/projects`,
  );
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByLabelText("Show hidden"));
  });
  expect(requests.at(-1)).toEqual({
    method: "fs.listDirs",
    params: { deviceId: device.id, path: `${home}/projects`, showHidden: true },
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Up" }));
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "New folder" }));
  });
  await rtl.act(async () => {
    rtl.fireEvent.change(q.getByLabelText("New folder name"), {
      target: { value: "Created" },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Create folder" }));
  });
  expect(
    requests.some(
      (r) =>
        r.method === "fs.mkdir" &&
        r.params.parent === home &&
        r.params.name === "Created",
    ),
  ).toBe(true);
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Select folder" }));
  });
  expect(selected).toEqual([`${home}/Created`]);
});

test("an edited path is checked by the RPC before selection, and a refused path is never selected", async () => {
  const { rpc, requests } = client();
  const selected: string[] = [];
  const view = rtl.render(
    <FolderPicker
      client={rpc}
      device={device}
      initialPath="~"
      onSelect={(path) => selected.push(path)}
      onClose={() => {}}
    />,
  );
  await rtl.act(async () => {});
  const q = rtl.within(view.container);
  await rtl.act(async () => {
    rtl.fireEvent.change(q.getByLabelText("Folder path"), {
      target: { value: "/etc" },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Select folder" }));
  });
  expect(requests.at(-1)?.params.path).toBe("/etc");
  expect(selected).toEqual([]);
  expect(q.getByRole("alert").textContent).toContain("not allowed");
});

test("Browse fills the bot's folder field and Add validates and preserves the selected device and read-only setting", async () => {
  const { rpc, requests } = client();
  const changes: unknown[] = [];
  const view = rtl.render(
    <BotAccess
      client={rpc}
      devices={[device]}
      sandbox={{ mode: "scoped", paths: [] }}
      onChange={(value) => changes.push(value)}
    />,
  );
  const q = rtl.within(view.container);
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Browse folders" }));
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "projects" }));
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Select folder" }));
  });
  expect(q.queryByRole("dialog")).toBeNull();
  expect((q.getByLabelText("Folder") as HTMLInputElement).value).toBe(
    `${home}/projects`,
  );
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Add folder" }));
  });
  expect(requests.at(-1)?.method).toBe("fs.listDirs");
  expect(changes).toEqual([
    {
      mode: "scoped",
      paths: [{ device: device.id, path: `${home}/projects`, ro: true }],
    },
  ]);
});

test("a manually typed path that the node refuses never enters the bot's folder list", async () => {
  const { rpc } = client();
  const changes: unknown[] = [];
  const view = rtl.render(
    <BotAccess
      client={rpc}
      devices={[device]}
      sandbox={{ mode: "scoped", paths: [] }}
      onChange={(value) => changes.push(value)}
    />,
  );
  const q = rtl.within(view.container);
  await rtl.act(async () => {
    rtl.fireEvent.change(q.getByLabelText("Folder"), {
      target: { value: "/etc" },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Add folder" }));
  });
  expect(changes).toEqual([]);
  expect(q.getByRole("alert").textContent).toContain("not allowed");
});

test("the root switcher survives an initial permission refusal and confines subsequent browsing to the selected root", async () => {
  const other = "/home/alex/projects";
  const rootInfo = { roots: [home, other], home, user: "hub-unix-user" };
  const requests: Record<string, unknown>[] = [];
  const rpc = {
    request: async (_method: string, params: Record<string, unknown>) => {
      requests.push(params);
      if (!params.root || params.root === home)
        throw new RpcError(ErrorCode.PermissionDenied, "permission", {
          rootInfo,
        });
      return {
        path: other,
        root: other,
        rootInfo,
        parent: null,
        entries: [],
        truncated: false,
      };
    },
  } as unknown as Pick<HubClient, "request">;
  const selected: string[] = [];
  const view = rtl.render(
    <FolderPicker
      client={rpc}
      device={device}
      initialPath="~"
      onSelect={(p) => selected.push(p)}
      onClose={() => {}}
    />,
  );
  await rtl.act(async () => {});
  const q = rtl.within(view.container);
  expect(q.getByRole("alert").textContent).toContain(
    "Hub can't read this folder (permission)",
  );
  expect(q.getByRole("alert").textContent).toContain("hub-unix-user");
  expect(q.getByRole("alert").textContent).toContain("OS permission change");
  expect(
    (q.getByRole("button", { name: "Select folder" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  await rtl.act(async () => {
    rtl.fireEvent.change(q.getByLabelText("Browse root"), {
      target: { value: other },
    });
  });
  expect(requests.at(-1)).toMatchObject({ root: other, path: other });
  expect(
    (q.getByRole("button", { name: "Up" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(q.queryByRole("button", { name: "home" })).toBeNull();
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Select folder" }));
  });
  expect(selected).toEqual([other]);
});
