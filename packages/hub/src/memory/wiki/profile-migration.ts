/**
 * OB-59: profile memory moves into the wiki (Sarel 2026-11-13: "We don't need these MD files
 * things. These go in the wiki."). On the first start after the update, every user's
 * `USER.md` notes become a page about them in `People`, and each bot's `MEMORY.md` notes
 * become that bot's notes page in `Reference/Bot notes`. Notes a shared bot kept for
 * everyone (`scope: "bot"`) go to the owner's wiki, because that is whose rows hold them.
 *
 * - **Once per user.** `profile_migrations` records who is done, so a second start writes
 *   nothing. The old `memories` rows stay where they are for rollback; nothing reads them
 *   for a prompt any more.
 * - **Never overwrite.** An existing page at the target name gets the notes appended under a
 *   `## From USER.md (moved <date>)` heading. A retry after a partly failed run skips a block
 *   its page already holds, so nothing is copied twice.
 * - **Unapproved notes stay unapproved.** A staged write is not a fact, so it lands under
 *   `## Not yet approved` on the same page, clearly marked.
 * - **The same cleaning a bot's wiki write gets.** A note with hidden or control characters,
 *   an instruction override, a fence marker or a credential shape is skipped and counted in
 *   one log line that never carries its text (INV-14, SEC-25, H-64). Losing a note is better
 *   than carrying an injection or a secret into a page every later run can read.
 */
import type { Bot, BotId, UserId } from "@bokybot/protocol";
import type { Logger } from "../../log.ts";
import { detectSecrets } from "../../quarantine/detect.ts";
import type { Storage } from "../../storage/index.ts";
import { stripInvisible } from "../../tools/types.ts";
import { oneLine, PROFILE_LIMITS } from "../profile.ts";
import type { StagedWrite } from "../repo.ts";
import type { MemoryEntry } from "../schema.ts";
import { isSlug, slugify, WikiError, type WikiStore } from "./store.ts";
import { wikiTextProblem } from "./tools.ts";

/** Where the migration files a page, and the file it came from (for the heading). */
const ABOUT_FOLDER = "People";
const BOT_FOLDER = "Reference/Bot notes";

/** What one run did, for the log and for tests. Counts only: never a note's text. */
export interface ProfileMigrationReport {
  users: number;
  pages: number;
  notes: number;
  skipped: number;
}

export interface ProfileMigrationOptions {
  storage: Pick<Storage, "users" | "bots" | "memories" | "profileMigrations">;
  wiki: Pick<WikiStore, "read" | "write">;
  logger: Pick<Logger, "info" | "warn">;
  /** The Hub's owner: their `users.list` is everyone. */
  ownerId: UserId;
  now?: () => number;
}

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/**
 * A note as the wiki may keep it, or null when it must be skipped. It goes through the
 * injection scan a bot's `wiki_write` gets, and a note with hidden or control characters is
 * skipped rather than silently rewritten: this is the user's own text being moved, so a
 * changed copy is worse than an untouched one left behind (the content stays in the old row).
 * A credential shape is skipped too (H-64): the wiki is not the vault. The caller counts a
 * skip without logging the text.
 */
function cleanNote(raw: string): string | null {
  if (wikiTextProblem(raw) !== null) return null;
  const visible = raw.replace(/[\t\n\r]/g, " ");
  if (stripInvisible(visible) !== visible) return null;
  if (detectSecrets(raw).length > 0) return null;
  const text = oneLine(raw);
  return text === "" ? null : text;
}

/** A page the migration may write: whose wiki, and the name and folder it lands under. */
interface PageSpec {
  userId: UserId;
  title: string;
  summary: string;
  folder: string;
  /** `USER.md` or `MEMORY.md`, for the block heading. */
  movedFrom: string;
}

/** `- text — why it is believed`, so a later reader knows who said it and when. */
function noteLine(
  text: string,
  row: Pick<
    MemoryEntry,
    "updatedAt" | "viaBotId" | "source" | "taintSources" | "approvedAt"
  >,
  botName: (botId: BotId) => string | undefined,
): string {
  const parts = [`saved ${dayOf(row.updatedAt)}`];
  if (row.viaBotId !== undefined) {
    const name = botName(row.viaBotId);
    parts.push(name ? `by ${name}` : "by a bot that is gone");
  } else if (row.source === "user") parts.push("added by you");
  else parts.push("origin not recorded");
  if (row.taintSources !== undefined && row.taintSources.length > 0) {
    parts.push(`after the run read ${row.taintSources.join(", ")}`);
  }
  if (row.approvedAt !== undefined) parts.push("approved by you");
  return `- ${text} — ${parts.join("; ")}`;
}

