import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceInfo } from "@bokybot/protocol";
import { clearDesktopSessionCache } from "./desktop/session.ts";
import {
  canReplaceBinary,
  cleanLabel,
  collectDeviceInfo,
  collectSelfUpdateInfo,
  type DeviceProbe,
  detectShells,
  detectTools,
  hostProbe,
  isCompiledMain,
  MAX_DEVICE_ENTRIES,
  NODE_VERSION,
  PROBE_TOTAL_MS,
  probeEnv,
  type SelfUpdateProbe,
  shellCandidates,
  TOOL_SPECS,
  type ToolSpec,
  whichFor,
} from "./device.ts";
import { childEnv } from "./shell/env.ts";

beforeEach(() => {
  clearDesktopSessionCache();
});

/** A probe whose `which` answers from a fixed table: only the listed commands exist. */
function probeWith(
  paths: Record<string, string>,
  run: DeviceProbe["run"] = async () => "1.0.0",
): DeviceProbe {
  return { which: (command) => paths[command], run };
}

/** A minimal valid report, so a capped or cleaned list can be checked against the schema. */
function deviceReport(overrides: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    os: "linux",
    arch: "x64",
    hostname: "host",
    username: "user",
    homeDir: "/home/user",
    shells: [],
    tools: [],
    nodeVersion: NODE_VERSION,
    ...overrides,
  };
}

describe("collectDeviceInfo", () => {
  test("reports a valid DeviceInfo for this machine", async () => {
    const asked: string[] = [];
    let runs = 0;
    // The real host and the real PATH lookup, but `run` records instead of spawning: a unit
    // test never starts a child process. A version probe that fails costs only a `version`.
    const info = await collectDeviceInfo({
      probe: {
        which: (command) => {
          asked.push(command);
          return hostProbe.which(command);
        },
        run: () => {
          runs++;
          return Promise.reject(new Error("no version probes in tests"));
        },
      },
      probeTimeoutMs: 50,
      desktop: {
        env: {},
        run: () => Promise.resolve(undefined),
        isSocket: () => false,
      },
    });
    const candidates = shellCandidates(process.platform, process.env);
    // The stub really was used, in order, and no tool was probed more than once.
    expect(asked.slice(0, candidates.length)).toEqual(candidates);
    expect(asked).toContain("git");
    expect(runs).toBe(info.tools.length);
    expect(info.tools.every((tool) => tool.version === undefined)).toBe(true);
    expect(DeviceInfo.safeParse(info).success).toBe(true);
    expect(info.nodeVersion).toBe(NODE_VERSION);
    expect(info.homeDir.length).toBeGreaterThan(0);
    expect(info.arch.length).toBeGreaterThan(0);
    expect(["linux", "darwin", "windows", "android"]).toContain(info.os);
  });

  test("reports the shells and tools the injected host has", async () => {
    const info = await collectDeviceInfo({
      platform: "linux",
      env: { SHELL: "/bin/zsh" },
      probe: probeWith(
        { "/bin/zsh": "/bin/zsh", git: "/usr/bin/git" },
        async (file) => `${file}: git version 2.43.0\nCopyright (C) 2005`,
      ),
      probeTimeoutMs: 50,
      desktop: {
        env: {},
        run: () => Promise.resolve(undefined),
        isSocket: () => false,
      },
    });
    expect(info.shells).toEqual(["zsh"]);
    expect(info.tools).toEqual([
      {
        name: "git",
        path: "/usr/bin/git",
        version: "/usr/bin/git: git version 2.43.0",
      },
    ]);
    expect(DeviceInfo.parse(info)).toEqual(info);
  });

  test("describes a Windows-shaped host without looking at POSIX paths", async () => {
    const asked: string[] = [];
    const info = await collectDeviceInfo({
      platform: "win32",
      probe: {
        which: (command) => {
          asked.push(command);
          return command === "cmd.exe"
            ? "C:\\Windows\\System32\\cmd.exe"
            : undefined;
        },
        run: async () => "1.0.0",
      },
    });
    expect(asked.slice(0, 3)).toEqual([
      "cmd.exe",
      "powershell.exe",
      "pwsh.exe",
    ]);
    expect(asked.some((command) => command.startsWith("/"))).toBe(false);
    expect(info.os).toBe("windows");
    expect(info.shells).toEqual(["cmd.exe"]);
    expect(info.tools).toEqual([]);
    expect(info.desktop).toEqual({ session: "windows" });
  });

  test("still rejects only an unsupported platform", async () => {
    await expect(collectDeviceInfo({ platform: "aix" })).rejects.toThrow(
      "unsupported platform: aix",
    );
    // The name is cleaned before it reaches the message, and a supported one still resolves.
    const dirty = "ai\u0000x" as unknown as NodeJS.Platform;
    await expect(collectDeviceInfo({ platform: dirty })).rejects.toThrow(
      "unsupported platform: aix",
    );
    await expect(
      collectDeviceInfo({
        platform: "linux",
        probe: probeWith({}),
        desktop: {
          env: {},
          run: () => Promise.resolve(undefined),
          isSocket: () => false,
        },
      }),
    ).resolves.toBeDefined();
  });

  test("reports the signed-in desktop and its name", async () => {
    const info = await collectDeviceInfo({
      platform: "linux",
      probe: probeWith({}),
      probeTimeoutMs: 20,
      desktop: {
        env: {},
        run: () =>
          Promise.resolve(
            "WAYLAND_DISPLAY=wayland-0\nXDG_CURRENT_DESKTOP=GNOME:GNOME-Classic\n",
          ),
      },
    });
    expect(info.desktop).toEqual({ session: "wayland", name: "GNOME" });
  });

  test("nobody signed in is reported as none, not left out", async () => {
    const info = await collectDeviceInfo({
      platform: "linux",
      probe: probeWith({}),
      probeTimeoutMs: 20,
      desktop: {
        env: {},
        run: () => Promise.resolve(undefined),
        isSocket: () => false,
      },
    });
    expect(info.desktop).toEqual({ session: "none" });
  });
});

