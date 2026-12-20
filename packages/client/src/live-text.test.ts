import { expect, test } from "bun:test";
import { createLiveTextStore } from "./live-text.ts";

test("LiveTextStore stores, updates, clears by run or conversation, and avoids redundant notifications", () => {
  const store = createLiveTextStore();
  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications++;
  });

  expect(store.getForRun("run_1")).toBe("");

  store.set("run_1", "conv_1", "Hello");
  expect(store.getForRun("run_1")).toBe("Hello");
  expect(notifications).toBe(1);

  // Identical update does not re-notify.
  store.set("run_1", "conv_1", "Hello");
  expect(notifications).toBe(1);

  store.set("run_1", "conv_1", "Hello world");
  expect(store.getForRun("run_1")).toBe("Hello world");
  expect(notifications).toBe(2);

  // Empty string clears the run entry.
  store.set("run_1", "conv_1", "");
  expect(store.getForRun("run_1")).toBe("");
  expect(notifications).toBe(3);

  store.set("run_2", "conv_2", "Working");
  store.set("run_3", "conv_2", "Another");
  store.set("run_4", "conv_3", "Other chat");
  store.clearConversation("conv_2");
  expect(store.getForRun("run_2")).toBe("");
  expect(store.getForRun("run_3")).toBe("");
  expect(store.getForRun("run_4")).toBe("Other chat");

  store.clearAll();
  expect(store.getForRun("run_4")).toBe("");
  unsubscribe();
});
