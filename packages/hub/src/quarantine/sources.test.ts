import { describe, expect, test } from "bun:test";
import type { DeviceId } from "@bokybot/protocol";
import { callSources, normalizePath, sourceKey } from "./sources.ts";

const DEV = "dev_pc" as DeviceId;
const linux = { os: "linux" as const, homeDir: "/home/me" };
const mac = { os: "darwin" as const, homeDir: "/Users/me" };
const windows = { os: "windows" as const, homeDir: "C:\\Users\\me" };

describe("H-66 a path has one spelling per file", () => {
  test("`~`, `./`, a relative path and `..` all resolve against the device's home, as the files tools do", () => {
    for (const p of [
      "~/.aws/credentials",
      "./.aws/credentials",
      ".aws/credentials",
      "/home/me/.aws/x/../credentials",
      "/home/me//.aws/./credentials/",
    ]) {
      expect(normalizePath(p, linux)).toBe("/home/me/.aws/credentials");
    }
    expect(normalizePath("~", linux)).toBe("/home/me");
  });

  test("case folds on a case-insensitive filesystem and on an unknown host, never on Linux", () => {
    expect(normalizePath("~/.AWS/Credentials", mac)).toBe(
      "/users/me/.aws/credentials",
    );
    expect(normalizePath("C:\\Users\\Me\\.ssh\\ID_RSA", windows)).toBe(
      "c:/users/me/.ssh/id_rsa",
    );
    expect(normalizePath("./.AWS", undefined)).toBe("~/.aws");
    expect(normalizePath("~/.AWS", linux)).not.toBe(
      normalizePath("~/.aws", linux),
    );
  });
});

describe("H-66 the places a call reaches", () => {
  test("a files call names its path (home when it names none); web_fetch and the browser their URL; an MCP tool itself", () => {
    expect(callSources("files_read", { path: "a" }, DEV)).toEqual([
      { kind: "file", deviceId: DEV, path: "a" },
    ]);
    expect(callSources("files_grep", { pattern: "x" }, DEV)).toEqual([
      { kind: "file", deviceId: DEV, path: "~" },
    ]);
    for (const tool of ["web_fetch", "browser"]) {
      expect(callSources(tool, { url: "https://a.example/x" }, DEV)).toEqual([
        { kind: "url", url: "https://a.example/x" },
      ]);
    }
    // Each browser call opens a fresh page, so an `extract` with no URL reads nothing.
    expect(
      callSources(
        "browser",
        { action: "extract", url: "https://a.example/x" },
        DEV,
      ),
    ).toEqual([{ kind: "url", url: "https://a.example/x" }]);
    expect(callSources("browser", { action: "extract" }, DEV)).toEqual([]);
    expect(callSources("mcp_gh_get_file", {}, DEV)).toEqual([
      { kind: "tool", tool: "mcp_gh_get_file", deviceId: DEV },
    ]);
    expect(callSources("memory_update", { text: "x" }, undefined)).toEqual([]);
  });

  test("a shell command reaches every path it names, quoted or as `--opt=`, resolved against its cwd", () => {
    const keys = (args: Record<string, unknown>) =>
      callSources("shell", args, DEV).map((s) => sourceKey(s, linux));
    const creds = `file ${DEV} /home/me/.aws/credentials`;
    expect(keys({ command: "cat ~/.aws/credentials | head" })).toContain(creds);
    expect(keys({ command: `cp "./.aws/credentials" /tmp` })).toContain(creds);
    expect(keys({ command: "tool --config=.aws/credentials" })).toContain(
      creds,
    );
    expect(keys({ command: "cat credentials", cwd: "~/.aws" })).toContain(
      creds,
    );
    // A longer name is another file: words are matched whole.
    expect(keys({ command: "cat ~/.aws/credentials.bak" })).not.toContain(
      creds,
    );
  });

  test("messages, `shell` and other tools are not places: a command line is never recorded", () => {
    expect(sourceKey({ kind: "message" }, undefined)).toBeNull();
    expect(
      sourceKey({ kind: "tool", tool: "shell", deviceId: DEV }, undefined),
    ).toBeNull();
    expect(sourceKey({ kind: "tool", tool: "delegate" }, undefined)).toBeNull();
  });
});
