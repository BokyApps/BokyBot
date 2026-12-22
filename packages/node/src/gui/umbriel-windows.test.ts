import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowIsProtected } from "./guard.ts";
import { windowAt } from "./gui.ts";
import {
  checkUmbrielSocket,
  focusUmbrielWindow,
  parseUmbrielOutputs,
  parseUmbrielWindowList,
  queryUmbrielSocket,
  umbrielSocketPath,
} from "./umbriel-windows.ts";
import { detectDesktop } from "./wayland-backend.ts";
import { MAX_DISPLAYS, MAX_WINDOWS } from "./window-list.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function umbrielWindow(overrides: Record<string, unknown> = {}) {
  return {
    id: "98a4676b022e7cadb2c39eac9fb5bae6",
    app_id: "brave-origin",
    title: "BokyBot - Brave Origin",
    x: 10,
    y: 44,
    w: 1714,
    h: 1030,
    active: true,
    focused: true,
    minimized: false,
    visible: true,
    tab_hidden: false,
    floating: false,
    pinned: false,
    fullscreen: false,
    pid: 9728,
    output: "eDP-1",
    ...overrides,
  };
}

function umbrielOutput(overrides: Record<string, unknown> = {}) {
  return {
    name: "eDP-1",
    description: "Samsung Display Corp. 0x419D (eDP-1)",
    enabled: true,
    focused: true,
    position: { x: 0, y: 0 },
    logical_size: { width: 1734, height: 1084 },
    ...overrides,
  };
}

describe("detectDesktop for Umbriel", () => {
  test("recognizes Umbriel from XDG_CURRENT_DESKTOP case-insensitively", () => {
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "umbriel" })).toBe("umbriel");
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "Umbriel" })).toBe("umbriel");
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "umbriel:noctalia" })).toBe(
      "umbriel",
    );
  });

  test("falls back to XDG_SESSION_DESKTOP when XDG_CURRENT_DESKTOP is absent", () => {
    expect(detectDesktop({ XDG_SESSION_DESKTOP: "umbriel" })).toBe("umbriel");
    expect(
      detectDesktop({
        XDG_CURRENT_DESKTOP: "",
        XDG_SESSION_DESKTOP: "umbriel",
      }),
    ).toBe("umbriel");
  });

  test("preserves GNOME, KDE, and fail-closed other detection", () => {
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "ubuntu:GNOME" })).toBe(
      "gnome",
    );
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "KDE" })).toBe("kde");
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "sway" })).toBe("other");
    expect(detectDesktop({})).toBe("other");
  });
});

