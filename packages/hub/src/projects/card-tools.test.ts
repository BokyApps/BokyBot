import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CardId,
  DeviceId,
  ProjectId,
  RunId,
  ToolCallId,
  UserId,
} from "@bokybot/protocol";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import { HUB_CARD_WRAPPER } from "../agent/runs/types.ts";
import type { ToolCallRequest, ToolResult } from "../nodes/router.ts";
import type { HubTool } from "../tools/types.ts";
import { CARD_RUN_TOOLS, type CardRunRef } from "./card-run.ts";
import {
  type CardToolsOptions,
  cardRunBot,
  cardRunToolList,
  createCardTools,
} from "./card-tools.ts";

const ref = {
  projectId: "prj_h67002" as ProjectId,
  cardId: "crd_h67002" as CardId,
  runId: "run_h67002" as RunId,
  workspace: "sandbox" as const,
};
const userId = "usr_h670002" as UserId;
const deviceId = "dev_h670002" as DeviceId;
const callId = "call_h670002" as ToolCallId;

/** What the wrappers sent, and what the policy was asked. */
interface Harness {
  calls: ToolCallRequest[];
  authorized: CallToAuthorize[];
  rows: { kind: string; detail?: Record<string, unknown> }[];
  tools: ReturnType<typeof createCardTools>;
  context: Parameters<ReturnType<typeof createCardTools>[0]["run"]>[1];
}

/** The wrappers with a fake router, a fake audit log and a policy that allows. */
function harness(
  decide: (call: CallToAuthorize) => Authorization = () => ({
    decision: "allow",
  }),
  runRef: CardRunRef = ref,
): Harness {
  const calls: ToolCallRequest[] = [];
  const authorized: CallToAuthorize[] = [];
  const rows: { kind: string; detail?: Record<string, unknown> }[] = [];
  const options: CardToolsOptions = {
    ref: runRef,
    userId,
    deviceId,
    authorize: async (call) => {
      authorized.push(call);
      return decide(call);
    },
    router: {
      call: async (req): Promise<ToolResult> => {
        calls.push(req);
        req.beforeDispatch?.({
          callId: req.callId ?? callId,
          deviceId: req.deviceId ?? deviceId,
          ownerId: userId,
          tool: "sandbox",
          risk: "exec",
          issuedAt: 0,
          expiresAt: 1,
          timeoutMs: 1000,
        });
        return {
          callId: req.callId ?? callId,
          deviceId: req.deviceId ?? deviceId,
          status: "ok",
          output: "the output",
          truncated: false,
          durationMs: 1,
        };
      },
    },
    audit: {
      open: (entry) => {
        rows.push({
          kind: entry.kind,
          ...(entry.detail ? { detail: entry.detail } : {}),
        });
        return rows.length;
      },
      close: () => true,
    },
  };
  const controller = new AbortController();
  return {
    calls,
    authorized,
    rows,
    tools: createCardTools(options),
    context: {
      userId,
      bot: cardRunBot(userId, deviceId),
      runId: ref.runId,
      cardId: ref.cardId,
      callId,
      tainted: true,
      signal: controller.signal,
    },
  };
}

