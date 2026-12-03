/**
 * H-89: the janitor's own tests.
 *
 * The worktrees here are real git worktrees in a temp directory, so the janitor reads
 * what git actually wrote (a `.git` file, a `HEAD`, a loose ref) rather than a fixture
 * that agrees with it. The card the janitor reads is the one the board knows.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CardColumn,
  type CardId,
  newId,
  type Project,
  type UserId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { projectsRepo } from "../projects/repo.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { captureLogs } from "../testing.ts";
import type { DiskUsage } from "./disk.ts";
import { createJanitor, type JanitorService } from "./service.ts";

const DAY = 24 * 60 * 60_000;

/** A git call in a temp repository. */
function git(cwd: string, ...args: string[]): void {
  const run = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "bokybot-hub",
      GIT_AUTHOR_EMAIL: "hub@localhost",
      GIT_COMMITTER_NAME: "bokybot-hub",
      GIT_COMMITTER_EMAIL: "hub@localhost",
    },
  });
  if (!run.success) {
    throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  }
}

interface Fixture {
  janitor: JanitorService;
  owner: UserId;
  project: Project;
  roots: { worktrees: string; caches: string; builds: string };
  dir: string;
  /** A card on the board, in the column asked for. */
  card: (column: CardColumn) => CardId;
  /** A real git worktree on `card/<card id>`, in the worktrees root. */
  worktree: (cardId: CardId, name: string) => string;
  events: { type: string; data: unknown }[];
}

