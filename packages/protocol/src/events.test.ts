import { expect, test } from "bun:test";
import { fixtures as f } from "../testing/index.ts";
import { Event } from "./index.ts";

test("device.update carries only a validated view with fixed error codes", () => {
  const event = {
    seq: 1,
    ts: 1,
    type: "device.update" as const,
    data: { device: f.deviceUpdate },
  };
  expect(Event.parse(event)).toEqual(event);
  const failed = {
    ...f.deviceUpdate,
    stage: "failed",
    errorCode: "timeout",
    message: "private",
  };
  expect(
    Event.parse({ ...event, data: { device: failed } }).data,
  ).not.toHaveProperty("device.message");
  expect(
    Event.safeParse({
      ...event,
      data: { device: { ...failed, errorCode: "private" } },
    }).success,
  ).toBe(false);
});
