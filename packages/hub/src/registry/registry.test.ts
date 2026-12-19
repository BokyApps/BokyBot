import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { listBundled } from "../skills/install.ts";
import { loadSkills } from "../skills/loader.ts";
import { readLock, treeHash } from "../skills/lock.ts";
import {
  canonicalize,
  loadRegistryIndex,
  type RegistryIndex,
  type RegistryIndexEntry,
  verifyRegistryEnvelope,
} from "./index.ts";
import { createRegistryService } from "./service.ts";

const FM = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: A test skill.${extra}\n---\nBody.\n`;

let dir: string;
let root: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "h52-"));
  root = mkdtempSync(join(tmpdir(), "h52-root-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

async function testKey() {
  const pair = await generateSigningKeyPair(true);
  const pub = await exportPublicKey(pair.publicKey);
  return { privateKey: pair.privateKey, pub };
}

async function signIndex(
  pair: CryptoKey,
  index: RegistryIndex,
): Promise<string> {
  return sign(pair, new TextEncoder().encode(canonicalize(index)));
}

const entry = (
  name: string,
  extra: Partial<RegistryIndexEntry> = {},
): RegistryIndexEntry => ({
  name,
  description: `The ${name} skill.`,
  kind: "skill",
  source: { kind: "bundled" },
  ...extra,
});

const indexOf = (entries: RegistryIndexEntry[]): RegistryIndex => ({
  version: 1,
  issuedAt: 1_700_000_000_000,
  entries,
});

/** Writes a signed envelope and returns its path. */
async function writeIndex(
  index: RegistryIndex,
  privateKey: CryptoKey,
  pub: string,
): Promise<string> {
  const keyId = await keyFingerprint(pub);
  if (keyId === null) throw new Error("the test key does not fingerprint");
  const file = join(dir, "index.json");
  writeFileSync(
    file,
    JSON.stringify({
      format: "bokybot-registry-index/1",
      keyId,
      signature: await signIndex(privateKey, index),
      index,
    }),
  );
  return file;
}

/**
 * A refused install is atomic (M1): no directory, no lock entry, and no staging
 * leftovers. Checking the lock is what catches a place-before-check implementation,
 * where the directory removal alone still passes.
 */
async function landedNothing(name: string): Promise<void> {
  await expect(lstat(join(root, name))).rejects.toThrow();
  const lock = await readLock(root);
  if (!lock.ok) throw new Error("the lock could not be read");
  expect(lock.lock.skills[name]).toBeUndefined();
  expect(readdirSync(root).filter((n) => n.startsWith(".install-"))).toEqual(
    [],
  );
}

function writeFixtureSkill(name: string, extraFiles: Record<string, string>) {
  const src = join(dir, `src-${name}`);
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "SKILL.md"), FM(name));
  for (const [rel, content] of Object.entries(extraFiles)) {
    writeFileSync(join(src, rel), content);
  }
  return src;
}

describe("canonicalize", () => {
  test("sorts object keys so signing and verifying agree", () => {
    expect(canonicalize({ b: 1, a: [true, "x", null] })).toBe(
      '{"a":[true,"x",null],"b":1}',
    );
  });

  test.each([[undefined], [Number.NaN], [() => {}]])(
    "refuses a value with no canonical form (%s)",
    (value) => {
      expect(() => canonicalize({ v: value })).toThrow("cannot canonicalize");
    },
  );
});

describe("verifyRegistryEnvelope", () => {
  test("a signed index verifies", async () => {
    const { privateKey: pair, pub } = await testKey();
    const index = indexOf([entry("team-skill")]);
    const raw = {
      format: "bokybot-registry-index/1",
      keyId: await keyFingerprint(pub),
      signature: await signIndex(pair, index),
      index,
    };
    expect(await verifyRegistryEnvelope(raw, pub)).toEqual({
      ok: true,
      index,
    });
  });

  test("a tampered entry fails verification", async () => {
    const { privateKey: pair, pub } = await testKey();
    const index = indexOf([entry("team-skill")]);
    const raw = {
      format: "bokybot-registry-index/1",
      keyId: await keyFingerprint(pub),
      signature: await signIndex(pair, index),
      index: indexOf([
        entry("team-skill", { description: "A different description." }),
      ]),
    };
    const result = await verifyRegistryEnvelope(raw, pub);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("the registry index signature does not verify");
    }
  });

  test("an index signed by another key is refused", async () => {
    const project = await testKey();
    const attacker = await testKey();
    const index = indexOf([entry("team-skill")]);
    const raw = {
      format: "bokybot-registry-index/1",
      keyId: await keyFingerprint(attacker.pub),
      signature: await signIndex(attacker.privateKey, index),
      index,
    };
    const result = await verifyRegistryEnvelope(raw, project.pub);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe(
        "the registry index is not signed by the project key",
      );
    }
  });

  test("a duplicate name is refused before the signature matters", async () => {
    const { privateKey: pair, pub } = await testKey();
    const index = indexOf([entry("team-skill"), entry("team-skill")]);
    const raw = {
      format: "bokybot-registry-index/1",
      keyId: await keyFingerprint(pub),
      signature: await signIndex(pair, index),
      index,
    };
    const result = await verifyRegistryEnvelope(raw, pub);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("the registry index lists a name twice");
    }
  });
});

describe("loadRegistryIndex", () => {
  test("a missing file fails closed", async () => {
    const result = await loadRegistryIndex(join(dir, "missing.json"), "x");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("the registry index could not be read");
    }
  });

  test("an oversized file is refused without parsing", async () => {
    const { pub } = await testKey();
    const file = join(dir, "big.json");
    writeFileSync(file, " ".repeat(257 * 1024));
    const result = await loadRegistryIndex(file, pub);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("the registry index is over the size limit");
    }
  });

  test("starting the service on an unusable index throws", async () => {
    const storage = memoryStorage();
    await expect(
      createRegistryService({
        storage,
        skillsDir: root,
        skills: () => [],
        reload: async () => {},
        indexFile: join(dir, "missing.json"),
        publicKey: "x",
      }),
    ).rejects.toThrow("the registry index is unusable");
  });

  test("a git entry without a pin is refused before anything loads", async () => {
    const { privateKey, pub } = await testKey();
    const file = await writeIndex(
      indexOf([
        entry("team-skill", {
          source: { kind: "git", url: "https://git.example/team.git" },
        }),
      ]),
      privateKey,
      pub,
    );
    const storage = memoryStorage();
    await expect(
      createRegistryService({
        storage,
        skillsDir: root,
        skills: () => [],
        reload: async () => {},
        indexFile: file,
        publicKey: pub,
      }),
    ).rejects.toThrow("the registry index is unusable");
  });
});

// ── Service ───────────────────────────────────────────────────────────────────

type RegistryMethod = "registry.list" | "registry.install";
type Methods = typeof ClientToHub;

async function harness(opts: {
  entries: RegistryIndexEntry[];
  /** Writes the "cloned" tree for a git install. */
  clone?: (url: string, target: string) => void | Promise<void>;
}) {
  const { privateKey: pair, pub } = await testKey();
  const indexFile = await writeIndex(indexOf(opts.entries), pair, pub);
  const storage = memoryStorage();
  const owner = seedTenant(storage, "alice", "owner");
  const member = seedTenant(storage, "bob");
  let loaded = await loadSkills(root);
  let reloads = 0;
  const service = await createRegistryService({
    storage,
    skillsDir: root,
    skills: () => loaded.skills,
    reload: async () => {
      reloads += 1;
      loaded = await loadSkills(root);
    },
    isOwner: (userId: UserId) => userId === owner.user.id,
    indexFile,
    publicKey: pub,
    lookup: async () => ["93.184.216.34"],
    ...(opts.clone
      ? {
          runGit: async (url: string, target: string) => {
            await opts.clone?.(url, target);
          },
        }
      : {}),
    now: () => 1_700_000_000_000,
  });
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;

  async function call<M extends RegistryMethod>(
    userId: UserId,
    method: M,
    params: Parameters<Methods[M]["params"]["parse"]>[0],
  ) {
    const handler = service.handler.client.methods[method] as unknown as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    const result = await handler(
      conn(userId),
      ClientToHub[method].params.parse(params),
    );
    return ClientToHub[method].result.parse(result) as ReturnType<
      Methods[M]["result"]["parse"]
    >;
  }

  async function failure(fn: () => Promise<unknown>): Promise<RpcError> {
    try {
      await fn();
    } catch (e) {
      if (e instanceof RpcError) return e;
      throw e;
    }
    throw new Error("expected an RpcError");
  }

  return {
    service,
    storage,
    owner: owner.user.id,
    member: member.user.id,
    reloads: () => reloads,
    /** Re-reads the skills root after the test placed something directly. */
    rescan: async () => {
      loaded = await loadSkills(root);
    },
    call,
    failure,
  };
}

describe("registry.list", () => {
  test("entries report whether they are installed", async () => {
    const h = await harness({
      entries: [entry("team-skill"), entry("other-skill")],
    });
    // "team-skill" is on disk; "other-skill" is only in the index.
    const from = writeFixtureSkill("team-skill", {});
    const { installSkillFromDirectory } = await import("../skills/install.ts");
    const placed = await installSkillFromDirectory(from, root);
    expect(placed.ok).toBe(true);
    await h.rescan();

    const before = h.reloads();
    const { entries } = await h.call(h.owner, "registry.list", {});
    expect(h.reloads()).toBe(before);
    const team = entries.find((e) => e.name === "team-skill");
    const other = entries.find((e) => e.name === "other-skill");
    expect(team?.installed).toBe(true);
    expect(team?.updateAvailable).toBe(false);
    expect(other?.installed).toBe(false);
    expect(other?.updateAvailable).toBe(false);
  });

  test("an installed tree that misses the pin reads as an available update", async () => {
    const from = writeFixtureSkill("team-skill", {});
    const hashed = await treeHash(from);
    if (!hashed.ok) throw new Error("the fixture does not hash");
    const h = await harness({
      entries: [
        entry("team-skill", {
          source: { kind: "git", url: "https://git.example/team.git" },
          // Flip the pin: the disk tree no longer matches the index.
          hash: `sha256:${"0".repeat(64)}`,
        }),
      ],
    });
    const { installSkillFromDirectory } = await import("../skills/install.ts");
    expect((await installSkillFromDirectory(from, root)).ok).toBe(true);
    await h.rescan();
    const { entries } = await h.call(h.owner, "registry.list", {});
    expect(entries).toHaveLength(1);
    expect(entries[0]?.installed).toBe(true);
    expect(entries[0]?.updateAvailable).toBe(true);
  });
});

describe("registry.install", () => {
  test("the owner installs a bundled entry, and again idempotently", async () => {
    const { skills } = await listBundled();
    if (skills.length === 0 || skills[0] === undefined) {
      throw new Error("expected the Hub to bundle a starter skill");
    }
    const name = skills[0];
    const h = await harness({ entries: [entry(name)] });
    expect(await h.call(h.owner, "registry.install", { name })).toEqual({
      name,
    });
    expect(await h.call(h.owner, "registry.install", { name })).toEqual({
      name,
    });
    const { entries } = await h.call(h.owner, "registry.list", {});
    expect(entries.find((e) => e.name === name)?.installed).toBe(true);
    // Pinned as a bundled skill, like seeding does, not as a path on this host.
    const lock = await readLock(root);
    if (!lock.ok) throw new Error("the lock was not written");
    expect(lock.lock.skills[name]?.source).toEqual({ kind: "bundled" });
    const audit = h.storage.audit.list(h.owner, { limit: 10 });
    expect(audit.some((row) => row.kind === "registry.install")).toBe(true);
  });

  test("a member's install is refused and lands nothing", async () => {
    const h = await harness({ entries: [entry("team-skill")] });
    const err = await h.failure(() =>
      h.call(h.member, "registry.install", { name: "team-skill" }),
    );
    expect(err.code).toBe(ErrorCode.Forbidden);
    const { entries } = await h.call(h.owner, "registry.list", {});
    expect(entries.find((e) => e.name === "team-skill")?.installed).toBe(false);
    await landedNothing("team-skill");
  });

  test("an unknown name reads as not found", async () => {
    const h = await harness({ entries: [entry("team-skill")] });
    const err = await h.failure(() =>
      h.call(h.owner, "registry.install", { name: "missing-skill" }),
    );
    expect(err.code).toBe(ErrorCode.NotFound);
  });

  test("a plugin entry is not installable yet", async () => {
    const h = await harness({
      entries: [entry("some-channel", { kind: "plugin" })],
    });
    const err = await h.failure(() =>
      h.call(h.owner, "registry.install", { name: "some-channel" }),
    );
    expect(err.code).toBe(ErrorCode.Conflict);
  });

  test("a git entry clones, checks the pin and locks the source", async () => {
    const want = writeFixtureSkill("team-skill", {});
    const hashed = await treeHash(want);
    if (!hashed.ok) throw new Error("the fixture does not hash");
    const url = "https://git.example/team-skill.git";
    const h = await harness({
      entries: [
        entry("team-skill", {
          source: { kind: "git", url },
          hash: hashed.hash,
        }),
      ],
      clone: (_url, target) => {
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, "SKILL.md"), FM("team-skill"));
      },
    });
    expect(
      await h.call(h.owner, "registry.install", { name: "team-skill" }),
    ).toEqual({
      name: "team-skill",
    });
    const lock = await readLock(root);
    if (!lock.ok) throw new Error("the lock was not written");
    expect(lock.lock.skills["team-skill"]?.source).toEqual({
      kind: "git",
      url,
      commit: null,
    });
    expect(lock.lock.skills["team-skill"]?.hash).toBe(hashed.hash);
  });

  test("a repository holding another skill is refused and lands nothing", async () => {
    const h = await harness({
      entries: [
        entry("claimed-skill", {
          source: { kind: "git", url: "https://git.example/claimed.git" },
          hash: `sha256:${"0".repeat(64)}`,
        }),
      ],
      clone: (_url, target) => {
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, "SKILL.md"), FM("other-skill"));
      },
    });
    const err = await h.failure(() =>
      h.call(h.owner, "registry.install", { name: "claimed-skill" }),
    );
    expect(err.code).toBe(ErrorCode.Conflict);
    expect(err.message).toBe("the index entry does not match what was fetched");
    const { entries } = await h.call(h.owner, "registry.list", {});
    expect(entries.find((e) => e.name === "claimed-skill")?.installed).toBe(
      false,
    );
    await landedNothing("claimed-skill");
    await landedNothing("other-skill");
  });

  test("a tree that misses the pin is refused and lands nothing", async () => {
    const h = await harness({
      entries: [
        entry("team-skill", {
          source: { kind: "git", url: "https://git.example/team.git" },
          hash: `sha256:${"0".repeat(64)}`,
        }),
      ],
      clone: (_url, target) => {
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, "SKILL.md"), FM("team-skill"));
      },
    });
    const err = await h.failure(() =>
      h.call(h.owner, "registry.install", { name: "team-skill" }),
    );
    expect(err.code).toBe(ErrorCode.Conflict);
    const { entries } = await h.call(h.owner, "registry.list", {});
    expect(entries.find((e) => e.name === "team-skill")?.installed).toBe(false);
    await landedNothing("team-skill");
  });

  test("a failed fetch installs nothing", async () => {
    const h = await harness({
      entries: [
        entry("team-skill", {
          source: { kind: "git", url: "https://git.example/team.git" },
          hash: `sha256:${"0".repeat(64)}`,
        }),
      ],
      clone: () => {
        throw new Error("the network is down");
      },
    });
    const err = await h.failure(() =>
      h.call(h.owner, "registry.install", { name: "team-skill" }),
    );
    expect(err.code).toBe(ErrorCode.Internal);
    const { entries } = await h.call(h.owner, "registry.list", {});
    expect(entries.find((e) => e.name === "team-skill")?.installed).toBe(false);
    await landedNothing("team-skill");
  });

  test("confirming an installed tree that misses the pin is refused", async () => {
    const from = writeFixtureSkill("team-skill", {});
    const { installSkillFromDirectory } = await import("../skills/install.ts");
    expect((await installSkillFromDirectory(from, root)).ok).toBe(true);
    const h = await harness({
      entries: [
        entry("team-skill", {
          source: { kind: "git", url: "https://git.example/team.git" },
          hash: `sha256:${"0".repeat(64)}`,
        }),
      ],
    });
    await h.rescan();
    const err = await h.failure(() =>
      h.call(h.owner, "registry.install", { name: "team-skill" }),
    );
    expect(err.code).toBe(ErrorCode.Conflict);
    expect(err.message).toBe(
      "the installed skill does not match the index entry",
    );
    // A refused confirmation is not an install, so nothing is audited.
    expect(
      h.storage.audit
        .list(h.owner, { limit: 10 })
        .some((row) => row.kind === "registry.install"),
    ).toBe(false);
  });
});
