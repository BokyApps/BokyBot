import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { memoriesRepo } from "../memory/repo.ts";
import { approvalsRepo } from "./approvals.ts";
import { attachmentsRepo } from "./attachments.ts";
import { auditRepo } from "./audit.ts";
import { botDeviceApprovalModesRepo } from "./bot-device-approval-modes.ts";
import { botsRepo } from "./bots.ts";
import { conversationsRepo } from "./conversations.ts";
import { type OpenDbOptions, openDb } from "./db.ts";
import { devicesRepo } from "./devices.ts";
import { eventsRepo } from "./events.ts";
import { folderRootsRepo } from "./folder-roots.ts";
import { heartbeatsRepo } from "./heartbeats.ts";
import { hubConfigSettingsRepo } from "./hub-config-settings.ts";
import { hubSettingsRepo } from "./hub-settings.ts";
import { messagesRepo } from "./messages.ts";
import { modelPresetsRepo } from "./model-presets.ts";
import { profileMigrationsRepo } from "./profile-migrations.ts";
import { providersRepo } from "./providers.ts";
import { recipesRepo } from "./recipes.ts";
import { runsRepo } from "./runs.ts";
import { runtimeAccountsRepo } from "./runtime-accounts.ts";
import { runtimeSessionsRepo } from "./runtime-sessions.ts";
import { runtimeSettingsRepo } from "./runtime-settings.ts";
import { traceStepsRepo } from "./trace-steps.ts";
import { uiPreferencesRepo } from "./ui-preferences.ts";
import { usersRepo } from "./users.ts";
import type { Clock } from "./util.ts";

export interface Repos {
  runtimeAccounts: ReturnType<typeof runtimeAccountsRepo>;
  folderRoots: ReturnType<typeof folderRootsRepo>;
  users: ReturnType<typeof usersRepo>;
  uiPreferences: ReturnType<typeof uiPreferencesRepo>;
  devices: ReturnType<typeof devicesRepo>;
  providers: ReturnType<typeof providersRepo>;
  /** DA-02: named models, reusable across bots. */
  modelPresets: ReturnType<typeof modelPresetsRepo>;
  /** OB-78c: the capability recipes Boss built, with their version history. */
  recipes: ReturnType<typeof recipesRepo>;
  bots: ReturnType<typeof botsRepo>;
  conversations: ReturnType<typeof conversationsRepo>;
  messages: ReturnType<typeof messagesRepo>;
  runs: ReturnType<typeof runsRepo>;
  traceSteps: ReturnType<typeof traceStepsRepo>;
  /** DF-32: a conversation's native session id per runtime, for resume. */
  runtimeSessions: ReturnType<typeof runtimeSessionsRepo>;
  /** DF-49: the owner's per-runtime on/off switch. */
  runtimeSettings: ReturnType<typeof runtimeSettingsRepo>;
  /** DF-65: the owner's feature switches and `runtimeSandbox`. */
  hubSettings: ReturnType<typeof hubSettingsRepo>;
  /** RF-14: DB-backed Layer 2 runtime policy configuration. */
  hubConfigSettings: ReturnType<typeof hubConfigSettingsRepo>;
  /** U-23: images a tool produced, as references the client fetches by id. */
  attachments: ReturnType<typeof attachmentsRepo>;
  approvals: ReturnType<typeof approvalsRepo>;
  /** Security and Approvals: per-user, per-bot, per-device approval modes (v127). */
  botDeviceApprovalModes: ReturnType<typeof botDeviceApprovalModesRepo>;
  /** H-14: the append-only audit log (INV-20). No delete, no general update. */
  audit: ReturnType<typeof auditRepo>;
  events: ReturnType<typeof eventsRepo>;
  /** H-85: the Hub's own liveness, one row a minute. */
  heartbeats: ReturnType<typeof heartbeatsRepo>;
  /** M-01's store; M-02 and M-04 read and write through it. */
  memories: ReturnType<typeof memoriesRepo>;
  /** OB-59: which users' profile memory has moved into their wiki, once each. */
  profileMigrations: ReturnType<typeof profileMigrationsRepo>;
}

export interface RepoOptions {
  folderHome?: string;
  /** "Now" in epoch ms, for the few writes the data layer stamps itself (`updatedAt`). */
  now?: Clock;
  /** The Hub's data directory: needed so user deletion also removes attachment files. */
  dir?: string;
  /**
   * DF-65: whether a bot shared with another user is visible to them. Unset, it always is:
   * the storage layer sets no policy of its own. The assembled Hub passes the owner's
   * `sharing` switch, so with it off a shared bot is its owner's alone, stored as it was.
   */
  sharing?: () => boolean;
}

/** The typed repositories over an open, migrated database. */
export function createRepos(db: Database, opts: RepoOptions = {}): Repos {
  const now = opts.now ?? Date.now;
  return {
    folderRoots: folderRootsRepo(db, opts.folderHome ?? homedir()),
    users: usersRepo(db, opts.dir),
    uiPreferences: uiPreferencesRepo(db, now),
    devices: devicesRepo(db),
    providers: providersRepo(db),
    modelPresets: modelPresetsRepo(db),
    recipes: recipesRepo(db, now),
    bots: botsRepo(db, now, opts.sharing ?? (() => true)),
    conversations: conversationsRepo(db, now, opts.sharing ?? (() => true)),
    messages: messagesRepo(db),
    runs: runsRepo(db),
    traceSteps: traceStepsRepo(db),
    runtimeAccounts: runtimeAccountsRepo(db),
    runtimeSessions: runtimeSessionsRepo(db),
    runtimeSettings: runtimeSettingsRepo(db),
    hubSettings: hubSettingsRepo(db),
    hubConfigSettings: hubConfigSettingsRepo(db, now),
    attachments: attachmentsRepo(db),
    approvals: approvalsRepo(db),
    botDeviceApprovalModes: botDeviceApprovalModesRepo(db, now),
    audit: auditRepo(db),
    events: eventsRepo(db),
    heartbeats: heartbeatsRepo(db),
    memories: memoriesRepo(db, now),
    profileMigrations: profileMigrationsRepo(db, now),
  };
}

export type Storage = Repos & {
  /** The underlying handle: for `db.transaction(...)` across repositories, and shutdown. */
  readonly db: Database;
  close(): void;
};

/** Opens (and migrates) the database and returns the repositories with it. */
export function openStorage(opts: OpenDbOptions & RepoOptions = {}): Storage {
  const db = openDb(opts);
  const accounts = runtimeAccountsRepo(db);
  if (opts.dir)
    for (const id of ["claude-code", "codex"] as const) {
      if (existsSync(join(opts.dir, "runtimes", id, "home")))
        accounts.ensureDefault(id, (opts.now ?? Date.now)());
    }
  return {
    ...createRepos(db, {
      ...(opts.folderHome ? { folderHome: opts.folderHome } : {}),
      now: opts.now ?? Date.now,
      ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
      ...(opts.sharing ? { sharing: opts.sharing } : {}),
    }),
    db,
    close: () => db.close(true),
  };
}