/** The tool of a name, so a test can call one. */
function tool(h: Harness, name: string) {
  const found = h.tools.find((t) => t.def.spec.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

describe("H-67: a card run's call", () => {
  test("is the card's own folder, with no network and the pinned image", async () => {
    const h = harness();
    const result = await tool(h, "card_read").run(
      { path: "src/app.ts" },
      h.context,
    );
    expect(result.status).toBe("ok");
    expect(h.calls).toHaveLength(1);
    const sent = h.calls[0];
    expect(sent?.tool).toBe("sandbox");
    expect(sent?.args).toMatchObject({
      cwd: "~/bokybot-projects/prj_h67002/cards/crd_h67002/run_h67002",
      network: false,
      pull: "never",
      strictCwd: true,
      image: expect.stringContaining("@sha256:"),
    });
    // The command is the model's, the call is the Hub's.
    expect(sent?.args.command).toBe("cat -- 'src/app.ts'");
  });

  test("is authorized as the card run's own call: tainted, on the card, on the run", async () => {
    const h = harness();
    await tool(h, "card_write").run(
      { path: "a.txt", content: "hello" },
      h.context,
    );
    expect(h.authorized).toHaveLength(1);
    const call = h.authorized[0];
    expect(call?.tainted).toBe(true);
    expect(call?.cardId).toBe(ref.cardId);
    expect(call?.runId).toBe(ref.runId);
    expect(call?.userId).toBe(userId);
    expect(call?.deviceId).toBe(deviceId);
    expect(call?.risk).toBe("write");
    expect(call?.callId).toBe(callId);
  });

  test("decides on the wrapper's own risk, and tells the node a command runs", async () => {
    const h = harness();
    await tool(h, "card_read").run({ path: "a.txt" }, h.context);
    await tool(h, "card_exec").run({ command: "ls" }, h.context);
    // The policy asks about what the model did...
    expect(h.authorized.map((c) => c.risk)).toEqual(["read", "exec"]);
    // ...and the node is told the truth: a command runs (the sandbox tool's own floor).
    expect(h.calls.map((c) => c.risk)).toEqual(["exec", "exec"]);
  });

  test("carries no field the model chose: the model's own arguments are dropped", async () => {
    const h = harness();
    await tool(h, "card_exec").run(
      {
        command: "ls",
        cwd: "~",
        image: "alpine:3.21",
        network: true,
        pull: "missing",
        strictCwd: false,
      },
      h.context,
    );
    const sent = h.calls[0];
    expect(sent?.args).toMatchObject({
      cwd: "~/bokybot-projects/prj_h67002/cards/crd_h67002/run_h67002",
      network: false,
      image: expect.stringContaining("@sha256:"),
      pull: "never",
      strictCwd: true,
    });
  });
});

describe("H-73: a card run in a device folder", () => {
  /** The same run, in a folder on the owner's own device (H-73). */
  const folderRef: CardRunRef = { ...ref, workspace: "device-folder" };

  test("its call is a plain command in the card's own folder on the device", async () => {
    const h = harness(() => ({ decision: "allow" }), folderRef);
    const result = await tool(h, "card_read").run(
      { path: "src/app.ts" },
      h.context,
    );
    expect(result.status).toBe("ok");
    const sent = h.calls[0];
    // A device folder has no container: the call is the node's `shell`, in the card's own
    // folder on the device itself.
    expect(sent?.tool).toBe("shell");
    expect(sent?.args).toEqual({
      command: "cat -- 'src/app.ts'",
      cwd: "~/bokybot-projects/prj_h67002/cards/crd_h67002/run_h67002",
    });
    // None of the sandbox's fields is on it: there is no image and no container.
    expect(sent?.args.image).toBeUndefined();
    expect(sent?.args.network).toBeUndefined();
    expect(sent?.args.pull).toBeUndefined();
    expect(sent?.args.strictCwd).toBeUndefined();
  });

  test("the path guard still keeps the call in the card's own folder", async () => {
    const h = harness(() => ({ decision: "allow" }), folderRef);
    const result = await tool(h, "card_read").run(
      { path: "../other-card/secret.txt" },
      h.context,
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("invalid_args");
    expect(h.calls).toHaveLength(0);
  });
});

describe("H-67: what a card run may reach", () => {
  test("a path outside the card's own folder is refused and nothing is sent", async () => {
    const h = harness();
    for (const path of [
      "../other-card/secret.txt",
      "/etc/passwd",
      "src/../../other.txt",
      "with\0nul.txt",
    ]) {
      const result = await tool(h, "card_read").run({ path }, h.context);
      expect(result.status).toBe("error");
      expect(result.error?.code).toBe("invalid_args");
    }
    expect(h.calls).toHaveLength(0);
    expect(h.authorized).toHaveLength(0);
  });

  test("a write puts the content in the command as one quoted word", async () => {
    const h = harness();
    await tool(h, "card_write").run(
      { path: "a.txt", content: "it's here\n" },
      h.context,
    );
    expect(h.calls[0]?.args.command).toBe(
      "printf '%s' 'it'\\''s here\n' > 'a.txt'",
    );
  });

  test("a write of a NUL is refused: it cannot travel in a command line", async () => {
    const h = harness();
    const result = await tool(h, "card_write").run(
      { path: "a.txt", content: "a\0b" },
      h.context,
    );
    expect(result.status).toBe("error");
    expect(h.calls).toHaveLength(0);
  });

  test("a file too large for one command is refused before it is sent", async () => {
    const h = harness();
    const result = await tool(h, "card_write").run(
      { path: "a.txt", content: "x".repeat(100_000) },
      h.context,
    );
    expect(result.status).toBe("error");
    expect(h.calls).toHaveLength(0);
  });

  test("git refuses a remote, a push and an option that would change git itself", async () => {
    const h = harness();
    for (const args of [
      ["push", "origin", "main"],
      ["pull"],
      ["fetch"],
      ["remote", "add", "origin", "https://example.com/x.git"],
      ["-c", "alias.x=!id"],
      ["--git-dir", "/etc"],
      ["status", "--upload-pack=/bin/sh"],
    ]) {
      const result = await tool(h, "card_git").run({ args }, h.context);
      expect(result.status).toBe("error");
      expect(result.error?.code).toBe("invalid_args");
    }
    expect(h.calls).toHaveLength(0);
  });

  test("git runs an ordinary command with the hardened options the Hub's own git uses", async () => {
    const h = harness();
    const result = await tool(h, "card_git").run(
      { args: ["commit", "-m", "a message"] },
      h.context,
    );
    expect(result.status).toBe("ok");
    const command = String(h.calls[0]?.args.command);
    expect(command).toContain("core.hooksPath=/dev/null");
    expect(command).toContain("'commit'");
    expect(command).toContain("'a message'");
  });

  test("git that throws away work is asked about as destructive; ordinary git is a command", async () => {
    const h = harness();
    for (const args of [
      ["restore", "index.ts"],
      ["checkout", "--", "index.ts"],
      ["stash", "drop"],
      ["stash", "clear"],
    ]) {
      await tool(h, "card_git").run({ args }, h.context);
    }
    for (const args of [
      ["checkout", "main"],
      ["stash"],
      ["commit", "-m", "x"],
    ]) {
      await tool(h, "card_git").run({ args }, h.context);
    }
    expect(h.authorized.map((call) => call.risk)).toEqual([
      "destructive",
      "destructive",
      "destructive",
      "destructive",
      "exec",
      "exec",
      "exec",
    ]);
  });
});

describe("H-67: a card run's refused call", () => {
  test("sends nothing, says why, and is audited", async () => {
    const h = harness(() => ({
      decision: "deny",
      reason: "the device's policy doesn't allow exec actions",
    }));
    const result = await tool(h, "card_exec").run({ command: "ls" }, h.context);
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("denied");
    expect(h.calls).toHaveLength(0);
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]?.kind).toBe("tool.denied");
  });

  test("an allowed call is audited before it is sent", async () => {
    const h = harness();
    await tool(h, "card_exec").run({ command: "ls" }, h.context);
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]?.kind).toBe("tool.call");
    expect(h.rows[0]?.detail).toMatchObject({
      cardId: ref.cardId,
      tool: "card_exec",
    });
  });
});

