import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import { HubProvider } from "@bokybot/client/react";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Device, DeviceId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { authApi } from "../settings/auth-api.ts";
import { DevicesTab } from "../shell/DevicesTab.tsx";

withDom();

let originalConfirm: typeof window.confirm | undefined;
beforeEach(() => {
  originalConfirm = window.confirm;
});
afterEach(async () => {
  if (originalConfirm) window.confirm = originalConfirm;
  await rtl.act(async () => rtl.cleanup());
});

const never = () => new Promise<never>(() => {});

function setup(devices: readonly Device[], initialManageDeviceId?: DeviceId) {
  let seq = 1;
  const state: HubState = {
    ...initialState,
    devices: Object.fromEntries(devices.map((d) => [d.id as string, d])),
  };
  const store = createStore(state);
  const deletedCalls: DeviceId[] = [];
  const renamedCalls: Array<{ deviceId: DeviceId; name: string | null }> = [];
  const client = {
    store,
    connection: {
      state: "live" as const,
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      user: f.owner,
      headSeq: 1,
    },
    subscribeConnection: () => () => {},
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),
    botList: () => Promise.resolve({ bots: [] }),
    deviceFacts: never,
    deviceRename: async (deviceId: DeviceId, name: string | null) => {
      renamedCalls.push({ deviceId, name });
      const current = store.getState().devices[deviceId as string];
      if (!current) throw new Error("missing device");
      const next: Device =
        name === null
          ? (() => {
              const { defaultName: _drop, ...rest } = current;
              return {
                ...rest,
                name:
                  current.defaultName ?? current.info?.hostname ?? current.name,
              };
            })()
          : {
              ...current,
              name,
              defaultName: current.defaultName ?? current.name,
            };
      store.applyEvents([
        {
          seq: ++seq,
          ts: 1_791_000_000_000 + seq,
          type: "device.updated",
          data: { device: next },
        },
      ]);
      return { device: next };
    },
    deviceDelete: async (deviceId: DeviceId) => {
      deletedCalls.push(deviceId);
      store.applyEvents([
        {
          seq: ++seq,
          ts: 1_791_000_000_000 + seq,
          type: "device.deleted",
          data: { deviceId },
        },
      ]);
      return { deleted: true };
    },
  } as unknown as HubClient;
  const auth = {
    api: authApi({ fetch: async () => new Response("[]") }),
    totp: false,
  };
  const view = rtl.render(
    <HubProvider client={client} autoConnect={false}>
      <DevicesTab auth={auth} initialManageDeviceId={initialManageDeviceId} />
    </HubProvider>,
  );
  const q = rtl.within(view.container);
  const row = (name: string) =>
    q.getByText(name, { selector: "span" }).closest("li") as HTMLElement;
  return { q, row, deletedCalls, renamedCalls };
}

