import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowIsProtected } from "./guard.ts";
import { windowAt } from "./gui.ts";
import {
  checkHyprlandSocket,
  focusHyprlandWindow,
  hyprlandSocketCandidates,
  parseHyprlandMonitors,
  parseHyprlandWindowList,
  queryHyprlandSocket,
  resolveHyprlandSocket,
} from "./hyprland-windows.ts";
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

function hyprClient(overrides: Record<string, unknown> = {}) {
  return {
    address: "0x55b73d7be770",
    mapped: true,
    hidden: false,
    visible: true,
    at: [10, 42],
    size: [1900, 1028],
    workspace: { id: 1, name: "1" },
    floating: false,
    pinned: false,
    fullscreen: 0,
    overFullscreen: false,
    focusHistoryID: 0,
    class: "Alacritty",
    initialClass: "Alacritty",
    title: "omarchy — nvim",
    initialTitle: "Alacritty",
    pid: 12345,
    ...overrides,
  };
}

function hyprMonitor(overrides: Record<string, unknown> = {}) {
  return {
    id: 0,
    name: "DP-1",
    description: "Dell Inc. DELL U2723QE",
    width: 3840,
    height: 2160,
    x: 0,
    y: 0,
    scale: 1.6,
    transform: 0,
    focused: true,
    disabled: false,
    activeWorkspace: { id: 1, name: "1" },
    specialWorkspace: { id: 0, name: "" },
    ...overrides,
  };
}

describe("detectDesktop for Hyprland and Omarchy", () => {
  test("recognizes Hyprland, UWSM, Omarchy, and HYPRLAND_INSTANCE_SIGNATURE", () => {
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "Hyprland" })).toBe("hyprland");
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "hyprland" })).toBe("hyprland");
    expect(detectDesktop({ XDG_SESSION_DESKTOP: "hyprland-uwsm" })).toBe(
      "hyprland",
    );
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "Omarchy" })).toBe("hyprland");
    expect(
      detectDesktop({
        XDG_CURRENT_DESKTOP: "wayland",
        HYPRLAND_INSTANCE_SIGNATURE: "abc123_1700000000_999",
      }),
    ).toBe("hyprland");
    expect(
      detectDesktop({
        HYPRLAND_INSTANCE_SIGNATURE: "abc123_1700000000_999",
      }),
    ).toBe("hyprland");
  });

  test("preserves GNOME, KDE, Umbriel, and fail-closed other detection", () => {
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "GNOME" })).toBe("gnome");
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "KDE" })).toBe("kde");
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "umbriel" })).toBe("umbriel");
    expect(detectDesktop({ XDG_CURRENT_DESKTOP: "sway" })).toBe("other");
    expect(detectDesktop({})).toBe("other");
  });
});