describe("H-67: the card run's tool list", () => {
  test("is the fixed set and nothing else", () => {
    const needsYou = {
      def: {
        spec: { name: "needs_you" },
        params: {},
      },
      source: "user",
      run: async () => ({
        status: "ok" as const,
        output: "",
        truncated: false,
      }),
    };
    const list = cardRunToolList(
      {
        ref,
        userId,
        deviceId,
        authorize: async () => ({ decision: "allow" }),
        router: {
          call: async () => {
            throw new Error("no call");
          },
        },
        audit: { open: () => 1, close: () => true },
      },
      // The stand-in only carries its name; the list reads nothing else off it.
      needsYou as unknown as HubTool,
    );
    expect(list.map((t) => t.def.spec.name)).toEqual([...CARD_RUN_TOOLS]);
  });
});

describe("OB-90 card_git, card_write wrapper binding, and device-folder symlinks", () => {
  const folderRef: CardRunRef = { ...ref, workspace: "device-folder" };

  test("only Hub-generated card_read, card_write, card_git carry HUB_CARD_WRAPPER; card_exec never does", async () => {
    for (const runRef of [ref, folderRef]) {
      const h = harness(undefined, runRef);
      await tool(h, "card_read").run({ path: "a.txt" }, h.context);
      await tool(h, "card_write").run(
        { path: "a.txt", content: "hi" },
        h.context,
      );
      await tool(h, "card_git").run({ args: ["status"] }, h.context);
      await tool(h, "card_exec").run({ command: "echo hi" }, h.context);

      expect(h.authorized[0]?.[HUB_CARD_WRAPPER]).toBe("card_read");
      expect(h.authorized[1]?.[HUB_CARD_WRAPPER]).toBe("card_write");
      expect(h.authorized[2]?.[HUB_CARD_WRAPPER]).toBe("card_git");
      expect(h.authorized[3]?.[HUB_CARD_WRAPPER]).toBeUndefined();
    }
  });

  test("device-folder card_write rejects file symlinks, dangling symlinks, and symlinked parent directories on disk", async () => {
    const base = mkdtempSync(join(tmpdir(), "ob90-card-write-"));
    try {
      const folder = join(base, "card");
      const outside = join(base, "outside");
      mkdirSync(folder);
      mkdirSync(outside);
      const victim = join(outside, "victim.txt");
      writeFileSync(victim, "untouched");
      symlinkSync(victim, join(folder, "link.txt"));
      symlinkSync(join(outside, "dangling.txt"), join(folder, "dangling.txt"));
      symlinkSync(outside, join(folder, "escape-dir"));

      const runWrite = async (relPath: string, content: string) => {
        const h = harness(undefined, folderRef);
        const res = await tool(h, "card_write").run(
          { path: relPath, content },
          h.context,
        );
        expect(res.status).toBe("ok");
        const cmd = String(h.calls[0]?.args.command);
        return spawnSync("/bin/sh", ["-c", cmd], {
          cwd: folder,
          encoding: "utf8",
        });
      };

      // Regular file inside folder succeeds.
      const ok = await runWrite("ok.txt", "hello 'world'\n");
      expect(ok.status).toBe(0);
      expect(readFileSync(join(folder, "ok.txt"), "utf8")).toBe(
        "hello 'world'\n",
      );

      // Symlink pointing outside is refused and victim is untouched.
      const fileLink = await runWrite("link.txt", "pwned");
      expect(fileLink.status).not.toBe(0);
      expect(readFileSync(victim, "utf8")).toBe("untouched");

      // Dangling symlink pointing outside is refused and target is not created.
      const dangling = await runWrite("dangling.txt", "pwned");
      expect(dangling.status).not.toBe(0);
      expect(existsSync(join(outside, "dangling.txt"))).toBe(false);

      // Symlinked directory pointing outside is refused.
      const dirLink = await runWrite("escape-dir/new.txt", "pwned");
      expect(dirLink.status).not.toBe(0);
      expect(existsSync(join(outside, "new.txt"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
