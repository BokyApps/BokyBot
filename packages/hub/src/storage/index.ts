/**
 * Hub storage (H-02): SQLite via `bun:sqlite`, embedded migrations, and one thin typed
 * repository per entity. Every repository call takes the `userId` explicitly and scopes by
 * it, and everything read back is parsed through the protocol's zod schemas.
 *
 *   const storage = openStorage();            // BOKY_DATA_DIR, or openStorage({ dir })
 *   storage.devices.get(userId, deviceId);    // null for someone else's device
 */
export type { ApprovalsRepo, NewApproval, Resolution } from "./approvals.ts";
export type {
  AuditFilter,
  AuditOutcome,
  AuditRecord,
  AuditRepo,
  NewAuditEntry,
} from "./audit.ts";
export type { BotPatch, BotsRepo, NewBot } from "./bots.ts";
export type {
  ConversationContextRepo,
  IdleCompactionCandidate,
  NewConversationHandoff,
  StoredConversationContextState,
  StoredConversationHandoff,
  UpsertConversationContextState,
} from "./conversation-context.ts";
export type {
  ConversationPatch,
  ConversationsRepo,
  NewConversation,
} from "./conversations.ts";
export {
  DATA_DIR_ENV,
  DB_FILENAME,
  IN_MEMORY,
  type OpenDbOptions,
  openDb,
  resolveDataDir,
  type VerifyMigrationsInDirOptions,
  verifyMigrationsInDir,
} from "./db.ts";
export type { DevicePatch, DevicesRepo, NewDevice } from "./devices.ts";
export {
  isConstraintError,
  MigrationError,
  StorageError,
  type StorageErrorCode,
} from "./errors.ts";
export type { EventsRepo, NewEvent } from "./events.ts";
export type { StoredHeartbeat } from "./heartbeats.ts";
export {
  type HubConfigSettingsRepo,
  hubConfigSettingsRepo,
  type StoredConfigSetting,
} from "./hub-config-settings.ts";
export type { MessagePatch, MessagesRepo, NewMessage } from "./messages.ts";
export {
  checksum,
  type MigrationPreflightResult,
  type MigrationResult,
  migrate,
  schemaVersion,
  verifyMigrations,
} from "./migrate.ts";
export { MIGRATIONS, type Migration } from "./migrations.ts";
export type {
  ModelPresetPatch,
  ModelPresetsRepo,
  NewModelPreset,
} from "./model-presets.ts";
export type { NewProvider, ProviderPatch, ProvidersRepo } from "./providers.ts";
export type {
  RecipesRepo,
  RecipeVersion,
  StoredRecipe,
} from "./recipes.ts";
export {
  createRepos,
  openStorage,
  type RepoOptions,
  type Repos,
  type Storage,
} from "./repos.ts";
export type { NewRun, RunPatch, RunsRepo } from "./runs.ts";
export type { NewTraceStep, TraceStepsRepo } from "./trace-steps.ts";
export type { NewUser, UserPatch, UsersRepo } from "./users.ts";
export { atomically, type Clock } from "./util.ts";