describe("DevicesTab delete flow", () => {
  test("cancelling confirmation keeps the device and sends no delete RPC", async () => {
    const revoked: Device = { ...f.vm, revokedAt: 1_791_000_000_000 };
    const prompts: string[] = [];
    window.confirm = (message?: string) => {
      prompts.push(message ?? "");
      return false;
    };
    const { q, row, deletedCalls } = setup([f.pc, revoked]);

    const delButton = rtl
      .within(row(revoked.name))
      .getByRole("button", { name: "Delete" });
    await rtl.act(async () => {
      rtl.fireEvent.click(delButton);
    });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(revoked.name);
    expect(deletedCalls).toEqual([]);
    expect(q.getByText(revoked.name)).toBeTruthy();
  });

  test("confirming Delete on a revoked device removes the row and shows a status message", async () => {
    const revoked: Device = { ...f.vm, revokedAt: 1_791_000_000_000 };
    const prompts: string[] = [];
    window.confirm = (message?: string) => {
      prompts.push(message ?? "");
      return true;
    };
    const { q, row, deletedCalls } = setup([f.pc, revoked]);

    const delButton = rtl
      .within(row(revoked.name))
      .getByRole("button", { name: "Delete" });
    await rtl.act(async () => {
      rtl.fireEvent.click(delButton);
    });

    expect(prompts).toHaveLength(1);
    expect(deletedCalls).toEqual([revoked.id]);
    await rtl.waitFor(() => {
      expect(q.queryByText(revoked.name)).toBeNull();
    });
    expect(q.getByRole("status").textContent).toBe(
      `${revoked.name} was deleted.`,
    );
    expect(q.getByText(f.pc.name)).toBeTruthy();
  });

  test("confirming Delete on an active device with open Settings closes the editor and removes the row", async () => {
    window.confirm = () => true;
    const { q, row, deletedCalls } = setup([f.pc, f.vm], f.pc.id);

    // Settings panel for f.pc is open initially.
    expect(q.getByRole("button", { name: "Done" })).toBeTruthy();

    const delButton = rtl
      .within(row(f.pc.name))
      .getByRole("button", { name: "Delete" });
    await rtl.act(async () => {
      rtl.fireEvent.click(delButton);
    });

    expect(deletedCalls).toEqual([f.pc.id]);
    await rtl.waitFor(() => {
      expect(q.queryByText(f.pc.name)).toBeNull();
    });
    expect(q.queryByRole("button", { name: "Done" })).toBeNull();
    expect(q.getByRole("status").textContent).toBe(`${f.pc.name} was deleted.`);
  });
});

describe("DevicesTab inline rename flow", () => {
  test("renaming an owned device saves immediately without step-up and supports resetting to default", async () => {
    const devbox: Device = {
      ...f.vm,
      name: "s39212.dartnode.com",
      info: {
        os: "linux",
        arch: "x64",
        hostname: "s39212.dartnode.com",
        username: "sarel",
        homeDir: "/home/sarel",
        shells: ["bash"],
        tools: [],
        nodeVersion: "0.1.0",
      },
    };
    const { q, row, renamedCalls } = setup([devbox]);

    const renameBtn = rtl
      .within(row("s39212.dartnode.com"))
      .getByRole("button", { name: "Rename" });
    await rtl.act(async () => {
      rtl.fireEvent.click(renameBtn);
    });

    const input = q.getByLabelText("Display name") as HTMLInputElement;
    expect(input.value).toBe("s39212.dartnode.com");

    await rtl.act(async () => {
      rtl.fireEvent.change(input, { target: { value: "  Devbox  " } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });

    expect(renamedCalls).toEqual([{ deviceId: devbox.id, name: "Devbox" }]);
    await rtl.waitFor(() => {
      expect(q.getByText("Devbox", { selector: "span" })).toBeTruthy();
    });
    expect(q.getByText("Server · s39212.dartnode.com")).toBeTruthy();
    expect(q.getByRole("status").textContent).toBe("Renamed to Devbox.");

    // Open Rename again and reset back to default hostname.
    const renameAgain = rtl
      .within(row("Devbox"))
      .getByRole("button", { name: "Rename" });
    await rtl.act(async () => {
      rtl.fireEvent.click(renameAgain);
    });
    expect(q.getByText("Default: s39212.dartnode.com")).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Reset to default" }));
    });

    expect(renamedCalls).toEqual([
      { deviceId: devbox.id, name: "Devbox" },
      { deviceId: devbox.id, name: null },
    ]);
    await rtl.waitFor(() => {
      expect(
        q.getByText("s39212.dartnode.com", { selector: "span" }),
      ).toBeTruthy();
    });
    expect(q.getByRole("status").textContent).toBe(
      "Reset device name to s39212.dartnode.com.",
    );
  });

  test("shared and revoked devices do not offer a Rename button", () => {
    const shared: Device = { ...f.pc, userId: f.member.id, name: "Shared PC" };
    const revoked: Device = {
      ...f.vm,
      name: "Old VM",
      revokedAt: 1_791_000_000_000,
    };
    const { row } = setup([shared, revoked]);

    expect(
      rtl.within(row("Shared PC")).queryByRole("button", { name: "Rename" }),
    ).toBeNull();
    expect(
      rtl.within(row("Old VM")).queryByRole("button", { name: "Rename" }),
    ).toBeNull();
  });
});
