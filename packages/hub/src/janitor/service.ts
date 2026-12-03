/**
 * H-89: the workspace janitor.
 *
 * Lesson PM-JANITOR (2026-10-16): yankee's disk hit 99% from old worker worktrees and
 * artifacts, and nothing noticed until it did. So:
 *
 * - each project declares its artifact roots (worktrees, caches, build outputs);
 * - the janitor removes a worktree whose branch is merged or whose card is closed, and
 *   cache and build entries older than N days;
 * - an hourly check runs the janitor when the disk is over 85% full, and the owner gets
 *   an alert at 90%;
 * - the janitor is idempotent (a second run finds nothing to do) and content-based (it
 *   reads the worktree's own branch to know which card it belongs to, never the name of
 *   the directory);
 * - it never touches a live card's workspace: a card with a run in flight, or one still
 *   open on the board, keeps its worktree whatever the disk says.
 *
 * Everything the janitor deletes is the owner's own declaration (the roots) or the Hub's
 * own default roots, and every path it removes is inside one of them. The janitor runs
 * `git` nowhere and reads no config: a card's worktree is untrusted content (INV-16).
 */
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type {
  ArtifactRoots,
  Card,
  CardId,
  JanitorAlert,
  Project,
  ProjectId,
  UserId,
} from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import type { ProjectsRepo } from "../projects/repo.ts";
import type { Emit, EventStream } from "../stream/event-stream.ts";
import {
  DISK_ALERT_PERCENT,
  DISK_CLEAN_PERCENT,
  type DiskUsage,
  probeDisk,
} from "./disk.ts";
import { rootsFor as rootsForProject } from "./roots.ts";
import { readWorktree } from "./worktree.ts";

/** How often the janitor's own clock ticks. */
export const JANITOR_TICK_MS = 60_000;
/** How often the disk is looked at. */
export const JANITOR_DISK_CHECK_MS = 60 * 60_000;
/** How often the janitor runs on its own, whatever the disk says. */
export const JANITOR_CLEAN_INTERVAL_MS = 24 * 60 * 60_000;
/** How old a cache or build entry must be before it goes: seven days. */
export const JANITOR_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** How long the owner waits between two disk alerts. */
export const JANITOR_ALERT_REPEAT_MS = 24 * 60 * 60_000;

/** Why a worktree or an entry was left alone. */
export type JanitorSkipReason =
  /** A card's run is working in it right now. */
  | "live"
  /** The card is still open on the board. */
  | "open"
  /** The worktree names no card the Hub knows. */
  | "unknown_card"
  /** Not a worktree at all: something else lives in the root. */
  | "not_a_worktree"
  /** Too young to go. */
  | "too_young";

/** What one run of the janitor did. */
export interface JanitorReport {
  /** Worktrees removed, with the card they belonged to. */
  removedWorktrees: {
    projectId: ProjectId;
    cardId: CardId | null;
    path: string;
  }[];
  /** Cache and build entries removed. */
  removedCaches: {
    projectId: ProjectId;
    kind: "cache" | "build";
    path: string;
  }[];
  /** What was left alone, and why. */
  skipped: { path: string; reason: JanitorSkipReason }[];
  /** What the removals freed, as far as the platform says. */
  freedBytes: number;
}

/** What one disk check did. */
export interface DiskCheck {
  usage: DiskUsage;
  /** The cleanup the check triggered, when the disk was over the line. */
  cleaned: JanitorReport | null;
  /** The alert the check raised, when it was over the alert line. */
  alert: JanitorAlert | null;
}

export interface JanitorOptions {
  /** The Hub owner: Project Mode is owner-only in V1, so the janitor is too. */
  ownerId: UserId;
  /** The projects the janitor cleans, scoped to their owner (INV-04). */
  projects: Pick<ProjectsRepo, "listProjects" | "getCard" | "listCardRuns">;
  /** Where the Hub's own data lives: the default roots and the disk that is watched. */
  dataDir: string;
  stream: Pick<EventStream, "commit">;
  logger: Logger;
  now?: () => number;
  diskCheckMs?: number;
  cleanIntervalMs?: number;
  maxAgeMs?: number;
  alertRepeatMs?: number;
  /** The disk probe, injectable so a test can say "91% full". */
  probe?: (path: string) => DiskUsage;
}

