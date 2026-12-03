/**
 * OB-69's abuse cases: a capability source is the owner's. Another user cannot configure it,
 * and a shared bot or a member's own bot cannot spend the owner's subscription brain or
 * vault key. The vault's own scoping is exercised with the real items store in
 * `packages/hub/src/capabilities/sources.test.ts`; this file pins the refusal at the
 * capability boundary, where a regression would silently route a run to the wrong source.
 */
import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ClientConnection } from "@bokybot/hub";
import {
  type CapabilityAdapter,
  type CapabilitySourcesOptions,
  createAttachmentStore,
  createCapabilities,
  grokMediaRun,
  type PinnedFetch,
  silentLogger,
  vaultProviderFetch,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type BrainView,
  type CapabilitySelection,
  CapabilitySlot,
  ErrorCode,
  newId,
  RpcError,
  type VaultItem,
} from "@bokybot/protocol";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const item: VaultItem = {
  id: "vlt_0123456789abcdefghjkmnpqrs",
  type: "api_key",
  name: "Owner key",
  service: "tavily",
  hosts: ["api.tavily.com"],
  bots: "all",
  status: "active",
  source: "settings",
  createdAt: 1,
  updatedAt: 1,
};

const memberItem: VaultItem = {
  ...item,
  id: "vlt_0123456789abcdefghjkmnpqrx",
  name: "Member key",
};

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
  "base64",
);

function setup(
  options: {
    /** OB-69c: a fake `grok -p` for the real media runner. */
    mediaFake?: (
      argv: string[],
      env: Record<string, string>,
      timeoutMs: number,
      extra?: { cwd?: string; signal?: AbortSignal },
    ) => Promise<{ code: number; stdout: string } | null>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "boky-cap-sec-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const adapters: CapabilityAdapter[] = CapabilitySlot.options.map((slot) => ({
    slot,
    providerMatch: () => true,
    models: () => [`fake-${slot}`],
    run: async () => ({
      status: "ok",
      output: "ok",
      truncated: false,
    }),
  }));
  const brains: BrainView[] = [
    {
      id: "harness:grok:default",
      ref: { kind: "harness", runtimeId: "grok", accountId: "default" },
      label: "Grok",
      ready: true,
      models: [],
    },
    {
      id: "harness:claude-code:default",
      ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
      label: "Claude Code",
      ready: true,
      models: [],
    },
  ];
  const claudeCalls: { accountId: string; query: string }[] = [];
  const mediaCalls: string[] = [];
  const claudeAnswer =
    '[{"title":"Owner result","url":"https://example.com/owner","snippet":"Owner text"},{"title":"Script","url":"javascript:alert(1)","snippet":"x"}]';
  const keys = new Map<string, string>([
    [item.id, "tvly-owner-secret"],
    [memberItem.id, "tvly-member-secret"],
  ]);
  const vaultItems = {
    list: (userId: string) =>
      userId === owner.user.id ? [item] : [memberItem],
    resolveForOwner: (userId: string, id: string) => {
      if (userId !== owner.user.id || id !== item.id)
        return { error: "no vault item by that handle" };
      return {
        item,
        values: { type: "api_key", key: keys.get(id) ?? "" },
      };
    },
    resolveForBot: (
      ctx: { userId: string; bot: { userId: string } },
      id: string,
    ) => {
      if (
        ctx.userId !== owner.user.id ||
        ctx.bot.userId !== owner.user.id ||
        id !== item.id
      )
        return { error: "no vault item by that handle" };
      return {
        item,
        values: { type: "api_key", key: keys.get(id) ?? "" },
      };
    },
  } as unknown as NonNullable<CapabilitySourcesOptions["vaultItems"]>;
  const capabilities = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters,
    attachments: createAttachmentStore({
      dir,
      attachments: storage.attachments,
      now: () => 1,
    }),
    sources: {
      brains: async () => brains,
      pool: () => null,
      grokRun: async () => "Grok answer",
      // OB-69c: the real runner, so its containment and magic-byte checks are the ones
      // under test; only the CLI itself is fake.
      grokMediaRun: async (input) => {
        mediaCalls.push(input.slot);
        return grokMediaRun({
          dataDir: dir,
          env: {},
          detect: async () => ({
            status: "system" as const,
            path: "/usr/bin/grok",
            version: "1.0.77",
          }),
          run:
            options.mediaFake ??
            (async () => ({
              code: 0,
              stdout: JSON.stringify({ text: "nothing saved" }),
            })),
          sessionId: () => "security-session",
        })(input);
      },
      claudeRun: async (input) => {
        claudeCalls.push({
          accountId: input.accountId,
          query: input.query,
        });
        return claudeAnswer;
      },
      vaultItems,
      logger: silentLogger,
      now: () => 1,
    },
  });
  const conn = (userId: string) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const methods = capabilities.handler.client.methods;
  const set = (
    selection: CapabilitySelection,
    userId = owner.user.id,
    slot: CapabilitySlot = "web_search",
  ) =>
    methods?.["capability.set"]?.(conn(userId), {
      slot,
      selection,
    });
  return {
    storage,
    owner,
    member,
    capabilities,
    conn,
    methods,
    set,
    claudeCalls,
    mediaCalls,
    dir,
  };
}

