/**
 * RA-17: picking which bots may use a device, when it joins and afterwards, by editing each
 * bot's `allowedDevices`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Bot, BotId, DeviceId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { authApi } from "../settings/auth-api.ts";
import { DeviceApprove } from "./DeviceApprove.tsx";
import {
  DeviceBotsEditor,
  initialChoice,
  nextAllowedDevices,
} from "./DeviceBots.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const pc = "device_pc000000000000000000" as DeviceId;
const laptop = "device_laptop0000000000000" as DeviceId;
const bot = (
  id: string,
  name: string,
  allowedDevices: Bot["allowedDevices"],
): Bot => ({ ...f.boss, id: id as BotId, name, allowedDevices });
const boss = bot("bot_boss", "Boss", "all");
const serverGuy = bot("bot_sg", "ServerGuy", [pc]);
const coder = bot("bot_coder", "Coder", "all");

function botsClient(bots: Bot[]) {
  const updates: { botId: string; allowedDevices: unknown }[] = [];
  return {
    updates,
    client: {
      // The Hub's current bots: a test may change them under an open screen.
      botList: async () => ({ bots: [...bots] }),
      botUpdate: async (p: { botId: BotId; allowedDevices?: unknown }) => {
        updates.push({ botId: p.botId, allowedDevices: p.allowedDevices });
        const i = bots.findIndex((x) => x.id === p.botId);
        const b = {
          ...(bots[i] as Bot),
          allowedDevices: p.allowedDevices as Bot["allowedDevices"],
        };
        bots[i] = b;
        return { bot: b };
      },
    } as unknown as Parameters<typeof DeviceBotsEditor>[0]["client"],
  };
}

describe("nextAllowedDevices", () => {
  test("ticking adds the device to a list; a bot on 'all' already has it, so nothing changes", () => {
    expect(nextAllowedDevices(serverGuy, laptop, true, [pc])).toEqual([
      pc,
      laptop,
    ]);
    expect(nextAllowedDevices(boss, laptop, true, [pc])).toBeNull();
  });

  test("unticking a bot on 'all' keeps the user's other devices as a list, never 'all' again", () => {
    expect(nextAllowedDevices(coder, laptop, false, [pc, laptop])).toEqual([
      pc,
    ]);
    expect(nextAllowedDevices(serverGuy, pc, false, [laptop])).toEqual([]);
    expect(nextAllowedDevices(serverGuy, laptop, false, [pc])).toBeNull();
  });

  test("a new device starts ticked for the bots on 'all' only, as it would be without the picker", () => {
    expect([...initialChoice([boss, serverGuy, coder], undefined)]).toEqual([
      boss.id,
      coder.id,
    ]);
  });
});

describe("approving a device", () => {
  test("the owner's ticks are saved to each bot once the device has joined, and only the bots that change", async () => {
    const { client: bots, updates } = botsClient([boss, serverGuy, coder]);
    const approved: unknown[] = [];
    const view = rtl.render(
      <DeviceApprove
        client={
          {
            deviceLookup: async () => ({
              request: {
                name: "asus",
                keyFingerprint: "SHA256:abc",
                expiresAt: Date.now() + 60_000,
              },
            }),
            deviceApprove: async (p: unknown) => {
              approved.push(p);
              return { deviceId: laptop };
            },
            deviceDeny: async () => ({ denied: true }),
          } as unknown as Parameters<typeof DeviceApprove>[0]["client"]
        }
        api={authApi({ fetch: () => new Promise(() => {}) })}
        totp={false}
        initialCode="BDFG-HJKL"
        botAccess={{ client: bots, ownerId: f.boss.userId, otherDevices: [pc] }}
        onDone={() => {}}
      />,
    );
    await view.findByText("Bots that may use this device");
    const box = (name: string) =>
      view.getByRole("checkbox", { name }) as HTMLInputElement;
    expect(box("Boss").checked).toBe(true);
    expect(box("ServerGuy").checked).toBe(false);
    await rtl.act(async () => {
      rtl.fireEvent.click(box("ServerGuy"));
      rtl.fireEvent.click(box("Coder"));
    });
    // Coder is on "all": the screen says what unticking it does before anything is saved.
    expect(view.getByText(/won't get new ones/)).toBeTruthy();
    expect(updates).toEqual([]);
    await rtl.act(async () => {
      rtl.fireEvent.change(view.getByPlaceholderText("7K2M-9QXD"), {
        target: { value: "7K2M-9QXD" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Add device" }));
    });
    await view.findByText("Device added");
    expect(approved).toHaveLength(1);
    expect(updates).toEqual([
      { botId: "bot_sg", allowedDevices: [pc, laptop] },
      { botId: "bot_coder", allowedDevices: [pc] },
    ]);
  });

  test("without botAccess (a member) there are no ticks and no bot is changed", async () => {
    const view = rtl.render(
      <DeviceApprove
        client={
          {
            deviceLookup: async () => ({
              request: { name: "asus", keyFingerprint: "k", expiresAt: 0 },
            }),
            deviceApprove: async () => ({ deviceId: laptop }),
            deviceDeny: async () => ({ denied: true }),
          } as unknown as Parameters<typeof DeviceApprove>[0]["client"]
        }
        api={authApi({ fetch: () => new Promise(() => {}) })}
        totp={false}
        initialCode="BDFG-HJKL"
        onDone={() => {}}
      />,
    );
    await view.findByText(/wants to/);
    expect(view.queryByText("Bots that may use this device")).toBeNull();
  });
});

describe("the device settings' editor", () => {
  test("starts from who reaches the device now and saves only after Save", async () => {
    const { client, updates } = botsClient([boss, serverGuy]);
    const view = rtl.render(
      <DeviceBotsEditor
        client={client}
        ownerId={f.boss.userId}
        deviceId={pc}
        otherDevices={[pc, laptop]}
      />,
    );
    await view.findByText("Bots that may use this device");
    const sg = view.getByRole("checkbox", {
      name: "ServerGuy",
    }) as HTMLInputElement;
    expect(sg.checked).toBe(true);
    const save = view.getByRole("button", {
      name: "Save bots",
    }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("checkbox", { name: "Boss" }));
    });
    expect(updates).toEqual([]);
    await rtl.act(async () => {
      rtl.fireEvent.click(save);
    });
    await view.findByText("Saved.");
    expect(updates).toEqual([{ botId: "bot_boss", allowedDevices: [laptop] }]);
  });

  test("a grant or removal made elsewhere after the screen loaded is kept: only the changed tick is applied (Sol's review of #416)", async () => {
    const nas = "device_nas000000000000000000" as DeviceId;
    const hub = [
      bot("bot_sg", "ServerGuy", [pc]),
      bot("bot_coder", "Coder", [laptop]),
    ];
    const { client, updates } = botsClient(hub);
    const view = rtl.render(
      <DeviceBotsEditor
        client={client}
        ownerId={f.boss.userId}
        deviceId={laptop}
        otherDevices={[pc, laptop, nas]}
      />,
    );
    await view.findByText("Bots that may use this device");
    // Another session, meanwhile: ServerGuy loses the PC, Coder gains the NAS.
    hub[0] = { ...(hub[0] as Bot), allowedDevices: [] };
    hub[1] = { ...(hub[1] as Bot), allowedDevices: [laptop, nas] };
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("checkbox", { name: "ServerGuy" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Save bots" }));
    });
    await view.findByText("Saved.");
    // ServerGuy gets the laptop on top of its *current* set (no PC brought back); Coder,
    // untouched here, is not written at all, so its NAS stays.
    expect(updates).toEqual([{ botId: "bot_sg", allowedDevices: [laptop] }]);
    expect(hub[1]?.allowedDevices).toEqual([laptop, nas]);
  });

  test("a failed re-read at Save writes nothing and keeps the ticks, so Save can be tried again (Sol's review of #416)", async () => {
    const { client, updates } = botsClient([boss, serverGuy]);
    let failNext = false;
    const flaky = {
      ...client,
      botList: async () => {
        if (failNext) {
          failNext = false;
          throw new Error("offline");
        }
        return client.botList();
      },
    } as typeof client;
    const view = rtl.render(
      <DeviceBotsEditor
        client={flaky}
        ownerId={f.boss.userId}
        deviceId={pc}
        otherDevices={[pc, laptop]}
      />,
    );
    await view.findByText("Bots that may use this device");
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("checkbox", { name: "Boss" }));
    });
    failNext = true;
    const save = () => view.getByRole("button", { name: "Save bots" });
    await rtl.act(async () => {
      rtl.fireEvent.click(save());
    });
    await view.findByText("The bots couldn't be read. Try again.");
    expect(updates).toEqual([]);
    expect(
      (view.getByRole("checkbox", { name: "Boss" }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    expect((save() as HTMLButtonElement).disabled).toBe(false);
    await rtl.act(async () => {
      rtl.fireEvent.click(save());
    });
    await view.findByText("Saved.");
    expect(updates).toEqual([{ botId: "bot_boss", allowedDevices: [laptop] }]);
  });
});
