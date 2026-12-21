import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectSessionBus } from "./dbus.ts";
import { callHelper, socketTransport } from "./helper.ts";
import type { GuiBackend } from "./helper-backend.ts";
import { main as cliMain } from "./helper-cli.ts";
import { startHelperServer } from "./helper-server.ts";
import {
  DEFAULT_BOT_WINDOW_MS,
  DEFAULT_DOUBLE_ESC_WINDOW_MS,
  DEFAULT_KILL_SWITCH_LATCH_MS,
  OverrideMonitor,
} from "./override.ts";
import { FakeBus, TEST_UID } from "./testing/fake-bus.ts";
import { FakePortal } from "./testing/fake-desktop.ts";
import { WaylandBackend } from "./wayland-backend.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Physical Override & Kill-Switch Monitor", () => {
  test("trips user_intervened when physical pointer drifts > 24px within 30s of bot move", () => {
    let now = 10_000;
    const monitor = new OverrideMonitor({ now: () => now });

    monitor.recordBotPointer(100, 100);
    // Small jitter <= 24px stays allowed.
    expect(monitor.checkPointerDrift(115, 110)).toEqual({ ok: true });
    expect(monitor.check()).toEqual({ ok: true });

    // Displacement of 30px (> 24px) within 30s trips user_intervened.
    now += 5_000;
    const drift = monitor.checkPointerDrift(130, 100);
    expect(drift).toEqual({ ok: false, code: "user_intervened", driftPx: 30 });
    expect(monitor.check()).toEqual({ ok: false, code: "user_intervened" });

    // Resuming clears the latch.
    monitor.resume();
    expect(monitor.check()).toEqual({ ok: true });

    // Past the 30s window, pointer movement does not trip override.
    monitor.recordBotPointer(200, 200);
    now += DEFAULT_BOT_WINDOW_MS + 1;
    expect(monitor.checkPointerDrift(600, 600)).toEqual({ ok: true });
  });

  test("X11 Esc+Esc double-tap within <= 700ms trips kill_switch latch for 60s", () => {
    let now = 1_000;
    const monitor = new OverrideMonitor({ now: () => now });

    expect(monitor.recordKeyEvent("Escape")).toBe(false);
    now += DEFAULT_DOUBLE_ESC_WINDOW_MS + 1;
    // Too far apart: resets detector, does not trip.
    expect(monitor.recordKeyEvent("Escape")).toBe(false);
    expect(monitor.check()).toEqual({ ok: true });

    // Intervening non-Escape key resets detector.
    now += 100;
    expect(monitor.recordKeyEvent("a")).toBe(false);
    now += 100;
    expect(monitor.recordKeyEvent("Escape")).toBe(false);

    // Second Escape within 700ms trips kill_switch for 60s.
    now += 400;
    expect(monitor.recordKeyEvent("esc")).toBe(true);
    expect(monitor.check()).toEqual({ ok: false, code: "kill_switch" });

    // Still latched at 59s, auto-expires at 60s.
    now += DEFAULT_KILL_SWITCH_LATCH_MS - 1;
    expect(monitor.check()).toEqual({ ok: false, code: "kill_switch" });
    now += 1;
    expect(monitor.check()).toEqual({ ok: true });
  });

  test("open-ended panic() latch is never shortened by finite trips, and finite latches take Math.max", () => {
    let now = 5_000;
    const monitor = new OverrideMonitor({ now: () => now });

    // Open-ended panic() sets latchUntil === undefined.
    monitor.panic();
    expect(monitor.state()).toMatchObject({
      blocked: true,
      reason: "kill_switch",
    });
    expect(monitor.state().latchUntil).toBeUndefined();

    // Esc+Esc, portal close, or pointer drift must NOT shorten an open-ended panic to 60s!
    monitor.recordBotPointer(100, 100);
    monitor.recordKeyEvent("Escape");
    monitor.recordKeyEvent("Escape");
    monitor.onPortalSessionClosed();
    monitor.checkPointerDrift(300, 300);
    expect(monitor.state().latchUntil).toBeUndefined();
    expect(monitor.state().reason).toBe("kill_switch");

    now += DEFAULT_KILL_SWITCH_LATCH_MS * 10;
    expect(monitor.check()).toEqual({ ok: false, code: "kill_switch" });

    // Explicit resume clears it.
    monitor.resume();
    expect(monitor.check()).toEqual({ ok: true });

    // Finite latch: longer latch (300s) is never shortened by a shorter 60s trip.
    monitor.panic(300_000);
    const longUntil = monitor.state().latchUntil;
    now += 1_000;
    monitor.onPortalSessionClosed();
    expect(monitor.state().latchUntil).toBe(longUntil);
    now += 298_999;
    expect(monitor.check()).toEqual({ ok: false, code: "kill_switch" });
    now += 1;
    expect(monitor.check()).toEqual({ ok: true });
  });

  test("Wayland portal Session.Closed trips kill_switch instead of silently re-opening", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wayland-override-"));
    const fakeBus = await FakeBus.start(dir);
    cleanups.push(async () => {
      await fakeBus.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const portal = new FakePortal();
    portal.install(fakeBus);

    const override = new OverrideMonitor();
    const client = new WaylandBackend({
      connect: () =>
        connectSessionBus({
          address: `unix:path=${fakeBus.path}`,
          uid: TEST_UID,
        }),
      stateDir: join(dir, "state"),
      override,
    });
    cleanups.push(() => client.close());

    await client.mouse({
      id: "r1",
      op: "mouse",
      action: "move",
      x: 10,
      y: 20,
      button: "left",
    });
    expect(
      portal.calls.filter((c) => c.member === "CreateSession"),
    ).toHaveLength(1);

    // User clicks GNOME/KDE top-bar stop-sharing pill -> Session.Closed fires.
    portal.closeSession();
    await delay(30);

    expect(override.check()).toEqual({ ok: false, code: "kill_switch" });
    await expect(
      client.mouse({
        id: "r2",
        op: "mouse",
        action: "move",
        x: 20,
        y: 30,
        button: "left",
      }),
    ).rejects.toMatchObject({ code: "kill_switch" });
    // Must NOT have opened a second session!
    expect(
      portal.calls.filter((c) => c.member === "CreateSession"),
    ).toHaveLength(1);

    // Explicit resume allows creating a fresh session again.
    override.resume();
    await client.mouse({
      id: "r3",
      op: "mouse",
      action: "move",
      x: 30,
      y: 40,
      button: "left",
    });
    expect(
      portal.calls.filter((c) => c.member === "CreateSession"),
    ).toHaveLength(2);
  });

  test("bokybot-gui-helper --panic and --resume toggle the helper server kill switch over Unix socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-panic-"));
    const socket = join(dir, "gui.sock");
    const backend: GuiBackend = {
      async screenshot() {
        return {
          png: Uint8Array.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
          ]),
          width: 10,
          height: 10,
        };
      },
      async mouse() {
        return { x: 10, y: 20 };
      },
      async keyboard() {},
      async windows() {
        return { displays: [], windows: [] };
      },
    };
    const server = startHelperServer({ endpoint: socket, backend });
    chmodSync(socket, 0o600);
    cleanups.push(() => {
      server.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const out: string[] = [];
    const io = {
      out: (s: string) => out.push(s),
      err: (s: string) => out.push(s),
    };

    expect(
      await cliMain(["--panic", "--socket", socket], {
        env: {},
        io,
        platform: "linux",
      }),
    ).toBe(0);
    expect(out.join("")).toContain("kill switch latched");

    const blocked = await callHelper(
      { id: "m1", op: "mouse", action: "click", x: 5, y: 5, button: "left" },
      {
        endpoint: socket,
        timeoutMs: 3000,
        signal: new AbortController().signal,
        transport: socketTransport,
      },
    );
    expect(blocked).toMatchObject({
      ok: false,
      error: { code: "kill_switch" },
    });

    expect(
      await cliMain(["--resume", "--socket", socket], {
        env: {},
        io,
        platform: "linux",
      }),
    ).toBe(0);

    const allowed = await callHelper(
      { id: "m2", op: "mouse", action: "click", x: 5, y: 5, button: "left" },
      {
        endpoint: socket,
        timeoutMs: 3000,
        signal: new AbortController().signal,
        transport: socketTransport,
      },
    );
    expect(allowed).toEqual({
      ok: true,
      reply: { kind: "mouse", x: 10, y: 20 },
    });
  });
});