const vaultSelection: CapabilitySelection = {
  source: { kind: "vault", itemId: item.id },
  model: "default",
};
const brainSelection: CapabilitySelection = {
  source: { kind: "brain", brainId: "harness:grok:default" },
  model: "default",
};

test("a member cannot read or configure the owner's capability sources", async () => {
  const h = setup();
  for (const call of [
    () => h.methods?.["capability.list"]?.(h.conn(h.member.user.id), {}),
    () => h.set(vaultSelection, h.member.user.id),
    () => h.set(brainSelection, h.member.user.id),
  ]) {
    try {
      await call();
      throw new Error("member call was accepted");
    } catch (error) {
      expect(error).toBeInstanceOf(RpcError);
      expect((error as RpcError).code).toBe(ErrorCode.Forbidden);
    }
  }
  expect(h.capabilities.selections()).toEqual({});
});

test("the owner cannot select another user's vault handle: it reads as unknown", async () => {
  const h = setup();
  const other: CapabilitySelection = {
    source: { kind: "vault", itemId: memberItem.id },
    model: "default",
  };
  await expect(h.set(other)).rejects.toThrow("not available");
  expect(h.capabilities.selections()).toEqual({});
});

test("a shared bot never uses the owner's subscription brain", async () => {
  const h = setup();
  await h.set(brainSelection);
  const shared = h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    visibility: "shared",
    sharedWith: [h.member.user.id],
  });
  if (!shared) throw new Error("shared bot missing");
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "web_search",
  );
  const result = await tool?.run(
    { text: "query" },
    {
      bot: shared,
      userId: h.owner.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(1000),
    },
  );
  expect(result?.status).toBe("error");
  expect(result?.error?.message).toContain("subscription brain");
});

const claudeSelection: CapabilitySelection = {
  source: { kind: "brain", brainId: "harness:claude-code:default" },
  model: "default",
};

test("a shared bot never starts a Claude Code search on the owner's subscription", async () => {
  const h = setup();
  await h.set(claudeSelection);
  const shared = h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    visibility: "shared",
    sharedWith: [h.member.user.id],
  });
  if (!shared) throw new Error("shared bot missing");
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "web_search",
  );
  const result = await tool?.run(
    { text: "query" },
    {
      bot: shared,
      userId: h.owner.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(1000),
    },
  );
  expect(result?.status).toBe("error");
  expect(result?.error?.message).toContain("subscription brain");
  expect(h.claudeCalls).toEqual([]);
});

test("a member's own bot never reaches the owner's Claude Code search", async () => {
  const h = setup();
  await h.set(claudeSelection);
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "web_search",
  );
  const result = await tool?.run(
    { text: "query" },
    {
      bot: h.member.bot,
      userId: h.member.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(1000),
    },
  );
  expect(result?.status).toBe("error");
  expect(result?.error?.code).toBe("capability_unavailable");
  expect(h.claudeCalls).toEqual([]);
});

test("the owner's Claude search drops a model-written non-http link before a bot sees it", async () => {
  const h = setup();
  await h.set(claudeSelection);
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "web_search",
  );
  const result = await tool?.run(
    { text: "query" },
    {
      bot: h.owner.bot,
      userId: h.owner.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(5000),
    },
  );
  expect(result?.status).toBe("ok");
  expect(result?.output).toBe(
    "1. [Owner result](https://example.com/owner)\n   Owner text",
  );
  expect(result?.output).not.toContain("javascript:");
  expect(h.claudeCalls).toEqual([{ accountId: "default", query: "query" }]);
});

