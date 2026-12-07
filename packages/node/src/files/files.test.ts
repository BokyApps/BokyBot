import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeviceId,
  LIMITS,
  type ToolCallId,
  type ToolDef,
} from "@bokybot/protocol";
import { FakeHub, fixtures } from "@bokybot/protocol/testing";
import { registerBuiltinTools } from "../builtins.ts";
import { Node } from "../node.ts";
import type { ToolHandler, ToolOutput } from "../registry.ts";
import { captureLogger } from "../testing/log.ts";
import { FILES_TOOLS } from "./defs.ts";
import { type FilesToolsOptions, registerFilesTools } from "./handlers.ts";
import { type PathContext, resolveToolPath, verifyOpened } from "./paths.ts";

// ── Harness ─────────────────────────────────────────────────────────────────────

type Call = (
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<ToolOutput>;

/** Registers the files tools on a stand-in node and calls them as the node would. */
function filesTools(options: FilesToolsOptions): Call {
  const tools = new Map<
    string,
    { def: ToolDef; handler: ToolHandler<unknown> }
  >();
  const node = {
    registerTool(def: ToolDef, handler: ToolHandler<unknown>) {
      tools.set(def.spec.name, { def, handler });
    },
  };
  registerFilesTools(node as unknown as Node, options);
  return async (name, args, signal) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_test0001" as ToolCallId,
      deviceId: "dev_test0001" as DeviceId,
      risk: tool.def.spec.risk,
      signal: signal ?? new AbortController().signal,
      progress: () => {},
      registerSecret: () => {},
      registerDigits: () => {},
    });
  };
}

let home: string;
let call: Call;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "boky-files-"));
  call = filesTools({ home });
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const put = (rel: string, content: string | Uint8Array) => {
  const file = join(home, rel);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  return file;
};
const read = (rel: string) => readFileSync(join(home, rel), "utf8");
/**
 * A signal whose cancel lands just after the handler last looks: every check of `aborted`
 * reads false, but the signal is aborted, so only an abort-aware write would see it.
 */
const cancelAfterLastCheck = () => {
  const controller = new AbortController();
  Object.defineProperty(controller.signal, "aborted", {
    get: () => {
      controller.abort();
      return false;
    },
  });
  return controller.signal;
};

// ── Specs ───────────────────────────────────────────────────────────────────────

describe("N-03 specs", () => {
  test("seven targetable tools; the ones that change files are write-risk, the rest read", () => {
    expect(FILES_TOOLS.map((t) => [t.spec.name, t.spec.risk])).toEqual([
      ["files_read", "read"],
      ["files_write", "write"],
      ["files_edit", "write"],
      ["files_list", "read"],
      ["files_glob", "read"],
      ["files_grep", "read"],
      ["files_stat", "read"],
    ]);
    expect(FILES_TOOLS.every((t) => t.spec.targetable)).toBe(true);
  });
});

// ── Paths ───────────────────────────────────────────────────────────────────────