describe("hyprlandSocketCandidates and resolveHyprlandSocket", () => {
  test("prefers $XDG_RUNTIME_DIR/hypr/<sig>/.socket.sock before /tmp fallback", () => {
    expect(
      hyprlandSocketCandidates({
        XDG_RUNTIME_DIR: "/run/user/1000",
        HYPRLAND_INSTANCE_SIGNATURE: "sig123_1700000000",
      }),
    ).toEqual([
      "/run/user/1000/hypr/sig123_1700000000/.socket.sock",
      "/tmp/hypr/sig123_1700000000/.socket.sock",
    ]);
  });

  test("rejects missing, traversal, or control-character signatures", () => {
    expect(hyprlandSocketCandidates({})).toEqual([]);
    expect(
      hyprlandSocketCandidates({
        XDG_RUNTIME_DIR: "/run/user/1000",
        HYPRLAND_INSTANCE_SIGNATURE: "../escape",
      }),
    ).toEqual([]);
    expect(
      hyprlandSocketCandidates({
        XDG_RUNTIME_DIR: "/run/user/1000",
        HYPRLAND_INSTANCE_SIGNATURE: "sig\n123",
      }),
    ).toEqual([]);
  });

  test("falls back to single unambiguous instance when signature is absent, fails closed when ambiguous", async () => {
    const dir = tempDir("boky-hypr-resolve-");
    const sig1Dir = join(dir, "hypr", "inst1");
    mkdirSync(sig1Dir, { recursive: true, mode: 0o700 });
    const sock1 = join(sig1Dir, ".socket.sock");
    const s1 = Bun.listen({
      unix: sock1,
      socket: { data() {} },
    });
    cleanups.push(() => s1.stop(true));

    const uid = process.getuid?.();
    expect(await resolveHyprlandSocket({ XDG_RUNTIME_DIR: dir }, uid)).toBe(
      sock1,
    );

    // A second live instance makes scanning ambiguous -> fail closed.
    const sig2Dir = join(dir, "hypr", "inst2");
    mkdirSync(sig2Dir, { recursive: true, mode: 0o700 });
    const sock2 = join(sig2Dir, ".socket.sock");
    const s2 = Bun.listen({
      unix: sock2,
      socket: { data() {} },
    });
    cleanups.push(() => s2.stop(true));

    expect(
      await resolveHyprlandSocket({ XDG_RUNTIME_DIR: dir }, uid),
    ).toBeNull();

    // Explicit signature selects its own instance cleanly.
    expect(
      await resolveHyprlandSocket(
        { XDG_RUNTIME_DIR: dir, HYPRLAND_INSTANCE_SIGNATURE: "inst2" },
        uid,
      ),
    ).toBe(sock2);
  });

  test("rejects symlinks, wrong-uid sockets, and writable /tmp parent dirs", async () => {
    const dir = tempDir("boky-hypr-sec-");
    const sockPath = join(dir, ".socket.sock");
    const server = Bun.listen({
      unix: sockPath,
      socket: { data() {} },
    });
    cleanups.push(() => server.stop(true));

    const uid = process.getuid?.();
    expect(await checkHyprlandSocket(sockPath, uid)).toBe(true);
    expect(
      await checkHyprlandSocket(sockPath, uid === undefined ? 0 : uid + 1),
    ).toBe(false);

    const link = join(dir, "link.sock");
    symlinkSync(sockPath, link);
    expect(await checkHyprlandSocket(link, uid)).toBe(false);

    const regular = join(dir, "regular");
    writeFileSync(regular, "x");
    expect(await checkHyprlandSocket(regular, uid)).toBe(false);

    // Group-writable /tmp parent must be rejected.
    chmodSync(dir, 0o775);
    expect(await checkHyprlandSocket(sockPath, uid)).toBe(false);
    chmodSync(dir, 0o700);
    expect(await checkHyprlandSocket(sockPath, uid)).toBe(true);
  });
});