describe("detectShells", () => {
  test("reports only the POSIX shells that exist, deduped, in candidate order", () => {
    const probe = probeWith({
      "/bin/sh": "/bin/sh",
      "/bin/bash": "/bin/bash",
      "/usr/bin/bash": "/usr/bin/bash",
      "/usr/local/bin/zsh": "/usr/local/bin/zsh",
      "/usr/bin/fish": "/usr/bin/fish",
    });
    expect(detectShells(shellCandidates("linux", {}), probe)).toEqual([
      "sh",
      "bash",
      "zsh",
      "fish",
    ]);
  });

  test("probes $SHELL on POSIX, after the standard paths", () => {
    const seen: string[] = [];
    const probe: DeviceProbe = {
      which: (command) => {
        seen.push(command);
        return command === "/opt/elvish" ? command : undefined;
      },
      run: async () => "1.0.0",
    };
    expect(
      detectShells(shellCandidates("linux", { SHELL: "/opt/elvish" }), probe),
    ).toEqual(["elvish"]);
    expect(seen[0]).toBe("/bin/sh");
    expect(seen.at(-1)).toBe("/opt/elvish");
  });

  test("a Windows host looks for cmd.exe, powershell.exe and pwsh.exe only", () => {
    const seen: string[] = [];
    const paths: Record<string, string> = {
      "cmd.exe": "C:\\Windows\\System32\\cmd.exe",
      "powershell.exe":
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "pwsh.exe": "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    };
    const probe: DeviceProbe = {
      which: (command) => {
        seen.push(command);
        return paths[command];
      },
      run: async () => "1.0.0",
    };
    expect(
      detectShells(shellCandidates("win32", { SHELL: "/bin/bash" }), probe),
    ).toEqual(["cmd.exe", "powershell.exe", "pwsh.exe"]);
    expect(seen).toEqual(["cmd.exe", "powershell.exe", "pwsh.exe"]);
  });

  test("a host with no shell at all reports none", () => {
    expect(detectShells(shellCandidates("win32", {}), probeWith({}))).toEqual(
      [],
    );
    expect(detectShells(shellCandidates("linux", {}), probeWith({}))).toEqual(
      [],
    );
  });

  test("a probe that throws or answers with nonsense costs one shell, never the report", async () => {
    // `DeviceProbe` is public: a bad implementation must not reject `collectDeviceInfo`, which
    // node.ts would turn into a permanent `bad_device_info` fatal error.
    const nonsense = {
      which: () => 1 as unknown as string,
      run: async () => "1.0.0",
    };
    expect(detectShells(["/bin/sh", "/bin/bash"], nonsense)).toEqual([]);
    expect(
      detectShells(["/bin/sh"], {
        which: () => {
          throw new Error("boom");
        },
        run: async () => "1.0.0",
      }),
    ).toEqual([]);
    const info = await collectDeviceInfo({
      platform: "linux",
      env: {},
      probe: nonsense,
    });
    expect(info.shells).toEqual([]);
    expect(info.tools).toEqual([]);
    expect(DeviceInfo.safeParse(info).success).toBe(true);
  });

  test("caps the list at the schema limit", () => {
    const candidates = Array.from(
      { length: MAX_DEVICE_ENTRIES + 10 },
      (_, i) => `/bin/shell-${i}`,
    );
    const paths = Object.fromEntries(
      candidates.map((candidate): [string, string] => [candidate, candidate]),
    );
    const shells = detectShells(candidates, probeWith(paths));
    expect(shells).toHaveLength(MAX_DEVICE_ENTRIES);
    expect(DeviceInfo.safeParse(deviceReport({ shells })).success).toBe(true);
    expect(
      DeviceInfo.safeParse(
        deviceReport({ shells: [...shells, "one-too-many"] }),
      ).success,
    ).toBe(false);
  });
});

describe("detectTools", () => {
  test("found tools report name and path, missing tools are absent, python3 satisfies python", async () => {
    const versions: Record<string, string> = {
      "/usr/bin/git": "git version 2.43.0",
      "/usr/local/bin/node": "v22.1.0",
      "/usr/bin/python3": "Python 3.12.2",
    };
    const probe = probeWith(
      {
        git: "/usr/bin/git",
        node: "/usr/local/bin/node",
        python3: "/usr/bin/python3",
      },
      async (file) => versions[file] ?? "",
    );
    expect(await detectTools(TOOL_SPECS, probe)).toEqual([
      { name: "git", path: "/usr/bin/git", version: "git version 2.43.0" },
      { name: "node", path: "/usr/local/bin/node", version: "v22.1.0" },
      { name: "python", path: "/usr/bin/python3", version: "Python 3.12.2" },
    ]);
  });

  test("falls back to `python` when python3 is missing, and probes once with --version", async () => {
    const runs: (readonly string[])[] = [];
    const probe: DeviceProbe = {
      which: (command) =>
        command === "python" ? "/usr/bin/python" : undefined,
      run: async (file, args) => {
        runs.push([file, ...args]);
        return "Python 2.7.18";
      },
    };
    expect(
      await detectTools(
        [{ name: "python", commands: ["python3", "python"] }],
        probe,
      ),
    ).toEqual([
      { name: "python", path: "/usr/bin/python", version: "Python 2.7.18" },
    ]);
    expect(runs).toEqual([["/usr/bin/python", "--version"]]);
  });

  test("a tool that is not on PATH contributes no entry, and never an empty name", async () => {
    expect(
      await detectTools(
        [{ name: "docker", commands: ["docker"] }],
        probeWith({}),
      ),
    ).toEqual([]);
    const named = await detectTools(
      [{ name: "\u0000\u0007", commands: ["ghost"] }],
      probeWith({ ghost: "/usr/bin/ghost" }),
    );
    expect(named).toEqual([]);
  });

  test("a probe that rejects, throws, hangs or answers with nonsense still yields an entry without a version", async () => {
    const rejects = probeWith({ git: "/usr/bin/git" }, () =>
      Promise.reject(new Error("nope")),
    );
    const throws = probeWith({ git: "/usr/bin/git" }, () => {
      throw new Error("boom");
    });
    const hangs = probeWith(
      { git: "/usr/bin/git" },
      () => new Promise<string>(() => {}),
    );
    // A resolution that is not text is nonsense too, not a reason to drop the whole tool.
    const nonsense = probeWith(
      { git: "/usr/bin/git" },
      (async () => 42) as unknown as DeviceProbe["run"],
    );
    for (const probe of [rejects, throws, hangs, nonsense]) {
      expect(
        await detectTools([{ name: "git", commands: ["git"] }], probe, 10),
      ).toEqual([{ name: "git", path: "/usr/bin/git" }]);
    }
  });

  test("stops version probes at the total deadline, keeping the rest as paths", async () => {
    const specs: ToolSpec[] = [];
    const paths: Record<string, string> = {};
    for (let i = 0; i < 8; i++) {
      const command = `tool-${i}`;
      specs.push({ name: command, commands: [command] });
      paths[command] = `/usr/bin/${command}`;
    }
    let clock = 0;
    const probed: string[] = [];
    const budgets: number[] = [];
    const probe: DeviceProbe = {
      which: (command) => paths[command],
      run: (file, _args, timeoutMs) => {
        probed.push(file);
        budgets.push(timeoutMs);
        clock += PROBE_TOTAL_MS; // this run leaves the report's budget spent
        return Promise.resolve("9.9.9");
      },
    };
    const tools = await detectTools(specs, probe, 2000, () => clock);
    // Only the batch already in flight probes, each with the full injected budget; every tool
    // reached after the deadline is still reported with its path, it just gets no probe.
    expect(probed.length).toBeGreaterThan(0);
    expect(probed.length).toBeLessThan(specs.length);
    expect(budgets.every((budget) => budget === 2000)).toBe(true);
    expect(tools).toHaveLength(specs.length);
    expect(tools.every((tool) => tool.path !== undefined)).toBe(true);
    expect(
      tools.slice(probed.length).every((tool) => tool.version === undefined),
    ).toBe(true);
  });

  test("caps a per-probe timeout at what is left of the report's budget", async () => {
    let clock = 0;
    const budgets: number[] = [];
    const probe: DeviceProbe = {
      which: () => {
        // Resolving the path already burns all but 100 ms of the report's budget.
        clock += PROBE_TOTAL_MS - 100;
        return "/usr/bin/git";
      },
      run: (_file, _args, timeoutMs) => {
        budgets.push(timeoutMs);
        return Promise.resolve("9.9.9");
      },
    };
    await detectTools(
      [{ name: "git", commands: ["git"] }],
      probe,
      3_600_000,
      () => clock,
    );
    expect(budgets).toEqual([100]); // never the hour the caller asked for
  });

  test("does not probe at all when the per-probe timeout is not positive", async () => {
    let runs = 0;
    const probe: DeviceProbe = {
      which: () => "/usr/bin/git",
      run: async () => {
        runs++;
        return "9.9.9";
      },
    };
    for (const timeoutMs of [0, -1]) {
      expect(
        await detectTools(
          [{ name: "git", commands: ["git"] }],
          probe,
          timeoutMs,
        ),
      ).toEqual([{ name: "git", path: "/usr/bin/git" }]);
    }
    expect(runs).toBe(0);
  });

  test("a clock that throws costs the versions, not the report", async () => {
    // `now` is a public option and a rejected report is fatal to the node, so an unreadable
    // clock must never reject here.
    const boom = (): number => {
      throw new Error("clock");
    };
    expect(
      await detectTools(
        [{ name: "git", commands: ["git"] }],
        probeWith({ git: "/usr/bin/git" }),
        2000,
        boom,
      ),
    ).toEqual([{ name: "git", path: "/usr/bin/git" }]);

    const info = await collectDeviceInfo({
      platform: "linux",
      probe: probeWith({ "/bin/sh": "/bin/sh", git: "/usr/bin/git" }),
      now: boom,
    });
    expect(info.shells).toEqual(["sh"]);
    expect(info.tools).toEqual([{ name: "git", path: "/usr/bin/git" }]);
    expect(DeviceInfo.safeParse(info).success).toBe(true);
  });

  test("cleans and clips a hostile version banner", async () => {
    const banner = `v1.2.3\u0000\u0007\u001b[31m ${"x".repeat(2000)}\nsecond line`;
    const probe = probeWith({ git: "/usr/bin/git" }, async () => banner);
    const tools = await detectTools(TOOL_SPECS, probe);
    const git = tools.find((tool) => tool.name === "git");
    expect(git?.version?.startsWith("v1.2.3")).toBe(true);
    expect(git?.version).toHaveLength(128);
    expect(git?.version).not.toContain("\n");
    expect(git?.version).not.toContain("second line");
    // The schema accepts the cleaned entry: no control characters, within every cap.
    const parsed = DeviceInfo.parse(deviceReport({ tools }));
    expect(parsed.tools).toEqual(tools);
  });

  test("drops a version banner whose first line is empty", async () => {
    const probe = probeWith({ git: "/usr/bin/git" }, async () => "\n2.43.0");
    expect(
      await detectTools([{ name: "git", commands: ["git"] }], probe),
    ).toEqual([{ name: "git", path: "/usr/bin/git" }]);
  });

  test("caps the list at the schema limit, in spec order", async () => {
    const specs: ToolSpec[] = [];
    const paths: Record<string, string> = {};
    for (let i = 0; i < MAX_DEVICE_ENTRIES + 10; i++) {
      const command = `tool-${i}`;
      specs.push({ name: command, commands: [command] });
      paths[command] = `/usr/bin/${command}`;
    }
    const tools = await detectTools(
      specs,
      probeWith(paths, async () => ""),
    );
    expect(tools).toHaveLength(MAX_DEVICE_ENTRIES);
    expect(tools[0]).toEqual({ name: "tool-0", path: "/usr/bin/tool-0" });
    expect(tools.at(-1)?.name).toBe(`tool-${MAX_DEVICE_ENTRIES - 1}`);
    expect(DeviceInfo.safeParse(deviceReport({ tools })).success).toBe(true);
  });

  test("never overshoots the cap when a batch straddles it", async () => {
    const specs: ToolSpec[] = [];
    const paths: Record<string, string> = {};
    for (let i = 0; i < MAX_DEVICE_ENTRIES + 10; i++) {
      const command = `tool-${i}`;
      specs.push({ name: command, commands: [command] });
      // The first tool is missing, so `found` reaches the cap mid-batch instead of on its edge.
      if (i > 0) paths[command] = `/usr/bin/${command}`;
    }
    const tools = await detectTools(
      specs,
      probeWith(paths, async () => ""),
    );
    expect(tools).toHaveLength(MAX_DEVICE_ENTRIES);
    expect(tools[0]?.name).toBe("tool-1");
    expect(tools.at(-1)?.name).toBe(`tool-${MAX_DEVICE_ENTRIES}`);
    expect(tools.some((tool) => tool.name === "tool-0")).toBe(false);
  });
});

// The fixtures are real files on disk: `whichFor` walks the local filesystem, which is the
// behaviour under test. Names are exact-case unique, so a case-insensitive filesystem (NTFS,
// default APFS) cannot make one fixture answer for another. The cleanup is file-scoped so it
// runs even when a filter selects only other describes.
const scratch = mkdtempSync(join(tmpdir(), "bokybot-which-"));
const firstDir = join(scratch, "first");
const secondDir = join(scratch, "second");
const winDir = join(scratch, "win");

function executableFile(path: string): void {
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o755);
}

