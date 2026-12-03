/**
 * RD-02: the live check the card asks for, skipped when this machine has no podman or no
 * pinned image. It starts a real box from the manager's own argv, fetches `/` on its
 * loopback port, stops it, and deletes the container and its volume.
 *
 * `BUN_LIVE_DESKTOP=1` is not needed: the test skips itself when the runtime or the image is
 * absent, like the real-browser tests.
 */
import { describe, expect, test } from "bun:test";
import { DESKTOP_IMAGE } from "@bokybot/protocol";
import { createDesktopManager } from "./manager.ts";
import { detectRuntime, Runtime } from "./runtime.ts";

const probe = (() => {
  try {
    const found = detectRuntime((command) => Bun.which(command) ?? undefined);
    if (found === null) return null;
    const runtime = new Runtime(found);
    const image = Bun.spawnSync([found.bin, "image", "exists", DESKTOP_IMAGE], {
      stdout: "ignore",
      stderr: "ignore",
    });
    return image.exitCode === 0 ? runtime : null;
  } catch {
    return null;
  }
})();

describe("RD-02: a real box on this machine", () => {
  test.skipIf(probe === null)(
    "starts the pinned image, answers on its loopback port, then stops and deletes",
    async () => {
      if (probe === null) return;
      const manager = createDesktopManager({
        hubOrigin: "http://127.0.0.1:8080",
        runtime: probe,
        startTimeoutMs: 120_000,
      });
      manager.setDevice("dev_live000001" as never);
      try {
        const box = await manager.start();
        expect(box.state).toBe("running");
        const target = manager.target(box.id);
        const response = await fetch(`http://127.0.0.1:${target.port}/`, {
          redirect: "manual",
        });
        expect([200, 302].includes(response.status)).toBe(true);
        expect(response.headers.get("content-type")).toContain("text/html");
        // The box's own page is reachable, and it is the only thing on that port.
        await response.body?.cancel();
        expect((await manager.stop(box.id)).state).toBe("stopped");
        expect(await manager.remove(box.id)).toBe(true);
        // Only this test's box: a person's own box on the same machine is reconciled into
        // the list too, and is never this test's to remove.
        expect(manager.views().some((view) => view.id === box.id)).toBe(false);
      } finally {
        manager.dispose();
      }
    },
    240_000,
  );
});