test("a member's own bot never uses the owner's vault key", async () => {
  const h = setup();
  await h.set(vaultSelection);
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "web_search",
  );
  const result = await tool?.run(
    { text: "query" },
    {
      bot: h.member.bot,
      userId: h.member.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(1000),
    },
  );
  expect(result?.status).toBe("error");
  expect(result?.error?.code).toBe("capability_unavailable");
});

test("the offer list carries no vault key value and no pool key", async () => {
  const h = setup();
  const listed = await h.methods?.["capability.list"]?.(
    h.conn(h.owner.user.id),
    {},
  );
  const text = JSON.stringify(listed);
  expect(text).not.toContain("tvly-owner-secret");
  expect(text).toContain("Tavily key");
});

test("a vault key's transport refuses a host outside its service catalogue before sending the key", async () => {
  const sent: string[] = [];
  const pinned: PinnedFetch = async (url) => {
    sent.push(url);
    return Response.json({ ok: true });
  };
  const fetch = vaultProviderFetch({
    origin: "https://api.x.ai",
    service: "xai",
    key: "xai-owner-secret",
    fetch: pinned,
    lookup: async () => ["93.184.216.34"],
  });
  await expect(
    fetch("https://evil.example/v1/responses", { method: "POST" }),
  ).rejects.toThrow("destination was refused");
  expect(sent).toEqual([]);
});

const imageSelection: CapabilitySelection = {
  source: { kind: "brain", brainId: "harness:grok:default" },
  model: "default",
};

/** The bot's own image tool: its error sentence is visible, a Test's is generic. */
async function runImage(
  h: ReturnType<typeof setup>,
  bot = h.owner.bot,
  userId = h.owner.user.id,
) {
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "generate_image",
  );
  return tool?.run(
    { text: "a red fox" },
    {
      bot,
      userId,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(5000),
    },
  );
}

test("OB-69c: a model-written image path outside the private cwd is never read", async () => {
  let foreign = "";
  const h = setup({
    mediaFake: async () => {
      mkdirSync(dirname(foreign), { recursive: true });
      writeFileSync(foreign, png);
      // A valid image, but not one the run wrote: the answer names it.
      return { code: 0, stdout: JSON.stringify({ text: foreign }) };
    },
  });
  foreign = join(h.dir, "outside", "secret.png");
  await h.set(imageSelection, h.owner.user.id, "image");
  const result = await runImage(h);
  expect(result?.status).toBe("error");
  expect(result?.output).toContain("did not save the image");
  expect(result?.attachments).toBeUndefined();
});

test("OB-69c: a symlink in the private cwd to a foreign image is refused", async () => {
  let foreign = "";
  const h = setup({
    mediaFake: async (_argv, _env, _timeout, extra) => {
      const images = join(extra?.cwd ?? "", "images");
      mkdirSync(images, { recursive: true });
      symlinkSync(foreign, join(images, "1.png"));
      return { code: 0, stdout: JSON.stringify({ text: "images/1.png" }) };
    },
  });
  foreign = join(h.dir, "outside", "secret.png");
  mkdirSync(dirname(foreign), { recursive: true });
  writeFileSync(foreign, png);
  await h.set(imageSelection, h.owner.user.id, "image");
  const result = await runImage(h);
  expect(result?.status).toBe("error");
  expect(result?.output).toContain("did not save the image");
  expect(result?.attachments).toBeUndefined();
});

test("OB-69c: a text file named .png is refused instead of stored as an image", async () => {
  const h = setup({
    mediaFake: async (_argv, _env, _timeout, extra) => {
      const images = join(extra?.cwd ?? "", "images");
      mkdirSync(images, { recursive: true });
      writeFileSync(join(images, "1.png"), "<script>alert(1)</script>");
      return { code: 0, stdout: JSON.stringify({ text: "images/1.png" }) };
    },
  });
  await h.set(imageSelection, h.owner.user.id, "image");
  const result = await runImage(h);
  expect(result?.status).toBe("error");
  expect(result?.output).toBe("Grok's answer was not an image");
  expect(result?.attachments).toBeUndefined();
});

test("OB-69c: a shared bot never starts a Grok image generation", async () => {
  const h = setup();
  await h.set(imageSelection, h.owner.user.id, "image");
  const shared = h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    visibility: "shared",
    sharedWith: [h.member.user.id],
  });
  if (!shared) throw new Error("shared bot missing");
  const result = await runImage(h, shared);
  expect(result?.status).toBe("error");
  expect(result?.error?.message).toContain("subscription brain");
  expect(h.mediaCalls).toEqual([]);
});