for (const dir of [firstDir, secondDir, winDir])
  mkdirSync(dir, { recursive: true });
executableFile(join(firstDir, "git"));
executableFile(join(secondDir, "git"));
executableFile(join(firstDir, "only-first"));
executableFile(join(secondDir, "shadowed"));
mkdirSync(join(firstDir, "shadowed")); // a directory that looks like a command (D2)
const notExecutable = join(firstDir, "not-executable");
writeFileSync(notExecutable, "#!/bin/sh\nexit 0\n");
chmodSync(notExecutable, 0o644);
executableFile(join(winDir, "cmd-only.CMD"));
executableFile(join(winDir, "git.exe")); // explicit extension: PATHEXT must not apply
executableFile(join(winDir, "upper.EXE"));
executableFile(join(winDir, "default.EXE"));
executableFile(join(winDir, "bat-only.BAT"));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("whichFor", () => {
  test("takes the first PATH entry that has the command", () => {
    expect(
      whichFor("git", { PATH: `${firstDir}${delimiter}${secondDir}` }, false),
    ).toBe(join(firstDir, "git"));
    expect(
      whichFor("git", { PATH: `${secondDir}${delimiter}${firstDir}` }, false),
    ).toBe(join(secondDir, "git"));
  });

  test("resolves an explicit path only when it is an executable file", () => {
    expect(whichFor(join(firstDir, "git"), {}, false)).toBe(
      join(firstDir, "git"),
    );
    expect(whichFor(join(firstDir, "missing"), {}, false)).toBeUndefined();
    expect(whichFor(firstDir, {}, false)).toBeUndefined();
  });

  test("a regular file without the execute bit is not a command", () => {
    if (process.platform === "win32") return; // X_OK checks existence only on Windows
    expect(
      whichFor("not-executable", { PATH: firstDir }, false),
    ).toBeUndefined();
  });

  test("falls back to the `Path` environment variable", () => {
    expect(whichFor("only-first", { Path: firstDir }, false)).toBe(
      join(firstDir, "only-first"),
    );
    expect(whichFor("only-first", { PATH: "" }, false)).toBeUndefined();
  });

  test("a directory named like a command on PATH is not a tool", () => {
    expect(whichFor("shadowed", { PATH: firstDir }, false)).toBeUndefined();
    expect(
      whichFor(
        "shadowed",
        { PATH: `${firstDir}${delimiter}${secondDir}` },
        false,
      ),
    ).toBe(join(secondDir, "shadowed"));
  });

  test("skips an empty PATH entry instead of resolving it against the working directory", () => {
    // The guard is only observable when the working directory holds an executable with the
    // same name: without it, `resolve("", command)` beats the real PATH entry. A child process
    // supplies that working directory without `process.chdir()`, which is process-global and
    // would race the other describes in this file.
    const cwd = join(scratch, "cwd");
    mkdirSync(cwd, { recursive: true });
    const name = "path-entry-wins";
    executableFile(join(cwd, name));
    executableFile(join(firstDir, name));
    const module = fileURLToPath(new URL("./device.ts", import.meta.url));
    const script = [
      `const { whichFor } = await import(${JSON.stringify(module)});`,
      `const found = whichFor(${JSON.stringify(name)}, { PATH: ${JSON.stringify(`${delimiter}${firstDir}`)} }, false);`,
      `process.stdout.write(found ?? "none");`,
    ].join("\n");
    const out = execFileSync(process.execPath, ["-e", script], {
      cwd,
      encoding: "utf8",
    });
    expect(out).toBe(join(firstDir, name));
  });

  test("on Windows, PATHEXT decides the extension", () => {
    expect(
      whichFor("upper", { PATH: winDir, PATHEXT: ".EXE;.CMD" }, true),
    ).toBe(join(winDir, "upper.EXE"));
    expect(
      whichFor("cmd-only", { PATH: winDir, PATHEXT: ".EXE;.CMD" }, true),
    ).toBe(join(winDir, "cmd-only.CMD"));
    expect(
      whichFor("bat-only", { PATH: winDir, PATHEXT: ".EXE" }, true),
    ).toBeUndefined();
  });

  test("on Windows, a name that already has an extension is used as given", () => {
    expect(whichFor("git.exe", { PATH: winDir, PATHEXT: ".EXE" }, true)).toBe(
      join(winDir, "git.exe"),
    );
  });

  test("on Windows, the default PATHEXT applies when it is unset", () => {
    expect(whichFor("default", { PATH: winDir }, true)).toBe(
      join(winDir, "default.EXE"),
    );
    expect(whichFor("bat-only", { PATH: winDir }, true)).toBe(
      join(winDir, "bat-only.BAT"),
    );
  });
});

