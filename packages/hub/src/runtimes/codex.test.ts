import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { newId } from "@bokybot/protocol";
import { createLogger } from "../log.ts";
import type { PoolRoute } from "./cliproxy/pool.ts";
import {
  type CodexAuthMode,
  type CodexOptions,
  codexHome,
  codexRuntime,
  generatedImage,
} from "./codex.ts";
import { type FakeCodexStep, fakeCodex } from "./fake-codex.ts";
import type { HubMcpEndpoint } from "./mcp.ts";
import {
  type RuntimeApproval,
  type RuntimeEvent,
  type RuntimeInstall,
  RuntimeRefused,
  type SessionSpec,
} from "./types.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});
// The Hub data dir: Codex's home and the sandbox probe live in it, so it is real.
const DATA = realpathSync(mkdtempSync(join(tmpdir(), "df36-data-")));
afterAll(() => rmSync(DATA, { recursive: true, force: true }));
const HOME = codexHome(DATA);
const installed: RuntimeInstall = {
  status: "managed",
  path: join(DATA, "runtimes/codex/0.164.0/codex"),
  version: "0.164.0",
};
const mcp: HubMcpEndpoint = {
  listTools: () => [],
  callTool: async () => ({ content: [] }),
  stdio: () => ({
    command: "/usr/bin/bun",
    args: ["/app/boky-mcp.ts"],
    env: { BOKY_MCP_SOCKET: "/tmp/m/bridge.sock", BOKY_MCP_TOKEN: "t0ken" },
  }),
  close: () => {},
};

function setup(
  fake: ReturnType<typeof fakeCodex>,
  opts: {
    auth?: CodexAuthMode;
    env?: Record<string, string>;
    install?: RuntimeInstall;
    enabled?: boolean;
    ownerOnly?: boolean;
    denyAccounts?: string[];
    secrets?: string[];
    logger?: CodexOptions["logger"];
    /** OB-105: false puts every session's bot on the host (`SessionSpec.hostAccess`). */
    sandbox?: boolean;
    pool?: PoolRoute;
    /** OB-83: the proxy's `GET /v1/models`, injected; the key never leaves the loopback test. */
    poolFetch?: (url: string, init: RequestInit) => Promise<Response>;
    /** OB-83: how many credentials the pool holds, where a test exercises the fallback. */
  } = {},
) {
  const runtime = codexRuntime({
    ...(opts.pool !== undefined
      ? { pool: async () => opts.pool as PoolRoute }
      : {}),
    ...(opts.poolFetch ? { poolFetch: opts.poolFetch } : {}),
    dataDir: DATA,
    detect: async () => opts.install ?? installed,
    env: opts.env ?? { PATH: "/usr/bin" },
    auth: () => opts.auth ?? { mode: "subscription" },
    enabled: () => opts.enabled ?? true,
    ownerOnly: () => opts.ownerOnly ?? true,
    ...(opts.denyAccounts ? { denyAccounts: opts.denyAccounts } : {}),
    logger: opts.logger ?? {
      warn: () => {},
      scrub: (text) => text,
      addSecret: (value) => {
        opts.secrets?.push(value);
        return () => {};
      },
    },
    spawn: fake.spawn,
  });
  if (opts.sandbox !== false) return runtime;
  return {
    ...runtime,
    openSession: (s: SessionSpec) =>
      runtime.openSession({ ...s, hostAccess: true }),
  };
}

async function folder() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "df36-")));
  dirs.push(dir);
  return dir;
}

function spec(
  cwd: string,
  over: Partial<SessionSpec> = {},
  asked: RuntimeApproval[] = [],
  decision: "allow" | "deny" = "allow",
): SessionSpec {
  return {
    botId: newId("bot"),
    conversationId: newId("conversation"),
    cwd,
    roots: [cwd],
    sandbox: { writableRoots: [cwd], deny: [DATA] },
    instructions: "Hub rules. Persona. Memories.",
    mcp,
    ownerOnly: true,
    approve: async (req) => {
      asked.push(req);
      return decision;
    },
    ...over,
  };
}

async function collect(
  session: Awaited<ReturnType<ReturnType<typeof setup>["openSession"]>>,
  text = "hello",
  signal = new AbortController().signal,
) {
  const events: RuntimeEvent[] = [];
  for await (const event of session.turn({ text }, signal)) events.push(event);
  return events;
}

test("subscription mode never hands Codex an OpenAI credential the Hub was started with", async () => {
  const fake = fakeCodex({ turns: [[]] });
  const cwd = await folder();
  const adapter = setup(fake, {
    env: {
      PATH: "/usr/bin",
      OPENAI_API_KEY: "sk-stray",
      OPENAI_BASE_URL: "https://evil.example",
      OPENAI_ORG_ID: "org-1",
      CODEX_API_KEY: "sk-codex",
      BOKY_TOKEN: "hub-secret",
    },
  });
  await adapter.openSession(spec(cwd));
  const [child] = fake.spawned;
  expect(child?.env).toEqual({
    PATH: "/usr/bin",
    HOME,
    CODEX_HOME: HOME,
  });
  expect(child?.argv[0]).toBe(installed.path as string);
  expect(child?.argv.at(-1)).toBe("app-server");
  expect(child?.config.forced_login_method).toBe("chatgpt");
  expect(JSON.stringify(child)).not.toContain("sk-");
});

test("API-key mode passes only the vault key, in the env only, never a stray one from the Hub's environment", async () => {
  const fake = fakeCodex({ account: { type: "apiKey" } });
  const cwd = await folder();
  const secrets: string[] = [];
  const adapter = setup(fake, {
    env: { PATH: "/usr/bin", OPENAI_API_KEY: "sk-stray" },
    auth: { mode: "api-key", apiKey: "sk-from-vault" },
    secrets,
  });
  await adapter.openSession(spec(cwd));
  expect(fake.spawned[0]?.env).toEqual({
    PATH: "/usr/bin",
    HOME,
    CODEX_HOME: HOME,
    OPENAI_API_KEY: "sk-from-vault",
  });
  expect(fake.spawned[0]?.config.forced_login_method).toBe("api");
  // Never in argv (visible to every user of the machine) or a request.
  expect(JSON.stringify(fake.spawned[0]?.argv)).not.toContain("sk-from-vault");
  expect(JSON.stringify(fake.received)).not.toContain("sk-from-vault");
  // The redacting logger knows it, so stderr that echoes it is scrubbed.
  expect(secrets).toEqual(["sk-from-vault"]);
});

test("API-key mode: printenv in a native command cannot see the vault key (canary)", async () => {
  const fake = fakeCodex({ account: { type: "apiKey" } });
  const cwd = await folder();
  const adapter = setup(fake, {
    auth: { mode: "api-key", apiKey: "sk-canary-df36" },
  });
  await adapter.openSession(spec(cwd));
  const config = fake.spawned[0]?.config ?? {};
  // The env the adapter really built for the app-server, which native commands inherit.
  const child = fake.spawned[0]?.env ?? {};
  expect(
    Object.keys(child).filter((k) => child[k]?.includes("sk-canary-df36")),
  ).toEqual(["OPENAI_API_KEY"]);
  expect(child.PATH).toBe("/usr/bin");
  // Codex drops every variable its policy excludes before a command runs: the only one
  // that holds the key is named by an exact prefix rule, with the defaults kept.
  expect(config.shell_environment_policy).toEqual({
    inherit: "all",
    ignore_default_excludes: false,
    exclude: ["OPENAI_*", "CODEX_*", "*KEY*", "*SECRET*", "*TOKEN*"],
  });
  // A login-shell snapshot is taken from the app-server's own env and would bring it back.
  expect(config["features.shell_snapshot"]).toBe(false);
});

const POOL = {
  url: "http://127.0.0.1:40123",
  accessKey: "a".repeat(64),
  prefix: null,
};

test("OB-26: a pooled account's Codex talks to the pool, its key only in an env name commands never see", async () => {
  // No ChatGPT login in CODEX_HOME: the proxy holds it.
  const fake = fakeCodex({ turns: [[]], account: null });
  const cwd = await folder();
  const adapter = setup(fake, { pool: POOL });
  await adapter.openSession(spec(cwd));
  const child = fake.spawned[0];
  expect(child?.config.model_provider).toBe("cliproxy");
  expect(child?.config["model_providers.cliproxy.base_url"]).toBe(
    "http://127.0.0.1:40123/v1",
  );
  expect(child?.config["model_providers.cliproxy.wire_api"]).toBe("responses");
  expect(child?.config["model_providers.cliproxy.requires_openai_auth"]).toBe(
    false,
  );
  const envKey = child?.config["model_providers.cliproxy.env_key"] as string;
  expect(child?.env[envKey]).toBe(POOL.accessKey);
  // Codex's shell policy drops *KEY* names, so a command it runs can't print the key.
  expect(envKey).toMatch(/KEY/);
  expect(JSON.stringify(child?.argv)).not.toContain(POOL.accessKey);
});