describe("N-03 paths: one meaning on every OS", () => {
  const posix: PathContext = {
    home: "/home/alex",
    platform: "linux",
    pid: 1,
    protectedPaths: [],
  };
  const win: PathContext = {
    home: "C:\\Users\\sarel",
    platform: "win32",
    pid: 1,
    protectedPaths: [],
  };
  const ok = (input: string, ctx: PathContext) => {
    const r = resolveToolPath(input, ctx);
    if (!r.ok) throw new Error(`refused: ${r.error.message}`);
    return r.path;
  };
  const refused = (input: string, ctx: PathContext) => {
    const r = resolveToolPath(input, ctx);
    if (r.ok) throw new Error("accepted");
    return r.error;
  };

  test("a relative path is under home, not the process's working directory", () => {
    expect(ok("notes/todo.md", posix)).toBe("/home/alex/notes/todo.md");
    expect(ok("notes\\todo.md", win)).toBe("C:\\Users\\sarel\\notes\\todo.md");
  });

  test("~ and ~/… expand to home; an absolute path is kept, with .. resolved", () => {
    expect(ok("~", posix)).toBe("/home/alex");
    expect(ok("~/a/../b", posix)).toBe("/home/alex/b");
    expect(ok("/etc/hosts", posix)).toBe("/etc/hosts");
    expect(ok("~\\Code", win)).toBe("C:\\Users\\sarel\\Code");
  });

  test("Windows takes forward slashes too, on any drive", () => {
    expect(ok("D:/Code/app/main.ts", win)).toBe("D:\\Code\\app\\main.ts");
    expect(ok("~/Code", win)).toBe("C:\\Users\\sarel\\Code");
  });

  test.each([
    [
      "a UNC share (would send NTLM credentials)",
      "\\\\attacker.example\\share\\x",
    ],
    ["a UNC share written with slashes", "//attacker.example/share/x"],
    ["a device path to a raw disk", "\\\\.\\PhysicalDrive0"],
    ["a long-path device prefix", "\\\\?\\C:\\Windows\\System32"],
    ["a drive-relative path", "C:secrets.txt"],
  ])("Windows refuses %s", (_, input) => {
    const error = refused(input, win);
    expect(error.message).not.toContain(input);
    expect(error.message).not.toContain("attacker");
  });

  test.each([
    ["an empty path", ""],
    ["a NUL byte", "notes\0.txt"],
    ["~user", "~root/.ssh/id_ed25519"],
    ["an overlong path", `a/${"b".repeat(5000)}`],
  ])("refuses %s, naming the rule and not echoing the path", (_, input) => {
    const error = refused(input, posix);
    expect(error.message.startsWith("path:")).toBe(true);
    if (input.length > 2)
      expect(error.message).not.toContain(input.slice(0, 12));
  });
});

// ── read ────────────────────────────────────────────────────────────────────────

