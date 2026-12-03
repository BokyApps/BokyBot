import { describe, expect, test } from "bun:test";
import { DESKTOP_IMAGE, type DesktopBoxId } from "@bokybot/protocol";
import { boxName } from "./argv.ts";
import {
  createDesktopManager,
  DesktopError,
  type DesktopManager,
  hostPortOf,
} from "./manager.ts";
import { Runtime } from "./runtime.ts";

/** One runtime command the fake answered. */
interface Call {
  argv: string[];
}

interface Answer {
  code: number;
  stdout?: string;
  stderr?: string;
  /** Runs while the command is still "running", to observe a mid-flight view. */
  during?: () => void | Promise<void>;
}

/** A `Bun.spawn` stand-in whose commands answer from a table, in order of arrival. */
function fakeSpawn(
  answer: (argv: string[]) => Answer | undefined,
  calls: Call[],
): typeof Bun.spawn {
  return ((argv: string[], opts: { stdin?: string }) => {
    calls.push({ argv });
    const result = answer(argv) ?? { code: 0 };
    const encode = (text: string): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (text !== "") controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
    let finish: (code: number) => void = () => {};
    const exited = new Promise<number>((resolve) => {
      finish = resolve;
    });
    const stdin =
      opts.stdin === "pipe"
        ? {
            write() {
              return 0;
            },
            async end() {},
          }
        : undefined;
    setTimeout(() => {
      void (async () => {
        // Let the readers drain the chunks, so a `during` sees the progress they set.
        await result.during?.();
        await new Promise((resolve) => setTimeout(resolve, 5));
        finish(result.code);
      })();
    }, 0);
    return {
      stdout: encode(result.stdout ?? ""),
      stderr: encode(result.stderr ?? ""),
      stdin,
      exited,
      kill() {
        finish(137);
      },
    };
  }) as unknown as typeof Bun.spawn;
}

function runtimeWith(handler: (argv: string[]) => Answer | undefined): {
  runtime: Runtime;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    runtime: new Runtime(
      { kind: "podman", bin: "podman" },
      fakeSpawn(handler, calls),
    ),
  };
}

function managerWith(
  handler: (argv: string[]) => Answer | undefined,
  overrides: {
    now?: () => number;
    timers?: {
      setInterval: (
        cb: () => void,
        ms: number,
      ) => ReturnType<typeof setInterval>;
    };
    hasViewer?: () => boolean;
  } = {},
): { manager: DesktopManager; calls: Call[]; views: () => unknown } {
  const { runtime, calls } = runtimeWith(handler);
  const manager = createDesktopManager({
    hubOrigin: "http://127.0.0.1:8080",
    runtime,
    uid: 1000,
    gid: 1000,
    freePort: async () => 13_300,
    probe: async () => true,
    sleep: async () => {},
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.hasViewer
      ? { hasViewer: () => overrides.hasViewer?.() ?? false }
      : {}),
    ...(overrides.timers
      ? {
          timers: {
            setTimeout: (cb: () => void, ms: number) =>
              setTimeout(cb, ms) as ReturnType<typeof setTimeout>,
            clearTimeout: (h: ReturnType<typeof setTimeout>) => clearTimeout(h),
            setInterval: overrides.timers.setInterval,
            clearInterval: () => {},
          },
        }
      : {}),
  });
  manager.setDevice("dev_pc000001" as never);
  return { manager, calls, views: () => manager.views() };
}

/** The answers a healthy first start needs, plus a probe for the pull. */
function happy(
  during?: () => void | Promise<void>,
): (argv: string[]) => Answer | undefined {
  return (argv) => {
    const joined = argv.join(" ");
    if (argv.includes("exists") && argv.includes("image")) return { code: 1 };
    if (argv[1] === "pull") {
      return {
        code: 0,
        stderr: "Getting image source signatures\n1.0GiB / 4.0GiB\n",
        ...(during ? { during } : {}),
      };
    }
    if (argv.includes("network") && argv.includes("exists")) return { code: 1 };
    if (argv[1] === "network") return { code: 0 };
    if (argv[1] === "run") return { code: 0 };
    if (argv[1] === "stop") return { code: 0 };
    if (argv[1] === "rm" || argv[1] === "volume") return { code: 0 };
    if (argv[1] === "inspect") {
      return {
        code: 0,
        stdout:
          'running|{"3000/tcp":[{"HostIp":"127.0.0.1","HostPort":"13300"}]}\n',
      };
    }
    if (joined.includes("ps ")) return { code: 0, stdout: "" };
    return { code: 0 };
  };
}