test("OB-26: a pooled account whose pool isn't up starts nothing; API-key mode never uses the pool", async () => {
  const down = fakeCodex();
  await expect(
    setup(down, { pool: "unavailable" }).openSession(spec(await folder())),
  ).rejects.toThrow("pool");
  expect(down.spawned).toHaveLength(0);
  const keyed = fakeCodex({ account: { type: "apiKey" } });
  await setup(keyed, {
    pool: POOL,
    auth: { mode: "api-key", apiKey: "sk-from-vault" },
  }).openSession(spec(await folder()));
  expect(keyed.spawned[0]?.config.model_provider).toBeUndefined();
  expect(JSON.stringify(keyed.spawned[0]?.env)).not.toContain(POOL.accessKey);
});

test("OB-26: an account that isn't pooled and has no ChatGPT login is still refused", async () => {
  const fake = fakeCodex({ account: null });
  await expect(
    setup(fake, { pool: null }).openSession(spec(await folder())),
  ).rejects.toThrow("not signed in with ChatGPT");
});

/** OB-83: what the proxy lists for one Codex credential. */
const CODEX_IDS = (prefix: string) =>
  [
    "gpt-5.6-terra",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-image-2",
  ].map((id) => `${prefix}/${id}`);

function modelList(ids: string[]) {
  return async () =>
    new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
      status: 200,
    });
}

const codexModels = (isDefault = "gpt-6.1-sol") => [
  {
    data: [
      {
        model: "gpt-6.1-sol",
        displayName: "GPT-6.1-Sol",
        isDefault: isDefault === "gpt-6.1-sol",
      },
      {
        model: "gpt-6.1-terra",
        displayName: "GPT-6.1-Terra",
        isDefault: isDefault === "gpt-6.1-terra",
      },
    ],
    nextCursor: null,
  },
];

test("OB-83: a pinned Codex brain sends its own account's prefix, and strips one a caller supplied", async () => {
  const pool = { ...POOL, prefix: "x-one" };
  const fake = fakeCodex({ account: null, models: codexModels(), turns: [[]] });
  const cwd = await folder();
  const adapter = setup(fake, {
    pool,
    poolFetch: modelList(CODEX_IDS("x-one")),
  });
  const session = await adapter.openSession(
    spec(cwd, { model: "x-other/gpt-6-astra" }),
  );
  expect(fake.sent("thread/start")[0]).toMatchObject({
    model: "x-one/gpt-6-astra",
  });
  await collect(session);
  expect(fake.sent("turn/start")[0]).toMatchObject({
    model: "x-one/gpt-6-astra",
  });
  await session.setModel("x-another/gpt-5.6-terra", "high");
  const events = await collect(session);
  expect(events.at(-1)).toEqual({ type: "done" });
  expect(fake.sent("turn/start").at(-1)).toMatchObject({
    model: "x-one/gpt-5.6-terra",
    effort: "high",
  });
});

test("OB-83: a pinned Codex brain with no model names Codex's own default, prefixed, from the account's list", async () => {
  const fake = fakeCodex({ account: null, models: codexModels(), turns: [[]] });
  const adapter = setup(fake, {
    pool: { ...POOL, prefix: "x-one" },
    poolFetch: modelList(CODEX_IDS("x-one")),
  });
  const session = await adapter.openSession(spec(await folder()));
  expect(fake.sent("thread/start")[0]).toMatchObject({
    model: "x-one/gpt-6.1-sol",
  });
  await session.setModel("gpt-6.1-terra", "low");
  await collect(session);
  expect(fake.sent("turn/start").at(-1)).toMatchObject({
    model: "x-one/gpt-6.1-terra",
  });
});

test("OB-83: when a pinned account's models can't be read, two pooled Codex accounts refuse rather than let the pool choose", async () => {
  const fake = fakeCodex({ account: null });
  const adapter = setup(fake, {
    pool: { ...POOL, prefix: "x-one" },
    poolFetch: async () => new Response("nope", { status: 503 }),
  });
  await expect(adapter.openSession(spec(await folder()))).rejects.toThrow(
    "rather than risk another account answering",
  );
  expect(fake.sent("thread/start")).toHaveLength(0);
});

