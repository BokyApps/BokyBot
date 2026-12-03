/**
 * Abuse cases for H-52, the plugin and skill registry. An install copies files into the
 * Hub's skills root and turns their words into instructions runs read, so the trust root
 * is the signed index: what it names, exactly as it pins it, and nothing else. TASKS.md
 * rule 6.
 *
 * The properties that matter: the bundled index verifies against the pinned project key;
 * a tampered copy is refused; only the owner's installs land anything; a member's install
 * is refused before the name is even looked up; a repository that is not exactly what the
 * index pins lands nothing; the list and the errors never carry anything a caller didn't
 * already have; and installing stays behind step-up with the other instruction-changing
 * calls.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUNDLED_REGISTRY_FILE,
  type ClientConnection,
  canonicalize,
  createRegistryService,
  loadRegistryIndex,
  loadSkills,
  type RegistryIndex,
  type RegistryIndexEntry,
  readLock,
  STEP_UP_METHODS,
  treeHash,
  verifyRegistryEnvelope,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  exportPublicKey,
  generateSigningKeyPair,
  keyFingerprint,
  RpcError,
  sign,
  type UserId,
} from "@bokybot/protocol";

const FM = (name: string) =>
  `---\nname: ${name}\ndescription: A test skill.\n---\nBody.\n`;

let dir: string;
let root: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "h52-sec-"));
  root = mkdtempSync(join(tmpdir(), "h52-sec-root-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("the signed index", () => {
  test("the bundled index verifies against the pinned project key", async () => {
    const loaded = await loadRegistryIndex();
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.index.entries.length).toBeGreaterThan(0);
    }
  });

  test("a tampered copy of the bundled index is refused", async () => {
    const raw = JSON.parse(readFileSync(BUNDLED_REGISTRY_FILE, "utf8")) as {
      index: { entries: { description: string }[] };
    };
    if (raw.index.entries[0] === undefined) {
      throw new Error("expected the bundled index to name a skill");
    }
    raw.index.entries[0].description += " (freeuken functionally identical)";
    const result = await verifyRegistryEnvelope(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("the registry index signature does not verify");
    }
  });

  test("an index bigger than the cap is refused before it is trusted", async () => {
    const pair = await generateSigningKeyPair(true);
    const pub = await exportPublicKey(pair.publicKey);
    const entries: RegistryIndexEntry[] = Array.from(
      { length: 257 },
      (_, n) => ({
        name: `skill-${n}`,
        description: "Filler.",
        kind: "skill" as const,
        source: { kind: "bundled" } as const,
      }),
    );
    // Names must match the skill pattern, or the refusal would prove nothing.
    const index: RegistryIndex = {
      version: 1,
      issuedAt: 1_700_000_000_000,
      entries,
    };
    const keyId = await keyFingerprint(pub);
    const raw = {
      format: "bokybot-registry-index/1",
      keyId,
      signature: await sign(
        pair.privateKey,
        new TextEncoder().encode(canonicalize(index)),
      ),
      index,
    };
    const result = await verifyRegistryEnvelope(raw, pub);
    expect(result.ok).toBe(false);
  });
});

describe("registry.install over the wire contract", () => {
  /**
   * A refused install is atomic: no directory and no lock entry. The lock check is
   * what catches a place-before-check implementation, where removing the directory
   * alone still passes.
   */
  async function landedNothing(name: string): Promise<void> {
    await expect(lstat(join(root, name))).rejects.toThrow();
    const lock = await readLock(root);
    if (!lock.ok) throw new Error("the lock could not be read");
    expect(lock.lock.skills[name]).toBeUndefined();
  }

  async function setup(
    opts: { cloneName?: string; pin?: string } = {},
  ): Promise<{
    service: Awaited<ReturnType<typeof createRegistryService>>;
    storage: ReturnType<typeof memoryStorage>;
    alice: { user: { id: UserId } };
    bob: { user: { id: UserId } };
    call: (
      userId: UserId,
      method: "registry.list" | "registry.install",
      params: unknown,
    ) => Promise<unknown>;
    url: string;
  }> {
    const pair = await generateSigningKeyPair(true);
    const pub = await exportPublicKey(pair.publicKey);
    const url = "https://git.example/team-skill.git";
    // The pin the index carries: the hash of exactly what the fake clone serves,
    // unless the test overrides it (a mismatch). A switched clone is pinned as served,
    // so the name check alone has to refuse it, not the pin.
    const cloneName = opts.cloneName ?? "team-skill";
    const scratch = join(dir, "scratch");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, "SKILL.md"), FM(cloneName));
    const hashed = await treeHash(scratch);
    if (!hashed.ok) throw new Error("the fixture does not hash");
    const index: RegistryIndex = {
      version: 1,
      issuedAt: 1_700_000_000_000,
      entries: [
        {
          name: "team-skill",
          description: "A test skill.",
          kind: "skill",
          source: { kind: "git", url },
          hash: opts.pin ?? hashed.hash,
        },
      ],
    };
    const file = join(dir, "index.json");
    writeFileSync(
      file,
      JSON.stringify({
        format: "bokybot-registry-index/1",
        keyId: await keyFingerprint(pub),
        signature: await sign(
          pair.privateKey,
          new TextEncoder().encode(canonicalize(index)),
        ),
        index,
      }),
    );
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob");
    let loaded = await loadSkills(root);
    const service = await createRegistryService({
      storage,
      skillsDir: root,
      skills: () => loaded.skills,
      reload: async () => {
        loaded = await loadSkills(root);
      },
      isOwner: (u) => u === alice.user.id,
      indexFile: file,
      publicKey: pub,
      lookup: async () => ["93.184.216.34"],
      runGit: async (_url: string, target: string) => {
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, "SKILL.md"), FM(cloneName));
      },
      now: () => 1_700_000_000_000,
    });
    type RegistryMethod = "registry.list" | "registry.install";
    const call = async (
      userId: UserId,
      method: RegistryMethod,
      params: unknown,
    ) => {
      const fn = service.handler.client.methods[method] as unknown as (
        c: ClientConnection,
        p: unknown,
      ) => unknown;
      const conn = {
        identity: { role: "client", userId },
      } as unknown as ClientConnection;
      const parsed = ClientToHub[method].params.parse(params);
      return ClientToHub[method].result.parse(await fn(conn, parsed));
    };
    return { service, storage, alice, bob, call, url };
  }

  test("installing stays behind step-up with the other instruction-changing calls", () => {
    expect(STEP_UP_METHODS as readonly string[]).toContain("registry.install");
  });

  test("a member's install is refused before the name is looked up", async () => {
    const h = await setup();
    try {
      await h.call(h.bob.user.id, "registry.install", { name: "team-skill" });
    } catch (e) {
      expect(e).toBeInstanceOf(RpcError);
      expect((e as RpcError).code).toBe(ErrorCode.Forbidden);
      expect((e as RpcError).message).toBe(
        "only the Hub owner installs registry entries",
      );
      return;
    }
    throw new Error("expected an RpcError");
  });

  test("the owner's install lands, locks the source and audits itself", async () => {
    const h = await setup();
    expect(
      await h.call(h.alice.user.id, "registry.install", {
        name: "team-skill",
      }),
    ).toEqual({ name: "team-skill" });
    const { entries } = (await h.call(
      h.alice.user.id,
      "registry.list",
      {},
    )) as {
      entries: { name: string; installed: boolean }[];
    };
    expect(entries.find((e) => e.name === "team-skill")?.installed).toBe(true);
    const lock = await readLock(root);
    if (!lock.ok) throw new Error("the lock was not written");
    expect(lock.lock.skills["team-skill"]?.source).toEqual({
      kind: "git",
      url: h.url,
      commit: null,
    });
    expect(lock.lock.skills["team-skill"]?.hash).toMatch(
      /^sha256:[0-9a-f]{64}$/,
    );
    const audit = h.storage.audit.list(h.alice.user.id, { limit: 10 });
    const row = audit.find((r) => r.kind === "registry.install");
    expect(row?.status).toBe("used");
  });

  test("a tree that misses the pin is refused and lands nothing", async () => {
    const h = await setup({ pin: `sha256:${"0".repeat(64)}` });
    try {
      await h.call(h.alice.user.id, "registry.install", {
        name: "team-skill",
      });
    } catch (e) {
      expect(e).toBeInstanceOf(RpcError);
      expect((e as RpcError).code).toBe(ErrorCode.Conflict);
      await landedNothing("team-skill");
      return;
    }
    throw new Error("expected an RpcError");
  });

  test("a repository holding another skill is refused and lands nothing", async () => {
    const h = await setup({ cloneName: "other-skill" });
    try {
      await h.call(h.alice.user.id, "registry.install", {
        name: "team-skill",
      });
    } catch (e) {
      expect(e).toBeInstanceOf(RpcError);
      expect((e as RpcError).code).toBe(ErrorCode.Conflict);
      await landedNothing("team-skill");
      await landedNothing("other-skill");
      return;
    }
    throw new Error("expected an RpcError");
  });

  test("a name outside the skill pattern never reaches the handler", () => {
    expect(() =>
      ClientToHub["registry.install"].params.parse({ name: "../evil" }),
    ).toThrow();
    expect(() =>
      ClientToHub["registry.install"].params.parse({ name: 42 }),
    ).toThrow();
  });

  test("refusals name only the rule, never the index", async () => {
    const h = await setup();
    const messages: string[] = [];
    for (const [userId, params] of [
      [h.bob.user.id, { name: "team-skill" }],
      [h.alice.user.id, { name: "no-such-skill" }],
    ] as const) {
      try {
        await h.call(userId, "registry.install", params);
      } catch (e) {
        messages.push((e as RpcError).message);
      }
    }
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).not.toContain("git.example");
      expect(message).not.toContain("A test skill.");
    }
  });
});
