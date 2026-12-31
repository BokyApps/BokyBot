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
import { DevicesTab, formatPushAllSummary } from "../shell/DevicesTab.tsx";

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

    // Settings panel for f.pc is open initially, without the old buried Desktop launcher.
    expect(q.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(q.queryByRole("button", { name: "Start desktop" })).toBeNull();
    expect(q.queryByRole("button", { name: "Open desktop" })).toBeNull();
    expect(q.getByRole("button", { name: "Revoke proxy tokens" })).toBeTruthy();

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

test("refreshes status after reconnect, dispatches updates and renders live progress and safe errors", async () => {
  const store = createStore({ ...initialState, devices: { [f.vm.id]: f.vm } });
  const calls: unknown[] = [];
  const listeners = new Set<() => void>();
  const device = { ...f.deviceUpdate, stage: "idle" as const, online: false };
  let connection = { state: "live", user: f.owner };
  const client = {
    store,
    get connection() {
      return connection;
    },
    subscribeConnection: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    deviceUpdateStatus: async () => {
      calls.push("status");
      store.setDeviceUpdates([device]);
    },
    deviceUpdatePush: async (id: DeviceId, opts: unknown) => {
      calls.push([id, opts]);
      store.setDeviceUpdates([{ ...device, stage: "queued" }]);
    },
    deviceUpdateCancel: async (id: DeviceId) => {
      calls.push(["cancel", id]);
      store.setDeviceUpdates([{ ...device, online: true }]);
    },
    deviceUpdatePushAll: async (opts: unknown) => {
      calls.push(["all", opts]);
      throw new Error("private remote error");
    },
  } as unknown as HubClient;
  const view = rtl.render(
    <HubProvider client={client} autoConnect={false}>
      <DevicesTab auth={undefined} initialManageDeviceId={undefined} />
    </HubProvider>,
  );
  const q = rtl.within(view.container);
  const click = async (name: string) =>
    rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name }));
    });
  expect(calls).toEqual(["status"]);
  for (const state of ["reconnecting", "live"]) {
    await rtl.act(async () => {
      connection = { ...connection, state };
      for (const listener of listeners) listener();
    });
  }
  expect(calls).toEqual(["status", "status"]);
  await click("Queue update");
  expect(calls.at(-1)).toEqual([f.vm.id, { queueIfOffline: true }]);
  await click("Cancel update");
  expect(calls.at(-1)).toEqual(["cancel", f.vm.id]);
  await click("Push update to nodes");
  expect(calls.at(-1)).toEqual(["all", { queueIfOffline: true }]);
  expect(view.container.textContent).not.toContain("private remote error");
  expect(q.getByText("Couldn't do that. Try again.")).toBeTruthy();
  await click("Update");
  expect(calls.at(-1)).toEqual([f.vm.id, { queueIfOffline: false }]);
  await rtl.act(async () => {
    store.applyEvents([
      {
        seq: 1,
        ts: 1,
        type: "device.update",
        data: { device: f.deviceUpdate },
      },
    ]);
  });
  expect(q.getByText(/Downloading.*40%/)).toBeTruthy();
});

test("Push update to nodes reports online and queued offline counts cleanly", async () => {
  expect(formatPushAllSummary(2, 1)).toBe(
    "Updating 2 online, queued for 1 offline.",
  );
  expect(formatPushAllSummary(1, 0)).toBe("Updating 1 online.");
  expect(formatPushAllSummary(0, 3)).toBe("Queued update for 3 offline.");
  expect(formatPushAllSummary(0, 0)).toBe(
    "No eligible nodes needed an update.",
  );

  const store = createStore({
    ...initialState,
    devices: { [f.vm.id]: f.vm, [f.pc.id]: { ...f.pc, status: "offline" } },
  });
  const client = {
    store,
    connection: { state: "live", user: f.owner },
    subscribeConnection: () => () => {},
    deviceUpdateStatus: async () => {
      store.setDeviceUpdates([
        { ...f.deviceUpdate, deviceId: f.vm.id, stage: "idle", online: true },
        { ...f.deviceUpdate, deviceId: f.pc.id, stage: "idle", online: false },
      ]);
    },
    deviceUpdatePushAll: async () => {
      store.setDeviceUpdates([
        {
          ...f.deviceUpdate,
          deviceId: f.vm.id,
          stage: "pushing",
          online: true,
        },
        {
          ...f.deviceUpdate,
          deviceId: f.pc.id,
          stage: "queued",
          online: false,
        },
      ]);
      return {
        pushed: [f.vm.id],
        queued: [f.pc.id],
        skipped: [],
        devices: [],
      };
    },
  } as unknown as HubClient;
  const view = rtl.render(
    <HubProvider client={client} autoConnect={false}>
      <DevicesTab auth={undefined} initialManageDeviceId={undefined} />
    </HubProvider>,
  );
  const q = rtl.within(view.container);
  await rtl.waitFor(() => {
    expect(
      q.getByRole("button", { name: "Push update to nodes" }),
    ).toBeTruthy();
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      q.getByRole("button", { name: "Push update to nodes" }),
    );
  });
  expect(q.getByRole("status").textContent).toBe(
    "Updating 1 online, queued for 1 offline.",
  );
  expect(q.getByText("Update queued — will update when online")).toBeTruthy();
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