export interface JanitorService {
  /** The roots the janitor cleans for a project: its own, or the defaults. */
  rootsFor(project: Project): ArtifactRoots;
  /** Removes what may go. Idempotent: a second run finds nothing left to remove. */
  clean(): Promise<JanitorReport>;
  /** The disk check: over 85% it runs the janitor, at 90% it alerts the owner. */
  checkDisk(): Promise<DiskCheck>;
  /** One tick of the janitor's clock. The timer calls it; tests call it themselves. */
  tick(): Promise<void>;
  /** Starts the timer. */
  start(): void;
  /** Stops the timer and waits for the work in flight. */
  close(): Promise<void>;
}

/** What the janitor knows about a card, from the board alone. */
interface CardState {
  /** A run is working in this card's workspace right now. */
  live: boolean;
  /** The card is closed: complete, or its project stopped. */
  closed: boolean;
  /** The card's branch reached `main`. */
  merged: boolean;
}

/** The size of a tree, in bytes. Symlinks are counted, never followed. */
async function treeSize(path: string): Promise<number> {
  let total = 0;
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(path);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return stat.size;
  if (!stat.isDirectory()) return stat.size;
  let entries: string[];
  try {
    entries = await readdir(path);
  } catch {
    return stat.size;
  }
  for (const entry of entries) {
    total += await treeSize(join(path, entry));
  }
  return total;
}

