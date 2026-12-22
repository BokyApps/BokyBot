import { beforeEach, describe, expect, test } from "bun:test";
import {
  clearDesktopSessionCache,
  desktopSession,
  parseShowEnvironment,
} from "./session.ts";

beforeEach(() => {
  clearDesktopSessionCache();
});

describe("systemctl --user show-environment parsing", () => {
  test("keeps only the desktop variables, and skips a $'…'-quoted value instead of half-decoding it", () => {
    const parsed = parseShowEnvironment(
      [
        "WAYLAND_DISPLAY=wayland-0",
        "DISPLAY=:0",
        "XDG_CURRENT_DESKTOP=GNOME:GNOME-Classic",
        "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
        "XAUTHORITY=$'/run/user/1000/xauth with space'",
        "SHELL=/bin/bash",
        "BOKY_NODE_TOKEN=a-secret",
        "EMPTY=",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      WAYLAND_DISPLAY: "wayland-0",
      DISPLAY: ":0",
      XDG_CURRENT_DESKTOP: "GNOME:GNOME-Classic",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    });
    expect(parsed.XAUTHORITY).toBeUndefined();
    expect(parsed.SHELL).toBeUndefined();
    expect(parsed.BOKY_NODE_TOKEN).toBeUndefined();
  });

  test("a malformed line costs only that line", () => {
    expect(
      parseShowEnvironment("=no-key\nWAYLAND_DISPLAY=\nDISPLAY=:1"),
    ).toEqual({ DISPLAY: ":1" });
  });
});

describe("desktopSession", () => {
  test("reads the desktop from the user manager, not from the node's own empty service environment", async () => {
    const asked: { file: string; args: readonly string[] }[] = [];
    const session = await desktopSession({
      platform: "linux",
      env: { PATH: "/usr/bin" },
      run: (file, args) => {
        asked.push({ file, args });
        return Promise.resolve(
          [
            "WAYLAND_DISPLAY=wayland-1",
            "XDG_RUNTIME_DIR=/run/user/1000",
            "XDG_CURRENT_DESKTOP=KDE",
          ].join("\n"),
        );
      },
    });
    expect(asked).toEqual([
      { file: "systemctl", args: ["--user", "show-environment"] },
    ]);
    expect(session).toEqual({
      session: "wayland",
      name: "KDE",
      env: {
        WAYLAND_DISPLAY: "wayland-1",
        XDG_RUNTIME_DIR: "/run/user/1000",
        XDG_CURRENT_DESKTOP: "KDE",
      },
    });
  });

  test("falls back to the node's own environment when systemctl answers nothing", async () => {
    const session = await desktopSession({
      platform: "linux",
      env: {
        DISPLAY: ":0",
        XDG_SESSION_TYPE: "x11",
        XDG_CURRENT_DESKTOP: "XFCE",
        PATH: "/usr/bin",
        BOKY_NODE_TOKEN: "secret",
      },
      run: () => Promise.resolve(undefined),
    });
    expect(session.session).toBe("x11");
    expect(session.name).toBe("XFCE");
    expect(session.env).toEqual({
      DISPLAY: ":0",
      XDG_SESSION_TYPE: "x11",
      XDG_CURRENT_DESKTOP: "XFCE",
    });
  });

  test("finds wayland-0 in the runtime directory when systemd does not name it", async () => {
    const looked: string[] = [];
    const session = await desktopSession({
      platform: "linux",
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      run: () => Promise.resolve(undefined),
      isSocket: (path) => {
        looked.push(path);
        return path === "/run/user/1000/wayland-0";
      },
    });
    expect(looked).toEqual(["/run/user/1000/wayland-0"]);
    expect(session.session).toBe("wayland");
    expect(session.env.WAYLAND_DISPLAY).toBe("wayland-0");
  });

  test("nobody signed in is none, with the allowlisted environment still reported", async () => {
    const session = await desktopSession({
      platform: "linux",
      env: {},
      run: () => Promise.resolve(undefined),
      isSocket: () => false,
    });
    expect(session).toEqual({ session: "none", env: {} });
  });

  test("Windows is always the interactive session, without a systemctl call", async () => {
    let ran = false;
    const session = await desktopSession({
      platform: "win32",
      run: () => {
        ran = true;
        return Promise.resolve(undefined);
      },
    });
    expect(session).toEqual({ session: "windows", env: {} });
    expect(ran).toBe(false);
  });

  test("macOS reports the macos desktop session", async () => {
    expect(await desktopSession({ platform: "darwin" })).toEqual({
      session: "macos",
      env: {},
    });
  });

  test("other platforms are none", async () => {
    expect(await desktopSession({ platform: "freebsd" })).toEqual({
      session: "none",
      env: {},
    });
  });

  test("a burst of calls shares one systemctl run for 10 s, then asks again", async () => {
    let runs = 0;
    let now = 1_000;
    const options = {
      platform: "linux" as const,
      env: {},
      now: () => now,
      run: () => {
        runs++;
        return Promise.resolve("DISPLAY=:0");
      },
    };
    await desktopSession(options);
    now += 9_000;
    await desktopSession(options);
    expect(runs).toBe(1);
    now += 1_001;
    await desktopSession(options);
    expect(runs).toBe(2);
  });

  test("a broken runner answers none instead of rejecting", async () => {
    const session = await desktopSession({
      platform: "linux",
      env: {},
      run: () => Promise.reject(new Error("no user manager")),
      isSocket: () => false,
    });
    expect(session).toEqual({ session: "none", env: {} });
  });
});
