import { describe, expect, test } from "bun:test";
import { DESKTOP_IMAGE } from "@bokybot/protocol";
import {
  BOX_BROWSER_PROFILE,
  BOX_DEVTOOLS_PORT_FILE,
  BOX_FORWARDER,
  boxBody,
  boxBrowserLaunchArgv,
  boxBrowserPortArgv,
  boxBrowserResetArgv,
  boxForwardArgv,
  boxName,
  DESKTOP_CAPABILITIES,
  desktopEnv,
  desktopNetworkArgv,
  desktopRemoveArgv,
  desktopRunArgv,
  httpOriginOf,
  hubOrigin,
  screenshotArgv,
  xdotoolArgv,
} from "./argv.ts";

const ID = "dsb_abcdefghijklmnopqrstuvwxyz";

function argv(overrides: Partial<Parameters<typeof desktopRunArgv>[0]> = {}) {
  return desktopRunArgv({
    id: ID,
    port: 13_300,
    hubOrigin: "https://hub.example.com",
    puid: 1000,
    pgid: 1000,
    ...overrides,
  });
}

/** The value after a flag, or undefined. */
function flag(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
}

function flagAll(args: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) out.push(args[i + 1] as string);
  }
  return out;
}

describe("RD-02: the container argv is the boundary", () => {
  test("the image is pinned by digest, not by a mutable tag", () => {
    expect(argv().at(-1)).toBe(DESKTOP_IMAGE);
    expect(DESKTOP_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  test("exactly one mount, and it is the box's own named /config volume", () => {
    const args = argv();
    const mounts = flagAll(args, "-v");
    expect(mounts).toEqual([`${boxName(ID)}:/config`]);
    // No host path, no runtime socket anywhere in the argv.
    for (const mount of mounts) expect(mount.startsWith("/")).toBe(false);
    const joined = args.join(" ");
    expect(joined).not.toContain("/home/");
    expect(joined).not.toContain("docker.sock");
    expect(joined).not.toContain("podman.sock");
    expect(joined).not.toContain("--privileged");
    expect(joined).not.toContain("--device");
    expect(joined).not.toContain("--userns");
    expect(joined).not.toContain("--pid");
    expect(joined).not.toContain("--ipc");
  });

  test("the port is published to loopback only, and the box has its own network", () => {
    const args = argv();
    expect(flag(args, "-p")).toBe("127.0.0.1:13300:3000");
    expect(flag(args, "--network")).toBe(boxName(ID));
    expect(flag(args, "--name")).toBe(boxName(ID));
  });

  test("the hardening is exactly the six capabilities and no-new-privileges", () => {
    const args = argv();
    expect(flag(args, "--cap-drop")).toBe("ALL");
    expect(flagAll(args, "--cap-add")).toEqual([...DESKTOP_CAPABILITIES]);
    expect(flag(args, "--security-opt")).toBe("no-new-privileges");
    expect(flag(args, "--shm-size")).toBe("1g");
  });

  test("clipboard, file transfer, sharing, the command channel, origins and gamepads are off", () => {
    const env = new Map(
      desktopEnv({
        hubOrigin: "https://hub.example.com",
        puid: 1000,
        pgid: 1000,
      }),
    );
    expect(env.get("SELKIES_ENABLE_CLIPBOARD")).toBe("false");
    expect(env.get("SELKIES_FILE_TRANSFERS")).toBe("none");
    expect(env.get("SELKIES_ENABLE_SHARING")).toBe("false");
    expect(env.get("SELKIES_COMMAND_ENABLED")).toBe("false");
    expect(env.get("SELKIES_ENABLE_BASIC_AUTH")).toBe("false");
    expect(env.get("SELKIES_ENABLE_GAMEPADS")).toBe("false");
    // The allowed origin is the Hub's own, never `*`.
    expect(env.get("SELKIES_ALLOWED_ORIGINS")).toBe("https://hub.example.com");
    expect([...env.values()]).not.toContain("*");
    expect(env.get("PUID")).toBe("1000");
    expect(env.get("PGID")).toBe("1000");
  });

  test("a hostile or malformed box id is refused before it can reach an argv", () => {
    for (const bad of [
      "dsb_ABC",
      "dsb_../../etc",
      "dsb_a;rm -rf /",
      "dsb_abcd efgh",
      "dsb_-leading",
      "evil_abcdefgh",
      "",
    ]) {
      expect(() => boxName(bad)).toThrow();
      expect(() => boxBody(bad)).toThrow();
      expect(() =>
        desktopRunArgv({
          id: bad,
          port: 13_300,
          hubOrigin: "https://hub.example.com",
          puid: 1000,
          pgid: 1000,
        }),
      ).toThrow();
    }
  });

  test("a port off 1024–65535, or not an integer, is refused", () => {
    for (const port of [0, 80, -1, 70_000, 12.5, Number.NaN]) {
      expect(() =>
        desktopRunArgv({
          id: ID,
          port,
          hubOrigin: "https://hub.example.com",
          puid: 1000,
          pgid: 1000,
        }),
      ).toThrow();
    }
  });

  test("a Hub origin with a path, credentials, a query or a non-http scheme is refused", () => {
    for (const origin of [
      "https://hub.example.com/evil",
      "https://user:pass@hub.example.com",
      "https://hub.example.com?x=1",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "not a url",
      // RD-03: the URL parser strips these, so a value would change shape between its
      // check and its use. A control character is refused outright.
      "https://hub.example.com\n--privileged",
      "https://hub.example.com\t/evil",
      "https://hub.example.com\u0000",
    ]) {
      expect(() => hubOrigin(origin)).toThrow();
    }
    // A ws:// Hub URL becomes the http origin a browser would send to the box.
    expect(httpOriginOf("ws://127.0.0.1:8080/ws/node")).toBe(
      "http://127.0.0.1:8080",
    );
    expect(httpOriginOf("wss://hub.example.com/ws/node")).toBe(
      "https://hub.example.com",
    );
  });

  test("network and remove argv name the same box, and nothing a caller chose", () => {
    expect(desktopNetworkArgv(ID)).toEqual([
      "network",
      "create",
      "--label",
      "bokybot.managed=1",
      boxName(ID),
    ]);
    expect(desktopRemoveArgv(ID)).toEqual([
      ["rm", "-f", boxName(ID)],
      ["volume", "rm", boxName(ID)],
      ["network", "rm", boxName(ID)],
    ]);
    expect(() => desktopNetworkArgv("dsb_x; rm")).toThrow();
  });
});

describe("RD-02: the bot's screen commands keep their arguments literal", () => {
  test("a shell-looking text is one argv element, never a command line", () => {
    const text = "$(rm -rf /) ; `whoami` && echo pwned";
    const args = xdotoolArgv(ID, ":1", [
      "type",
      "--clearmodifiers",
      "--delay",
      "12",
      "--",
      text,
    ]);
    expect(args.at(-1)).toBe(text);
    expect(args.filter((a) => a === text)).toHaveLength(1);
    // No shell is involved: the only binaries are the runtime's `exec` and `env`.
    expect(args.slice(0, 2)).toEqual(["exec", boxName(ID)]);
  });

  test("the screenshot and the read of its file use a validated display and path", () => {
    const shot = screenshotArgv(ID, "/tmp/bokybot-shot.png", ":1");
    expect(shot).toEqual([
      "exec",
      boxName(ID),
      "env",
      "DISPLAY=:1",
      "xfce4-screenshooter",
      "-f",
      "-s",
      "/tmp/bokybot-shot.png",
    ]);
    expect(() => screenshotArgv(ID, "/tmp/../etc/x.png", ":1")).toThrow();
    expect(() => screenshotArgv(ID, "/tmp/x.png", ":1; rm -rf /")).toThrow();
  });
});

describe("RD-04: the box's own browser, as argv", () => {
  test("the browser starts detached, as the desktop's user, on its display, with its profile in the box volume", () => {
    const args = boxBrowserLaunchArgv(ID, ":1");
    expect(args.slice(0, 5)).toEqual([
      "exec",
      "-d",
      "--user",
      "abc",
      boxName(ID),
    ]);
    expect(args).toContain("DISPLAY=:1");
    expect(args).toContain("HOME=/config");
    expect(args).toContain(`--user-data-dir=${BOX_BROWSER_PROFILE}`);
    expect(BOX_BROWSER_PROFILE.startsWith("/config/")).toBe(true);
    // Chromium picks the port, on its default loopback bind inside the box; nothing asks it
    // to listen anywhere else, and nothing is published.
    expect(args).toContain("--remote-debugging-port=0");
    expect(args.join(" ")).not.toContain("remote-debugging-address");
    expect(args.join(" ")).not.toContain("remote-allow-origins");
    expect(args).not.toContain("-p");
    expect(args.at(-1)).toBe("about:blank");
  });

  test("a bad display or a hostile extra flag is refused before an argv exists", () => {
    expect(() => boxBrowserLaunchArgv(ID, ":1; rm -rf /")).toThrow();
    expect(() => boxBrowserLaunchArgv("dsb_../../x", ":1")).toThrow();
    for (const flag of [
      "https://evil.example/",
      "--remote-debugging-address=0.0.0.0",
      "--remote-debugging-port=9222",
      "--remote-allow-origins=*",
      "--ok\nflag",
      "-x",
      "--UPPER",
    ]) {
      expect(() => boxBrowserLaunchArgv(ID, ":1", [flag])).toThrow(
        "not an allowed Chromium flag",
      );
    }
    // The live test's flags pass as single argv elements.
    const args = boxBrowserLaunchArgv(ID, ":1", [
      "--host-resolver-rules=MAP login.test 127.0.0.1",
      "--ignore-certificate-errors",
    ]);
    expect(args).toContain("--host-resolver-rules=MAP login.test 127.0.0.1");
  });

  test("the forwarder is fixed code with the port as its only, validated argument", () => {
    const args = boxForwardArgv(ID, 43_345);
    expect(args.slice(0, 5)).toEqual([
      "exec",
      "-i",
      "--user",
      "abc",
      boxName(ID),
    ]);
    expect(args.slice(5)).toEqual(["python3", "-c", BOX_FORWARDER, "43345"]);
    // It connects to the box's own loopback and nowhere a caller could name.
    expect(BOX_FORWARDER).toContain("('127.0.0.1', int(sys.argv[1]))");
    for (const port of [0, 80, 70_000, 1.5, Number.NaN]) {
      expect(() => boxForwardArgv(ID, port)).toThrow("not a usable port");
    }
  });

  test("the port read and the reset touch only the bot browser's own profile", () => {
    expect(boxBrowserPortArgv(ID)).toEqual([
      "exec",
      "--user",
      "abc",
      boxName(ID),
      "cat",
      BOX_DEVTOOLS_PORT_FILE,
    ]);
    const [kill, clear] = boxBrowserResetArgv(ID);
    expect(kill?.slice(-3)).toEqual([
      "pkill",
      "-f",
      `user-data-dir=${BOX_BROWSER_PROFILE}`,
    ]);
    for (const path of clear?.slice(clear.indexOf("-f") + 1) ?? []) {
      expect(path.startsWith(`${BOX_BROWSER_PROFILE}/`)).toBe(true);
    }
  });

  test("the box's run argv is unchanged by the browser: still one volume, loopback publish, six capabilities", () => {
    const args = argv();
    expect(flagAll(args, "-v")).toEqual([`${boxName(ID)}:/config`]);
    expect(flagAll(args, "-p")).toEqual(["127.0.0.1:13300:3000"]);
    expect(flagAll(args, "--cap-add")).toEqual([...DESKTOP_CAPABILITIES]);
    expect(args.join(" ")).not.toContain("9222");
  });

  test("sandbox desktop box mounts /work, labels bokybot.sandbox=1, sets --userns=keep-id --user 0:0 on rootless Podman, and rejects unsafe workDir", () => {
    const args = argv({
      id: "dsb_sb1234567890abcdef12",
      workDir: "/home/sarel/.bokybot/sandboxes/usr_1/bot_1",
      sandbox: true,
      rootlessPodman: true,
    });
    expect(flagAll(args, "--mount")).toEqual([
      "type=bind,source=/home/sarel/.bokybot/sandboxes/usr_1/bot_1,target=/work",
    ]);
    expect(flagAll(args, "--label")).toContain("bokybot.sandbox=1");
    expect(flagAll(args, "-e")).toContain("XDG_DOWNLOAD_DIR=/work");
    expect(args).toContain("--userns=keep-id");
    expect(flag(args, "--user")).toBe("0:0");
    expect(flag(args, "--memory")).toBe("2g");
    expect(flag(args, "--memory-swap")).toBe("2g");
    expect(flag(args, "--pids-limit")).toBe("512");
    expect(flag(args, "--cpus")).toBe("2");

    // Commas (CSV mount smuggling) and relative paths are rejected before podman run.
    expect(() =>
      argv({
        workDir: "/home/sarel/scratch,readonly=false",
        sandbox: true,
      }),
    ).toThrow(TypeError);
    expect(() =>
      argv({
        workDir: "relative/path",
        sandbox: true,
      }),
    ).toThrow(TypeError);
  });
});
