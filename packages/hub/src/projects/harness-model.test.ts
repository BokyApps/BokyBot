import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Bot, newId } from "@bokybot/protocol";
import { silentLogger } from "../log.ts";
import { fakeRuntime } from "../runtimes/fake.ts";
import { runtimeRegistry } from "../runtimes/index.ts";
import { RuntimeRefused } from "../runtimes/types.ts";
import { resolveHarnessProjectBot } from "./harness-model.ts";

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iter) out.push(item);
  return out;
}

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) {
    const dir = cleanup.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "boky-harness-model-"));
  cleanup.push(dir);
  return dir;
}

const ownerId = newId("user");
const makeBot = (overrides: Partial<Bot> = {}): Bot => ({
  id: newId("bot"),
  userId: ownerId,
  name: "HarnessBot",
  avatar: "preset:coder",
  instructions: "Help carefully.",
  tools: [],
  skills: [],
  allowedDevices: [],
  visibility: "personal",
  sandbox: { mode: "host" },
  brain: {
    kind: "harness",
    runtimeId: "codex",
    accountId: "default",
    model: "gpt-5",
  },
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

describe("resolveHarnessProjectBot", () => {
  test("rejects archived, non-owner, shared, API, disabled, missing, and non-default antigravity bots", () => {
    const dataDir = tempDir();
    const fake = fakeRuntime([], "codex");
    const agy = fakeRuntime([], "antigravity");
    const registry = runtimeRegistry([fake.adapter, agy.adapter]);
    const deps = {
      dataDir,
      registry,
      isOwner: (id: Bot["userId"]) => id === ownerId,
      isEnabled: () => true,
      logger: silentLogger,
    };

    expect(
      resolveHarnessProjectBot(makeBot({ archivedAt: 100 }), deps),
    ).toBeNull();
    expect(
      resolveHarnessProjectBot(makeBot({ userId: newId("user") }), deps),
    ).toBeNull();
    expect(
      resolveHarnessProjectBot(makeBot({ visibility: "shared" }), deps),
    ).toBeNull();
    expect(
      resolveHarnessProjectBot(makeBot({ sharedWith: [newId("user")] }), deps),
    ).toBeNull();
    expect(
      resolveHarnessProjectBot(makeBot({ brain: { kind: "api" } }), deps),
    ).toBeNull();
    expect(
      resolveHarnessProjectBot(makeBot(), { ...deps, isEnabled: () => false }),
    ).toBeNull();
    expect(
      resolveHarnessProjectBot(
        makeBot({
          brain: {
            kind: "harness",
            runtimeId: "grok",
            accountId: "default",
          },
        }),
        deps,
      ),
    ).toBeNull();
    expect(
      resolveHarnessProjectBot(
        makeBot({
          brain: {
            kind: "harness",
            runtimeId: "antigravity",
            accountId: "second",
          },
        }),
        deps,
      ),
    ).toBeNull();
    expect(
      resolveHarnessProjectBot(
        makeBot({
          brain: {
            kind: "harness",
            runtimeId: "antigravity",
            accountId: "default",
          },
        }),
        deps,
      ),
    ).not.toBeNull();
  });

  test("runs an ephemeral, strictly confined session with temp rules dir and cleans up in finally", async () => {
    const dataDir = tempDir();
    mkdirSync(dataDir, { recursive: true });
    const bot = makeBot();
    let sawAgentsMd = "";
    let sawClaudeMd = "";
    let seenRulesDir = "";
    const fake = fakeRuntime(
      [
        [
          { type: "reasoning", text: "planning steps" },
          { type: "text", text: "VERDICT: pass\nDONE_WHEN: clean" },
          { type: "usage", inputTokens: 12, outputTokens: 8 },
          { type: "done" },
        ],
      ],
      "codex",
    );
    const wrappedAdapter = {
      ...fake.adapter,
      async openSession(spec: Parameters<typeof fake.adapter.openSession>[0]) {
        seenRulesDir = spec.cwd;
        sawAgentsMd = readFileSync(join(spec.cwd, "AGENTS.md"), "utf8");
        sawClaudeMd = readFileSync(join(spec.cwd, "CLAUDE.md"), "utf8");
        expect(
          await spec.approve({
            tool: "Bash",
            args: { command: "id" },
            risk: "exec",
          }),
        ).toBe("deny");
        expect(spec.mcp.listTools()).toHaveLength(3);
        const search = await spec.mcp.callTool("tool_search", { query: "" });
        expect(search.content[0]?.text).toBe("[]");
        return fake.adapter.openSession(spec);
      },
    };
    let released = false;
    const registry = runtimeRegistry([wrappedAdapter], async () => () => {
      released = true;
    });

    const resolved = resolveHarnessProjectBot(bot, {
      dataDir,
      registry,
      isOwner: (id) => id === ownerId,
      isEnabled: () => true,
      logger: silentLogger,
    });
    if (!resolved) throw new Error("expected resolved model");
    expect(resolved.model).toBe("gpt-5");

    const events = await collect(
      resolved.llm.stream({
        model: resolved.model,
        messages: [
          { role: "system", content: "Return VERDICT: pass" },
          { role: "user", content: "Review this card" },
        ],
      }),
    );

    expect(events).toEqual([
      { type: "reasoning", text: "planning steps" },
      { type: "text", text: "VERDICT: pass\nDONE_WHEN: clean" },
      { type: "usage", inputTokens: 12, outputTokens: 8 },
      { type: "done", reason: "stop" },
    ]);
    expect(fake.opened).toHaveLength(1);
    const spec = fake.opened[0];
    if (!spec) throw new Error("expected opened session");
    expect(spec.roots).toEqual([]);
    expect(spec.sandbox.writableRoots).toEqual([]);
    expect(spec.sandbox.readOnly).toEqual([seenRulesDir]);
    expect(spec.hostAccess).toBe(false);
    expect(spec.approvals?.()).toBe("hub");
    expect(spec.ownerOnly).toBe(true);
    expect(spec.servedProxy).toBe(false);
    expect(spec.model).toBe("gpt-5");
    expect(sawAgentsMd).toContain("Return VERDICT: pass");
    expect(sawClaudeMd).toBe("@AGENTS.md\n");
    expect(released).toBe(true);
    expect(existsSync(seenRulesDir)).toBe(false);
    expect(readdirSync(join(dataDir, "bots", bot.id, "rules"))).toEqual([]);
  });

  test("maps RuntimeRefused and rate-limited errors to LlmEvent errors and still cleans up", async () => {
    const dataDir = tempDir();
    const bot = makeBot();

    const refused = resolveHarnessProjectBot(bot, {
      dataDir,
      registry: runtimeRegistry([
        {
          ...fakeRuntime([], "codex").adapter,
          openSession: async () => {
            throw new RuntimeRefused("not signed in");
          },
        },
      ]),
      isOwner: (id) => id === ownerId,
      logger: silentLogger,
    });
    if (!refused) throw new Error("expected refused model");
    const refusedEvents = await collect(
      refused.llm.stream({
        model: "gpt-5",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(refusedEvents).toEqual([
      { type: "error", message: "not signed in" },
    ]);
    expect(readdirSync(join(dataDir, "bots", bot.id, "rules"))).toEqual([]);

    const limitedFake = fakeRuntime(
      [
        [
          {
            type: "rate_limit",
            window: "5h",
            status: "rejected",
            usedPercent: 100,
          },
          { type: "error", message: "429 quota hit" },
        ],
      ],
      "codex",
    );
    const limited = resolveHarnessProjectBot(bot, {
      dataDir,
      registry: runtimeRegistry([limitedFake.adapter]),
      isOwner: (id) => id === ownerId,
      logger: silentLogger,
    });
    if (!limited) throw new Error("expected limited model");
    const limitedEvents = await collect(
      limited.llm.stream({
        model: "gpt-5",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(limitedEvents).toEqual([
      { type: "error", code: "rate_limited", message: "429 quota hit" },
    ]);
  });
});