describe("parseHyprlandWindowList", () => {
  test("computes rotated and scaled logical monitor sizes and maps active window cleanly", () => {
    const parsed = parseHyprlandWindowList(
      [
        hyprClient(),
        hyprClient({
          address: "0x55b73d7be999",
          class: "",
          initialClass: "chromium",
          title: "GitHub",
          at: [2400, 0],
          size: [1080, 1920],
          workspace: { id: 2, name: "2" },
          focusHistoryID: 1,
        }),
      ],
      [
        hyprMonitor(), // 3840x2160 @ 1.6 => 2400x1350
        hyprMonitor({
          id: 1,
          name: "HDMI-A-1",
          description: "Portrait Monitor",
          width: 1920,
          height: 1080,
          x: 2400,
          y: 0,
          scale: 1,
          transform: 1, // 90 deg rotation => 1080x1920
          focused: false,
          activeWorkspace: { id: 2, name: "2" },
        }),
        hyprMonitor({
          id: 2,
          name: "DP-2",
          disabled: true,
          width: 0,
          height: 0,
          focused: false,
        }),
      ],
      hyprClient(),
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.displays).toEqual([
      {
        id: "DP-1",
        name: "Dell Inc. DELL U2723QE",
        width: 2400,
        height: 1350,
        primary: true,
      },
      {
        id: "HDMI-A-1",
        name: "Portrait Monitor",
        width: 1080,
        height: 1920,
        primary: false,
      },
    ]);
    expect(
      parsed?.positionedDisplays.map((d) => [
        d.id,
        d.x,
        d.y,
        d.width,
        d.height,
      ]),
    ).toEqual([
      ["DP-1", 0, 0, 2400, 1350],
      ["HDMI-A-1", 2400, 0, 1080, 1920],
    ]);
    expect(parsed?.windows).toEqual([
      {
        id: "0x55b73d7be770",
        app: "Alacritty",
        title: "omarchy — nvim",
        x: 10,
        y: 42,
        width: 1900,
        height: 1028,
        focused: true,
        minimized: false,
        fullscreen: false,
        floating: false,
      },
      {
        id: "0x55b73d7be999",
        app: "chromium",
        title: "GitHub",
        x: 2400,
        y: 0,
        width: 1080,
        height: 1920,
        focused: false,
        minimized: false,
        fullscreen: false,
        floating: false,
      },
    ]);
  });

  test("tracks special/scratchpad workspaces: hidden when closed, topmost & visible when open", () => {
    const clients = [
      hyprClient({
        address: "0x1",
        class: "Alacritty",
        title: "Shell",
        at: [0, 0],
        size: [2400, 1350],
        workspace: { id: 1, name: "1" },
        focusHistoryID: 1,
      }),
      hyprClient({
        address: "0x2",
        class: "Bitwarden",
        title: "Bitwarden",
        at: [400, 200],
        size: [900, 700],
        workspace: { id: -98, name: "special:vault" },
        floating: true,
        focusHistoryID: 0,
      }),
    ];

    // Special workspace closed (id: 0) -> scratchpad vault is minimized.
    const closed = parseHyprlandWindowList(
      clients,
      [hyprMonitor({ specialWorkspace: { id: 0, name: "" } })],
      clients[0],
    );
    expect(closed?.windows.find((w) => w.id === "0x2")?.minimized).toBe(true);

    // Special workspace open (id: -98) -> scratchpad vault is visible AND topmost.
    const open = parseHyprlandWindowList(
      clients,
      [hyprMonitor({ specialWorkspace: { id: -98, name: "special:vault" } })],
      clients[1],
    );
    const visible = open?.windows.filter((w) => !w.minimized) ?? [];
    expect(visible.map((w) => w.id)).toEqual(["0x2", "0x1"]);
    const hit = windowAt(visible, 600, 400);
    expect(hit?.id).toBe("0x2");
    expect(hit !== undefined && windowIsProtected(hit)).toBe(true);
  });

  test("marks inactive workspaces, hidden tabs, and unmapped clients as minimized", () => {
    const parsed = parseHyprlandWindowList(
      [
        hyprClient({ address: "0x1", workspace: { id: 1, name: "1" } }),
        hyprClient({ address: "0x2", workspace: { id: 5, name: "5" } }),
        hyprClient({ address: "0x3", hidden: true }),
        hyprClient({ address: "0x4", mapped: false }),
        hyprClient({
          address: "0x5",
          workspace: { id: 9, name: "9" },
          pinned: true,
        }),
      ],
      [hyprMonitor({ activeWorkspace: { id: 1, name: "1" } })],
      {},
    );
    const byId = new Map(parsed?.windows.map((w) => [w.id, w]));
    expect(byId.get("0x1")?.minimized).toBe(false);
    expect(byId.get("0x2")?.minimized).toBe(true);
    expect(byId.get("0x3")?.minimized).toBe(true);
    expect(byId.get("0x4")?.minimized).toBe(true);
    expect(byId.get("0x5")?.minimized).toBe(false); // pinned across workspaces
    // Empty activewindow `{}` means no client has focus (e.g. launcher holds seat).
    expect(parsed?.windows.every((w) => !w.focused)).toBe(true);
  });

  test("empty class and initialClass stay empty and are denied fail-closed", () => {
    const parsed = parseHyprlandWindowList(
      [
        hyprClient({
          address: "0xanon",
          class: "",
          initialClass: "",
          title: "Untitled",
          initialTitle: "",
        }),
      ],
      [hyprMonitor()],
      {},
    );
    expect(parsed?.windows).toHaveLength(1);
    const first = parsed?.windows[0];
    expect(first !== undefined && windowIsProtected(first)).toBe(true);
  });

  test("fails closed (null) on > MAX_WINDOWS, > MAX_DISPLAYS, or malformed payloads", () => {
    const tooMany = Array.from({ length: MAX_WINDOWS + 1 }, (_, i) =>
      hyprClient({ address: `0x${i.toString(16)}` }),
    );
    expect(parseHyprlandWindowList(tooMany, [hyprMonitor()], {})).toBeNull();

    const tooManyMonitors = Array.from({ length: MAX_DISPLAYS + 1 }, (_, i) =>
      hyprMonitor({ name: `DP-${i}`, focused: i === 0 }),
    );
    expect(parseHyprlandMonitors(tooManyMonitors)).toBeNull();

    expect(parseHyprlandWindowList("bad", [hyprMonitor()], {})).toBeNull();
    expect(parseHyprlandWindowList([hyprClient()], "bad", {})).toBeNull();
    expect(
      parseHyprlandWindowList([hyprClient()], [hyprMonitor()], []),
    ).toBeNull();
    expect(
      parseHyprlandWindowList(
        [hyprClient({ address: "../bad" })],
        [hyprMonitor()],
        {},
      ),
    ).toBeNull();
  });
});