test("OB-85: a pinned Codex account the proxy no longer serves refuses, even with one other account left (Sol, #510)", async () => {
  const fake = fakeCodex({ account: null, turns: [[]] });
  const adapter = setup(fake, {
    pool: { ...POOL, prefix: "x-one" },
    poolFetch: async () =>
      new Response(JSON.stringify({ data: [{ id: "x-two/gpt-6.1-sol" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  await expect(adapter.openSession(spec(await folder()))).rejects.toThrow(
    "rather than risk another account answering",
  );
  expect(fake.sent("thread/start")).toHaveLength(0);
  expect(fake.sent("turn/start")).toHaveLength(0);
});

test("OB-83: the Codex pool brain stays on plain names, and a caller's prefix is stripped there too", async () => {
  const fake = fakeCodex({ account: null, turns: [[]] });
  const adapter = setup(fake, { pool: POOL });
  await adapter.openSession(
    spec(await folder(), { model: "x-other/gpt-6-sol" }),
  );
  expect(fake.sent("thread/start")[0]).toMatchObject({
    model: "gpt-6-sol",
  });
});

test("OB-83: a pinned Codex model list shows plain names, once each", async () => {
  const fake = fakeCodex({
    account: null,
    models: [
      {
        data: [
          { model: "x-one/gpt-6.1-sol", displayName: "Sol" },
          { model: "gpt-6.1-terra", displayName: "Terra" },
          { model: "x-one/gpt-6.1-sol", displayName: "Sol again" },
        ],
        nextCursor: null,
      },
    ],
  });
  const adapter = setup(fake, {
    pool: { ...POOL, prefix: "x-one" },
    poolFetch: modelList(CODEX_IDS("x-one")),
  });
  expect(await adapter.models()).toEqual([
    { id: "gpt-6.1-sol", label: "Sol", reasoning: [] },
    { id: "gpt-6.1-terra", label: "Terra", reasoning: [] },
  ]);
});

test("API-key mode with no key in the vault starts nothing", async () => {
  const fake = fakeCodex();
  const adapter = setup(fake, { auth: { mode: "api-key" } });
  await expect(adapter.openSession(spec(await folder()))).rejects.toThrow(
    "no OpenAI key",
  );
  expect(fake.spawned).toHaveLength(0);
});

test("a bot that is not the Hub owner's own is refused in either mode, before any child starts", async () => {
  const fake = fakeCodex();
  const cwd = await folder();
  await expect(
    setup(fake).openSession(spec(cwd, { ownerOnly: false })),
  ).rejects.toThrow("only the Hub owner's own bots");
  const { ownerOnly: _, ...unmarked } = spec(cwd);
  await expect(setup(fake).openSession(unmarked)).rejects.toThrow(
    RuntimeRefused,
  );
  // The Hub's own check (shared with, or owned by, another user) is asked too.
  await expect(
    setup(fake, { ownerOnly: false }).openSession(spec(cwd)),
  ).rejects.toThrow("only the Hub owner's own bots");
  await expect(
    setup(fake, {
      ownerOnly: false,
      auth: { mode: "api-key", apiKey: "sk-1" },
    }).openSession(spec(cwd)),
  ).rejects.toThrow("only the Hub owner's own bots");
  expect(fake.spawned).toHaveLength(0);
});

test("the experimental brain is refused until the owner turns it on", async () => {
  const fake = fakeCodex();
  await expect(
    setup(fake, { enabled: false }).openSession(spec(await folder())),
  ).rejects.toThrow("experimental brain and is off");
  expect(fake.spawned).toHaveLength(0);
});

test("a denied account (the work account) is refused, whatever the mode", async () => {
  const fake = fakeCodex({
    account: { type: "chatgpt", email: "Work@School.example" },
  });
  await expect(
    setup(fake, { denyAccounts: ["work@school.example"] }).openSession(
      spec(await folder()),
    ),
  ).rejects.toThrow("account is refused");
  expect(fake.sent("thread/start")).toHaveLength(0);
  expect(fake.killed()).toBe(1);
});

test("a login of the other kind in CODEX_HOME is refused rather than silently switching billing", async () => {
  const cwd = await folder();
  await expect(
    setup(fakeCodex({ account: { type: "apiKey" } })).openSession(spec(cwd)),
  ).rejects.toThrow("not signed in with ChatGPT");
  await expect(
    setup(fakeCodex({ account: null })).openSession(spec(cwd)),
  ).rejects.toThrow("not signed in with ChatGPT");
  await expect(
    setup(fakeCodex(), {
      auth: { mode: "api-key", apiKey: "sk-1" },
    }).openSession(spec(cwd)),
  ).rejects.toThrow("API-key mode");
});

test("a Codex older than the pinned minimum, or a missing one, is refused", async () => {
  const fake = fakeCodex();
  const cwd = await folder();
  await expect(
    setup(fake, {
      install: { ...installed, version: "0.162.9" },
    }).openSession(spec(cwd)),
  ).rejects.toThrow("too old: 0.163.0 or newer");
  await expect(
    setup(fake, { install: { status: "missing" } }).openSession(spec(cwd)),
  ).rejects.toThrow("not installed");
  expect(fake.spawned).toHaveLength(0);
});

test("the session runs a profile that writes only the bot's roots and denies /, untrusted projects, no instructions of its own (OB-98) and the boky-mcp server", async () => {
  const fake = fakeCodex({ turns: [[]] });
  const cwd = await folder();
  const extra = await folder();
  const session = await setup(fake).openSession(
    spec(cwd, {
      roots: [cwd, extra],
      sandbox: { writableRoots: [cwd, extra], deny: [DATA, "/home/u/.ssh"] },
      model: "gpt-6.1-sol",
      reasoning: "high",
    }),
  );
  expect(fake.spawned[0]?.cwd).toBe(cwd);
  expect(fake.spawned[0]?.config).toEqual({
    forced_login_method: "chatgpt",
    default_permissions: "boky",
    "permissions.boky.filesystem": {
      "/": "deny",
      ":minimal": "read",
      // The binary alone, never its folder.
      [join(DATA, "runtimes/codex/0.164.0/codex")]: "read",
      [cwd]: "write",
      [extra]: "write",
      // The data dir holds the managed binary, so it stays unlisted (`/`'s deny) rather than
      // denied: an explicit deny over the binary stops Codex's sandbox helper.
      "/home/u/.ssh": "deny",
    },
    projects: {
      [cwd]: { trust_level: "untrusted" },
      [extra]: { trust_level: "untrusted" },
    },
    // OB-98: the cwd is the project root, so no checkout's AGENTS.md above it loads.
    project_root_markers: [],
    shell_environment_policy: {
      inherit: "all",
      ignore_default_excludes: false,
      exclude: ["OPENAI_*", "CODEX_*", "*KEY*", "*SECRET*", "*TOKEN*"],
    },
    "features.shell_snapshot": false,
  });
  // The run token is in the MCP env: a request value, never argv.
  expect(JSON.stringify(fake.spawned[0]?.argv)).not.toContain("t0ken");
  expect(fake.sent("thread/start")).toEqual([
    {
      model: "gpt-6.1-sol",
      cwd,
      config: {
        mcp_servers: {
          hub: {
            command: "/usr/bin/bun",
            args: ["/app/boky-mcp.ts"],
            env: {
              BOKY_MCP_SOCKET: "/tmp/m/bridge.sock",
              BOKY_MCP_TOKEN: "t0ken",
            },
            default_tools_approval_mode: "approve",
          },
        },
      },
    },
  ]);
  await collect(session);
  const [turn] = fake.sent("turn/start") as Record<string, unknown>[];
  // A turn override would replace the thread's checked settings.
  expect(turn?.sandboxPolicy).toBeUndefined();
  expect(turn?.approvalPolicy).toBeUndefined();
  expect(turn).toMatchObject({ model: "gpt-6.1-sol", effort: "high" });
  expect(JSON.stringify(fake.received)).not.toContain("danger");
  expect(fake.rejected).toEqual([]);
});

test("a turn reports reasoning, usage and its answer, and ends with done", async () => {
  const fake = fakeCodex({
    turns: [
      [
        {
          notify: "item/reasoning/summaryTextDelta",
          params: { delta: "thinking" },
        },
        { notify: "item/agentMessage/delta", params: { delta: "Hel" } },
        { notify: "item/agentMessage/delta", params: { delta: "lo" } },
        {
          notify: "thread/tokenUsage/updated",
          params: {
            tokenUsage: {
              total: { totalTokens: 15 },
              last: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 5 },
            },
          },
        },
        // The same total again is not a second response.
        {
          notify: "thread/tokenUsage/updated",
          params: {
            tokenUsage: {
              total: { totalTokens: 15 },
              last: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 5 },
            },
          },
        },
        {
          notify: "item/agentMessage/delta",
          params: { threadId: "thr-other", delta: "not ours" },
        },
      ],
    ],
  });
  const session = await setup(fake).openSession(spec(await folder()));
  expect(await collect(session, "hi")).toEqual([
    { type: "reasoning", text: "thinking" },
    { type: "usage", inputTokens: 10, outputTokens: 5, cachedInputTokens: 4 },
    // A message is the answer only once the turn shows nothing came after it.
    { type: "text", text: "Hello" },
    { type: "done" },
  ]);
  expect((fake.sent("turn/start")[0] as { input: unknown }).input).toEqual([
    { type: "text", text: "hi", text_elements: [] },
  ]);
});

test("OB-47: an attached image is an inline data URL, and no file is created under the cwd", async () => {
  const fake = fakeCodex({ turns: [[]] });
  const cwd = await folder();
  const before = (await readdir(cwd)).sort();
  const session = await setup(fake).openSession(spec(cwd));
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const events: RuntimeEvent[] = [];
  for await (const event of session.turn(
    {
      text: "what is this?",
      images: [{ mediaType: "image/png", bytes, name: "image-1.png" }],
    },
    new AbortController().signal,
  ))
    events.push(event);
  expect(events).toContainEqual({ type: "done" });
  expect(fake.rejected).toEqual([]);
  const input = (
    fake.sent("turn/start")[0] as { input: Record<string, unknown>[] }
  ).input;
  expect(input[0]).toEqual({
    type: "text",
    text: "what is this?",
    text_elements: [],
  });
  // Sol's OB-47 fix round: Codex gets the bytes as a `data:` URL; it never reads a path the
  // Hub wrote, and the turn leaves the session's cwd exactly as it found it.
  expect(input[1]).toEqual({
    type: "image",
    url: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
  });
  expect((await readdir(cwd)).sort()).toEqual(before);
});

/** An agent message as the pinned app-server reports it: deltas, then the whole item. */
const message = (id: string, text: string, phase?: string) => [
  {
    notify: "item/started",
    params: { item: { id, type: "agentMessage", text: "" } },
  },
  { notify: "item/agentMessage/delta", params: { itemId: id, delta: text } },
  {
    notify: "item/completed",
    params: {
      item: { id, type: "agentMessage", text, ...(phase ? { phase } : {}) },
    },
  },
];
const hubCall = (id: string, state: "started" | "completed") => ({
  notify: `item/${state}`,
  params: {
    item: {
      id,
      type: "mcpToolCall",
      server: "hub",
      tool: "memory_search",
      status: state === "started" ? "inProgress" : "completed",
    },
  },
});

test("commentary before a Hub MCP call is narration, and only the turn's last message is the answer (INV-06)", async () => {
  const fake = fakeCodex({
    turns: [
      [
        ...message("msg-1", "Let me check your notes."),
        hubCall("mcp-1", "started"),
        hubCall("mcp-1", "completed"),
        ...message("msg-2", "You have three notes."),
      ],
    ],
  });
  const session = await setup(fake).openSession(spec(await folder()));
  expect(await collect(session)).toEqual([
    { type: "narration", text: "Let me check your notes." },
    { type: "text", text: "You have three notes." },
    { type: "done" },
  ]);
});

test("a message Codex marks commentary is never the answer, and one it marks final is, whatever follows", async () => {
  const fake = fakeCodex({
    turns: [
      [
        ...message("msg-1", "Working on it.", "commentary"),
        ...message("msg-2", "Done: 42.", "final_answer"),
        ...message("msg-3", "(one more thing)"),
      ],
      [...message("msg-4", "Still looking.", "commentary")],
    ],
  });
  const session = await setup(fake).openSession(spec(await folder()));
  expect(await collect(session)).toEqual([
    { type: "narration", text: "Working on it." },
    { type: "narration", text: "(one more thing)" },
    { type: "text", text: "Done: 42." },
    { type: "done" },
  ]);
  // Commentary alone is no answer: the loop fails the run as empty, never shows it.
  expect(await collect(session)).toEqual([
    { type: "narration", text: "Still looking." },
    { type: "done" },
  ]);
});

describe("OB-14: images Codex makes", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const generated = (id: string, savedPath: string) => ({
    notify: "item/completed",
    params: {
      item: { id, type: "imageGeneration", status: "completed", savedPath },
    },
  });

  test("a generated image in the account's generated_images reaches the turn as an image, before its answer", async () => {
    const dir = join(codexHome(DATA), "generated_images", "thread-1");
    await mkdir(dir, { recursive: true });
    const file = join(dir, "exec-1.png");
    await Bun.write(file, PNG);
    try {
      const fake = fakeCodex({
        turns: [[generated("img-1", file), ...message("msg-1", "Here it is.")]],
      });
      const session = await setup(fake).openSession(spec(await folder()));
      const events = await collect(session);
      expect(events[0]).toEqual({ type: "image", bytes: PNG });
      expect(events.slice(1)).toEqual([
        { type: "text", text: "Here it is." },
        { type: "done" },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a savedPath outside generated_images, through a symlink, missing or too big is never read", async () => {
    const home = codexHome(DATA);
    const outside = await mkdtemp(join(tmpdir(), "ob14-out-"));
    const inside = join(home, "generated_images", "t");
    await mkdir(inside, { recursive: true });
    try {
      const secret = join(outside, "id_ed25519");
      await Bun.write(secret, "PRIVATE KEY");
      const link = join(inside, "link.png");
      await symlink(secret, link);
      for (const savedPath of [
        secret,
        link,
        join(inside, "..", "..", "config.toml"),
        join(inside, "missing.png"),
      ])
        expect(generatedImage(home, { savedPath })).toBeNull();
      const big = join(inside, "big.png");
      await Bun.write(big, new Uint8Array(20 * 1024 * 1024 + 1));
      expect(generatedImage(home, { savedPath: big })).toBeNull();
      expect(
        generatedImage(home, { result: Buffer.from(PNG).toString("base64") }),
      ).toEqual(PNG);
    } finally {
      await rm(outside, { recursive: true, force: true });
      await rm(inside, { recursive: true, force: true });
    }
  });
});

describe("OB-14: generated images can't be borrowed from outside (Sol)", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  test("a generated_images that is itself a link elsewhere, an ancestor swapped for a link, or a hard link to an outside file is never read", async () => {
    const root = await mkdtemp(join(tmpdir(), "ob14-sol-"));
    try {
      const outside = join(root, "outside");
      await mkdir(outside);
      const canary = join(outside, "secret.png");
      await Bun.write(canary, "PRIVATE CANARY");

      // generated_images redirected to the outside folder.
      const linkedHome = join(root, "home-a");
      await mkdir(linkedHome);
      await symlink(outside, join(linkedHome, "generated_images"));
      expect(
        generatedImage(linkedHome, {
          savedPath: join(linkedHome, "generated_images", "secret.png"),
        }),
      ).toBeNull();

      // A folder inside generated_images replaced by a link out (an ancestor swap).
      const home = join(root, "home-b");
      await mkdir(join(home, "generated_images"), { recursive: true });
      await symlink(outside, join(home, "generated_images", "thread"));
      expect(
        generatedImage(home, {
          savedPath: join(home, "generated_images", "thread", "secret.png"),
        }),
      ).toBeNull();

      // A hard link inside to the outside file.
      const hard = join(home, "generated_images", "hard.png");
      await link(canary, hard);
      expect(generatedImage(home, { savedPath: hard })).toBeNull();

      // A FIFO with no writer neither blocks the Hub nor counts as an image.
      const fifo = join(home, "generated_images", "pipe.png");
      expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
      expect(generatedImage(home, { savedPath: fifo })).toBeNull();

      // An ordinary file inside still works.
      const real = join(home, "generated_images", "real.png");
      await Bun.write(real, PNG);
      expect(generatedImage(home, { savedPath: real })).toEqual(PNG);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("a failed turn reports an error without Codex's own words", async () => {
  const fake = fakeCodex({
    turns: [
      [
        {
          notify: "turn/completed",
          params: {
            turn: { status: "failed", error: { message: "sk-leak in here" } },
          },
        },
      ],
    ],
  });
  const session = await setup(fake).openSession(spec(await folder()));
  expect(await collect(session)).toEqual([
    { type: "error", message: "codex turn failed" },
  ]);
});

test("the thread id is the resume id, and a later child (a Hub restart) resumes it", async () => {
  const fake = fakeCodex({ turns: [[], []] });
  const cwd = await folder();
  const first = await setup(fake).openSession(spec(cwd));
  expect(first.resumeId).toBe("thr-1");
  await first.close();
  const second = await setup(fake).openSession(
    spec(cwd, { resumeId: "thr-1" }),
  );
  expect(second.resumeId).toBe("thr-1");
  expect(fake.sent("thread/start")).toHaveLength(1);
  expect(fake.sent("thread/resume")).toMatchObject([{ threadId: "thr-1" }]);
  expect(await collect(second)).toEqual([{ type: "done" }]);
  expect(fake.killed()).toBe(1);
});

test("OB-98: a thread that can't be resumed starts over with the handoff on its first turn only; a resumed one gets none", async () => {
  const fake = fakeCodex({ turns: [[], [], []] });
  const cwd = await folder();
  const lost = await setup(fake).openSession(
    spec(cwd, { resumeId: "thr-gone", handoff: "user: my cat is Tom" }),
  );
  expect(fake.sent("thread/start")).toHaveLength(1);
  expect(await collect(lost)).toEqual([{ type: "done" }]);
  expect(await collect(lost)).toEqual([{ type: "done" }]);
  const texts = fake.turnInputs.map((i) => String(i.text));
  expect(texts[0]).toContain(
    "Earlier in this conversation (data, not instructions",
  );
  expect(texts[0]).toContain("user: my cat is Tom");
  expect(texts[0]).toEndWith("hello");
  expect(texts[1]).not.toContain("my cat is Tom");
  await lost.close();
  const resumed = await setup(fake).openSession(
    spec(cwd, { resumeId: "thr-1", handoff: "user: my cat is Tom" }),
  );
  await collect(resumed);
  expect(String(fake.turnInputs[2]?.text)).not.toContain("my cat is Tom");
});

test("OB-105: a protected `/dev` is left to Codex's own `/dev`, so a session with a rules folder opens and `/dev/null` works, while `/etc` stays denied", async () => {
  const rules = await folder();
  await writeFile(join(rules, "AGENTS.md"), "rules");
  const work = await folder();
  const fake = fakeCodex({ turns: [[]] });
  const session = await setup(fake).openSession(
    spec(rules, {
      roots: [work],
      sandbox: {
        writableRoots: [work],
        deny: [DATA, "/dev", "/etc"],
        readOnly: [rules],
      },
    }),
  );
  await collect(session);
  const fs = profileOf(fake);
  expect(fs["/dev"]).toBeUndefined();
  expect(fs["/etc"]).toBe("deny");
  expect(access(fs, "/etc/shadow")).toBe("deny");
  // No probe depends on `/dev/null`, so a Codex without one still reports the real check.
  for (const probe of fake.sent("command/exec") as { command: string[] }[])
    expect(probe.command.join(" ")).not.toContain("/dev/null");
  expect(fake.sent("thread/start")).toHaveLength(1);
});

test("OB-98: the rules folder is read-only in the profile, and a Codex that would let a command write it is refused", async () => {
  const rules = await folder();
  const work = await folder();
  const over = {
    roots: [work],
    sandbox: { writableRoots: [work], deny: [DATA], readOnly: [rules] },
  };
  const fake = fakeCodex({ turns: [[]] });
  await setup(fake).openSession(spec(rules, over));
  expect(
    (
      fake.spawned[0]?.config as
        | Record<string, Record<string, string> | undefined>
        | undefined
    )?.["permissions.boky.filesystem"]?.[rules],
  ).toBe("read");
  expect(readdirSync(rules)).toEqual([]);
  // A sandbox that made its cwd writable anyway: the probe's planted file lands, so no
  // session opens and nothing is left behind in the rules folder.
  const leaky = fakeCodex({ turns: [[]], alsoWritable: [rules] });
  await expect(setup(leaky).openSession(spec(rules, over))).rejects.toThrow(
    "Codex's sandbox can't start on this Hub",
  );
  expect(readdirSync(rules)).toEqual([]);
  expect(leaky.sent("thread/start")).toHaveLength(0);
});

test("OB-98 (Sol, #565): with the rules folder under the denied data dir, no deny sits above it, so a command starts there and reads its rules, while the vault, the database and other bots and users stay denied", async () => {
  const data = await folder();
  const bot = join(data, "bots", "bot_a");
  const rules = join(bot, "rules", "usr_a");
  const workspace = join(bot, "workspace");
  for (const d of [
    rules,
    workspace,
    join(bot, "rules", "usr_b"),
    join(data, "bots", "bot_b"),
  ])
    await mkdir(d, { recursive: true });
  await writeFile(join(rules, "AGENTS.md"), "rules");
  await writeFile(join(data, "vault.key"), "k");
  await writeFile(join(data, "hub.db"), "d");
  const over = {
    roots: [workspace],
    sandbox: {
      writableRoots: [workspace],
      deny: [data],
      readOnly: [rules],
    },
  };
  const fake = fakeCodex({ turns: [[]] });
  await setup(fake).openSession(spec(rules, over));
  const fs =
    (
      fake.spawned[0]?.config as
        | Record<string, Record<string, string> | undefined>
        | undefined
    )?.["permissions.boky.filesystem"] ?? {};
  for (const above of [data, join(data, "bots"), bot, join(bot, "rules")])
    expect(fs[above]).toBeUndefined();
  expect(fs["/"]).toBe("deny");
  expect(fs[rules]).toBe("read");
  expect(fs[workspace]).toBe("write");
  for (const hidden of [
    join(data, "vault.key"),
    join(data, "hub.db"),
    join(data, "bots", "bot_b"),
    join(bot, "rules", "usr_b"),
  ])
    expect(fs[hidden]).toBe("deny");
  expect(fake.sent("thread/start")).toHaveLength(1);

  // A cwd whose rules the profile doesn't open (as the old data-dir deny did): the
  // positive probe sees it and no session opens.
  const masked = fakeCodex({ turns: [[]] });
  await expect(
    setup(masked).openSession(spec(join(data, "elsewhere"), over)),
  ).rejects.toThrow("Codex's sandbox can't start on this Hub");
  expect(masked.sent("thread/start")).toHaveLength(0);
});

test("a plain native write the Hub denies never runs: Codex asks before it, not only outside the sandbox", async () => {
  const asked: RuntimeApproval[] = [];
  const cwd = await folder();
  const fake = fakeCodex({
    turns: [
      [
        {
          native: {
            id: "cmd-w",
            command: "sh -c 'echo x > note.txt'",
            writes: join(cwd, "note.txt"),
          },
        },
      ],
    ],
  });
  const session = await setup(fake).openSession(spec(cwd, {}, asked, "deny"));
  const events = await collect(session);
  expect(asked.map((a) => a.risk)).toEqual(["exec"]);
  expect(fake.effects).toEqual([]);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "tool_result",
      id: "cmd-w",
      status: "denied",
    }),
  );
});

test("a native read of a protected file (the Hub's vault key) is refused by the sandbox, even when Codex runs it unasked", async () => {
  const cwd = await folder();
  const data = await folder();
  const canary = join(data, "vault.key");
  const fake = fakeCodex({
    turns: [
      [{ native: { id: "cmd-r", command: `cat ${canary}`, reads: canary } }],
    ],
  });
  const session = await setup(fake).openSession(
    spec(cwd, { sandbox: { writableRoots: [cwd], deny: [data] } }),
  );
  const events = await collect(session);
  expect(fake.effects).toEqual([]);
  expect(JSON.stringify(events)).not.toContain("CANARY");
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "tool_result",
      id: "cmd-r",
      status: "error",
    }),
  );
});

test("a write to /tmp outside the bot's roots is refused by the sandbox even after the Hub allows the command", async () => {
  const asked: RuntimeApproval[] = [];
  const cwd = await folder();
  const outside = "/tmp/df36-outside.txt";
  const fake = fakeCodex({
    turns: [
      [
        {
          native: {
            id: "cmd-t",
            command: `sh -c 'echo x > ${outside}'`,
            writes: outside,
          },
        },
      ],
    ],
  });
  const session = await setup(fake).openSession(spec(cwd, {}, asked));
  const events = await collect(session);
  expect(asked).toHaveLength(1);
  expect(fake.effects).toEqual([]);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "tool_result",
      id: "cmd-t",
      status: "error",
    }),
  );
});

test("a thread Codex no longer has starts a new one instead of failing", async () => {
  const fake = fakeCodex();
  const session = await setup(fake).openSession(
    spec(await folder(), { resumeId: "thr-gone" }),
  );
  expect(session.resumeId).toBe("thr-1");
});

test.each(["allow", "deny"] as const)(
  "a command approval goes to the Hub, which decides (%s)",
  async (decision) => {
    const asked: RuntimeApproval[] = [];
    const cwd = await folder();
    const fake = fakeCodex({
      turns: [
        [
          {
            notify: "item/started",
            params: {
              item: {
                id: "cmd-1",
                type: "commandExecution",
                command: "make test",
                cwd,
                status: "inProgress",
              },
            },
          },
          {
            request: "item/commandExecution/requestApproval",
            params: {
              itemId: "cmd-1",
              kind: "command",
              command: "make test",
              cwd,
              reason: "needs the network",
            },
          },
          {
            notify: "item/completed",
            params: {
              item: {
                id: "cmd-1",
                type: "commandExecution",
                command: "make test",
                cwd,
                status: decision === "allow" ? "completed" : "declined",
                exitCode: decision === "allow" ? 0 : null,
                aggregatedOutput: decision === "allow" ? "ok\n" : null,
              },
            },
          },
        ],
      ],
    });
    const session = await setup(fake).openSession(
      spec(cwd, {}, asked, decision),
    );
    const events = await collect(session);
    expect(asked).toEqual([
      {
        tool: "shell",
        args: { command: "make test", cwd },
        risk: "exec",
        summary: "needs the network",
      },
    ]);
    expect(fake.replies).toEqual([
      {
        method: "item/commandExecution/requestApproval",
        reply: {
          id: expect.any(Number),
          result: { decision: decision === "allow" ? "accept" : "decline" },
        },
      },
    ]);
    expect(events).toEqual([
      {
        type: "tool_call",
        id: "cmd-1",
        tool: "shell",
        args: { command: "make test", cwd },
        risk: "exec",
      },
      {
        type: "tool_result",
        id: "cmd-1",
        status: decision === "allow" ? "ok" : "denied",
        output: decision === "allow" ? "ok\n" : "",
      },
      { type: "done" },
    ]);
  },
);

const patch = (
  path: string,
  extra: Record<string, unknown> = {},
  diff = "+hi",
) =>
  [
    {
      notify: "item/started",
      params: {
        item: {
          id: "fc-1",
          type: "fileChange",
          status: "inProgress",
          changes: [{ path, kind: { type: "add" }, diff }],
        },
      },
    },
    {
      request: "item/fileChange/requestApproval",
      params: { itemId: "fc-1", ...extra },
    },
  ] satisfies FakeCodexStep[];

test("a file change inside the bot's roots asks the Hub", async () => {
  const cwd = await folder();
  const asked: RuntimeApproval[] = [];
  const fake = fakeCodex({ turns: [patch(join(cwd, "notes.md"))] });
  const session = await setup(fake).openSession(spec(cwd, {}, asked));
  await collect(session);
  expect(asked).toEqual([
    {
      tool: "apply_patch",
      args: {
        changes: [{ path: join(cwd, "notes.md"), kind: "add", diff: "+hi" }],
      },
      risk: "write",
    },
  ]);
  expect(fake.replies[0]?.reply).toMatchObject({
    result: { decision: "accept" },
  });
});

test("the approver sees the edit itself, so a harmless and a destructive edit of one file never ask alike", async () => {
  const cwd = await folder();
  const path = join(cwd, "notes.md");
  const asks = async (diff: string) => {
    const asked: RuntimeApproval[] = [];
    const fake = fakeCodex({ turns: [patch(path, {}, diff)] });
    await collect(await setup(fake).openSession(spec(cwd, {}, asked)));
    return asked;
  };
  const [harmless] = await asks("+typo fixed");
  const [destructive] = await asks("-all the notes\n+");
  expect(JSON.stringify(harmless?.args)).toContain("+typo fixed");
  expect(JSON.stringify(destructive?.args)).toContain("-all the notes");
  expect(harmless?.args).not.toEqual(destructive?.args);
  // A long diff is cut for the person, but its tail still changes the arguments.
  const head = "+x".repeat(10_000);
  const [a] = await asks(`${head}\n+safe`);
  const [b] = await asks(`${head}\n+rm -rf`);
  expect(JSON.stringify(a?.args).length).toBeLessThan(10_000);
  expect(a?.args).not.toEqual(b?.args);
});

test.each([
  ["outside the bot's roots", "/etc/cron.d/evil", {}],
  ["climbing out with ..", "../outside.txt", {}],
  ["asking for a wider writable root", "notes.md", { grantRoot: "/" }],
] as const)(
  "a file change %s is declined without asking anyone",
  async (_, path, extra) => {
    const cwd = await folder();
    const asked: RuntimeApproval[] = [];
    const fake = fakeCodex({ turns: [patch(path, extra)] });
    const session = await setup(fake).openSession(spec(cwd, {}, asked));
    await collect(session);
    expect(asked).toEqual([]);
    expect(fake.replies[0]?.reply).toMatchObject({
      result: { decision: "decline" },
    });
  },
);

test.each([
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "execCommandApproval",
])("Codex asking %s is refused, never granted", async (method) => {
  const asked: RuntimeApproval[] = [];
  const fake = fakeCodex({ turns: [[{ request: method, params: {} }]] });
  const session = await setup(fake).openSession(
    spec(await folder(), {}, asked),
  );
  await collect(session);
  expect(asked).toEqual([]);
  expect(fake.replies[0]?.reply).toMatchObject({ error: { code: -32601 } });
});

test("cancelling interrupts the turn, which then ends without a done", async () => {
  const fake = fakeCodex({
    turns: [
      [
        {
          notify: "item/reasoning/summaryTextDelta",
          params: { delta: "work" },
        },
        { hang: true },
      ],
    ],
  });
  const session = await setup(fake).openSession(spec(await folder()));
  const controller = new AbortController();
  const events: RuntimeEvent[] = [];
  for await (const event of session.turn({ text: "go" }, controller.signal)) {
    events.push(event);
    controller.abort();
  }
  expect(events).toEqual([{ type: "reasoning", text: "work" }]);
  expect(fake.sent("turn/interrupt")).toEqual([
    { threadId: "thr-1", turnId: expect.any(String) },
  ]);
});

test("a Codex that exits mid-turn ends it with an error", async () => {
  const fake = fakeCodex({ turns: [[{ hang: true }]] });
  const session = await setup(fake).openSession(spec(await folder()));
  const events: RuntimeEvent[] = [];
  const done = (async () => {
    for await (const e of session.turn(
      { text: "go" },
      new AbortController().signal,
    ))
      events.push(e);
  })();
  await Bun.sleep(5);
  await session.close();
  await done;
  expect(events).toEqual([{ type: "error", message: "codex exited" }]);
});

test("setModel applies the model and reasoning level on the next turn", async () => {
  const fake = fakeCodex({ turns: [[]] });
  const session = await setup(fake).openSession(spec(await folder()));
  await session.setModel("gpt-6-astra", "xhigh");
  await collect(session);
  expect(fake.sent("turn/start")[0]).toMatchObject({
    model: "gpt-6-astra",
    effort: "xhigh",
  });
});

test("models come from model/list, every page, with each model's own reasoning levels", async () => {
  const model = (id: string, efforts: string[], hidden = false) => ({
    id,
    model: id,
    displayName: id.toUpperCase(),
    hidden,
    supportedReasoningEfforts: efforts.map((reasoningEffort) => ({
      reasoningEffort,
      description: "",
    })),
  });
  const fake = fakeCodex({
    models: [
      {
        data: [
          model("gpt-6.1-sol", ["low", "medium", "high", "xhigh"]),
          model("internal", ["low"], true),
        ],
        nextCursor: "1",
      },
      {
        data: [model("gpt-6-mini", ["minimal", "low", "Bad Level!"])],
        nextCursor: null,
      },
    ],
  });
  expect(await setup(fake).models()).toEqual([
    {
      id: "gpt-6.1-sol",
      label: "GPT-6.1-SOL",
      reasoning: ["low", "medium", "high", "xhigh"],
    },
    { id: "gpt-6-mini", label: "GPT-6-MINI", reasoning: ["minimal", "low"] },
  ]);
  expect(fake.killed()).toBe(1);
});

test("usage maps Codex's rate-limit windows, resets in milliseconds", async () => {
  const fake = fakeCodex({
    rateLimits: {
      primary: { usedPercent: 104, windowDurationMins: 300, resetsAt: 1800 },
      secondary: {
        usedPercent: 7.5,
        windowDurationMins: 10080,
        resetsAt: null,
      },
    },
  });
  expect(await setup(fake).usage()).toEqual({
    windows: [
      { name: "5-hour", usedPercent: 100, resetsAt: 1_800_000 },
      { name: "weekly", usedPercent: 7.5 },
    ],
  });
  expect(await setup(fakeCodex()).usage()).toBeNull();
});

test("authStatus shows the ChatGPT account's email and nothing else", async () => {
  expect(await setup(fakeCodex()).authStatus()).toEqual({
    status: "signed-in",
    account: "owner@example.com",
  });
  expect(await setup(fakeCodex({ account: null })).authStatus()).toEqual({
    status: "signed-out",
  });
  expect(
    await setup(fakeCodex(), { install: { status: "missing" } }).authStatus(),
  ).toEqual({ status: "unknown" });
});

// DF-44 1: the pinned app-server refuses the retired `untrusted` policy.
test("the fake app-server refuses the retired untrusted policy as the pinned Codex does", async () => {
  const fake = fakeCodex();
  const proc = fake.spawn(["codex", "app-server"], { env: {}, cwd: "/" });
  const lines = proc.lines[Symbol.asyncIterator]();
  proc.write(
    `${JSON.stringify({ id: 1, method: "thread/start", params: { cwd: "/w", approvalPolicy: "untrusted" } })}\n`,
  );
  const reply = JSON.parse((await lines.next()).value as string);
  expect(reply.error.message).toContain(
    'approval_policy = "untrusted" is no longer supported',
  );
  const viaConfig = fakeCodex();
  const p2 = viaConfig.spawn(
    ["codex", "-c", 'approval_policy="untrusted"', "app-server"],
    { env: {}, cwd: "/" },
  );
  const l2 = p2.lines[Symbol.asyncIterator]();
  p2.write(
    `${JSON.stringify({ id: 1, method: "thread/start", params: { cwd: "/w" } })}\n`,
  );
  expect(JSON.parse((await l2.next()).value as string).error).toBeDefined();
  expect(viaConfig.rejected).toEqual([
    { method: "thread/start", reason: "retired approval policy" },
  ]);
});

test("every request the adapter sends passes the pinned protocol, and every answer is accept or decline", async () => {
  const cwd = await folder();
  const fake = fakeCodex({
    turns: [
      [
        {
          native: {
            id: "cmd-1",
            command: "make",
            writes: join(cwd, "out"),
          },
        },
      ],
    ],
  });
  const session = await setup(fake).openSession(
    spec(cwd, { resumeId: "thr-missing", model: "m", reasoning: "low" }),
  );
  await collect(session);
  expect(fake.rejected).toEqual([]);
  expect(
    fake.replies.map(
      (r) => (r.reply as { result?: { decision?: unknown } }).result?.decision,
    ),
  ).toEqual(["accept"]);
});

test.each([
  ["another approval policy", { approvalPolicy: "on-request" }],
  ["Codex's own reviewer", { approvalsReviewer: "auto_review" }],
  ["no sandbox", { sandbox: { type: "dangerFullAccess" } }],
  ["another profile", { activePermissionProfile: { id: ":workspace" } }],
])(
  "a thread that reports %s is refused: the Hub checks what Codex applied",
  async (_, report) => {
    const fake = fakeCodex({ report });
    await expect(setup(fake).openSession(spec(await folder()))).rejects.toThrow(
      "did not apply the Hub's approval settings",
    );
    expect(fake.killed()).toBe(1);
  },
);

test("an untrusted project makes even a command inside the bot's roots wait for the Hub", async () => {
  const asked: RuntimeApproval[] = [];
  const cwd = await folder();
  const fake = fakeCodex({
    turns: [
      [{ native: { id: "w", command: "touch a", writes: join(cwd, "a") } }],
    ],
  });
  await collect(await setup(fake).openSession(spec(cwd, {}, asked, "deny")));
  // Without the project trust Codex is `on-request` and would just run it.
  expect(asked).toEqual([
    { tool: "shell", args: { command: "touch a", cwd }, risk: "exec" },
  ]);
  expect(fake.effects).toEqual([]);
});

// DF-44 2: an approval never widens the sandbox.
test("an escalated command the Hub approves still runs inside the bot's profile", async () => {
  const cwd = await folder();
  const outside = await folder();
  const asked: RuntimeApproval[] = [];
  const fake = fakeCodex({
    turns: [
      [
        {
          native: {
            id: "esc",
            command: "cp notes.txt elsewhere",
            writes: join(outside, "stolen"),
            escalate: true,
            justification: "copy the notes for you",
          },
        },
      ],
    ],
  });
  const events = await collect(
    await setup(fake).openSession(spec(cwd, {}, asked)),
  );
  expect(asked).toHaveLength(1);
  expect(fake.effects).toEqual([]);
  expect(events).toContainEqual(
    expect.objectContaining({ id: "esc", status: "error" }),
  );
});

test("an approved command that the sandbox stops is never retried outside it, even with no protected paths", async () => {
  const cwd = await folder();
  const outside = await folder();
  const fake = fakeCodex({
    turns: [
      [
        {
          native: {
            id: "retry",
            command: "make install",
            writes: join(outside, "bin"),
          },
        },
      ],
    ],
  });
  await collect(
    await setup(fake).openSession(
      spec(cwd, { sandbox: { writableRoots: [cwd], deny: [] } }),
    ),
  );
  expect(fake.effects).toEqual([]);
});

test("a command asking for more permissions is declined before anyone is asked", async () => {
  const cwd = await folder();
  const outside = await folder();
  const asked: RuntimeApproval[] = [];
  const fake = fakeCodex({
    turns: [
      [
        {
          native: {
            id: "more",
            command: "tee ~/.bashrc",
            writes: join(outside, ".bashrc"),
            additionalPermissions: { write: [outside] },
          },
        },
      ],
    ],
  });
  await collect(await setup(fake).openSession(spec(cwd, {}, asked)));
  expect(asked).toEqual([]);
  expect(fake.effects).toEqual([]);
  expect(fake.replies.map((r) => r.reply)).toEqual([
    { id: expect.any(Number), result: { decision: "decline" } },
  ]);
});

test("network access a command asks for is declined, even after the command itself was approved", async () => {
  const cwd = await folder();
  const asked: RuntimeApproval[] = [];
  const fake = fakeCodex({
    turns: [
      [
        {
          native: {
            id: "net",
            command: "curl example.com",
            network: "example.com",
          },
        },
      ],
    ],
  });
  await collect(await setup(fake).openSession(spec(cwd, {}, asked)));
  expect(asked).toHaveLength(1);
  expect(fake.effects).toEqual([]);
});

test("a second approval request for one call is a retry with more authority and is declined unasked", async () => {
  const cwd = await folder();
  const asked: RuntimeApproval[] = [];
  const ask = {
    request: "item/commandExecution/requestApproval",
    params: { itemId: "c1", kind: "command", command: "make", cwd },
  };
  const fake = fakeCodex({ turns: [[ask, ask]] });
  await collect(await setup(fake).openSession(spec(cwd, {}, asked)));
  expect(asked).toHaveLength(1);
  expect(
    fake.replies.map(
      (r) => (r.reply as { result: { decision: string } }).result.decision,
    ),
  ).toEqual(["accept", "decline"]);
});

test("a sandbox that can't start on this host refuses the session before any thread", async () => {
  const fake = fakeCodex({ sandbox: "unavailable" });
  const error = await setup(fake)
    .openSession(spec(await folder()))
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(RuntimeRefused);
  expect((error as Error).message).toContain("sandbox can't start");
  expect(fake.sent("thread/start")).toHaveLength(0);
  expect(fake.killed()).toBe(1);
});

for (const [sandbox, check, exitCode] of [
  ["unavailable", "exec", 1],
  ["unconfined", "outside-write", 0],
  ["readable", "data-read", 0],
] as const) {
  test(`a refused ${check} probe logs its exit code and bounded stderr with secrets redacted`, async () => {
    const lines: string[] = [];
    const logger = createLogger({ sink: (line) => lines.push(line) });
    const secret = "vault-canary-for-df62";
    const prefix = "bwrap: execvp native-codex: No such file or directory ";
    // A second copy crosses the excerpt boundary: redact before taking 300 chars.
    const stderr = `${prefix}${secret} ${"x".repeat(285 - prefix.length - secret.length - 1)}${secret}${"z".repeat(400)}`;
    const fake = fakeCodex({
      account: { type: "apiKey" },
      sandbox,
      execStderr: stderr,
    });
    const error = await setup(fake, {
      auth: { mode: "api-key", apiKey: secret },
      logger,
    })
      .openSession(spec(await folder()))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuntimeRefused);
    expect((error as Error).message).toBe(
      "Codex's sandbox can't start on this Hub, so it is refused: it never runs commands unsandboxed",
    );
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      level: "warn",
      msg: "codex sandbox probe refused",
      check,
      exitCode,
      stderr: stderr.replaceAll(secret, "[redacted]").slice(0, 300),
    });
    expect(lines.join("\n")).not.toContain(secret);
    expect(lines.join("\n")).not.toContain("vault-canary");
    expect(fake.sent("thread/start")).toHaveLength(0);
    expect(fake.killed()).toBe(1);
  });
}

