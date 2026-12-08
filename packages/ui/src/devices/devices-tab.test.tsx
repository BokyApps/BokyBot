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
  return { q, row, deletedCalls };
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