/**
 * Appends one block to its page, creating the page when it has none. Answers the page it
 * wrote to, or null when the page already holds the same block (a retry).
 */
async function appendBlock(
  wiki: ProfileMigrationOptions["wiki"],
  spec: PageSpec,
  heading: string,
  notes: string,
  day: string,
): Promise<string | null> {
  // The retry check looks for the notes, not the heading: the heading carries the day, so a
  // start on another day after a partial migration would copy them again (Sol, #473).
  const block = `${heading}\n\n${notes}`;
  const slug = pageSlug(spec);
  let existing: Awaited<
    ReturnType<ProfileMigrationOptions["wiki"]["read"]>
  > | null = null;
  try {
    existing = await wiki.read(spec.userId, slug);
  } catch (e) {
    if (!(e instanceof WikiError) || e.code !== "not_found") throw e;
  }
  if (existing?.kind === "page" && existing.page.body.includes(notes)) {
    return null;
  }
  const body =
    existing?.kind === "page"
      ? `${existing.page.body.trimEnd()}\n\n${block}\n`
      : `# ${spec.title}\n\nMoved out of ${spec.movedFrom} on ${day}. Profile notes now live here, like any other page.\n\n${block}\n`;
  await wiki.write(
    spec.userId,
    {
      slug,
      title: existing?.kind === "page" ? existing.page.title : spec.title,
      summary: existing?.kind === "page" ? existing.page.summary : spec.summary,
      body,
      folder:
        existing?.kind === "page" ? (existing.page.folder ?? "") : spec.folder,
      // An existing page keeps the sources it cites (Sol, #473).
      ...(existing?.kind === "page" ? { sources: existing.page.sources } : {}),
    },
    "the Hub, moving profile memory",
  );
  return slug;
}

/**
 * The page name for a subject. A display name that slugs to nothing, or names a page the Hub
 * keeps, falls back to a stable name rather than failing the migration.
 */
function pageSlug(spec: PageSpec): string {
  const slug = slugify(spec.title);
  if (!isSlug(slug))
    return spec.movedFrom === "USER.md" ? "about-me" : "bot-notes";
  if (
    slug.startsWith("bokybot-") ||
    ["index", "log", "schema"].includes(slug)
  ) {
    return spec.movedFrom === "USER.md" ? "about-me" : "bot-notes";
  }
  return slug;
}

