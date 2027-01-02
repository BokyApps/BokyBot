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
import { brainSharesRepo } from "./brain-shares.ts";
import { compactionsRepo } from "./compactions.ts";
import { conversationsRepo } from "./conversations.ts";
import { type OpenDbOptions, openDb } from "./db.ts";
import { devicePendingUpdatesRepo } from "./device-pending-updates.ts";
import { devicesRepo } from "./devices.ts";
import { eventsRepo } from "./events.ts";
import { folderRootsRepo } from "./folder-roots.ts";
import { heartbeatsRepo } from "./heartbeats.ts";
import { hubConfigSettingsRepo } from "./hub-config-settings.ts";
import { hubSettingsRepo } from "./hub-settings.ts";
import { messagesRepo } from "./messages.ts";
import { modelPresetsRepo } from "./model-presets.ts";
import { permissionGrantsRepo } from "./permission-grants.ts";
import { profileMigrationsRepo } from "./profile-migrations.ts";
import { providersRepo } from "./providers.ts";
import { recipesRepo } from "./recipes.ts";
import { roomsRepo } from "./rooms.ts";
import { runsRepo } from "./runs.ts";
import { runtimeAccountsRepo } from "./runtime-accounts.ts";
import { runtimeSessionsRepo } from "./runtime-sessions.ts";
import { runtimeSettingsRepo } from "./runtime-settings.ts";
import { telemetryRepo } from "./telemetry.ts";
import { traceStepsRepo } from "./trace-steps.ts";
import { uiPreferencesRepo } from "./ui-preferences.ts";
import { usersRepo } from "./users.ts";
import type { Clock } from "./util.ts";

export interface Repos {
  rooms: ReturnType<typeof roomsRepo>;
  runtimeAccounts: ReturnType<typeof runtimeAccountsRepo>;
  folderRoots: ReturnType<typeof folderRootsRepo>;
  users: ReturnType<typeof usersRepo>;
  uiPreferences: ReturnType<typeof uiPreferencesRepo>;
  devices: ReturnType<typeof devicesRepo>;
  devicePendingUpdates: ReturnType<typeof devicePendingUpdatesRepo>;
  providers: ReturnType<typeof providersRepo>;
  modelPresets: ReturnType<typeof modelPresetsRepo>;
  recipes: ReturnType<typeof recipesRepo>;
  bots: ReturnType<typeof botsRepo>;
  brainShares: ReturnType<typeof brainSharesRepo>;
  compactions: ReturnType<typeof compactionsRepo>;
  conversations: ReturnType<typeof conversationsRepo>;
  messages: ReturnType<typeof messagesRepo>;
  runs: ReturnType<typeof runsRepo>;
  traceSteps: ReturnType<typeof traceStepsRepo>;
  telemetry: ReturnType<typeof telemetryRepo>;
  runtimeSessions: ReturnType<typeof runtimeSessionsRepo>;
  runtimeSettings: ReturnType<typeof runtimeSettingsRepo>;
  hubSettings: ReturnType<typeof hubSettingsRepo>;
  hubConfigSettings: ReturnType<typeof hubConfigSettingsRepo>;
  attachments: ReturnType<typeof attachmentsRepo>;
  approvals: ReturnType<typeof approvalsRepo>;
  permissionGrants: ReturnType<typeof permissionGrantsRepo>;
  botDeviceApprovalModes: ReturnType<typeof botDeviceApprovalModesRepo>;
  audit: ReturnType<typeof auditRepo>;
  events: ReturnType<typeof eventsRepo>;
  heartbeats: ReturnType<typeof heartbeatsRepo>;
  memories: ReturnType<typeof memoriesRepo>;
  profileMigrations: ReturnType<typeof profileMigrationsRepo>;
}

export interface RepoOptions {
  folderHome?: string;
  now?: Clock;
  dir?: string;
  sharing?: () => boolean;
}

export function createRepos(db: Database, opts: RepoOptions = {}): Repos {
  const now = opts.now ?? Date.now;
  const sharing = opts.sharing ?? (() => true);
  return {
    folderRoots: folderRootsRepo(db, opts.folderHome ?? homedir()),
    users: usersRepo(db, opts.dir),
    uiPreferences: uiPreferencesRepo(db, now),
    devices: devicesRepo(db),
    devicePendingUpdates: devicePendingUpdatesRepo(db),
    providers: providersRepo(db),
    modelPresets: modelPresetsRepo(db),
    recipes: recipesRepo(db, now),
    bots: botsRepo(db, now, sharing),
    brainShares: brainSharesRepo(db),
    compactions: compactionsRepo(db, now),
    conversations: conversationsRepo(db, now, sharing),
    messages: messagesRepo(db),
    runs: runsRepo(db),
    traceSteps: traceStepsRepo(db),
    telemetry: telemetryRepo(db),
    rooms: roomsRepo(db),
    runtimeAccounts: runtimeAccountsRepo(db),
    runtimeSessions: runtimeSessionsRepo(db),
    runtimeSettings: runtimeSettingsRepo(db),
    hubSettings: hubSettingsRepo(db),
    hubConfigSettings: hubConfigSettingsRepo(db, now),
    attachments: attachmentsRepo(db),
    approvals: approvalsRepo(db),
    permissionGrants: permissionGrantsRepo(db),
    botDeviceApprovalModes: botDeviceApprovalModesRepo(db, now),
    audit: auditRepo(db),
    events: eventsRepo(db),
    heartbeats: heartbeatsRepo(db),
    memories: memoriesRepo(db, now),
    profileMigrations: profileMigrationsRepo(db, now),
  };
}

export type Storage = Repos & {
  readonly db: Database;
  close(): void;
};

export function openStorage(opts: OpenDbOptions & RepoOptions = {}): Storage {
  const db = openDb(opts);
  const accounts = runtimeAccountsRepo(db);
  const now = opts.now ?? Date.now;
  if (opts.dir) {
    for (const id of ["claude-code", "codex"] as const) {
      if (existsSync(join(opts.dir, "runtimes", id, "home"))) {
        accounts.ensureDefault(id, now());
      }
    }
  }
  return {
    ...createRepos(db, {
      ...(opts.folderHome ? { folderHome: opts.folderHome } : {}),
      now,
      ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
      ...(opts.sharing ? { sharing: opts.sharing } : {}),
    }),
    db,
    close: () => {
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch {
        // Ignore checkpoint failures on read-only or in-memory handles.
      }
      db.close(true);
    },
  };
}
