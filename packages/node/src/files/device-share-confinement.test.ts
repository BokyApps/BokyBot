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
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type DeviceId,
  newId,
  RpcError,
  type ToolCallId,
  type ToolCallSandbox,
  type ToolDef,
} from "@bokybot/protocol";
import type { Node } from "../node.ts";
import type { ToolHandler, ToolOutput } from "../registry.ts";
import { type FilesToolsOptions, registerFilesTools } from "./handlers.ts";
import { createFileTransferHandlers } from "./transfer.ts";

function makeFilesCaller(options: FilesToolsOptions) {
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
  return async (
    name: string,
    args: Record<string, unknown>,
    sandbox: ToolCallSandbox,
  ): Promise<ToolOutput> => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_test0001" as ToolCallId,
      deviceId: "dev_test0001" as DeviceId,
      risk: tool.def.spec.risk,
      sandbox,
      signal: new AbortController().signal,
      progress: () => {},
      registerSecret: () => {},
      registerDigits: () => {},
    });
  };
}

describe("strictRoots device-share folder confinement on Node", () => {
  let root: string;
  let home: string;
  let nodeHome: string;
  let sharedDir: string;
  let siblingDir: string;
  let secretFile: string;
  let sharedFile: string;
  let escapeLink: string;
  let danglingLink: string;
  let callTool: ReturnType<typeof makeFilesCaller>;
  let transfer: ReturnType<typeof createFileTransferHandlers>;
  const botId = newId("bot");
  const userId = newId("user");

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "boky-share-node-")));
    home = path.join(root, "home", "owner");
    nodeHome = path.join(home, ".config", "bokybot-node");
    sharedDir = path.join(home, "Shared");
    siblingDir = path.join(home, "Shared-evil");
    mkdirSync(nodeHome, { recursive: true });
    mkdirSync(path.join(sharedDir, "sub"), { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(path.join(home, ".ssh"), { recursive: true });

    sharedFile = path.join(sharedDir, "hello.txt");
    writeFileSync(sharedFile, "hello from shared\n");
    writeFileSync(path.join(sharedDir, "sub", "nested.txt"), "nested text\n");
    secretFile = path.join(siblingDir, "secret.txt");
    writeFileSync(secretFile, "TOP SECRET\n");
    writeFileSync(path.join(home, ".ssh", "id_ed25519"), "PRIVATE KEY\n");

    escapeLink = path.join(sharedDir, "escape.txt");
    symlinkSync(secretFile, escapeLink);
    danglingLink = path.join(sharedDir, "dangling-out.txt");
    symlinkSync(path.join(siblingDir, "pwned.txt"), danglingLink);

    callTool = makeFilesCaller({ home, platform: "linux" });
    transfer = createFileTransferHandlers({
      home,
      platform: "linux",
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("read-only strictRoots allows reads inside shared folder and blocks writes, traversal, sibling prefix, symlinks, relative and /work", async () => {
    const roSandbox: ToolCallSandbox = {
      bot: botId,
      user: userId,
      roots: [{ path: sharedDir, ro: true }],
      strictRoots: true,
    };

    const readRes = await callTool(
      "files_read",
      { path: sharedFile },
      roSandbox,
    );
    expect(readRes.status).toBe("ok");
    expect(readRes.output).toContain("hello from shared");

    const listRes = await callTool(
      "files_list",
      { path: sharedDir },
      roSandbox,
    );
    expect(listRes.status).toBe("ok");
    expect(listRes.output).toContain("hello.txt");

    const statRes = await callTool(
      "files_stat",
      { path: sharedFile },
      roSandbox,
    );
    expect(statRes.status).toBe("ok");

    const globRes = await callTool(
      "files_glob",
      { path: sharedDir, pattern: "**/*.txt" },
      roSandbox,
    );
    expect(globRes.status).toBe("ok");
    expect(globRes.output).toContain("hello.txt");

    const grepRes = await callTool(
      "files_grep",
      { path: sharedDir, pattern: "nested" },
      roSandbox,
    );
    expect(grepRes.status).toBe("ok");
    expect(grepRes.output).toContain("nested.txt");

    // Writes/edits inside sharedDir are denied on read-only share
    const writeRes = await callTool(
      "files_write",
      { path: path.join(sharedDir, "new.txt"), content: "nope" },
      roSandbox,
    );
    expect(writeRes.status).toBe("error");
    expect(writeRes.error?.code).toBe("path_read_only");

    const editRes = await callTool(
      "files_edit",
      { path: sharedFile, edits: [{ old: "hello", new: "hacked" }] },
      roSandbox,
    );
    expect(editRes.status).toBe("error");
    expect(editRes.error?.code).toBe("path_read_only");

    // Traversal, sibling prefix, symlink escape, relative path, ~, and /work are ALL denied
    for (const badPath of [
      path.join(sharedDir, "..", "Shared-evil", "secret.txt"),
      secretFile,
      escapeLink,
      path.join(home, ".ssh", "id_ed25519"),
      "hello.txt",
      "~/Shared/hello.txt",
      "/work/hello.txt",
    ]) {
      const res = await callTool("files_read", { path: badPath }, roSandbox);
      expect(res.status).toBe("error");
      expect(res.output).not.toContain("TOP SECRET");
      expect(res.output).not.toContain("PRIVATE KEY");
    }

    // Binary transfer: readChunk succeeds inside sharedDir; writeChunk and escape readChunk fail
    const chunk = await transfer.readChunk({
      path: sharedFile,
      offset: 0,
      length: 1024,
      sandbox: roSandbox,
    });
    expect(Buffer.from(chunk.data, "base64").toString("utf8")).toBe(
      "hello from shared\n",
    );
    await expect(
      transfer.writeChunk({
        path: path.join(sharedDir, "x.bin"),
        offset: 0,
        data: Buffer.from("nope").toString("base64"),
        sandbox: roSandbox,
      }),
    ).rejects.toBeInstanceOf(RpcError);
    await expect(
      transfer.readChunk({
        path: escapeLink,
        offset: 0,
        length: 1024,
        sandbox: roSandbox,
      }),
    ).rejects.toBeInstanceOf(RpcError);
    await expect(
      transfer.readChunk({
        path: "hello.txt",
        offset: 0,
        length: 1024,
        sandbox: roSandbox,
      }),
    ).rejects.toBeInstanceOf(RpcError);
  });

  test("trusted strictRoots allows reads and writes inside shared folder while blocking all escapes and symlink writes", async () => {
    const rwSandbox: ToolCallSandbox = {
      bot: botId,
      user: userId,
      roots: [{ path: sharedDir, ro: false }],
      strictRoots: true,
    };

    const createdPath = path.join(sharedDir, "created.txt");
    const writeRes = await callTool(
      "files_write",
      { path: createdPath, content: "ok-write\n" },
      rwSandbox,
    );
    expect(writeRes.status).toBe("ok");
    expect(readFileSync(createdPath, "utf8")).toBe("ok-write\n");

    const editRes = await callTool(
      "files_edit",
      { path: createdPath, edits: [{ old: "ok-write", new: "edited-write" }] },
      rwSandbox,
    );
    expect(editRes.status).toBe("ok");
    expect(readFileSync(createdPath, "utf8")).toBe("edited-write\n");

    // Binary transfer write inside shared folder works
    const binPath = path.join(sharedDir, "bin.dat");
    await transfer.writeChunk({
      path: binPath,
      offset: 0,
      data: Buffer.from([1, 2, 3, 4]).toString("base64"),
      sandbox: rwSandbox,
    });
    expect(readFileSync(binPath)).toEqual(Buffer.from([1, 2, 3, 4]));

    // Escapes via .., sibling prefix, existing symlink, dangling symlink, relative, /work all fail closed
    for (const badTarget of [
      path.join(sharedDir, "..", "Shared-evil", "pwn.txt"),
      path.join(siblingDir, "pwn.txt"),
      escapeLink,
      danglingLink,
      "relative.txt",
      "/work/relative.txt",
    ]) {
      const res = await callTool(
        "files_write",
        { path: badTarget, content: "pwned" },
        rwSandbox,
      );
      expect(res.status).toBe("error");
    }
    expect(readFileSync(secretFile, "utf8")).toBe("TOP SECRET\n");
    await expect(
      transfer.writeChunk({
        path: danglingLink,
        offset: 0,
        data: Buffer.from("pwned").toString("base64"),
        sandbox: rwSandbox,
      }),
    ).rejects.toBeInstanceOf(RpcError);
  });
});