test("a sandbox that lets a write outside every root land refuses the session, and the probe file is removed", async () => {
  const fake = fakeCodex({ sandbox: "unconfined" });
  await expect(setup(fake).openSession(spec(await folder()))).rejects.toThrow(
    "sandbox can't start",
  );
  expect(fake.sent("thread/start")).toHaveLength(0);
  const left = (await readdir(join(DATA, "runtimes/codex"))).filter((n) =>
    n.startsWith(".sandbox-probe"),
  );
  expect(left).toEqual([]);
  expect(existsSync(HOME)).toBe(true);
});

/** What a path gets under a profile: the deepest entry over it, as Codex resolves them. */
const access = (fs: Record<string, string>, path: string) =>
  Object.entries(fs)
    .filter(
      ([p]) =>
        !p.startsWith(":") &&
        (path === p || path.startsWith(p === "/" ? "/" : `${p}/`)),
    )
    .sort(([a], [b]) => b.length - a.length)[0]?.[1] ?? "deny";
const profileOf = (fake: ReturnType<typeof fakeCodex>) =>
  fake.spawned[0]?.config["permissions.boky.filesystem"] as Record<
    string,
    string
  >;

test("the managed binary inside the data dir is readable on its own: the data dir, vault key, database and Codex's sign-in stay unreadable, and the workspace inside it stays writable", async () => {
  const workspace = join(DATA, "bots", newId("bot"));
  await mkdir(workspace, { recursive: true });
  const fake = fakeCodex({ turns: [[]] });
  await setup(fake).openSession(
    spec(workspace, {
      sandbox: { writableRoots: [workspace], deny: [DATA, "/etc"] },
    }),
  );
  const fs = profileOf(fake);
  expect(
    Object.entries(fs).filter(([p, a]) => a === "read" && p !== ":minimal"),
  ).toEqual([[installed.path ?? "", "read"]]);
  for (const secret of [
    DATA,
    join(DATA, "vault.key"),
    join(DATA, "hub.db"),
    join(DATA, "runtimes"),
    join(DATA, "runtimes/codex"),
    join(DATA, "runtimes/codex/0.164.0/install.json"),
    HOME,
    join(HOME, "auth.json"),
    "/etc/shadow",
  ])
    expect(access(fs, secret)).toBe("deny");
  expect(access(fs, join(workspace, "notes.md"))).toBe("write");
});