export function createJanitor(options: JanitorOptions): JanitorService {
  const now = options.now ?? Date.now;
  const probe = options.probe ?? probeDisk;
  const diskCheckMs = options.diskCheckMs ?? JANITOR_DISK_CHECK_MS;
  const cleanIntervalMs = options.cleanIntervalMs ?? JANITOR_CLEAN_INTERVAL_MS;
  const maxAgeMs = options.maxAgeMs ?? JANITOR_MAX_AGE_MS;
  const alertRepeatMs = options.alertRepeatMs ?? JANITOR_ALERT_REPEAT_MS;
  const ownerId = options.ownerId;
  const { logger } = options;

  let lastDiskCheck = 0;
  let lastClean = 0;
  let lastAlert = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let cleaning: Promise<JanitorReport> | null = null;
  let ticking: Promise<void> | null = null;

  /** The card's state on the board. Null when the Hub knows no such card. */
  function cardState(project: Project, card: Card): CardState {
    const projectDone =
      project.status === "stopped" || project.status === "complete";
    const runs = options.projects.listCardRuns(ownerId, project.id);
    // A card In Progress or For Review is being worked on, and a card with a run
    // recorded may still be picked up again.
    const working =
      card.column === "in_progress" ||
      card.column === "for_review" ||
      runs.some((run) => run.cardId === card.id);
    return {
      live: !projectDone && working,
      closed: projectDone || card.column === "complete",
      // A card leaves the board as complete only after its reviewed commit merged
      // (H-75), so a complete card is a merged one.
      merged: card.column === "complete",
    };
  }

  /** Removes one entry and says how much it was worth. */
  async function removeEntry(path: string): Promise<number> {
    const size = await treeSize(path);
    await rm(path, { recursive: true, force: true });
    return size;
  }

  /** The entries of a root, or none when the root isn't there. */
  async function entriesOf(root: string): Promise<string[]> {
    try {
      return await readdir(root);
    } catch {
      return [];
    }
  }

  async function cleanOnce(): Promise<JanitorReport> {
    const report: JanitorReport = {
      removedWorktrees: [],
      removedCaches: [],
      skipped: [],
      freedBytes: 0,
    };
    for (const project of options.projects.listProjects(ownerId)) {
      const roots = rootsForProject(project, options.dataDir);
      for (const root of roots.worktrees) {
        for (const entry of await entriesOf(root)) {
          const path = join(root, entry);
          const worktree = await readWorktree(path);
          if (!worktree) {
            report.skipped.push({ path, reason: "not_a_worktree" });
            continue;
          }
          const card = worktree.cardId
            ? options.projects.getCard(ownerId, worktree.cardId)
            : null;
          if (!card || card.projectId !== project.id) {
            report.skipped.push({ path, reason: "unknown_card" });
            continue;
          }
          const state = cardState(project, card);
          if (state.live) {
            report.skipped.push({ path, reason: "live" });
            continue;
          }
          if (!state.merged && !state.closed) {
            report.skipped.push({ path, reason: "open" });
            continue;
          }
          report.freedBytes += await removeEntry(path);
          report.removedWorktrees.push({
            projectId: project.id,
            cardId: card.id,
            path,
          });
        }
      }
      for (const [kind, list] of [
        ["cache", roots.caches],
        ["build", roots.builds],
      ] as const) {
        for (const root of list) {
          for (const entry of await entriesOf(root)) {
            const path = join(root, entry);
            let mtime: number;
            try {
              mtime = (await lstat(path)).mtimeMs;
            } catch {
              continue;
            }
            if (now() - mtime < maxAgeMs) {
              report.skipped.push({ path, reason: "too_young" });
              continue;
            }
            report.freedBytes += await removeEntry(path);
            report.removedCaches.push({ projectId: project.id, kind, path });
          }
        }
      }
    }
    return report;
  }

  async function clean(): Promise<JanitorReport> {
    // One clean at a time: the hourly check and the daily run may overlap.
    if (cleaning) return cleaning;
    cleaning = cleanOnce().finally(() => {
      cleaning = null;
    });
    return cleaning;
  }

  async function checkDisk(): Promise<DiskCheck> {
    const usage = probe(options.dataDir);
    let cleaned: JanitorReport | null = null;
    if (usage.usedPercent > DISK_CLEAN_PERCENT) {
      cleaned = await clean();
      logger.info("the disk is over the clean line; the janitor ran", {
        usedPercent: usage.usedPercent,
        removed: cleaned.removedWorktrees.length + cleaned.removedCaches.length,
      });
    }
    let alert: JanitorAlert | null = null;
    const at = now();
    if (
      usage.usedPercent >= DISK_ALERT_PERCENT &&
      at - lastAlert >= alertRepeatMs
    ) {
      lastAlert = at;
      const raised: JanitorAlert = {
        kind: "disk",
        usedPercent: usage.usedPercent,
        at,
      };
      alert = raised;
      options.stream.commit((emit: Emit) => {
        emit(ownerId, { type: "janitor.alert", data: { alert: raised } });
      });
      logger.warn("the disk is nearly full", {
        usedPercent: usage.usedPercent,
      });
    }
    return { usage, cleaned, alert };
  }

  async function tick(): Promise<void> {
    if (closed) return;
    const at = now();
    if (at - lastDiskCheck >= diskCheckMs) {
      lastDiskCheck = at;
      await checkDisk();
    }
    if (at - lastClean >= cleanIntervalMs) {
      lastClean = at;
      await clean();
    }
  }

  return {
    rootsFor: (project) => rootsForProject(project, options.dataDir),
    clean,
    checkDisk,
    tick: () => {
      // One tick at a time: a slow disk must not pile ticks up.
      if (ticking) return ticking;
      ticking = tick().finally(() => {
        ticking = null;
      });
      return ticking;
    },
    start() {
      if (timer || closed) return;
      timer = setInterval(() => {
        void this.tick();
      }, JANITOR_TICK_MS);
      timer.unref?.();
    },
    close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      return Promise.allSettled([cleaning, ticking]).then(() => undefined);
    },
  };
}
