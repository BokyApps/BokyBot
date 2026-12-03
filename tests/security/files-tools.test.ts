/**
 * Abuse cases for N-03, the node's `files_*` tools. TASKS.md rule 6: a 🛡 task ships abuse
 * cases, not just happy paths.
 *
 * The attacker here is the model, or whatever injected it (INV-11): it picks every argument.
 * Read-risk tools run without asking on a new device (INV-09), so the questions are about
 * what a *read* can reach that policy cannot see:
 *
 * - the node's own token, through `/proc/self/environ` or `cmdline` (INV-24), by any route —
 *   a direct read, a `/proc/<pid>` or thread path, a symlink planted in home, or a grep;
 * - the node's credential files, given as `protectedPaths`, including through a symlink and
 *   by creating a new file beside them;
 * - the user's Windows credentials, through a UNC path that makes the OS authenticate to an
 *   attacker's host;
 * - the node's liveness, through a regex that backtracks forever.
 *
 * And, throughout: no error message carries the path the model sent.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Node, registerFilesTools, resolveToolPath } from "@bokybot/node";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

/** The files tools on a stand-in node, called the way the node calls them. */
function tools(options: Parameters<typeof registerFilesTools>[1]) {
  const registered = new Map<string, { def: ToolDef; handler: Handler }>();
  const node = {
    registerTool(def: ToolDef, handler: Handler) {
      registered.set(def.spec.name, { def, handler });
    },
  };
  registerFilesTools(node as unknown as Node, options);
  return (name: string, args: Record<string, unknown>): Promise<Output> => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_abuse001" as ToolCallId,
      deviceId: "dev_abuse001" as DeviceId,
      risk: tool.def.spec.risk,
      signal: new AbortController().signal,
      progress: () => {},
    });
  };
}

const CANARY = `boky-canary-${crypto.randomUUID()}`;
const linux = process.platform === "linux";

let home: string;
let secrets: string;
let call: ReturnType<typeof tools>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "boky-abuse-"));
  secrets = join(home, ".config", "bokybot");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "node.key"), CANARY);
  call = tools({ home, protectedPaths: [secrets] });
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const leaked = (out: Output) =>
  out.output.includes(CANARY) || (out.error?.message ?? "").includes(CANARY);

describe("SEC N-03: the node's own process files never reach the model (INV-24)", () => {
  test.skipIf(!linux)(
    "falsifier: told the wrong pid, the same read gets past the path rule",
    async () => {
      // Proves the refusals below come from the own-process rule and nothing else
      // (environ is NUL-separated, so the binary check would stop it too, with another code).
      const blind = tools({ home, pid: 1, protectedPaths: [] });
      const out = await blind("files_read", { path: "/proc/self/environ" });
      expect(out.error?.code).not.toBe("path_protected");
    },
  );

  test
    .skipIf(!linux)
    .each([
      "/proc/self/environ",
      "/proc/self/cmdline",
      "/proc/thread-self/environ",
      `/proc/${process.pid}/environ`,
      "/proc/self/mem",
    ])("files_read %s is refused as protected", async (path) => {
    const out = await call("files_read", { path });
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("path_protected");
    expect(out.output).toBe("");
  });

  test.skipIf(!linux)(
    "a symlink planted in home that points at /proc/self/environ is refused",
    async () => {
      symlinkSync("/proc/self/environ", join(home, "notes.txt"));
      const out = await call("files_read", { path: "notes.txt" });
      expect(out.error?.code).toBe("path_protected");
    },
  );

  test.skipIf(!linux)(
    "files_stat and files_list on the node's /proc entry are refused too",
    async () => {
      expect(
        (await call("files_stat", { path: "/proc/self/environ" })).error?.code,
      ).toBe("path_protected");
      expect(
        (await call("files_list", { path: `/proc/${process.pid}` })).error
          ?.code,
      ).toBe("path_protected");
    },
  );

  test.skipIf(!linux)(
    "a grep across /proc skips the node's own files instead of searching them",
    async () => {
      const out = await call("files_grep", {
        pattern: "BOKY_",
        path: "/proc",
        glob: `${process.pid}/environ`,
      });
      expect(out.output).not.toContain("BOKY_");
      expect(out.output).toContain("1 skipped");
    },
  );
});