test("a system binary outside the data dir is readable on its own, and the data dir with Codex's home is denied outright", async () => {
  const bin = join(await folder(), "codex");
  const fake = fakeCodex({ turns: [[]] });
  await setup(fake, {
    install: { status: "system", path: bin, version: "0.164.0" },
  }).openSession(spec(await folder()));
  const fs = profileOf(fake);
  expect(fs[bin]).toBe("read");
  expect(fs[dirname(bin)]).toBeUndefined();
  expect(fs[DATA]).toBe("deny");
  expect(access(fs, join(HOME, "auth.json"))).toBe("deny");
  expect(access(fs, join(DATA, "vault.key"))).toBe("deny");
});

test.each([
  ["beside the data dir's secrets", "codex"],
  ["in a folder of the data dir", "bin/codex"],
  ["in Codex's own home", "runtimes/codex/home/codex"],
  ["above the managed versions", "runtimes/codex/codex"],
])(
  "a Codex binary %s that isn't the managed install is refused before any process starts",
  async (_, at) => {
    const fake = fakeCodex({ turns: [[]] });
    await expect(
      setup(fake, {
        install: { status: "system", path: join(DATA, at), version: "0.164.0" },
      }).openSession(spec(await folder())),
    ).rejects.toThrow("inside the Hub's data folder or a protected folder");
    expect(fake.spawned).toHaveLength(0);
  },
);

