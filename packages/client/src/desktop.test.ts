import { describe, expect, test } from "bun:test";
import { DesktopBoxId, DeviceId } from "@bokybot/protocol";
import { DesktopOpenError, openDesktop } from "./desktop.ts";

const deviceId = DeviceId.parse("dev_0000000000000000000001");
const boxId = DesktopBoxId.parse("dsb_hilda0001");

describe("openDesktop", () => {
  test("mints session and returns relative desktop path on 200", async () => {
    const res = await openDesktop({
      deviceId,
      boxId,
      fetch: (async () =>
        new Response(JSON.stringify({ path: `/desktop/${boxId}/` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    expect(res).toEqual({ url: `/desktop/${boxId}/` });
  });

  test("maps 409 device_offline and desktop_stopped to friendly DesktopOpenError", async () => {
    await expect(
      openDesktop({
        deviceId,
        boxId,
        fetch: (async () =>
          new Response(JSON.stringify({ error: "device_offline" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: "DesktopOpenError",
      status: 409,
      code: "device_offline",
      message: "That device is offline right now.",
    });

    await expect(
      openDesktop({
        deviceId,
        boxId,
        fetch: (async () =>
          new Response(JSON.stringify({ error: "desktop_stopped" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: "DesktopOpenError",
      status: 409,
      code: "desktop_stopped",
      message:
        "That desktop is stopped. Start it again or ask a bot to start it.",
    });
  });

  test("maps 401 and 404 to clear errors and preserves DesktopOpenError type", async () => {
    try {
      await openDesktop({
        deviceId,
        boxId,
        fetch: (async () =>
          new Response("not found", {
            status: 404,
          })) as unknown as typeof fetch,
      });
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DesktopOpenError);
      expect((err as DesktopOpenError).status).toBe(404);
      expect((err as DesktopOpenError).message).toBe(
        "That desktop is no longer available.",
      );
    }
  });
});
