import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClientToHub,
  ErrorCode,
  RpcError,
  type SkillCuratorEntry,
  type SkillCuratorProposal,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import {
  createCurator,
  curatorProposalHash,
  DEFAULT_UNUSED_DAYS,
  MAX_PENDING_PROPOSALS,
  removedSkillNames,
} from "./curator.ts";
import { listBundled, seedBundledSkills } from "./install.ts";
import { loadSkills } from "./loader.ts";
import { readLock, treeHash, updateLock } from "./lock.ts";
import { skillReadTool } from "./tool.ts";

const { MockLlm, reply } = mockLlm;
const DAY = 24 * 60 * 60_000;

/** A review that answers with one fixed plan. */
const plan = (json: string) => [
  { when: () => true, turn: reply({ text: json }) },
];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const skillMd = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: Does ${name} work\n---\n${body}\n`;

/** Installs a skill the way the learning loop would: on disk, and pinned in the lock. */
async function installLearned(dir: string, name: string, md: string) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), md);
  const tree = await treeHash(join(dir, name));
  if (!tree.ok) throw new Error(tree.error);
  await updateLock(dir, (lock) => {
    lock.skills[name] = {
      source: { kind: "learned", runId: "run_learned001" },
      hash: tree.hash,
      installedAt: new Date(1_700_000_000_000).toISOString(),
    };
  });
}

/** A skill as the bundled seeding would leave it: pinned in the lock as `bundled`. */
async function installBundled(dir: string, name: string, md: string) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), md);
  const tree = await treeHash(join(dir, name));
  if (!tree.ok) throw new Error(tree.error);
  await updateLock(dir, (lock) => {
    lock.skills[name] = {
      source: { kind: "bundled" },
      hash: tree.hash,
      installedAt: new Date(1_700_000_000_000).toISOString(),
    };
  });
}

/** A hand-placed skill with no lock entry: the operator's own file. */
function installPlain(dir: string, name: string, md: string) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), md);
}

/** The lock's entry for one skill, or undefined. */
async function lockEntry(dir: string, name: string) {
  const read = await readLock(dir);
  return read.ok ? read.lock.skills[name] : undefined;
}

function setup(opts: { script?: mockLlm.Script; maxSkills?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "k03-"));
  dirs.push(dir);
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const ownerId = owner.user.id;
  // Only a bot with a model can draft: the review borrows one.
  storage.bots.update(ownerId, owner.bot.id, {
    model: { providerId: owner.provider.id, model: "m1" },
  });
  let loaded = {
    skills: [] as Awaited<ReturnType<typeof loadSkills>>["skills"],
  };
  const skills = () => loaded.skills;
  const reload = async () => {
    loaded = await loadSkills(
      dir,
      opts.maxSkills ? { maxSkills: opts.maxSkills } : {},
    );
  };
  // One model for the whole test, so a test can count what was asked of it.
  const llm = new MockLlm(opts.script ?? []);
  let clock = 1_700_000_000_000;
  const curator = createCurator({
    storage,
    skillsDir: dir,
    skills,
    reload,
    provider: () => ({ llm, model: "m" }),
    isOwner: (u) => u === ownerId,
    ownerUserId: ownerId,
    logger: silentLogger,
    intervalMs: 0,
    now: () => clock,
  });
  const methods = curator.handler.client?.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => unknown
  >;
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
  /** Calls a method the way the wire would: params parsed in, result parsed out. */
  const call = (userId: UserId) => async (method: string, params: unknown) => {
    const def = ClientToHub[method as keyof typeof ClientToHub];
    const handler = methods[method];
    if (!handler) throw new Error(`no handler for ${method}`);
    const result = await handler(conn(userId), def.params.parse(params));
    return def.result.parse(result);
  };
  const asOwner = call(ownerId);
  const asMember = call(member.user.id);
  const status = async () =>
    (await asOwner("skill.curatorStatus", {})) as unknown as {
      skills: SkillCuratorEntry[];
    };
  const entryNamed = async (name: string) => {
    const { skills } = await status();
    return skills.find((s) => s.name === name);
  };
  const proposals = async () =>
    (await asOwner("skill.curatorProposals", {})) as unknown as {
      proposals: SkillCuratorProposal[];
    };
  const failure = async (p: unknown) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof RpcError) return e;
      throw e;
    }
    return null;
  };
  const enabled = (opts2?: {
    unusedDays?: number;
    reviewEnabled?: boolean;
    includeInstalled?: boolean;
    includeBundled?: boolean;
  }) =>
    asOwner("skill.setCuratorConfig", {
      config: {
        enabled: true,
        unusedDays: opts2?.unusedDays ?? DEFAULT_UNUSED_DAYS,
        reviewEnabled: opts2?.reviewEnabled ?? false,
        includeInstalled: opts2?.includeInstalled ?? false,
        includeBundled: opts2?.includeBundled ?? false,
      },
    });
  /** Approves a proposal as shown; resolves to the RpcError, or null if it was applied. */
  const approve = (p: { id: string; hash: string }) =>
    failure(
      asOwner("skill.approveCuratorProposal", {
        proposalId: p.id,
        hash: p.hash,
      }),
    );
  /** The one proposal a review left, or a failed test. */
  const only = async () => {
    const listed = (await proposals()).proposals;
    expect(listed).toHaveLength(1);
    const p = listed[0];
    if (!p) throw new Error("no proposal was drafted");
    return p;
  };
  return {
    dir,
    storage,
    owner,
    member,
    ownerId,
    curator,
    skills,
    reload,
    asOwner,
    asMember,
    status,
    entryNamed,
    proposals,
    failure,
    enabled,
    approve,
    only,
    llm,
    advance: (ms: number) => {
      clock += ms;
    },
    readTool: skillReadTool({ skills, recordUse: (n) => curator.recordUse(n) }),
  };
}

describe("K-03 counting use", () => {
  test("a read the tool returns bumps the count, and one it refuses does not", async () => {
    const s = setup();
    await installLearned(
      s.dir,
      "disk-check",
      skillMd("disk-check", "Run df -h."),
    );
    await s.reload();
    s.storage.bots.update(s.ownerId, s.owner.bot.id, {
      skills: ["disk-check"],
    });
    const bot = s.storage.bots.get(s.ownerId, s.owner.bot.id);
    const ctx = {
      bot: { id: s.owner.bot.id, skills: bot?.skills ?? [] },
      callId: "call_0000000001",
      deviceId: s.owner.device.id,
      risk: "read",
      signal: new AbortController().signal,
      progress: () => {},
    } as never;

    await s.readTool.run({ name: "disk-check" }, ctx);
    await s.readTool.run({ name: "disk-check" }, ctx);
    expect((await s.entryNamed("disk-check"))?.useCount).toBe(2);

    // A skill the bot does not enable reads the same as a missing one, and counts nothing.
    await s.readTool.run({ name: "no-such-skill" }, ctx);
    expect((await s.entryNamed("disk-check"))?.useCount).toBe(2);
    expect(await s.entryNamed("no-such-skill")).toBeUndefined();
  });
});

describe("K-03 disabling what goes stale", () => {
  test("a learned skill nobody read for unusedDays stops being offered, and comes back", async () => {
    const s = setup();
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await s.reload();
    await s.enabled();
    s.storage.bots.update(s.ownerId, s.owner.bot.id, { skills: ["stale"] });

    s.advance((DEFAULT_UNUSED_DAYS + 1) * DAY);
    await s.curator.runOnce();

    expect(s.storage.bots.get(s.ownerId, s.owner.bot.id)?.skills).toEqual([]);
    expect((await s.entryNamed("stale"))?.disabled).toBe(true);
    // Nothing is deleted: the files are exactly where they were.
    expect(existsSync(join(s.dir, "stale", "SKILL.md"))).toBe(true);
    expect((await lockEntry(s.dir, "stale"))?.hash).toBeDefined();

    const restored = (await s.asOwner("skill.restoreSkill", {
      name: "stale",
    })) as { entry: SkillCuratorEntry };
    expect(restored.entry.disabled).toBe(false);
    expect(s.storage.bots.get(s.ownerId, s.owner.bot.id)?.skills).toEqual([
      "stale",
    ]);
  });

  test("an archived bot loses a disabled skill too, so unarchiving it doesn't bring the skill back", async () => {
    const s = setup();
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await s.reload();
    await s.enabled();
    s.storage.bots.update(s.ownerId, s.owner.bot.id, {
      skills: ["stale"],
      archivedAt: 1,
    });

    s.advance((DEFAULT_UNUSED_DAYS + 1) * DAY);
    await s.curator.runOnce();

    expect(s.storage.bots.get(s.ownerId, s.owner.bot.id)?.skills).toEqual([]);
    await s.asOwner("skill.restoreSkill", { name: "stale" });
    expect(s.storage.bots.get(s.ownerId, s.owner.bot.id)?.skills).toEqual([
      "stale",
    ]);
  });

  test("a restore is not undone by the very next sweep", async () => {
    const s = setup();
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await s.reload();
    await s.enabled();
    s.storage.bots.update(s.ownerId, s.owner.bot.id, { skills: ["stale"] });
    s.advance((DEFAULT_UNUSED_DAYS + 1) * DAY);
    await s.curator.runOnce();
    expect((await s.entryNamed("stale"))?.disabled).toBe(true);

    await s.asOwner("skill.restoreSkill", { name: "stale" });
    await s.curator.runOnce();

    expect((await s.entryNamed("stale"))?.disabled).toBe(false);
    expect(s.storage.bots.get(s.ownerId, s.owner.bot.id)?.skills).toEqual([
      "stale",
    ]);
  });

  test("a pinned skill is never disabled, however stale", async () => {
    const s = setup();
    await installLearned(s.dir, "pinned", skillMd("pinned", "Old work."));
    await s.reload();
    await s.asOwner("skill.setSkillPinned", { name: "pinned", pinned: true });
    await s.enabled();
    s.storage.bots.update(s.ownerId, s.owner.bot.id, { skills: ["pinned"] });

    s.advance(400 * DAY);
    await s.curator.runOnce();

    expect(s.storage.bots.get(s.ownerId, s.owner.bot.id)?.skills).toEqual([
      "pinned",
    ]);
    expect((await s.entryNamed("pinned"))?.disabled).toBe(false);
    expect((await s.entryNamed("pinned"))?.wouldDisable).toBe(false);
  });

  test("a skill the owner never opted in is left alone", async () => {
    const s = setup();
    installPlain(s.dir, "mine", skillMd("mine", "My own notes."));
    await s.reload();
    await s.enabled();

    s.advance(400 * DAY);
    await s.curator.runOnce();

    expect((await s.entryNamed("mine"))?.source).toBe("directory");
    expect((await s.entryNamed("mine"))?.disabled).toBe(false);
    expect((await s.entryNamed("mine"))?.wouldDisable).toBe(false);
    expect(existsSync(join(s.dir, "mine", "SKILL.md"))).toBe(true);
  });

  test("with the curator switched off nothing changes", async () => {
    const s = setup();
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await s.reload();
    await s.asOwner("skill.setCuratorConfig", {
      config: {
        enabled: false,
        unusedDays: 1,
        reviewEnabled: false,
        includeInstalled: false,
        includeBundled: false,
      },
    });
    s.storage.bots.update(s.ownerId, s.owner.bot.id, { skills: ["stale"] });

    s.advance(400 * DAY);
    await s.curator.runOnce();

    expect((await s.entryNamed("stale"))?.disabled).toBe(false);
    expect(s.storage.bots.get(s.ownerId, s.owner.bot.id)?.skills).toEqual([
      "stale",
    ]);
  });

  test("unusedDays of one disables what a day's passing would", async () => {
    const s = setup();
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await s.reload();
    await s.enabled({ unusedDays: 1 });

    s.advance(2 * DAY);
    await s.curator.runOnce();

    expect((await s.entryNamed("stale"))?.disabled).toBe(true);
  });
});

describe("K-03 who may look", () => {
  test("only the owner sees the library or changes it", async () => {
    const s = setup();
    await installLearned(
      s.dir,
      "disk-check",
      skillMd("disk-check", "Run df -h."),
    );
    await s.reload();

    expect(
      await s.failure(s.asMember("skill.curatorStatus", {})),
    ).toMatchObject({
      code: ErrorCode.Forbidden,
    });
    expect(
      await s.failure(
        s.asMember("skill.setSkillPinned", {
          name: "disk-check",
          pinned: true,
        }),
      ),
    ).toMatchObject({ code: ErrorCode.Forbidden });
    expect(
      await s.failure(s.asMember("skill.restoreSkill", { name: "disk-check" })),
    ).toMatchObject({ code: ErrorCode.Forbidden });
    expect(
      await s.failure(
        s.asMember("skill.setCuratorConfig", {
          config: {
            enabled: true,
            unusedDays: 1,
            reviewEnabled: false,
            includeInstalled: false,
            includeBundled: false,
          },
        }),
      ),
    ).toMatchObject({ code: ErrorCode.Forbidden });
  });
});

describe("K-03 the review", () => {
  test("it drafts a removal, and applying it deletes the skill nobody approved by hand", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"stale","sources":["stale"],"reason":"superseded by the newer skill"}]',
      ),
    });
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await installLearned(s.dir, "other", skillMd("other", "Unrelated work."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    s.storage.bots.update(s.ownerId, s.owner.bot.id, { skills: ["stale"] });

    await s.curator.runOnce();

    const { proposals } = await s.proposals();
    expect(proposals).toHaveLength(1);
    const proposal = proposals[0];
    if (!proposal) throw new Error("no proposal was drafted");
    expect(proposal.kind).toBe("remove");
    expect(proposal.name).toBe("stale");
    expect(proposal.sources).toEqual(["stale"]);
    expect(proposal.content).toBe("");
    // What the drafting model read was skill text, so the proposal says so.
    expect(proposal.tainted).toBe(true);
    expect(proposal.taintSources).toContain("skill");

    // It changes nothing on its own.
    expect(existsSync(join(s.dir, "stale", "SKILL.md"))).toBe(true);

    const applied = (await s.asOwner("skill.approveCuratorProposal", {
      proposalId: proposal.id,
      hash: proposal.hash,
    })) as { applied: string[] };
    expect(applied.applied).toEqual(["stale"]);
    expect(existsSync(join(s.dir, "stale", "SKILL.md"))).toBe(false);
    expect(await lockEntry(s.dir, "stale")).toBeUndefined();
    expect(s.storage.bots.get(s.ownerId, s.owner.bot.id)?.skills).toEqual([]);
    expect((await s.proposals()).proposals).toHaveLength(0);
    // The other skill is untouched.
    expect(existsSync(join(s.dir, "other", "SKILL.md"))).toBe(true);
  });

  test("the hash has to be the one shown", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"stale","sources":["stale"],"reason":"superseded entirely"}]',
      ),
    });
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await installLearned(s.dir, "keeper", skillMd("keeper", "Still in use."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    await s.curator.runOnce();
    const { proposals } = await s.proposals();
    const proposal = proposals[0];
    if (!proposal) throw new Error("no proposal was drafted");

    expect(
      await s.failure(
        s.asOwner("skill.approveCuratorProposal", {
          proposalId: proposal.id,
          hash: "b".repeat(64),
        }),
      ),
    ).toMatchObject({ code: ErrorCode.InvalidParams });
    expect(
      await s.failure(
        s.asOwner("skill.approveCuratorProposal", {
          proposalId: "skc_0123456789ab",
          hash: proposal.hash,
        }),
      ),
    ).toMatchObject({ code: ErrorCode.NotFound });
    // Still there: a refused change changed nothing.
    expect(existsSync(join(s.dir, "stale", "SKILL.md"))).toBe(true);
  });

  test("a merge folds the sources into one skill and re-points the bots", async () => {
    const merged = skillMd(
      "disk-use",
      "1. Run df -h.\n2. Report anything over 90%.",
    );
    const s = setup({
      script: [
        {
          when: () => true,
          turn: reply({
            text: '[{"op":"merge","name":"disk-use","sources":["disk-check","disk-health"],"reason":"both check disk use"}]',
          }),
        },
        { when: () => true, turn: reply({ text: merged }) },
      ],
    });
    await installLearned(
      s.dir,
      "disk-check",
      skillMd("disk-check", "Run df -h."),
    );
    await installLearned(
      s.dir,
      "disk-health",
      skillMd("disk-health", "Run df -h then du -sh."),
    );
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    s.storage.bots.update(s.ownerId, s.owner.bot.id, {
      skills: ["disk-check", "disk-health"],
    });

    await s.curator.runOnce();

    const { proposals } = await s.proposals();
    const proposal = proposals[0];
    if (!proposal) throw new Error("no proposal was drafted");
    expect(proposal.kind).toBe("merge");
    expect(proposal.name).toBe("disk-use");
    expect(proposal.sources).toEqual(["disk-check", "disk-health"]);
    expect(proposal.content).toBe(merged);

    const applied = (await s.asOwner("skill.approveCuratorProposal", {
      proposalId: proposal.id,
      hash: proposal.hash,
    })) as { applied: string[] };
    expect(applied.applied).toEqual(["disk-use", "disk-check", "disk-health"]);
    expect(readFileSync(join(s.dir, "disk-use", "SKILL.md"), "utf8")).toBe(
      merged,
    );
    expect(existsSync(join(s.dir, "disk-check"))).toBe(false);
    expect(existsSync(join(s.dir, "disk-health"))).toBe(false);
    const entry = await lockEntry(s.dir, "disk-use");
    expect(entry?.source.kind).toBe("learned");
    expect(entry?.hash).toMatch(/^sha256:/);
    expect(await lockEntry(s.dir, "disk-check")).toBeUndefined();
    expect(await lockEntry(s.dir, "disk-health")).toBeUndefined();
    // One skill, once, on the bot that had both.
    expect(s.storage.bots.get(s.ownerId, s.owner.bot.id)?.skills).toEqual([
      "disk-use",
    ]);
    await s.reload();
    expect(s.skills().map((x) => x.name)).toEqual(["disk-use"]);
  });

  test("a skill changed after the proposal was made is refused", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"stale","sources":["stale"],"reason":"superseded entirely"}]',
      ),
    });
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await installLearned(s.dir, "keeper", skillMd("keeper", "Still in use."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    await s.curator.runOnce();
    const { proposals } = await s.proposals();
    const proposal = proposals[0];
    if (!proposal) throw new Error("no proposal was drafted");

    // Someone edits the skill after the review read it.
    writeFileSync(
      join(s.dir, "stale", "SKILL.md"),
      skillMd("stale", "New work."),
    );

    expect(
      await s.failure(
        s.asOwner("skill.approveCuratorProposal", {
          proposalId: proposal.id,
          hash: proposal.hash,
        }),
      ),
    ).toMatchObject({ code: ErrorCode.Conflict });
    expect(readFileSync(join(s.dir, "stale", "SKILL.md"), "utf8")).toBe(
      skillMd("stale", "New work."),
    );
  });

  test("nothing is proposed for a skill the reviewer was asked to keep", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"disk-check","sources":["disk-check"],"reason":"please keep me"}]',
      ),
    });
    await installLearned(
      s.dir,
      "disk-check",
      skillMd("disk-check", "Run df -h."),
    );
    // Two other candidates, so the review really asks the model and the plan reaches the
    // draft-time check: with fewer than two the review returns before any plan exists.
    await installLearned(s.dir, "other", skillMd("other", "Unrelated."));
    await installLearned(s.dir, "another", skillMd("another", "Unrelated."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    await s.asOwner("skill.setSkillPinned", {
      name: "disk-check",
      pinned: true,
    });

    await s.curator.runOnce();

    expect(s.llm.requests).toHaveLength(1);
    expect((await s.proposals()).proposals).toHaveLength(0);
    expect(existsSync(join(s.dir, "disk-check", "SKILL.md"))).toBe(true);
  });

  test("a plan naming a skill that is not installed is dropped", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"ghost","sources":["ghost"],"reason":"nothing is installed"}]',
      ),
    });
    await installLearned(
      s.dir,
      "disk-check",
      skillMd("disk-check", "Run df -h."),
    );
    await s.reload();
    await s.enabled({ reviewEnabled: true });

    await s.curator.runOnce();

    expect((await s.proposals()).proposals).toHaveLength(0);
  });

  test("a merge whose target name a third skill already has is dropped", async () => {
    const s = setup({
      script: [
        {
          when: () => true,
          turn: reply({
            text: '[{"op":"merge","name":"third","sources":["disk-check","disk-health"],"reason":"both do the same"}]',
          }),
        },
        {
          when: () => true,
          turn: reply({ text: skillMd("third", "Merged.") }),
        },
      ],
    });
    await installLearned(
      s.dir,
      "disk-check",
      skillMd("disk-check", "Run df -h."),
    );
    await installLearned(
      s.dir,
      "disk-health",
      skillMd("disk-health", "Run df -h too."),
    );
    await installLearned(s.dir, "third", skillMd("third", "Unrelated."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });

    await s.curator.runOnce();

    expect((await s.proposals()).proposals).toHaveLength(0);
    expect(readFileSync(join(s.dir, "third", "SKILL.md"), "utf8")).toBe(
      skillMd("third", "Unrelated."),
    );
  });

  test("with one skill installed there is nothing to review", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"only","sources":["only"],"reason":"nothing to compare to"}]',
      ),
    });
    await installLearned(s.dir, "only", skillMd("only", "Run df -h."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });

    await s.curator.runOnce();

    expect((await s.proposals()).proposals).toHaveLength(0);
  });

  test("a reply that is not a plan is dropped", async () => {
    const s = setup({ script: plan("I would keep everything as it is.") });
    await installLearned(
      s.dir,
      "disk-check",
      skillMd("disk-check", "Run df -h."),
    );
    await installLearned(
      s.dir,
      "disk-health",
      skillMd("disk-health", "Run df -h."),
    );
    await s.reload();
    await s.enabled({ reviewEnabled: true });

    await s.curator.runOnce();

    expect((await s.proposals()).proposals).toHaveLength(0);
  });
});

describe("K-03 rejecting", () => {
  test("a rejected proposal is gone, and an unknown one reports false", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"stale","sources":["stale"],"reason":"superseded entirely"}]',
      ),
    });
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await installLearned(s.dir, "other", skillMd("other", "Unrelated."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    await s.curator.runOnce();
    const { proposals } = await s.proposals();
    expect(proposals).toHaveLength(1);

    const dropped = (await s.asOwner("skill.rejectCuratorProposal", {
      proposalId: (proposals[0] as SkillCuratorProposal).id,
    })) as { rejected: boolean };
    expect(dropped.rejected).toBe(true);
    expect((await s.proposals()).proposals).toHaveLength(0);
    // Rejecting changes nothing on disk either.
    expect(existsSync(join(s.dir, "stale", "SKILL.md"))).toBe(true);

    const unknown = (await s.asOwner("skill.rejectCuratorProposal", {
      proposalId: "skc_0123456789ab",
    })) as { rejected: boolean };
    expect(unknown.rejected).toBe(false);
  });
});

/** A plan, then a merged SKILL.md for each merge in it. */
const planThenMerge = (json: string, ...merged: string[]) => [
  { when: () => true, turn: reply({ text: json }) },
  ...merged.map((text) => ({ when: () => true, turn: reply({ text }) })),
];

describe("K-03 pins and opt-ins hold at approval, not only when drafted (review M1)", () => {
  test("a merge plan that would fold a pinned skill away is never drafted", async () => {
    const s = setup({
      script: planThenMerge(
        '[{"op":"merge","name":"disk-check","sources":["disk-check","guarded"],"reason":"both check disks"}]',
        skillMd("disk-check", "Merged."),
      ),
    });
    await installLearned(s.dir, "disk-check", skillMd("disk-check", "df -h."));
    await installLearned(s.dir, "guarded", skillMd("guarded", "Keep me."));
    await installLearned(s.dir, "other", skillMd("other", "Unrelated."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    await s.asOwner("skill.setSkillPinned", { name: "guarded", pinned: true });

    await s.curator.runOnce();

    expect((await s.proposals()).proposals).toHaveLength(0);
    // The plan was asked for; the merge never was.
    expect(s.llm.requests).toHaveLength(1);
    expect(readFileSync(join(s.dir, "guarded", "SKILL.md"), "utf8")).toBe(
      skillMd("guarded", "Keep me."),
    );
  });

  test("a skill pinned after its removal was drafted is not deleted when the owner approves", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"stale","sources":["stale"],"reason":"superseded by another skill"}]',
      ),
    });
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await installLearned(s.dir, "other", skillMd("other", "Unrelated."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    await s.curator.runOnce();
    const proposal = await s.only();

    await s.asOwner("skill.setSkillPinned", { name: "stale", pinned: true });

    expect(await s.approve(proposal)).toMatchObject({
      code: ErrorCode.Conflict,
    });
    expect(existsSync(join(s.dir, "stale", "SKILL.md"))).toBe(true);
    expect(await lockEntry(s.dir, "stale")).toBeDefined();
  });

  test("a skill pinned after a merge was drafted is not folded away when the owner approves", async () => {
    const s = setup({
      script: planThenMerge(
        '[{"op":"merge","name":"disk-use","sources":["disk-check","guarded"],"reason":"both check disks"}]',
        skillMd("disk-use", "1. Run df -h."),
      ),
    });
    await installLearned(s.dir, "disk-check", skillMd("disk-check", "df -h."));
    await installLearned(s.dir, "guarded", skillMd("guarded", "Keep me."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    await s.curator.runOnce();
    const proposal = await s.only();

    await s.asOwner("skill.setSkillPinned", { name: "guarded", pinned: true });

    expect(await s.approve(proposal)).toMatchObject({
      code: ErrorCode.Conflict,
    });
    expect(existsSync(join(s.dir, "guarded", "SKILL.md"))).toBe(true);
    expect(existsSync(join(s.dir, "disk-check", "SKILL.md"))).toBe(true);
    expect(existsSync(join(s.dir, "disk-use"))).toBe(false);
    expect(await lockEntry(s.dir, "disk-use")).toBeUndefined();
  });

  test("with both opt-ins off, a bundled or installed skill is never proposed", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"shipped","sources":["shipped"],"reason":"redundant with mine"},' +
          '{"op":"remove","name":"mine","sources":["mine"],"reason":"redundant with shipped"}]',
      ),
    });
    await installBundled(s.dir, "shipped", skillMd("shipped", "Ours."));
    installPlain(s.dir, "mine", skillMd("mine", "The operator's."));
    await installLearned(s.dir, "a-learned", skillMd("a-learned", "x"));
    // A second learned skill, so the plan is asked for and reaches the draft-time check.
    await installLearned(s.dir, "b-learned", skillMd("b-learned", "y"));
    await s.reload();
    await s.enabled({ reviewEnabled: true });

    await s.curator.runOnce();

    expect(s.llm.requests).toHaveLength(1);
    expect((await s.proposals()).proposals).toHaveLength(0);
  });

  test("an opt-in withdrawn after a removal was drafted refuses the approval", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"shipped","sources":["shipped"],"reason":"redundant with the learned one"}]',
      ),
    });
    await installBundled(s.dir, "shipped", skillMd("shipped", "Ours."));
    await installLearned(s.dir, "learned", skillMd("learned", "Mine."));
    await s.reload();
    await s.enabled({ reviewEnabled: true, includeBundled: true });
    await s.curator.runOnce();
    const proposal = await s.only();

    await s.enabled({ reviewEnabled: true, includeBundled: false });

    expect(await s.approve(proposal)).toMatchObject({
      code: ErrorCode.Conflict,
    });
    expect(existsSync(join(s.dir, "shipped", "SKILL.md"))).toBe(true);
  });

  test("a skill the sweep disabled after its removal was drafted is kept, never deleted", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"stale","sources":["stale"],"reason":"superseded by another skill"}]',
      ),
    });
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await installLearned(s.dir, "other", skillMd("other", "Unrelated."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    await s.curator.runOnce();
    const proposal = await s.only();

    s.advance((DEFAULT_UNUSED_DAYS + 1) * DAY);
    await s.curator.runOnce();
    expect((await s.entryNamed("stale"))?.disabled).toBe(true);

    expect(await s.approve(proposal)).toMatchObject({
      code: ErrorCode.Conflict,
    });
    expect(existsSync(join(s.dir, "stale", "SKILL.md"))).toBe(true);
  });
});

describe("K-03 review fixes", () => {
  test("a real-sized merge is drafted whole, not dropped at 2 KiB (M2)", async () => {
    const steps = Array.from(
      { length: 60 },
      (_, i) => `${i + 1}. Check the disk, note its use, and compare it.`,
    ).join("\n");
    const merged = skillMd("disk-use", steps);
    expect(merged.length).toBeGreaterThan(3000);
    const s = setup({
      script: planThenMerge(
        '[{"op":"merge","name":"disk-use","sources":["disk-check","disk-health"],"reason":"both check disks"}]',
        merged,
      ),
    });
    await installLearned(s.dir, "disk-check", skillMd("disk-check", "df -h."));
    await installLearned(s.dir, "disk-health", skillMd("disk-health", "du."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });

    await s.curator.runOnce();

    expect((await s.only()).content).toBe(merged);
  });

  test("a merge longer than a SKILL.md may be is still dropped (M2)", async () => {
    const huge = skillMd("disk-use", "x".repeat(40 * 1024));
    const s = setup({
      script: planThenMerge(
        '[{"op":"merge","name":"disk-use","sources":["disk-check","disk-health"],"reason":"both check disks"}]',
        huge,
      ),
    });
    await installLearned(s.dir, "disk-check", skillMd("disk-check", "df -h."));
    await installLearned(s.dir, "disk-health", skillMd("disk-health", "du."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });

    await s.curator.runOnce();

    expect((await s.proposals()).proposals).toHaveLength(0);
  });

  test("the hash covers kind, name and sources, so one removal's hash can't approve another (L1)", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"one","sources":["one"],"reason":"redundant with three"},' +
          '{"op":"remove","name":"two","sources":["two"],"reason":"redundant with three"}]',
      ),
    });
    for (const n of ["one", "two", "three"]) {
      await installLearned(s.dir, n, skillMd(n, `${n} work.`));
    }
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    await s.curator.runOnce();

    const { proposals } = await s.proposals();
    const one = proposals.find((p) => p.name === "one");
    const two = proposals.find((p) => p.name === "two");
    if (!one || !two) throw new Error("both removals should be drafted");
    expect(one.hash).not.toBe(two.hash);
    expect(one.hash).toBe(
      curatorProposalHash({
        kind: "remove",
        name: "one",
        sources: ["one"],
        content: "",
      }),
    );

    expect(await s.approve({ id: two.id, hash: one.hash })).toMatchObject({
      code: ErrorCode.InvalidParams,
    });
    expect(existsSync(join(s.dir, "two", "SKILL.md"))).toBe(true);

    // A stored row whose sources were changed after it was shown no longer matches its hash.
    s.storage.db
      .query("UPDATE skill_curator_proposals SET sources = ? WHERE id = ?")
      .run('["three"]', one.id);
    expect(await s.approve(one)).toMatchObject({
      code: ErrorCode.InvalidParams,
    });
    expect(existsSync(join(s.dir, "three", "SKILL.md"))).toBe(true);
  });

  test(`past ${MAX_PENDING_PROPOSALS} pending proposals the review drafts nothing and asks the model nothing (L2)`, async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"stale","sources":["stale"],"reason":"superseded by another skill"}]',
      ),
    });
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await installLearned(s.dir, "other", skillMd("other", "Unrelated."));
    await s.reload();
    await s.enabled({ reviewEnabled: true });
    for (let i = 0; i < MAX_PENDING_PROPOSALS; i++) {
      s.storage.db
        .query(
          `INSERT INTO skill_curator_proposals (id, user_id, kind, name, sources, description,
             content, hash, base_hashes, diff, created_at)
           VALUES (?, ?, 'remove', ?, ?, 'an older proposal', '', ?, '{}', NULL, ?)`,
        )
        .run(
          `skc_pending${String(i).padStart(4, "0")}`,
          s.ownerId,
          `old-${i}`,
          JSON.stringify([`old-${i}`]),
          "c".repeat(64),
          i,
        );
    }

    await s.curator.runOnce();

    expect(s.llm.requests).toHaveLength(0);
    const { proposals } = await s.proposals();
    expect(proposals).toHaveLength(MAX_PENDING_PROPOSALS);
    expect(proposals.some((p) => p.name === "stale")).toBe(false);
  });

  test("twenty merges at the size caps still list, within one frame (L2)", async () => {
    const s = setup();
    const content = skillMd("big", "y".repeat(32 * 1024 - 64));
    for (let i = 0; i < MAX_PENDING_PROPOSALS; i++) {
      s.storage.db
        .query(
          `INSERT INTO skill_curator_proposals (id, user_id, kind, name, sources, description,
             content, hash, base_hashes, diff, created_at)
           VALUES (?, ?, 'merge', ?, '["a","b"]', 'a big merge', ?, ?, '{}', ?, ?)`,
        )
        .run(
          `skc_bigmerge${String(i).padStart(4, "0")}`,
          s.ownerId,
          `big-${i}`,
          content,
          "d".repeat(64),
          "z".repeat(64 * 1024 - 1),
          i,
        );
    }
    const listed = await s.proposals();
    expect(listed.proposals.length).toBeGreaterThan(0);
    expect(listed.proposals.length).toBeLessThan(MAX_PENDING_PROPOSALS);
    // Newest first, so what is left out is the oldest.
    expect(listed.proposals[0]?.name).toBe(`big-${MAX_PENDING_PROPOSALS - 1}`);
    expect(Buffer.byteLength(JSON.stringify(listed))).toBeLessThan(
      1024 * 1024 - 4096,
    );
  });

  test("a merged skill is learned, from its proposal, whatever the sources were (L3)", async () => {
    const merged = skillMd("disk-use", "1. Run df -h.");
    const s = setup({
      script: planThenMerge(
        '[{"op":"merge","name":"disk-use","sources":["disk-check","disk-health"],"reason":"both check disks"}]',
        merged,
      ),
    });
    await installBundled(s.dir, "disk-check", skillMd("disk-check", "df."));
    await installBundled(s.dir, "disk-health", skillMd("disk-health", "du."));
    await s.reload();
    await s.enabled({ reviewEnabled: true, includeBundled: true });
    await s.curator.runOnce();
    const proposal = await s.only();

    expect(await s.approve(proposal)).toBeNull();

    expect((await lockEntry(s.dir, "disk-use"))?.source).toEqual({
      kind: "learned",
      proposalId: proposal.id,
    });
    // And the lock that says so still loads.
    await s.reload();
    expect(s.skills().map((x) => x.name)).toEqual(["disk-use"]);
  });

  test("a bundled skill the owner removed is not seeded again at the next start (L4)", async () => {
    const { skills: bundled } = await listBundled();
    const [gone, kept] = bundled;
    if (!gone || !kept) throw new Error("the Hub ships at least two skills");
    const s = setup({
      script: plan(
        `[{"op":"remove","name":"${gone}","sources":["${gone}"],"reason":"the owner has a better one"}]`,
      ),
    });
    await seedBundledSkills(s.dir);
    await s.reload();
    await s.enabled({ reviewEnabled: true, includeBundled: true });
    await s.curator.runOnce();
    expect(await s.approve(await s.only())).toBeNull();
    expect(existsSync(join(s.dir, gone))).toBe(false);

    // What assemble.ts does at startup.
    const again = await seedBundledSkills(s.dir, {
      skip: removedSkillNames(s.storage.db),
    });
    expect(again.installed).not.toContain(gone);
    expect(existsSync(join(s.dir, gone))).toBe(false);
    expect(existsSync(join(s.dir, kept))).toBe(true);

    // Installing it again on purpose (the registry) brings it back for good.
    await seedBundledSkills(s.dir);
    await s.reload();
    await s.status();
    expect(removedSkillNames(s.storage.db).has(gone)).toBe(false);
  });

  test("the review is off until the owner turns it on, so no skill text reaches a provider (L5)", async () => {
    const s = setup({
      script: plan(
        '[{"op":"remove","name":"stale","sources":["stale"],"reason":"superseded by another skill"}]',
      ),
    });
    await installLearned(s.dir, "stale", skillMd("stale", "Old work."));
    await installLearned(s.dir, "other", skillMd("other", "Unrelated."));
    await s.reload();

    await s.curator.runOnce();

    expect(s.llm.requests).toHaveLength(0);
    expect((await s.proposals()).proposals).toHaveLength(0);
    const { config } = (await s.asOwner("skill.curatorStatus", {})) as {
      config: { reviewEnabled: boolean };
    };
    expect(config.reviewEnabled).toBe(false);
  });

  test("a library larger than the list cap still answers curatorStatus", async () => {
    const s = setup({ maxSkills: 300 });
    for (let i = 0; i < 270; i++) {
      installPlain(s.dir, `skill-${i}`, skillMd(`skill-${i}`, "Work."));
    }
    await s.reload();
    expect(s.skills().length).toBe(270);
    const { skills } = await s.status();
    expect(skills).toHaveLength(256);
  });
});