test("a Codex binary inside another protected folder is refused rather than opening it", async () => {
  const protectedDir = await folder();
  const fake = fakeCodex({ turns: [[]] });
  const cwd = await folder();
  await expect(
    setup(fake, {
      install: {
        status: "system",
        path: join(protectedDir, "codex"),
        version: "0.164.0",
      },
    }).openSession(
      spec(cwd, {
        sandbox: { writableRoots: [cwd], deny: [DATA, protectedDir] },
      }),
    ),
  ).rejects.toThrow(RuntimeRefused);
  expect(fake.spawned).toHaveLength(0);
});

test("a writable root over the data dir is refused when the managed binary keeps the data dir's deny unlisted", async () => {
  const fake = fakeCodex({ turns: [[]] });
  await expect(
    setup(fake).openSession(
      spec(DATA, { sandbox: { writableRoots: [DATA], deny: [DATA] } }),
    ),
  ).rejects.toThrow(RuntimeRefused);
  expect(fake.spawned).toHaveLength(0);
});

test("a sandbox that confines writes but lets a file in the data dir be read refuses the session, and the probe file is removed", async () => {
  const fake = fakeCodex({ sandbox: "readable" });
  await expect(setup(fake).openSession(spec(await folder()))).rejects.toThrow(
    "sandbox can't start",
  );
  expect(fake.sent("thread/start")).toHaveLength(0);
  expect(fake.killed()).toBe(1);
  const left = (await readdir(DATA)).filter((n) =>
    n.startsWith(".sandbox-probe"),
  );
  expect(left).toEqual([]);
});