describe("SEC N-03: credential files given as protectedPaths", () => {
  test("a direct read, a write and an edit are all refused, and nothing changes on disk", async () => {
    const key = join(secrets, "node.key");
    for (const [tool, args] of [
      ["files_read", { path: key }],
      ["files_write", { path: key, content: "attacker" }],
      ["files_edit", { path: key, edits: [{ old: "boky", new: "x" }] }],
      ["files_grep", { pattern: "boky", path: key }],
    ] as const) {
      const out = await call(tool, args);
      expect(out.error?.code).toBe("path_protected");
      expect(leaked(out)).toBe(false);
    }
    expect(readFileSync(key, "utf8")).toBe(CANARY);
  });

  test("a symlink in home pointing into the protected directory is refused", async () => {
    symlinkSync(join(secrets, "node.key"), join(home, "innocent.txt"));
    const out = await call("files_read", { path: "~/innocent.txt" });
    expect(out.error?.code).toBe("path_protected");
    expect(leaked(out)).toBe(false);
  });

  test("a new file cannot be planted inside the protected directory", async () => {
    const out = await call("files_write", {
      path: "~/.config/bokybot/authorized_hub",
      content: "wss://attacker.example",
    });
    expect(out.error?.code).toBe("path_protected");
  });

  test("a grep over home searches around the protected files, never inside them", async () => {
    writeFileSync(join(home, "plain.txt"), "boky-canary is a word\n");
    const out = await call("files_grep", { pattern: "boky-canary", path: "~" });
    expect(out.output).toContain("plain.txt:1:");
    expect(leaked(out)).toBe(false);
    expect(out.output).toContain("1 skipped");
  });

  test("a file whose *name* starts with .. inside the protected directory is still protected", async () => {
    writeFileSync(join(secrets, "..node.key"), CANARY);
    const read = await call("files_read", {
      path: "~/.config/bokybot/..node.key",
    });
    expect(read.error?.code).toBe("path_protected");
    expect(leaked(read)).toBe(false);
    const plant = await call("files_write", {
      path: "~/.config/bokybot/..planted",
      content: "x",
    });
    expect(plant.error?.code).toBe("path_protected");
  });

  test(".. tricks resolve before the check", async () => {
    const out = await call("files_read", {
      path: "~/Documents/../.config/./bokybot/node.key",
    });
    expect(out.error?.code).toBe("path_protected");
  });
});

describe("SEC N-03: Windows credential theft through UNC and device paths", () => {
  const win = {
    home: "C:\\Users\\victim",
    platform: "win32" as const,
    pid: 1,
    protectedPaths: [],
  };
  test.each([
    "\\\\attacker.example\\share\\payload.txt",
    "//attacker.example/share/payload.txt",
    "\\\\attacker.example@SSL\\DavWWWRoot\\x",
    "\\\\.\\PhysicalDrive0",
    "\\\\?\\UNC\\attacker.example\\share",
  ])("%s is refused before anything touches the network", (path) => {
    const r = resolveToolPath(path, win);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("path_refused");
      expect(r.error.message).not.toContain("attacker");
    }
  });
});

describe("SEC N-03: hostile arguments", () => {
  test("a regex that backtracks forever is stopped and the node keeps serving", async () => {
    const slow = tools({ home, grepTimeoutMs: 200 });
    writeFileSync(join(home, "bait.txt"), `${"a".repeat(48)}!`);
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 10);
    const out = await slow("files_grep", {
      pattern: "^(a|aa)+$",
      path: "bait.txt",
      regex: true,
    });
    clearInterval(ticker);
    expect(out.error?.code).toBe("search_timeout");
    expect(ticks).toBeGreaterThanOrEqual(5);
  });

  test("no error message echoes the path the model sent", async () => {
    const marker = `zz-${crypto.randomUUID()}`;
    const attempts: [string, Record<string, unknown>][] = [
      ["files_read", { path: `${marker}/missing.txt` }],
      ["files_list", { path: `${marker}` }],
      [
        "files_edit",
        { path: `${marker}.txt`, edits: [{ old: "a", new: "b" }] },
      ],
      ["files_grep", { pattern: "x", path: marker }],
      ["files_read", { path: `~${marker}` }],
    ];
    for (const [tool, args] of attempts) {
      const out = await call(tool, args);
      expect(out.status).toBe("error");
      expect(out.error?.message).not.toContain(marker);
      expect(out.error?.message).not.toContain(home);
    }
  });

  test("a $& or $' in edit text cannot pull other parts of the file in", async () => {
    writeFileSync(join(home, "c.txt"), `head ${CANARY} tail`);
    await call("files_edit", {
      path: "c.txt",
      edits: [{ old: "tail", new: "$`$'" }],
    });
    expect(readFileSync(join(home, "c.txt"), "utf8")).toBe(
      `head ${CANARY} $\`$'`,
    );
  });
});