export async function migrateProfileMemory(
  options: ProfileMigrationOptions,
): Promise<ProfileMigrationReport> {
  const { storage, wiki, logger } = options;
  const now = options.now ?? Date.now;
  const day = dayOf(now());
  const report: ProfileMigrationReport = {
    users: 0,
    pages: 0,
    notes: 0,
    skipped: 0,
  };

  /** The bots one user can name, for a note's provenance and a page's title. */
  const botDirectory = (userId: UserId): Map<string, Bot> => {
    const map = new Map<string, Bot>();
    for (const bot of [
      ...storage.bots.list(userId, { includeArchived: true }),
      ...storage.bots.listVisible(userId),
    ]) {
      map.set(bot.id, bot);
    }
    return map;
  };

  for (const user of storage.users.list(options.ownerId)) {
    if (storage.profileMigrations.done(user.id)) continue;
    const bots = botDirectory(user.id);
    const nameOf = (botId: BotId) => bots.get(botId)?.name.trim();
    const pending = storage.memories.pending(user.id, PROFILE_LIMITS.pending);
    const profileRows = storage.memories
      .list(user.id, { scope: "user", limit: 1_000 })
      .filter((entry) => entry.key.startsWith("note:"));
    const botIds = new Set([
      ...storage.memories.botIdsWithNotes(user.id),
      ...pending
        .filter((write) => write.target === "bot")
        .map((write) => write.botId),
    ]);
    // No profile memory at all: nothing to move and nothing to record, so a note that appears
    // later (an old client's `memory.set`, a restored backup) is still moved by a later start.
    if (profileRows.length === 0 && pending.length === 0 && botIds.size === 0) {
      continue;
    }
    const pageSlugs = new Set<string>();
    let failed = false;
    let notes = 0;
    let skipped = 0;

    /** Copies the approved and staged notes of one document onto its page. */
    const copy = async (
      spec: PageSpec,
      rows: readonly MemoryEntry[],
      staged: readonly StagedWrite[],
    ) => {
      const approved: string[] = [];
      for (const row of rows) {
        const text = cleanNote(row.content);
        if (text === null) {
          skipped++;
          continue;
        }
        approved.push(noteLine(text, row, nameOf));
      }
      const waiting: string[] = [];
      for (const note of staged) {
        if (note.action !== "add" || note.text === undefined) continue;
        const text = cleanNote(note.text);
        if (text === null) {
          skipped++;
          continue;
        }
        waiting.push(
          `- ${text} — asked on ${dayOf(note.createdAt)}, waiting for approval`,
        );
      }
      if (approved.length > 0) {
        const slug = await appendBlock(
          wiki,
          spec,
          `## From ${spec.movedFrom} (moved ${day})`,
          approved.join("\n"),
          day,
        );
        if (slug !== null) pageSlugs.add(slug);
        notes += approved.length;
      }
      if (waiting.length > 0) {
        const slug = await appendBlock(
          wiki,
          spec,
          "## Not yet approved\n\nThese notes were waiting for the user's approval when profile memory moved. They were never confirmed: check them before relying on them.",
          waiting.join("\n"),
          day,
        );
        if (slug !== null) pageSlugs.add(slug);
        notes += waiting.length;
      }
    };

    try {
      // The user's own notes: "About <name>", or "About me" when they have no name.
      const name = oneLine(user.displayName);
      await copy(
        {
          userId: user.id,
          title: name === "" ? "About me" : `About ${name}`,
          summary:
            "What the bots learned about this person, moved from USER.md",
          folder: ABOUT_FOLDER,
          movedFrom: "USER.md",
        },
        profileRows,
        pending.filter((write) => write.target === "user"),
      );

      // Each bot's notes for this user. A shared bot's `bot` rows are the owner's, so they
      // are already in the owner's own list; a member's `bot_user` rows stay the member's.
      const botPending = pending.filter((write) => write.target === "bot");
      for (const botId of botIds) {
        const bot = bots.get(botId);
        await copy(
          {
            userId: user.id,
            title:
              bot && bot.name.trim() !== ""
                ? `${bot.name.trim()} notes`
                : "Bot notes",
            summary: "Notes a bot kept for this user, moved from MEMORY.md",
            folder: BOT_FOLDER,
            movedFrom: "MEMORY.md",
          },
          storage.memories
            .listForBot(user.id, botId)
            .filter(
              (entry) =>
                entry.key.startsWith("note:") &&
                (entry.scope === "bot" || entry.scope === "bot_user"),
            ),
          botPending.filter(
            (write) => write.botId === botId && write.holder === user.id,
          ),
        );
      }

      // A bot note staged for a shared document belongs on the holder's page: approving it
      // would write into the owner's rows, so that is the wiki it would live in.
      for (const write of botPending) {
        if (write.holder === user.id) continue;
        const bot = bots.get(write.botId);
        await copy(
          {
            userId: write.holder,
            title:
              bot && bot.name.trim() !== ""
                ? `${bot.name.trim()} notes`
                : "Bot notes",
            summary: "Notes a bot kept for this user, moved from MEMORY.md",
            folder: BOT_FOLDER,
            movedFrom: "MEMORY.md",
          },
          [],
          [write],
        );
      }
    } catch (e) {
      failed = true;
      // No user, page or note text in the log: a failed wiki write may name any of them.
      logger.warn("profile memory could not be moved for one user", {
        error:
          e instanceof WikiError
            ? e.code
            : e instanceof Error
              ? e.name
              : "unknown",
      });
    }

    report.pages += pageSlugs.size;
    report.notes += notes;
    report.skipped += skipped;
    if (!failed) {
      storage.profileMigrations.mark(user.id);
      report.users++;
    }
  }

  logger.info("profile memory moved into the wiki", {
    users: report.users,
    pages: report.pages,
    notes: report.notes,
  });
  if (report.skipped > 0) {
    logger.warn("profile memory notes were left behind by the move", {
      notes: report.skipped,
    });
  }
  return report;
}
