/**
 * OB-59: one-time migration of USER.md / MEMORY.md profile notes into wiki pages.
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
  ownerId: UserId;
  now?: () => number;
}

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

function cleanNote(raw: string): string | null {
  if (wikiTextProblem(raw) !== null) return null;
  const visible = raw.replace(/[\t\n\r]/g, " ");
  if (stripInvisible(visible) !== visible || detectSecrets(raw).length > 0) {
    return null;
  }
  return oneLine(raw) || null;
}

interface PageSpec {
  userId: UserId;
  title: string;
  summary: string;
  folder: string;
  movedFrom: string;
}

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
  } else {
    parts.push(row.source === "user" ? "added by you" : "origin not recorded");
  }
  if (row.taintSources?.length)
    parts.push(`after the run read ${row.taintSources.join(", ")}`);
  if (row.approvedAt !== undefined) parts.push("approved by you");
  return `- ${text} — ${parts.join("; ")}`;
}

async function appendBlock(
  wiki: ProfileMigrationOptions["wiki"],
  spec: PageSpec,
  heading: string,
  notes: string,
  day: string,
): Promise<string | null> {
  const rawSlug = slugify(spec.title);
  const slug =
    !isSlug(rawSlug) ||
    rawSlug.startsWith("bokybot-") ||
    ["index", "log", "schema"].includes(rawSlug)
      ? spec.movedFrom === "USER.md"
        ? "about-me"
        : "bot-notes"
      : rawSlug;
  let existing: Awaited<
    ReturnType<ProfileMigrationOptions["wiki"]["read"]>
  > | null = null;
  try {
    existing = await wiki.read(spec.userId, slug);
  } catch (e) {
    if (!(e instanceof WikiError) || e.code !== "not_found") throw e;
  }
  if (existing?.kind === "page" && existing.page.body.includes(notes))
    return null;
  const page = existing?.kind === "page" ? existing.page : null;
  const block = `${heading}\n\n${notes}`;
  await wiki.write(
    spec.userId,
    {
      slug,
      title: page ? page.title : spec.title,
      summary: page ? page.summary : spec.summary,
      body: page
        ? `${page.body.trimEnd()}\n\n${block}\n`
        : `# ${spec.title}\n\nMoved out of ${spec.movedFrom} on ${day}. Profile notes now live here, like any other page.\n\n${block}\n`,
      folder: page ? (page.folder ?? "") : spec.folder,
      ...(page ? { sources: page.sources } : {}),
    },
    "the Hub, moving profile memory",
  );
  return slug;
}

const botPageSpec = (userId: UserId, bot: Bot | undefined): PageSpec => ({
  userId,
  title:
    bot && bot.name.trim() !== "" ? `${bot.name.trim()} notes` : "Bot notes",
  summary: "Notes a bot kept for this user, moved from MEMORY.md",
  folder: "Reference/Bot notes",
  movedFrom: "MEMORY.md",
});

export async function migrateProfileMemory(
  options: ProfileMigrationOptions,
): Promise<ProfileMigrationReport> {
  const { storage, wiki, logger } = options;
  const day = dayOf((options.now ?? Date.now)());
  const report: ProfileMigrationReport = {
    users: 0,
    pages: 0,
    notes: 0,
    skipped: 0,
  };

  for (const user of storage.users.list(options.ownerId)) {
    if (storage.profileMigrations.done(user.id)) continue;
    const bots = new Map<string, Bot>(
      [
        ...storage.bots.list(user.id, { includeArchived: true }),
        ...storage.bots.listVisible(user.id),
      ].map((b) => [b.id, b]),
    );
    const pending = storage.memories.pending(user.id, PROFILE_LIMITS.pending);
    const profileRows = storage.memories
      .list(user.id, { scope: "user", limit: 1_000 })
      .filter((e) => e.key.startsWith("note:"));
    const botIds = new Set([
      ...storage.memories.botIdsWithNotes(user.id),
      ...pending.filter((w) => w.target === "bot").map((w) => w.botId),
    ]);
    if (!profileRows.length && !pending.length && !botIds.size) continue;

    const pageSlugs = new Set<string>();
    let failed = false;
    let notes = 0;
    let skipped = 0;

    const copy = async (
      spec: PageSpec,
      rows: readonly MemoryEntry[],
      staged: readonly StagedWrite[],
    ) => {
      const approved = rows.flatMap((row) => {
        const text = cleanNote(row.content);
        if (text !== null)
          return [noteLine(text, row, (id) => bots.get(id)?.name.trim())];
        skipped++;
        return [];
      });
      const waiting = staged.flatMap((note) => {
        if (note.action !== "add" || note.text === undefined) return [];
        const text = cleanNote(note.text);
        if (text !== null) {
          return [
            `- ${text} — asked on ${dayOf(note.createdAt)}, waiting for approval`,
          ];
        }
        skipped++;
        return [];
      });
      const blocks: [string, string[]][] = [
        [`## From ${spec.movedFrom} (moved ${day})`, approved],
        [
          "## Not yet approved\n\nThese notes were waiting for the user's approval when profile memory moved. They were never confirmed: check them before relying on them.",
          waiting,
        ],
      ];
      for (const [heading, list] of blocks) {
        if (!list.length) continue;
        const slug = await appendBlock(
          wiki,
          spec,
          heading,
          list.join("\n"),
          day,
        );
        if (slug !== null) pageSlugs.add(slug);
        notes += list.length;
      }
    };

    try {
      const name = oneLine(user.displayName);
      await copy(
        {
          userId: user.id,
          title: name === "" ? "About me" : `About ${name}`,
          summary:
            "What the bots learned about this person, moved from USER.md",
          folder: "People",
          movedFrom: "USER.md",
        },
        profileRows,
        pending.filter((w) => w.target === "user"),
      );
      const botPending = pending.filter((w) => w.target === "bot");
      for (const botId of botIds) {
        await copy(
          botPageSpec(user.id, bots.get(botId)),
          storage.memories
            .listForBot(user.id, botId)
            .filter(
              (e) =>
                e.key.startsWith("note:") &&
                (e.scope === "bot" || e.scope === "bot_user"),
            ),
          botPending.filter((w) => w.botId === botId && w.holder === user.id),
        );
      }
      for (const write of botPending) {
        if (write.holder !== user.id) {
          await copy(
            botPageSpec(write.holder, bots.get(write.botId)),
            [],
            [write],
          );
        }
      }
    } catch (e) {
      failed = true;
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