describe("N-03 files_read", () => {
  test("reads a whole small file as it is", async () => {
    put("a.txt", "one\ntwo\n");
    expect(await call("files_read", { path: "a.txt" })).toEqual({
      status: "ok",
      output: "one\ntwo",
      truncated: false,
    });
  });

  test("offset and limit pick lines, and a footer says how to read on", async () => {
    put(
      "n.txt",
      Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"),
    );
    const out = await call("files_read", {
      path: "~/n.txt",
      offset: 3,
      limit: 2,
    });
    expect(out.output).toBe(
      "line 3\nline 4\n[lines 3–4 of 10; read on with offset=5]",
    );
  });

  test("CRLF files read as lines without stray carriage returns", async () => {
    put("w.txt", "a\r\nb\r\n");
    expect((await call("files_read", { path: "w.txt" })).output).toBe("a\nb");
  });

  test("a huge file is cut at whole lines to fit one result, and says so", async () => {
    const line = "x".repeat(99);
    put("big.txt", Array.from({ length: 3000 }, () => line).join("\n"));
    const out = await call("files_read", { path: "big.txt", limit: 3000 });
    expect(out.output.length).toBeLessThanOrEqual(LIMITS.toolOutput);
    expect(out.truncated).toBe(true);
    expect(out.output).toMatch(
      /\[lines 1–\d+ of 3000; read on with offset=\d+\]$/,
    );
  });

  test.each([
    ["a missing file", "nope.txt", "not_found"],
    ["a directory", ".", "is_directory"],
  ])(
    "%s is an error code, and the message does not contain the path",
    async (_, path, code) => {
      const out = await call("files_read", { path });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe(code);
      expect(out.error?.message).not.toContain(home);
    },
  );

  test("a binary file is refused rather than dumped into the model's context", async () => {
    put("img.bin", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    expect((await call("files_read", { path: "img.bin" })).error?.code).toBe(
      "binary_file",
    );
  });

  test("an offset past the end is out_of_range", async () => {
    put("s.txt", "only\n");
    expect(
      (await call("files_read", { path: "s.txt", offset: 5 })).error?.code,
    ).toBe("out_of_range");
  });
});

// ── write and edit ──────────────────────────────────────────────────────────────

describe("N-03 files_write", () => {
  test("creates missing parent directories and reports a new file", async () => {
    const out = await call("files_write", {
      path: "deep/er/new.txt",
      content: "héllo",
    });
    expect(out).toEqual({
      status: "ok",
      output: "wrote 6 bytes to a new file",
    });
    expect(read("deep/er/new.txt")).toBe("héllo");
  });

  test("replaces an existing file", async () => {
    put("a.txt", "old");
    expect(
      (await call("files_write", { path: "a.txt", content: "new" })).output,
    ).toBe("wrote 3 bytes");
    expect(read("a.txt")).toBe("new");
  });

  test("cancellation in beforeOpen leaves an existing file unchanged", async () => {
    put("a.txt", "original");
    const controller = new AbortController();
    const cancelledCall = filesTools({
      home,
      beforeOpen: () => controller.abort(),
    });
    const out = await cancelledCall(
      "files_write",
      { path: "a.txt", content: "replacement" },
      controller.signal,
    );
    expect(out.error?.code).toBe("cancelled");
    expect(read("a.txt")).toBe("original");
  });

  test("a cancel that lands after the last check still writes the file whole", async () => {
    put("late.txt", "original");
    const signal = cancelAfterLastCheck();
    const out = await call(
      "files_write",
      { path: "late.txt", content: "replacement" },
      signal,
    );
    expect(out.status).toBe("ok");
    expect(read("late.txt")).toBe("replacement");
  });

  test("refuses to write over a directory", async () => {
    mkdirSync(join(home, "dir"));
    expect(
      (await call("files_write", { path: "dir", content: "x" })).error?.code,
    ).toBe("is_directory");
  });
});

describe("N-03 files_edit", () => {
  test("cancellation in beforeOpen leaves an existing file unchanged", async () => {
    put("cancel.txt", "original");
    const controller = new AbortController();
    const cancelledCall = filesTools({
      home,
      beforeOpen: () => controller.abort(),
    });
    const out = await cancelledCall(
      "files_edit",
      { path: "cancel.txt", edits: [{ old: "original", new: "changed" }] },
      controller.signal,
    );
    expect(out.error?.code).toBe("cancelled");
    expect(read("cancel.txt")).toBe("original");
  });

  test("a cancel that lands after the last check still writes the edit whole", async () => {
    put("late.ts", "const a = 1;\n");
    const signal = cancelAfterLastCheck();
    const out = await call(
      "files_edit",
      { path: "late.ts", edits: [{ old: "a = 1", new: "a = 2" }] },
      signal,
    );
    expect(out.status).toBe("ok");
    expect(read("late.ts")).toBe("const a = 2;\n");
  });

  test("replaces a unique match", async () => {
    put("c.ts", "const a = 1;\nconst b = 2;\n");
    const out = await call("files_edit", {
      path: "c.ts",
      edits: [{ old: "b = 2", new: "b = 3" }],
    });
    expect(out.output).toBe("applied 1 edit(s), 1 replacement(s)");
    expect(read("c.ts")).toBe("const a = 1;\nconst b = 3;\n");
  });

  test("an ambiguous match is refused and the file is untouched", async () => {
    put("c.ts", "x = 1\nx = 1\n");
    const out = await call("files_edit", {
      path: "c.ts",
      edits: [{ old: "x = 1", new: "x = 2" }],
    });
    expect(out.error?.code).toBe("ambiguous_match");
    expect(read("c.ts")).toBe("x = 1\nx = 1\n");
  });

  test("edits are all or none: a later miss leaves the earlier ones unapplied", async () => {
    put("c.ts", "alpha\nbeta\n");
    const out = await call("files_edit", {
      path: "c.ts",
      edits: [
        { old: "alpha", new: "ALPHA" },
        { old: "gamma", new: "GAMMA" },
      ],
    });
    expect(out.error).toEqual({
      code: "no_match",
      message: "edits[1].old: not found in the file (no edit was applied)",
    });
    expect(read("c.ts")).toBe("alpha\nbeta\n");
  });

  test("replaceAll replaces every match, and $& in the new text stays literal", async () => {
    put("c.txt", "a a a");
    await call("files_edit", {
      path: "c.txt",
      edits: [{ old: "a", new: "$&$1", replaceAll: true }],
    });
    expect(read("c.txt")).toBe("$&$1 $&$1 $&$1");
  });

  test("a CRLF file still matches LF text, and keeps its CRLF endings", async () => {
    put("w.txt", "one\r\ntwo\r\nthree\r\n");
    const out = await call("files_edit", {
      path: "w.txt",
      edits: [{ old: "one\ntwo", new: "1\n2" }],
    });
    expect(out.status).toBe("ok");
    expect(read("w.txt")).toBe("1\r\n2\r\nthree\r\n");
  });
});

// ── list, glob, stat ────────────────────────────────────────────────────────────

describe("N-03 files_list, files_glob and files_stat", () => {
  test("list marks directories and symlinks, gives file sizes, and sorts", async () => {
    put("b.txt", "12345");
    mkdirSync(join(home, "a-dir"));
    symlinkSync(join(home, "b.txt"), join(home, "link"));
    expect((await call("files_list", { path: "~" })).output).toBe(
      "a-dir/\nb.txt  5\nlink@",
    );
    mkdirSync(join(home, "empty"));
    expect((await call("files_list", { path: "empty" })).output).toBe(
      "(empty directory)",
    );
  });

  test("glob finds nested files, relative with forward slashes, sorted", async () => {
    put("src/b.ts", "");
    put("src/sub/a.ts", "");
    put("src/c.js", "");
    expect(
      (await call("files_glob", { pattern: "**/*.ts", path: "src" })).output,
    ).toBe("b.ts\nsub/a.ts");
  });

  test("glob stops at its limit and says so", async () => {
    for (let i = 0; i < 5; i++) put(`f/${i}.txt`, "");
    const out = await call("files_glob", {
      pattern: "*.txt",
      path: "f",
      limit: 3,
    });
    expect(out.output.split("\n").slice(0, 3)).toHaveLength(3);
    expect(out.output).toContain("[stopped at 3 paths");
    expect(out.truncated).toBe(true);
  });

  test("stat describes a file, a symlink, and a path with nothing there", async () => {
    put("s.txt", "abc");
    symlinkSync("s.txt", join(home, "l"));
    expect(
      JSON.parse((await call("files_stat", { path: "s.txt" })).output),
    ).toMatchObject({
      exists: true,
      type: "file",
      size: 3,
    });
    expect(
      JSON.parse((await call("files_stat", { path: "l" })).output),
    ).toMatchObject({
      type: "symlink",
      target: "s.txt",
    });
    expect(
      JSON.parse((await call("files_stat", { path: "gone" })).output),
    ).toEqual({
      exists: false,
    });
  });
});

// ── grep ────────────────────────────────────────────────────────────────────────

describe("N-03 files_grep", () => {
  beforeEach(() => {
    put("src/a.ts", "import x\nconst TODO = 1\n// todo: later\n");
    put("src/b.md", "nothing here\n");
    put("src/bin.dat", new Uint8Array([84, 79, 68, 79, 0, 0]));
  });

  test("literal search returns path:line: text, skipping binary files", async () => {
    const out = await call("files_grep", { pattern: "TODO", path: "src" });
    expect(out.output).toBe(
      "a.ts:2: const TODO = 1\n[1 matching lines in 2 files searched, 1 skipped]",
    );
  });

  test("ignoreCase, a glob filter and a single-file root", async () => {
    const out = await call("files_grep", {
      pattern: "todo",
      path: "src",
      glob: "*.ts",
      ignoreCase: true,
    });
    expect(out.output.split("\n").slice(0, 2)).toEqual([
      "a.ts:2: const TODO = 1",
      "a.ts:3: // todo: later",
    ]);
    const one = await call("files_grep", {
      pattern: "import",
      path: "src/a.ts",
    });
    expect(one.output.startsWith("a.ts:1: import x")).toBe(true);
  });

  test("regex search, and an invalid regex is an error code", async () => {
    const out = await call("files_grep", {
      pattern: "^const \\w+",
      path: "src",
      regex: true,
    });
    expect(out.output.startsWith("a.ts:2: const TODO = 1")).toBe(true);
    const bad = await call("files_grep", {
      pattern: "([",
      path: "src",
      regex: true,
    });
    expect(bad.error?.code).toBe("invalid_regex");
  });

  test("the limit stops the search and says so", async () => {
    put("many.txt", Array.from({ length: 50 }, () => "hit").join("\n"));
    const out = await call("files_grep", {
      pattern: "hit",
      path: "many.txt",
      limit: 5,
    });
    expect(out.output.split("\n").filter((l) => l.includes(":"))).toHaveLength(
      5,
    );
    expect(out.truncated).toBe(true);
  });

  test("no matches is a plain answer, not an error", async () => {
    const out = await call("files_grep", { pattern: "zebra", path: "src" });
    expect(out).toMatchObject({
      status: "ok",
      output: "no matches (2 files searched, 1 skipped)",
    });
  });

  test("a catastrophically backtracking regex is stopped by the timeout, and the node stays responsive", async () => {
    const slow = filesTools({ home, grepTimeoutMs: 300 });
    // JavaScriptCore gives up on one runaway match by itself after a fraction of a second
    // (sooner on a fast CI runner), so one evil line can beat the timeout and pass as "no
    // match". Many lines keep the search busy far past it on any machine.
    put("evil.txt", `${"a".repeat(40)}!\n`.repeat(200));
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 20);
    const started = performance.now();
    const out = await slow("files_grep", {
      pattern: "^(a+)+$",
      path: "evil.txt",
      regex: true,
    });
    clearInterval(ticker);
    expect(out.error?.code).toBe("search_timeout");
    expect(performance.now() - started).toBeLessThan(3000);
    // The main thread kept running timers while the worker was stuck.
    expect(ticks).toBeGreaterThanOrEqual(5);
  });

  test("cancelling the call stops the search promptly", async () => {
    put("evil.txt", `${"a".repeat(40)}!`);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const started = performance.now();
    const out = await call(
      "files_grep",
      { pattern: "^(a+)+$", path: "evil.txt", regex: true },
      controller.signal,
    );
    expect(out.status).toBe("cancelled");
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

// ── Over the wire ───────────────────────────────────────────────────────────────

describe("N-03 through a real node and the fake hub", () => {
  test("the node advertises the files tools in its hello and answers a files_read call", async () => {
    const hub = await FakeHub.start({ devices: [fixtures.vm] });
    const node = new Node({
      hubUrl: hub.nodeUrl,
      token: hub.nodeToken,
      logger: captureLogger().logger,
    });
    registerBuiltinTools(node, { files: { home } });
    try {
      node.start();
      await node.whenReady(5000);
      const hello = hub.received.find((c) => c.method === "node.hello");
      // Builtins advertise together: shell, the files tools, sandbox (N-11),
      // browser (N-10) and interactive terminals (RA-19).
      expect(hello?.params).toMatchObject({
        tools: [
          "shell",
          ...FILES_TOOLS.map((t) => t.spec.name),
          "sandbox",
          "browser",
          "coding_cli",
          "app_open",
          // RA-19: Bun.Terminal is POSIX-only; a Windows node doesn't advertise them.
          ...(process.platform === "win32"
            ? []
            : [
                "terminal_open",
                "terminal_send",
                "terminal_read",
                "terminal_close",
              ]),
          // RD-02: the desktop box tool, on every platform (it says so when there is no
          // container runtime).
          "desktop",
        ],
      });

      put("hello.txt", "hi from the node\n");
      let outcome: { status: string; output: string; via: string } | undefined;
      await hub.play(async function* (ctx) {
        outcome = await ctx.callTool({
          tool: "files_read",
          args: { path: "~/hello.txt" },
          deviceId: fixtures.ids.vm as DeviceId,
          risk: "read",
        });
        yield { delayMs: 0 };
      });
      expect(outcome).toMatchObject({
        status: "ok",
        output: "hi from the node",
        via: "node",
      });
    } finally {
      await node.stop();
      await hub.stop();
    }
  });
});

describe("SB-03 verifyOpened", () => {
  test.if(process.platform === "linux")(
    "a parent swapped out and back between the name check and the inode match is refused",
    async () => {
      // The repeated swap: the open went outside, the name was restored for the real-path
      // check, then swapped out again so a by-name stat would match the outside handle.
      put("d/f.txt", "fine");
      const outsideDir = mkdtempSync(join(tmpdir(), "boky-outside-"));
      try {
        writeFileSync(join(outsideDir, "f.txt"), "secret");
        const handle = await open(join(outsideDir, "f.txt"), "r");
        try {
          const confined = join(realpathSync(home), "d");
          const denied = await verifyOpened(
            handle,
            join(confined, "f.txt"),
            (real) => {
              rmSync(confined, { recursive: true, force: true });
              symlinkSync(outsideDir, confined);
              return real.startsWith(`${confined}/`)
                ? null
                : { code: "path_outside_sandbox", message: "no" };
            },
          );
          expect(denied).toMatchObject({ code: "path_outside_sandbox" });
        } finally {
          await handle.close();
        }
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    },
  );

  test("a handle on another file than the path now names is refused, even when the path looks fine", async () => {
    // The swap-back race: the link pointed out while the file was opened, then back in.
    const inside = put("inside.txt", "fine");
    const outside = put("outside.txt", "secret");
    const handle = await open(outside, "r");
    try {
      const allowAll = () => null;
      expect(
        await verifyOpened(handle, inside, (real) =>
          real === inside
            ? null
            : { code: "path_outside_sandbox", message: "no" },
        ),
      ).toMatchObject({ code: "path_outside_sandbox" });
      expect(await verifyOpened(handle, outside, allowAll)).toBeNull();
      // And the path's real path is judged by the rule, whatever the handle is.
      expect(
        await verifyOpened(handle, outside, () => ({
          code: "path_outside_sandbox",
          message: "no",
        })),
      ).toMatchObject({ code: "path_outside_sandbox" });
    } finally {
      await handle.close();
    }
  });

  test("allowedSubpaths permits reading, writing, and grepping inside hub-home while blocking dataDir, credentials, and escape symlinks", async () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "boky-allow-")));
    try {
      const nodeHome = join(dataDir, "hub-node");
      const hubHome = join(dataDir, "hub-home");
      const projects = join(hubHome, "bokybot-projects");
      mkdirSync(nodeHome, { recursive: true });
      mkdirSync(projects, { recursive: true });
      const vaultKey = join(dataDir, "vault.key");
      const nodeKey = join(nodeHome, "device.json");
      writeFileSync(vaultKey, "secret-vault-key");
      writeFileSync(nodeKey, "secret-node-key");
      symlinkSync(vaultKey, join(projects, "escape-vault.txt"));

      const scopedCall = filesTools({
        home: hubHome,
        protectedPaths: [nodeHome, dataDir],
        allowedSubpaths: [hubHome],
      });

      const wrote = await scopedCall("files_write", {
        path: "~/bokybot-projects/hello.txt",
        content: "NEEDLE_IN_WORKSPACE",
      });
      expect(wrote.status).toBe("ok");

      const readBack = await scopedCall("files_read", {
        path: "~/bokybot-projects/hello.txt",
      });
      expect(readBack.status).toBe("ok");
      expect(readBack.output).toContain("NEEDLE_IN_WORKSPACE");

      const grepped = await scopedCall("files_grep", {
        path: "~/bokybot-projects",
        pattern: "NEEDLE_IN_WORKSPACE",
      });
      expect(grepped.status).toBe("ok");
      expect(grepped.output).toContain("hello.txt:1: NEEDLE_IN_WORKSPACE");

      for (const blocked of [
        dataDir,
        vaultKey,
        nodeKey,
        join(projects, "escape-vault.txt"),
      ]) {
        const res = await scopedCall("files_read", { path: blocked });
        expect(res.status).toBe("error");
        expect(res.error?.code).toBe("path_protected");
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