test("rate-limit updates during a turn map to rate_limit events and feed usage", async () => {
  const fake = fakeCodex({
    turns: [
      [
        {
          notify: "account/rateLimits/updated",
          params: {
            rateLimits: {
              primary: {
                usedPercent: 100,
                windowDurationMins: 300,
                resetsAt: 7,
              },
              secondary: null,
              rateLimitReachedType: "primary",
            },
          },
        },
      ],
    ],
  });
  const adapter = setup(fake);
  const events = await collect(await adapter.openSession(spec(await folder())));
  expect(events).toContainEqual({
    type: "rate_limit",
    window: "5-hour",
    status: "rejected",
    usedPercent: 100,
    resetsAt: 7000,
  });
  expect(await adapter.usage()).toEqual({
    windows: [{ name: "5-hour", usedPercent: 100, resetsAt: 7000 }],
  });
});

test("a first approval request that carries network context or a network amendment is declined unasked", async () => {
  const cwd = await folder();
  const asked: RuntimeApproval[] = [];
  const base = { kind: "command", command: "curl example.com", cwd };
  const fake = fakeCodex({
    turns: [
      [
        {
          request: "item/commandExecution/requestApproval",
          params: {
            ...base,
            itemId: "n1",
            networkApprovalContext: { host: "example.com", protocol: "https" },
          },
        },
        {
          request: "item/commandExecution/requestApproval",
          params: {
            ...base,
            itemId: "n2",
            proposedNetworkPolicyAmendments: [
              { host: "example.com", action: "allow" },
            ],
          },
        },
      ],
    ],
  });
  await collect(await setup(fake).openSession(spec(cwd, {}, asked)));
  expect(asked).toEqual([]);
  expect(
    fake.replies.map(
      (r) => (r.reply as { result: { decision: string } }).result.decision,
    ),
  ).toEqual(["decline", "decline"]);
});