describe("umbrielSocketPath", () => {
  test("prefers UMBRIEL_SOCKET when set", () => {
    expect(
      umbrielSocketPath({
        UMBRIEL_SOCKET: "/run/user/1000/umbriel-wayland-0.sock",
        XDG_RUNTIME_DIR: "/run/user/1000",
        WAYLAND_DISPLAY: "wayland-1",
      }),
    ).toBe("/run/user/1000/umbriel-wayland-0.sock");
  });

  test("derives socket path from XDG_RUNTIME_DIR and WAYLAND_DISPLAY", () => {
    expect(
      umbrielSocketPath({
        XDG_RUNTIME_DIR: "/run/user/1000",
        WAYLAND_DISPLAY: "wayland-0",
      }),
    ).toBe("/run/user/1000/umbriel-wayland-0.sock");
  });

  test("rejects missing values, path traversal, and control characters", () => {
    expect(umbrielSocketPath({})).toBeNull();
    expect(umbrielSocketPath({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBeNull();
    expect(
      umbrielSocketPath({
        XDG_RUNTIME_DIR: "/run/user/1000",
        WAYLAND_DISPLAY: "../evil",
      }),
    ).toBeNull();
    expect(
      umbrielSocketPath({ UMBRIEL_SOCKET: "/tmp/umbriel\n.sock" }),
    ).toBeNull();
  });
});

describe("parseUmbrielWindowList", () => {
  test("parses realistic Asus Umbriel windows & outputs and filters disabled panels", () => {
    const parsed = parseUmbrielWindowList(
      [
        umbrielWindow(),
        umbrielWindow({
          id: "562b2c98c130fba8d0f93a305dcd124d",
          app_id: "org.kde.dolphin",
          title: "Downloads — Dolphin",
          x: 1736,
          y: 44,
          w: 851,
          h: 1030,
          active: false,
          focused: false,
          pid: 222093,
        }),
      ],
      [
        umbrielOutput(),
        umbrielOutput({
          name: "eDP-2",
          description: "Samsung Display Corp. 0x419D (eDP-2)",
          enabled: false,
          focused: false,
          position: { x: 0, y: 1085 },
          logical_size: { width: 0, height: 0 },
        }),
      ],
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.displays).toEqual([
      {
        id: "eDP-1",
        name: "Samsung Display Corp. 0x419D (eDP-1)",
        width: 1734,
        height: 1084,
        primary: true,
      },
    ]);
    expect(parsed?.positionedDisplays).toEqual([
      {
        id: "eDP-1",
        name: "Samsung Display Corp. 0x419D (eDP-1)",
        x: 0,
        y: 0,
        width: 1734,
        height: 1084,
        primary: true,
      },
    ]);
    expect(parsed?.windows).toEqual([
      {
        id: "98a4676b022e7cadb2c39eac9fb5bae6",
        app: "brave-origin",
        title: "BokyBot - Brave Origin",
        x: 10,
        y: 44,
        width: 1714,
        height: 1030,
        focused: true,
        minimized: false,
        fullscreen: false,
        floating: false,
      },
      {
        id: "562b2c98c130fba8d0f93a305dcd124d",
        app: "org.kde.dolphin",
        title: "Downloads — Dolphin",
        x: 1736,
        y: 44,
        width: 851,
        height: 1030,
        focused: false,
        minimized: false,
        fullscreen: false,
        floating: false,
      },
    ]);
  });

  test("accepts X11 windows with pid -1 and clips negative coordinates safely", () => {
    const parsed = parseUmbrielWindowList(
      [
        umbrielWindow({
          id: "x11win1",
          app_id: "steam",
          title: "Steam",
          pid: -1,
          x: -200,
          y: 0,
          w: 600,
          h: 400,
        }),
      ],
      [umbrielOutput()],
    );
    expect(parsed?.windows[0]).toMatchObject({
      id: "x11win1",
      app: "steam",
      x: 0,
      width: 400,
    });
  });

  test("orders fullscreen > pinned > floating > tiled topmost-first for hit testing", () => {
    const parsed = parseUmbrielWindowList(
      [
        umbrielWindow({
          id: "tiled",
          app_id: "firefox",
          title: "Docs",
          x: 0,
          y: 0,
          w: 1000,
          h: 800,
          active: false,
          floating: false,
        }),
        umbrielWindow({
          id: "floatvault",
          app_id: "bitwarden",
          title: "Bitwarden",
          x: 100,
          y: 100,
          w: 500,
          h: 400,
          active: true,
          floating: true,
        }),
      ],
      [umbrielOutput()],
    );
    expect(parsed).not.toBeNull();
    const visible = parsed?.windows.filter((w) => !w.minimized) ?? [];
    expect(visible.map((w) => w.id)).toEqual(["floatvault", "tiled"]);
    const hit = windowAt(visible, 250, 250);
    expect(hit?.id).toBe("floatvault");
    expect(hit !== undefined && windowIsProtected(hit)).toBe(true);
  });

  test("treats off-workspace (visible:false), tab_hidden, and minimized windows as minimized", () => {
    const parsed = parseUmbrielWindowList(
      [
        umbrielWindow({ id: "w1", visible: false, active: false }),
        umbrielWindow({ id: "w2", tab_hidden: true, active: false }),
        umbrielWindow({ id: "w3", minimized: true, active: false }),
        umbrielWindow({ id: "w4", visible: true, active: true }),
      ],
      [umbrielOutput()],
    );
    const byId = new Map(parsed?.windows.map((w) => [w.id, w]));
    expect(byId.get("w1")?.minimized).toBe(true);
    expect(byId.get("w2")?.minimized).toBe(true);
    expect(byId.get("w3")?.minimized).toBe(true);
    expect(byId.get("w4")?.minimized).toBe(false);
  });

  test("uses seat-level active over workspace-local focused, failing closed when a layer holds focus", () => {
    const parsed = parseUmbrielWindowList(
      [
        umbrielWindow({
          id: "ws1",
          app_id: "1password",
          title: "1Password",
          active: false,
          focused: true,
        }),
        umbrielWindow({
          id: "ws2",
          app_id: "ghostty",
          title: "Terminal",
          active: false,
          focused: false,
        }),
      ],
      [umbrielOutput()],
    );
    expect(parsed?.windows.every((w) => !w.focused)).toBe(true);
    expect(
      parsed?.windows.some((w) => !w.minimized && windowIsProtected(w)),
    ).toBe(true);
  });

  test("empty app_id survives parsing and is denied fail-closed by windowIsProtected", () => {
    const parsed = parseUmbrielWindowList(
      [umbrielWindow({ id: "anon1", app_id: "", title: "Untitled" })],
      [umbrielOutput()],
    );
    expect(parsed?.windows).toHaveLength(1);
    const first = parsed?.windows[0];
    expect(first !== undefined && windowIsProtected(first)).toBe(true);
  });

  test("fails closed (null) on > MAX_WINDOWS rather than truncating", () => {
    const tooMany = Array.from({ length: MAX_WINDOWS + 1 }, (_, i) =>
      umbrielWindow({ id: `w${i}`, active: i === 0 }),
    );
    expect(parseUmbrielWindowList(tooMany, [umbrielOutput()])).toBeNull();
  });

  test("fails closed (null) on > MAX_DISPLAYS enabled outputs or invalid enabled logical_size", () => {
    const tooManyOutputs = Array.from({ length: MAX_DISPLAYS + 1 }, (_, i) =>
      umbrielOutput({ name: `DP-${i}`, focused: i === 0 }),
    );
    expect(parseUmbrielOutputs(tooManyOutputs)).toBeNull();
    expect(
      parseUmbrielOutputs([
        umbrielOutput({ logical_size: { width: 0, height: 1084 } }),
      ]),
    ).toBeNull();
  });

  test("preserves left-scrolled off-screen windows (x + w <= 0) as minimized with valid non-zero dimensions", () => {
    const parsed = parseUmbrielWindowList(
      [
        umbrielWindow({
          id: "left-safe",
          app_id: "firefox",
          title: "Docs",
          x: -1800,
          y: 44,
          w: 1714,
          h: 1030,
          active: false,
          visible: true,
          minimized: false,
        }),
        umbrielWindow({
          id: "left-vault",
          app_id: "1password",
          title: "My Vault",
          x: -900,
          y: 44,
          w: 800,
          h: 600,
          active: false,
          visible: true,
          minimized: false,
        }),
        umbrielWindow({
          id: "onscreen",
          app_id: "ghostty",
          title: "Shell",
          x: 10,
          y: 44,
          w: 1714,
          h: 1030,
          active: true,
          visible: true,
        }),
      ],
      [umbrielOutput()],
    );
    expect(parsed).not.toBeNull();
    const byId = new Map(parsed?.windows.map((w) => [w.id, w]));
    const leftSafe = byId.get("left-safe");
    const leftVault = byId.get("left-vault");
    expect(leftSafe).toMatchObject({
      id: "left-safe",
      x: 0,
      width: 1714,
      height: 1030,
      minimized: true,
      focused: false,
    });
    expect(leftVault).toMatchObject({
      id: "left-vault",
      minimized: true,
      width: 800,
      height: 600,
    });
    expect(leftVault !== undefined && windowIsProtected(leftVault)).toBe(true);
    // On-screen visible hit-testing does NOT see left-scrolled minimized windows.
    const visible = parsed?.windows.filter((w) => !w.minimized) ?? [];
    expect(visible.map((w) => w.id)).toEqual(["onscreen"]);
    expect(windowAt(visible, 100, 100)?.id).toBe("onscreen");
  });

  test("fails closed (null) on malformed window/output shapes and bad ids", () => {
    expect(
      parseUmbrielWindowList("not-an-array", [umbrielOutput()]),
    ).toBeNull();
    expect(
      parseUmbrielWindowList([umbrielWindow()], "not-an-array"),
    ).toBeNull();
    expect(
      parseUmbrielWindowList(
        [umbrielWindow({ id: "../bad/id" })],
        [umbrielOutput()],
      ),
    ).toBeNull();
    expect(
      parseUmbrielWindowList([umbrielWindow({ w: 12.5 })], [umbrielOutput()]),
    ).toBeNull();
  });
});

describe("queryUmbrielSocket and checkUmbrielSocket", () => {
  test("queries a real UNIX socket and fails closed on err, bad JSON, or timeout", async () => {
    const dir = tempDir("boky-umbriel-ipc-");
    const sockPath = join(dir, "umbriel-wayland-0.sock");
    let mode: "ok" | "err" | "garbage" | "hang" = "ok";

    const server = Bun.listen({
      unix: sockPath,
      socket: {
        data(socket, chunk) {
          const line = new TextDecoder().decode(chunk).trim();
          const req = JSON.parse(line) as { cmd: string };
          if (mode === "hang") return;
          if (mode === "err") {
            socket.write('{"err":"compositor busy"}\n');
            socket.end();
            return;
          }
          if (mode === "garbage") {
            socket.write("not json\n");
            socket.end();
            return;
          }
          const reply =
            req.cmd === "windows" ? [umbrielWindow()] : [umbrielOutput()];
          socket.write(`${JSON.stringify({ ok: reply })}\n`);
          socket.end();
        },
      },
    });
    cleanups.push(() => server.stop(true));

    const uid = process.getuid?.();
    expect(await checkUmbrielSocket(sockPath, uid)).toBe(true);
    expect(
      await checkUmbrielSocket(sockPath, uid === undefined ? 0 : uid + 1),
    ).toBe(false);

    const linkPath = join(dir, "link.sock");
    symlinkSync(sockPath, linkPath);
    expect(await checkUmbrielSocket(linkPath, uid)).toBe(false);

    const regularFile = join(dir, "not-a-socket");
    writeFileSync(regularFile, "hello");
    expect(await checkUmbrielSocket(regularFile, uid)).toBe(false);

    const windows = await queryUmbrielSocket(sockPath, "windows", 1000);
    expect(Array.isArray(windows)).toBe(true);

    mode = "err";
    await expect(
      queryUmbrielSocket(sockPath, "windows", 1000),
    ).rejects.toMatchObject({ code: "no_window_list" });

    mode = "garbage";
    await expect(
      queryUmbrielSocket(sockPath, "windows", 1000),
    ).rejects.toMatchObject({ code: "no_window_list" });

    mode = "hang";
    await expect(
      queryUmbrielSocket(sockPath, "windows", 50),
    ).rejects.toMatchObject({ code: "no_window_list" });
  });

  test("focusUmbrielWindow sends typed window-focus action over UNIX socket and handles ok:null / err / invalid ids", async () => {
    const dir = tempDir("boky-umbriel-focus-");
    const sockPath = join(dir, "umbriel-wayland-0.sock");
    const received: unknown[] = [];
    let replyLine = '{"ok":null}\n';

    const server = Bun.listen({
      unix: sockPath,
      socket: {
        data(socket, chunk) {
          const line = new TextDecoder().decode(chunk).trim();
          received.push(JSON.parse(line));
          socket.write(replyLine);
          socket.end();
        },
      },
    });
    cleanups.push(() => server.stop(true));

    await focusUmbrielWindow(
      sockPath,
      "98a4676b022e7cadb2c39eac9fb5bae6",
      1000,
    );
    expect(received).toEqual([
      {
        cmd: "action",
        action: "window-focus",
        window: "98a4676b022e7cadb2c39eac9fb5bae6",
      },
    ]);

    replyLine = '{"err":"window not found"}\n';
    await expect(
      focusUmbrielWindow(sockPath, "win123", 1000),
    ).rejects.toMatchObject({ code: "unsupported" });

    // Invalid window ID rejected before touching socket.
    await expect(
      focusUmbrielWindow(sockPath, "bad id\n", 1000),
    ).rejects.toMatchObject({ code: "unsupported" });
  });
});