describe("queryHyprlandSocket", () => {
  test("queries a real UNIX socket for j/clients, j/monitors, j/activewindow and fails closed on errors", async () => {
    const dir = tempDir("boky-hypr-ipc-");
    const sockPath = join(dir, ".socket.sock");
    let mode: "ok" | "garbage" | "hang" = "ok";

    const server = Bun.listen({
      unix: sockPath,
      socket: {
        data(socket, chunk) {
          const cmd = new TextDecoder().decode(chunk).trim();
          if (mode === "hang") return;
          if (mode === "garbage") {
            socket.write("unknown request");
            socket.end();
            return;
          }
          if (cmd === "j/clients") {
            socket.write(JSON.stringify([hyprClient()]));
          } else if (cmd === "j/monitors") {
            socket.write(JSON.stringify([hyprMonitor()]));
          } else if (cmd === "j/activewindow") {
            socket.write(JSON.stringify(hyprClient()));
          } else {
            socket.write("bad");
          }
          socket.end();
        },
      },
    });
    cleanups.push(() => server.stop(true));

    const clients = await queryHyprlandSocket(sockPath, "j/clients", 1000);
    const monitors = await queryHyprlandSocket(sockPath, "j/monitors", 1000);
    const active = await queryHyprlandSocket(sockPath, "j/activewindow", 1000);
    const parsed = parseHyprlandWindowList(clients, monitors, active);
    expect(parsed?.windows).toHaveLength(1);
    expect(parsed?.displays).toHaveLength(1);

    mode = "garbage";
    await expect(
      queryHyprlandSocket(sockPath, "j/clients", 1000),
    ).rejects.toMatchObject({ code: "no_window_list" });

    mode = "hang";
    await expect(
      queryHyprlandSocket(sockPath, "j/clients", 50),
    ).rejects.toMatchObject({ code: "no_window_list" });
  });

  test("focusHyprlandWindow dispatches focuswindow with strictly validated hex address", async () => {
    const dir = tempDir("boky-hypr-focus-");
    const sockPath = join(dir, ".socket.sock");
    const commands: string[] = [];
    let reply = "ok";

    const server = Bun.listen({
      unix: sockPath,
      socket: {
        data(socket, chunk) {
          commands.push(new TextDecoder().decode(chunk));
          socket.write(reply);
          socket.end();
        },
      },
    });
    cleanups.push(() => server.stop(true));

    await focusHyprlandWindow(sockPath, "0x55b73d7be770", 1000);
    expect(commands).toEqual(["dispatch focuswindow address:0x55b73d7be770"]);

    // Non-hex / injection attempts rejected before touching socket.
    await expect(
      focusHyprlandWindow(sockPath, "title:firefox", 1000),
    ).rejects.toMatchObject({ code: "unsupported" });
    await expect(
      focusHyprlandWindow(sockPath, "0x123;exec evil", 1000),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(commands).toHaveLength(1);

    reply = "Window not found";
    await expect(
      focusHyprlandWindow(sockPath, "0xdeadbeef", 1000),
    ).rejects.toMatchObject({ code: "unsupported" });
  });
});