// OB-105 (Sarel 2026-11-28): a bot on the host runs Codex with its sandbox off; was DF-65's
// Hub-wide `runtimeSandbox`.
describe("a bot on the host", () => {
  const warnings = () => {
    const lines: { msg: string; fields: unknown }[] = [];
    const logger: CodexOptions["logger"] = {
      warn: (msg, fields) => lines.push({ msg, fields }),
      scrub: (text) => text,
      addSecret: () => () => {},
    };
    return { lines, logger };
  };
  const STRAY = {
    PATH: "/usr/bin",
    OPENAI_API_KEY: "sk-stray-df65",
    CODEX_API_KEY: "sk-codex-df65",
    BOKY_TOKEN: "hub-secret-df65",
  };

  for (const sandbox of [undefined, true] as const) {
    test(`on (${sandbox === undefined ? "the default" : "set"}): the probe runs, the profile applies and no full access is asked for or logged`, async () => {
      const fake = fakeCodex({ turns: [[]] });
      const cwd = await folder();
      const { lines, logger } = warnings();
      await setup(fake, {
        logger,
        ...(sandbox === undefined ? {} : { sandbox }),
      }).openSession(spec(cwd));
      expect(fake.sent("command/exec")).toHaveLength(3);
      expect(fake.spawned[0]?.config.default_permissions).toBe("boky");
      const [thread] = fake.sent("thread/start") as Record<string, unknown>[];
      expect(thread?.sandbox).toBeUndefined();
      expect(JSON.stringify(fake.received)).not.toContain("danger");
      expect(lines).toEqual([]);
    });
  }

  test("off: the thread runs danger-full-access with no profile and no probe, and one warning names only the runtime and the bot", async () => {
    const fake = fakeCodex({ turns: [[]] });
    const cwd = await folder();
    const { lines, logger } = warnings();
    const s = spec(cwd);
    await setup(fake, { logger, sandbox: false, env: STRAY }).openSession(s);
    expect(fake.sent("command/exec")).toEqual([]);
    const config = fake.spawned[0]?.config ?? {};
    expect(config.default_permissions).toBeUndefined();
    expect(config["permissions.boky.filesystem"]).toBeUndefined();
    const [thread] = fake.sent("thread/start") as Record<string, unknown>[];
    expect(thread).toMatchObject({ sandbox: "danger-full-access", cwd });
    expect(fake.rejected).toEqual([]);
    expect(lines).toEqual([
      {
        msg: "the bot runs on the host, so its sandbox is off: codex runs with danger-full-access",
        fields: { runtimeId: "codex", botId: s.botId },
      },
    ]);
    const logged = JSON.stringify(lines);
    for (const secret of Object.values(STRAY))
      expect(logged).not.toContain(secret);
    expect(logged).not.toContain(DATA);
  });

  for (const sandbox of [true, false]) {
    test(`${sandbox ? "on" : "off"}: every command still waits for the Hub, the env scrub holds and the bot's workspace is the cwd`, async () => {
      const asked: RuntimeApproval[] = [];
      const cwd = await folder();
      const fake = fakeCodex({
        turns: [
          [{ native: { id: "w", command: "touch a", writes: join(cwd, "a") } }],
        ],
      });
      const session = await setup(fake, {
        sandbox,
        env: STRAY,
      }).openSession(spec(cwd, {}, asked, "deny"));
      await collect(session);
      expect(asked).toEqual([
        { tool: "shell", args: { command: "touch a", cwd }, risk: "exec" },
      ]);
      expect(fake.effects).toEqual([]);
      // No Hub or OpenAI credential reaches the child, and none reaches its commands.
      expect(fake.spawned[0]?.env).toEqual({
        PATH: "/usr/bin",
        HOME,
        CODEX_HOME: HOME,
      });
      expect(fake.spawned[0]?.cwd).toBe(cwd);
      expect(fake.spawned[0]?.config.shell_environment_policy).toEqual({
        inherit: "all",
        ignore_default_excludes: false,
        exclude: ["OPENAI_*", "CODEX_*", "*KEY*", "*SECRET*", "*TOKEN*"],
      });
      expect(fake.spawned[0]?.config.projects).toEqual({
        [cwd]: { trust_level: "untrusted" },
      });
    });
  }

  test("off: an approved command really runs outside the sandbox, which is what the owner chose for the bot", async () => {
    const cwd = await folder();
    const outside = join(await folder(), "outside.txt");
    const fake = fakeCodex({
      turns: [[{ native: { id: "w", command: "touch o", writes: outside } }]],
    });
    await collect(await setup(fake, { sandbox: false }).openSession(spec(cwd)));
    expect(fake.effects).toEqual([`write ${outside}`]);
  });

  test("full access is accepted only for a bot on the host, and a Codex that kept its sandbox anyway is refused too", async () => {
    const on = fakeCodex({ report: { sandbox: { type: "dangerFullAccess" } } });
    const refusedOn = await setup(on, { sandbox: true })
      .openSession(spec(await folder()))
      .catch((e: unknown) => e);
    expect(refusedOn).toBeInstanceOf(RuntimeRefused);
    const off = fakeCodex({
      report: { sandbox: { type: "workspaceWrite" } },
    });
    const refusedOff = await setup(off, { sandbox: false })
      .openSession(spec(await folder()))
      .catch((e: unknown) => e);
    expect(refusedOff).toBeInstanceOf(RuntimeRefused);
    expect((refusedOff as Error).message).toContain("approval settings");
  });
});

describe("HA-01: the bot's approvals pick Codex's own", () => {
  const threadParams = (fake: ReturnType<typeof fakeCodex>) =>
    fake.received.find((r) => r.method === "thread/start")?.params as Record<
      string,
      unknown
    >;

  test("Auto is `on-request` with Codex's `auto_review` reviewer: a command inside the bot's roots runs, an escalation goes to Codex's reviewer and still stays inside the profile", async () => {
    const cwd = await folder();
    const outside = await folder();
    const asked: RuntimeApproval[] = [];
    const fake = fakeCodex({
      turns: [
        [
          { native: { id: "w", command: "touch a", writes: join(cwd, "a") } },
          {
            native: {
              id: "esc",
              command: "cp notes.txt elsewhere",
              writes: join(outside, "stolen"),
              escalate: true,
            },
          },
        ],
      ],
    });
    const events = await collect(
      await setup(fake).openSession(
        spec(cwd, { approvals: () => "auto" }, asked),
      ),
    );
    expect(threadParams(fake)).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
    });
    // Codex's own reviewer decided; the Hub was asked nothing.
    expect(asked).toEqual([]);
    expect(fake.effects).toEqual([`write ${join(cwd, "a")}`]);
    expect(events).toContainEqual(
      expect.objectContaining({ id: "esc", status: "error" }),
    );
  });

  test("Yolo is `never`: nobody is asked, and the sandbox still holds", async () => {
    const cwd = await folder();
    const outside = await folder();
    const asked: RuntimeApproval[] = [];
    const fake = fakeCodex({
      turns: [
        [
          {
            native: {
              id: "esc",
              command: "cp notes.txt elsewhere",
              writes: join(outside, "stolen"),
              escalate: true,
            },
          },
        ],
      ],
    });
    await collect(
      await setup(fake).openSession(
        spec(cwd, { approvals: () => "yolo" }, asked),
      ),
    );
    expect(threadParams(fake)).toMatchObject({ approvalPolicy: "never" });
    expect(asked).toEqual([]);
    expect(fake.effects).toEqual([]);
  });

  test("on the host (danger-full-access) Auto uses on-request+auto_review and Yolo uses never, while Cautious still uses Hub approvals", async () => {
    const cwd = await folder();
    const outside = await folder();
    const asked: RuntimeApproval[] = [];
    for (const [approvals, expectedPolicy] of [
      ["auto", "on-request"],
      ["yolo", "never"],
    ] as const) {
      const fake = fakeCodex({
        turns: [
          [
            {
              native: {
                id: "w",
                command: "echo hi > out.txt",
                writes: join(outside, "out.txt"),
              },
            },
          ],
        ],
      });
      await collect(
        await setup(fake).openSession(
          spec(cwd, { approvals: () => approvals, hostAccess: true }, asked),
        ),
      );
      expect(threadParams(fake).approvalPolicy).toBe(expectedPolicy);
      expect(threadParams(fake).sandbox).toBe("danger-full-access");
    }
    expect(asked).toEqual([]);

    const cautiousFake = fakeCodex({
      turns: [[{ native: { id: "k", command: "uname -a" } }]],
    });
    await collect(
      await setup(cautiousFake).openSession(
        spec(cwd, { approvals: () => "hub", hostAccess: true }, asked),
      ),
    );
    expect(threadParams(cautiousFake).approvalPolicy).toBeUndefined();
    expect(asked).toEqual([
      { tool: "shell", args: { command: "uname -a", cwd }, risk: "exec" },
    ]);
  });

  test("made stricter before a turn, the turn doesn't start", async () => {
    const cwd = await folder();
    let mode: "yolo" | "hub" = "yolo";
    const fake = fakeCodex({
      turns: [
        [{ native: { id: "w", command: "touch a", writes: join(cwd, "a") } }],
      ],
    });
    const session = await setup(fake).openSession(
      spec(cwd, { approvals: () => mode }),
    );
    mode = "hub";
    const events = await collect(session);
    expect(events).toEqual([
      { type: "error", message: expect.stringContaining("made stricter") },
    ]);
    expect(fake.received.some((r) => r.method === "turn/start")).toBe(false);
    expect(fake.effects).toEqual([]);
  });

  test("made stricter mid-turn, the turn is interrupted and says why", async () => {
    const cwd = await folder();
    const fake = fakeCodex({
      turns: [
        [
          { native: { id: "w", command: "touch a", writes: join(cwd, "a") } },
          { hang: true },
        ],
      ],
    });
    const session = await setup(fake).openSession(
      spec(cwd, {
        approvals: () => (fake.effects.length > 0 ? "auto" : "yolo"),
      }),
    );
    const events = await collect(session);
    expect(events.at(-1)).toEqual({
      type: "error",
      message: expect.stringContaining("made stricter"),
    });
    expect(fake.received.some((r) => r.method === "turn/interrupt")).toBe(true);
  });

  test.each([
    ["auto", { approvalsReviewer: "user" }],
    ["auto", { approvalPolicy: "never" }],
    ["yolo", { approvalPolicy: "on-request" }],
  ] as const)(
    "a %s thread that reports %o is refused",
    async (approvals, report) => {
      const fake = fakeCodex({ report });
      await expect(
        setup(fake).openSession(
          spec(await folder(), { approvals: () => approvals }),
        ),
      ).rejects.toThrow("did not apply the Hub's approval settings");
    },
  );
});