function setup(options: { usedPercent?: number } = {}): Fixture {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "sarel", "owner").user.id;
  const repo = projectsRepo(storage.db, () => T0);
  const events: { type: string; data: unknown }[] = [];
  const stream = createEventStream({
    storage,
    logger: captureLogs().logger,
    onEvents: (_u, es) => events.push(...es),
  });
  const dir = mkdtempSync(join(tmpdir(), "boky-janitor-"));
  const roots = {
    worktrees: join(dir, "worktrees"),
    caches: join(dir, "cache"),
    builds: join(dir, "build"),
  };
  for (const root of Object.values(roots)) mkdirSync(root, { recursive: true });
  const project = repo.createProject(owner, {
    id: newId("project"),
    goal: "A Todoist clone",
    status: "running",
    team: fixtures.devTeam,
    limits: { concurrency: 2, maxTurns: 200, maxAttempts: 20 },
    workspace: {
      roots: {
        worktrees: [roots.worktrees],
        caches: [roots.caches],
        builds: [roots.builds],
      },
    },
    createdAt: T0,
  });
  const janitor = createJanitor({
    ownerId: owner,
    projects: repo,
    dataDir: dir,
    stream,
    logger: captureLogs().logger,
    now: () => T0,
    probe: (): DiskUsage => ({
      totalBytes: 1000,
      freeBytes: Math.round(1000 * (1 - (options.usedPercent ?? 0) / 100)),
      usedBytes: Math.round(1000 * ((options.usedPercent ?? 0) / 100)),
      usedPercent: options.usedPercent ?? 0,
    }),
  });
  const card = (column: CardColumn): CardId => {
    const id = newId("card");
    repo.insertCard(owner, {
      id,
      projectId: project.id,
      title: `Card ${id}`,
      description: "A card on the board",
      doneWhen: "tests show the card",
      deps: [],
      tier: "medium",
      tags: [],
      column,
      attempts: 1,
      createdAt: T0,
    });
    return id;
  };
  const worktree = (cardId: CardId, name: string): string => {
    const source = join(dir, "source.git");
    if (!existsSync(source)) {
      mkdirSync(source, { recursive: true });
      git(source, "init", "-q", "-b", "main");
      writeFileSync(join(source, "README.md"), "# a project\n");
      git(source, "add", "README.md");
      git(source, "commit", "-q", "-m", "init");
    }
    const path = join(roots.worktrees, name);
    git(source, "worktree", "add", "-q", "-b", `card/${cardId}`, path);
    return path;
  };
  return { janitor, owner, project, roots, dir, card, worktree, events };
}

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("the janitor cleans what may go (H-89)", () => {
  test("a merged card's worktree goes and a live card's worktree stays", async () => {
    const f = setup();
    temps.push(f.dir);
    const done = f.card("complete");
    const live = f.card("in_progress");
    const doneTree = f.worktree(done, "wt-one");
    const liveTree = f.worktree(live, "wt-two");

    const report = await f.janitor.clean();

    expect(report.removedWorktrees.map((w) => w.cardId)).toEqual([done]);
    expect(existsSync(doneTree)).toBe(false);
    // The live card's workspace is never touched, whatever else is true.
    expect(existsSync(liveTree)).toBe(true);
    expect(report.skipped).toContainEqual({
      path: liveTree,
      reason: "live",
    });
  });

  test("the card comes from the worktree's branch, not from its name", async () => {
    const f = setup();
    temps.push(f.dir);
    const done = f.card("complete");
    // A directory called nothing like a card id: the branch is what counts.
    const tree = f.worktree(done, "some-worker-folder");
    expect(tree).not.toContain(done);

    const report = await f.janitor.clean();

    expect(report.removedWorktrees).toHaveLength(1);
    expect(report.removedWorktrees[0]?.cardId).toBe(done);
    expect(existsSync(tree)).toBe(false);
  });

  test("a second run is a no-op", async () => {
    const f = setup();
    temps.push(f.dir);
    const done = f.card("complete");
    f.worktree(done, "wt-one");

    const first = await f.janitor.clean();
    const second = await f.janitor.clean();

    expect(first.removedWorktrees).toHaveLength(1);
    expect(second.removedWorktrees).toHaveLength(0);
    expect(second.removedCaches).toHaveLength(0);
  });

  test("a worktree whose card the Hub doesn't know is left alone", async () => {
    const f = setup();
    temps.push(f.dir);
    const stranger = newId("card");
    const tree = f.worktree(stranger, "wt-stranger");

    const report = await f.janitor.clean();

    expect(report.removedWorktrees).toHaveLength(0);
    expect(report.skipped).toContainEqual({
      path: tree,
      reason: "unknown_card",
    });
    expect(existsSync(tree)).toBe(true);
  });

  test("a cache older than the janitor's age goes, a fresh one stays", async () => {
    const f = setup();
    temps.push(f.dir);
    const old = join(f.roots.caches, "old-cache");
    const fresh = join(f.roots.caches, "fresh-cache");
    mkdirSync(old);
    mkdirSync(fresh);
    writeFileSync(join(old, "blob"), "x");
    // utimes takes seconds, not milliseconds.
    utimesSync(old, (T0 - 30 * DAY) / 1000, (T0 - 30 * DAY) / 1000);
    writeFileSync(join(fresh, "blob"), "x");

    const report = await f.janitor.clean();

    expect(report.removedCaches.map((c) => c.path)).toEqual([old]);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test("the janitor never leaves its roots", async () => {
    const f = setup();
    temps.push(f.dir);
    const outside = join(f.dir, "not-a-root");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "x");
    const done = f.card("complete");
    f.worktree(done, "wt-one");

    await f.janitor.clean();

    expect(existsSync(join(outside, "keep"))).toBe(true);
  });
});

describe("the disk decides when the janitor runs (H-89)", () => {
  test("a disk at 91% raises an alert", async () => {
    const f = setup({ usedPercent: 91 });
    temps.push(f.dir);

    const check = await f.janitor.checkDisk();

    expect(check.alert).not.toBeNull();
    expect(check.alert?.usedPercent).toBe(91);
    expect(check.alert?.kind).toBe("disk");
    // The alert reaches the owner as an event.
    const alerts = f.events.filter((e) => e.type === "janitor.alert");
    expect(alerts).toHaveLength(1);
  });

  test("a disk at 91% runs the janitor, and a disk at 50% does not", async () => {
    const full = setup({ usedPercent: 91 });
    temps.push(full.dir);
    const done = full.card("complete");
    const tree = full.worktree(done, "wt-one");

    const check = await full.janitor.checkDisk();

    expect(check.cleaned).not.toBeNull();
    expect(existsSync(tree)).toBe(false);
  });

  test("a disk under the line raises no alert", async () => {
    const f = setup({ usedPercent: 50 });
    temps.push(f.dir);

    const check = await f.janitor.checkDisk();

    expect(check.alert).toBeNull();
    expect(check.cleaned).toBeNull();
    expect(f.events.filter((e) => e.type === "janitor.alert")).toHaveLength(0);
  });

  test("the alert is not repeated every hour", async () => {
    const f = setup({ usedPercent: 91 });
    temps.push(f.dir);

    await f.janitor.checkDisk();
    await f.janitor.checkDisk();

    expect(f.events.filter((e) => e.type === "janitor.alert")).toHaveLength(1);
  });
});

describe("the janitor's own clock (H-89)", () => {
  test("a tick checks the disk and cleans", async () => {
    const f = setup({ usedPercent: 91 });
    temps.push(f.dir);
    const done = f.card("complete");
    const tree = f.worktree(done, "wt-one");

    await f.janitor.tick();

    expect(existsSync(tree)).toBe(false);
    expect(f.events.filter((e) => e.type === "janitor.alert")).toHaveLength(1);
  });
});

describe("the roots a project declares (H-89)", () => {
  test("a project with no roots gets the Hub's own", () => {
    const f = setup();
    temps.push(f.dir);
    const project: Project = { ...f.project, workspace: {} };
    const roots = f.janitor.rootsFor(project);
    expect(roots.worktrees).toHaveLength(1);
    expect(roots.worktrees[0]).toStartWith(f.dir);
  });

  test("the roots the project declared are the ones it gets", () => {
    const f = setup();
    temps.push(f.dir);
    const roots = f.janitor.rootsFor(f.project);
    expect(roots.worktrees).toEqual([f.roots.worktrees]);
    expect(roots.caches).toEqual([f.roots.caches]);
    expect(roots.builds).toEqual([f.roots.builds]);
  });
});