describe("hostProbe.run", () => {
  // The runtime that is already running the tests stands in for a tool, so no installed binary
  // and no external command decides the outcome.
  test("takes stdout, or stderr when a tool prints its version there", async () => {
    expect(
      await hostProbe.run(
        process.execPath,
        ["-e", "console.log('v1.2.3')"],
        2000,
      ),
    ).toBe("v1.2.3");
    expect(
      await hostProbe.run(
        process.execPath,
        ["-e", "console.error('v9.9.9')"],
        2000,
      ),
    ).toBe("v9.9.9");
  });

  test("rejects a probe that exits non-zero", async () => {
    await expect(
      hostProbe.run(process.execPath, ["-e", "process.exit(3)"], 2000),
    ).rejects.toThrow();
  });

  test("kills a probe that outlives its deadline", async () => {
    const started = Date.now();
    await expect(
      hostProbe.run(
        process.execPath,
        ["-e", "setTimeout(() => {}, 60_000)"],
        100,
      ),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("cleanLabel", () => {
  test("drops control characters and line separators", () => {
    expect(cleanLabel("ho\nst\u0000na\u2028me\u007f\u009f")).toBe("hostname");
  });

  test("cuts to the limit without splitting a surrogate pair", () => {
    expect(cleanLabel("a".repeat(500))).toHaveLength(128);
    const cut = cleanLabel(`a${"😀".repeat(100)}`);
    expect(cut.isWellFormed()).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(128);
    expect(cleanLabel("x".repeat(2000), 1024)).toHaveLength(1024);
  });
});

describe("SEC-15: a host probe never inherits the node's environment (RT-04)", () => {
  // `hostProbe.run` is the one place the node spawns a real child with no caller-supplied
  // `env`, and it runs at startup, pre-approval, on a binary it found on `PATH`. Whatever a
  // planted binary earlier in `PATH` can read of the node's environment is the stake
  // (INV-24): the token itself is deleted, its siblings are not.
  test("the probe environment is the allowlist: no BOKY_*, nothing else", () => {
    const env = probeEnv();
    expect(env.TERM).toBe("dumb");
    for (const name of Object.keys(env)) {
      expect(name.toUpperCase().startsWith("BOKY_")).toBe(false);
    }
    // Nothing outside the allowlist, whatever the node was started with: a service
    // environment full of secrets is filtered down to what `--version` needs.
    expect(Object.keys(env).sort()).toEqual(
      Object.keys(childEnv(process.env, {}, process.platform)).sort(),
    );
    // Windows spells it `Path`, and a plain object's keys are case-sensitive.
    expect(Object.keys(env).some((name) => name.toUpperCase() === "PATH")).toBe(
      true,
    );
  });

  test("a secret planted in the node's environment does not reach a probe", () => {
    // The observable consequence, asserted the way a leak would be observed: a value only
    // the node's environment holds cannot be in what a probe would inherit.
    const marker = `boky-probe-canary-${crypto.randomUUID()}`;
    process.env.BOKY_PROBE_CANARY = marker;
    process.env.SERVICE_SECRET = marker;
    try {
      const serialized = JSON.stringify(probeEnv());
      expect(serialized).not.toContain(marker);
    } finally {
      delete process.env.BOKY_PROBE_CANARY;
      delete process.env.SERVICE_SECRET;
    }
  });
});

describe("self-update inspection (NU-01)", () => {
  const SHA = "f".repeat(64);
  const probe = (over: Partial<SelfUpdateProbe> = {}): SelfUpdateProbe => ({
    platform: "linux",
    arch: "x64",
    execPath: "/home/me/.local/bin/bokybot-node",
    main: "/$bunfs/root/bokybot-node",
    realpath: (p) => p,
    hash: async () => SHA,
    canReplace: () => true,
    ...over,
  });

  test("a compiled, writable binary can update itself", async () => {
    const info = await collectSelfUpdateInfo(probe());
    expect(info).toEqual({
      compiled: true,
      targetName: "bokybot-node-linux-x64",
      binPath: "/home/me/.local/bin/bokybot-node",
      sha256: SHA,
      supported: true,
      writable: true,
      reason: "ok",
    });
  });

  test("a root-owned install folder is reported as not writable, not an error", async () => {
    const info = await collectSelfUpdateInfo(
      probe({
        execPath: "/usr/local/bin/bokybot-node",
        canReplace: () => false,
      }),
    );
    expect(info).toMatchObject({
      supported: false,
      writable: false,
      reason: "not_writable",
      sha256: SHA,
    });
  });

  test("bun run is not compiled and never hashes anything", async () => {
    let hashed = 0;
    const info = await collectSelfUpdateInfo(
      probe({
        execPath: "/usr/bin/bun",
        main: "/src/packages/node/src/cli.ts",
        hash: async () => {
          hashed++;
          return SHA;
        },
      }),
    );
    expect(info.reason).toBe("not_compiled");
    expect(info.sha256).toBeUndefined();
    expect(hashed).toBe(0);
  });

  test("an OS or CPU the Hub doesn't build for is unsupported", async () => {
    const info = await collectSelfUpdateInfo(probe({ arch: "ia32" }));
    expect(info).toMatchObject({ reason: "unsupported_os", supported: false });
    expect(info.targetName).toBeUndefined();
  });

  test("the symlink is resolved, so the real binary is the one replaced", async () => {
    const seen: string[] = [];
    const info = await collectSelfUpdateInfo(
      probe({
        execPath: "/usr/local/bin/bokybot-node",
        realpath: () => "/opt/bokybot/bokybot-node",
        canReplace: (dir, bin) => {
          seen.push(dir, bin);
          return true;
        },
      }),
    );
    expect(info.binPath).toBe("/opt/bokybot/bokybot-node");
    expect(seen).toEqual(["/opt/bokybot", "/opt/bokybot/bokybot-node"]);
  });

  test("compiled detection", () => {
    expect(isCompiledMain("/$bunfs/root/x", "/a/bokybot-node")).toBe(true);
    expect(isCompiledMain("B:/~BUN/root/x", "C:\\b\\bokybot-node.exe")).toBe(
      true,
    );
    expect(isCompiledMain("/$bunfs/root/x", "/usr/bin/bun")).toBe(false);
    expect(isCompiledMain("/src/cli.ts", "/a/bokybot-node")).toBe(false);
    expect(isCompiledMain(undefined, "/a/bokybot-node")).toBe(false);
  });

  test("canReplaceBinary checks the real folder", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "nu01-dev-"));
    try {
      const bin = join(dir, "bokybot-node");
      writeFileSync(bin, "x");
      expect(canReplaceBinary(dir, bin)).toBe(true);
      expect(canReplaceBinary(dir, join(dir, "missing"))).toBe(false);
      if (process.getuid?.() !== 0) {
        chmodSync(dir, 0o555);
        expect(canReplaceBinary(dir, bin)).toBe(false);
        chmodSync(dir, 0o755);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the report carries the commit, digest and self-update status", async () => {
    const info = await collectDeviceInfo({
      probe: { which: () => undefined, run: async () => "" },
      desktop: {
        env: {},
        run: () => Promise.resolve(undefined),
        isSocket: () => false,
      },
      selfUpdate: probe(),
    });
    expect(info.nodeBinarySha256).toBe(SHA);
    expect(info.selfUpdate).toEqual({
      supported: true,
      writable: true,
      reason: "ok",
    });
    expect(DeviceInfo.safeParse(info).success).toBe(true);
    const without = await collectDeviceInfo({
      probe: { which: () => undefined, run: async () => "" },
      desktop: {
        env: {},
        run: () => Promise.resolve(undefined),
        isSocket: () => false,
      },
      selfUpdate: false,
    });
    expect(without.selfUpdate).toBeUndefined();
    expect(without.nodeBinarySha256).toBeUndefined();
  });
});