describe("RD-02: a desktop box's life on the node", () => {
  test("a first start pulls the pinned image (with progress), then runs it from the argv on a free loopback port", async () => {
    let pulledTo: number | undefined;
    const { manager, calls, views } = managerWith(
      happy(() => {
        const box = (manager.views()[0] ?? {}) as { progress?: number };
        pulledTo = box.progress;
      }),
    );
    try {
      const box = await manager.start();
      expect(box.state).toBe("running");
      expect(pulledTo).toBe(25);
      const run = calls.find((c) => c.argv[1] === "run");
      expect(run?.argv).toContain(DESKTOP_IMAGE);
      expect(run?.argv.join(" ")).toContain("127.0.0.1:13300:3000");
      expect(views()).toMatchObject([{ state: "running" }]);
    } finally {
      manager.dispose();
    }
  });

  test("a second start reuses the box instead of running another container", async () => {
    const { manager, calls } = managerWith(happy());
    try {
      const first = await manager.start();
      const runs = calls.filter((c) => c.argv[1] === "run").length;
      const again = await manager.start(first.id);
      expect(again.id).toBe(first.id);
      expect(calls.filter((c) => c.argv[1] === "run").length).toBe(runs);
    } finally {
      manager.dispose();
    }
  });

  test("stop keeps the volume, and delete removes the container, the volume and the network", async () => {
    const { manager, calls } = managerWith(happy());
    try {
      const box = await manager.start();
      const stopped = await manager.stop(box.id);
      expect(stopped.state).toBe("stopped");
      expect(
        calls.some((c) => c.argv.join(" ").includes("stop --time 10")),
      ).toBe(true);
      expect(await manager.remove(box.id)).toBe(true);
      const remove = calls.map((c) => c.argv.join(" "));
      expect(remove).toContain(`podman rm -f ${boxName(box.id)}`);
      expect(remove).toContain(`podman volume rm ${boxName(box.id)}`);
      expect(remove).toContain(`podman network rm ${boxName(box.id)}`);
      expect(manager.views()).toEqual([]);
    } finally {
      manager.dispose();
    }
  });

  test("an id this device doesn't hold is not_found, never a new container", async () => {
    const { manager, calls } = managerWith(happy());
    try {
      await expect(
        manager.start("dsb_zzzzzzzzzzzzzzzzzzzzzzzz" as DesktopBoxId),
      ).rejects.toBeInstanceOf(DesktopError);
      expect(calls.filter((c) => c.argv[1] === "run")).toHaveLength(0);
    } finally {
      manager.dispose();
    }
  });

  test("a device with no runtime says so and starts nothing", async () => {
    const manager = createDesktopManager({
      hubOrigin: "http://127.0.0.1:8080",
      runtime: null,
    });
    manager.setDevice("dev_pc000001" as never);
    try {
      await expect(manager.start()).rejects.toMatchObject({
        code: "no_runtime",
      });
      expect(await manager.runtime()).toBeNull();
    } finally {
      manager.dispose();
    }
  });

  test("a box idle for 30 minutes stops by itself, and its volume stays", async () => {
    let clock = 1_000_000;
    let tick: (() => void) | undefined;
    const { manager } = managerWith(happy(), {
      now: () => clock,
      timers: {
        setInterval: (cb) => {
          tick = cb;
          return 0 as unknown as ReturnType<typeof setInterval>;
        },
      },
    });
    try {
      const box = await manager.start();
      manager.sweep();
      clock += 30 * 60_000 + 1;
      (tick as () => void)();
      // The sweep is async; let it run the fake stop to completion.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(manager.views()[0]?.state).toBe("stopped");
      expect(manager.views()[0]?.id).toBe(box.id);
    } finally {
      manager.dispose();
    }
  });

  test("a viewer on a still screen keeps an idle box running", async () => {
    let clock = 1_000_000;
    let viewer = true;
    let tick: (() => void) | undefined;
    const { manager } = managerWith(happy(), {
      now: () => clock,
      hasViewer: () => viewer,
      timers: {
        setInterval: (cb) => {
          tick = cb;
          return 0 as unknown as ReturnType<typeof setInterval>;
        },
      },
    });
    try {
      await manager.start();
      manager.sweep();
      clock += 30 * 60_000 + 1;
      (tick as () => void)();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(manager.views()[0]?.state).toBe("running");
      viewer = false;
      (tick as () => void)();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(manager.views()[0]?.state).toBe("stopped");
    } finally {
      manager.dispose();
    }
  });

  test("RD-03: Running waits for Selkies' own status route, not nginx's first answer", async () => {
    // The pinned image's nginx serves `/` seconds before Selkies listens; a page opened then
    // fetches `/api/status`, gets 404 and never streams. Readiness must be Selkies' own.
    let selkiesReady = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/api/status") {
          return selkiesReady
            ? Response.json({ current_mode: "websockets" })
            : new Response("not yet", { status: 404 });
        }
        return new Response("<!doctype html>nginx", {
          headers: { "content-type": "text/html" },
        });
      },
    });
    const healthy = happy();
    const { runtime } = runtimeWith((argv) =>
      argv.includes("inspect")
        ? {
            code: 0,
            stdout: `running|{"3000/tcp":[{"HostIp":"127.0.0.1","HostPort":"${server.port}"}]}\n`,
          }
        : healthy(argv),
    );
    const manager = createDesktopManager({
      hubOrigin: "http://127.0.0.1:8080",
      runtime,
      uid: 1000,
      gid: 1000,
      freePort: async () => server.port as number,
      sleep: async () => {},
      startTimeoutMs: 50,
    });
    manager.setDevice("dev_pc000001" as never);
    try {
      await expect(manager.start()).rejects.toMatchObject({ code: "timeout" });
      const id = manager.views()[0]?.id as DesktopBoxId;
      expect(manager.views()[0]?.state).toBe("error");
      selkiesReady = true;
      expect((await manager.start(id)).state).toBe("running");
    } finally {
      manager.dispose();
      server.stop(true);
    }
  });

  test("a port the runtime reports is read back from inspect, not guessed", () => {
    expect(
      hostPortOf('{"3000/tcp":[{"HostIp":"127.0.0.1","HostPort":"41234"}]}'),
    ).toBe(41_234);
    expect(hostPortOf('{"3000/tcp":null}')).toBeUndefined();
    expect(hostPortOf("not json")).toBeUndefined();
  });

  test("RD-03: a box is built for the origin the Hub names, not the loopback address it dials", async () => {
    const { manager, calls } = managerWith(happy());
    try {
      // The node's own Hub URL is the fallback; the Hub's page origin wins when named.
      manager.setHubOrigin("https://hub.example.test");
      await manager.start();
      const run = calls.find((c) => c.argv[1] === "run");
      const env = run?.argv.join(" ") ?? "";
      expect(env).toContain("SELKIES_ALLOWED_ORIGINS=https://hub.example.test");
      expect(env).not.toContain("SELKIES_ALLOWED_ORIGINS=http://127.0.0.1");
    } finally {
      manager.dispose();
    }
  });

  test("RD-03: a bad origin is refused and the node keeps the one it had", async () => {
    const { manager, calls } = managerWith(happy());
    try {
      expect(() => manager.setHubOrigin("javascript:alert(1)")).toThrow();
      expect(() =>
        manager.setHubOrigin("https://hub.example.test/path"),
      ).toThrow();
      await manager.start();
      const run = calls.find((c) => c.argv[1] === "run");
      expect(run?.argv.join(" ")).toContain(
        "SELKIES_ALLOWED_ORIGINS=http://127.0.0.1:8080",
      );
    } finally {
      manager.dispose();
    }
  });

  test("RD-03: a stopped box built for an older origin is rebuilt against the same volume", async () => {
    const { manager, calls } = managerWith(happy());
    try {
      const box = await manager.start();
      expect(calls.filter((c) => c.argv[1] === "run")).toHaveLength(1);
      await manager.stop(box.id);
      manager.setHubOrigin("https://hub.example.test");
      const again = await manager.start(box.id);
      expect(again.id).toBe(box.id);
      // The container is recreated (the old one carried the old origin), and its named
      // volume is the same, so anything logged in inside it survives.
      const argv = calls.map((c) => c.argv.join(" "));
      expect(argv).toContain(`podman rm -f ${boxName(box.id)}`);
      const runs = calls.filter((c) => c.argv[1] === "run");
      expect(runs).toHaveLength(2);
      const rebuilt = runs[1]?.argv.join(" ") ?? "";
      expect(rebuilt).toContain(
        "SELKIES_ALLOWED_ORIGINS=https://hub.example.test",
      );
      expect(rebuilt).toContain(`-v ${boxName(box.id)}:/config`);
      // It did not merely `start` the old container.
      expect(
        calls.filter(
          (c) => c.argv[1] === "start" && c.argv[2] === boxName(box.id),
        ),
      ).toHaveLength(0);
    } finally {
      manager.dispose();
    }
  });

  test("RD-03: a running box built for another origin is rebuilt, and one built for this origin is reused (Sol, #513)", async () => {
    const { manager, calls } = managerWith(happy());
    try {
      const box = await manager.start();
      const runs = () => calls.filter((c) => c.argv[1] === "run");
      expect(runs()).toHaveLength(1);
      // Same origin, still running: reused as is.
      await manager.start(box.id);
      expect(runs()).toHaveLength(1);
      // The Hub's page origin changed while it ran: rebuilt on the same volume.
      manager.setHubOrigin("https://hub.example.test");
      const again = await manager.start(box.id);
      expect(again.id).toBe(box.id);
      expect(again.state).toBe("running");
      expect(runs()).toHaveLength(2);
      const rebuilt = runs()[1]?.argv.join(" ") ?? "";
      expect(rebuilt).toContain(
        "SELKIES_ALLOWED_ORIGINS=https://hub.example.test",
      );
      expect(rebuilt).toContain(`-v ${boxName(box.id)}:/config`);
      expect(calls.map((c) => c.argv.join(" "))).toContain(
        `podman rm -f ${boxName(box.id)}`,
      );
    } finally {
      manager.dispose();
    }
  });
});
