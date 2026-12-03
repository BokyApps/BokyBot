/**
 * Memory (M-01): the schema and the store for what the Hub remembers.
 *
 * M-02 (profile memory) and M-03 (device facts, `device-facts.ts`) write through here; M-04 (recall) searches it;
 * SEC-25 gives every entry its provenance and stages writes from tainted runs for approval.
 */

export { memoryClientHandler } from "./client.ts";
export {
  type DeviceFact,
  type DeviceFactsArgs,
  type DeviceFactsRepo,
  deviceFactsClientHandler,
  deviceFactsHandler,
  deviceFactsHubTool,
  deviceFactsRepo,
  deviceFactsTool,
  MAX_LEARNED,
} from "./device-facts.ts";
export {
  createProfileMemory,
  memoryUpdateDef,
  oneLine,
  PROFILE_LIMITS,
  type ProfileMemory,
  scanNote,
} from "./profile.ts";
export { extractionModelLooksReasoning } from "./recall/advice.ts";
export {
  type HindsightOptions,
  hindsightProvider,
} from "./recall/hindsight.ts";
export { recallProvider } from "./recall/select.ts";
export {
  bankFor,
  createRecall,
  memorySearchDef,
  type Recall,
  type RecallOptions,
  sharedBankFor,
} from "./recall/service.ts";
export { type SqliteOptions, sqliteProvider } from "./recall/sqlite.ts";
export {
  type RecallConfig,
  RecallError,
  type RecallHit,
  type RecallProvider,
  type RetainItem,
} from "./recall/types.ts";
export {
  type ListOptions,
  type MemoriesRepo,
  type MemoryRef,
  memoriesRepo,
  type StagedWrite,
} from "./repo.ts";
export {
  MAX_CONTENT,
  MAX_KEY,
  type MemoryEntry,
  MemoryEntry as MemoryEntrySchema,
  type MemoryScope,
  MemoryScope as MemoryScopeSchema,
  type NewMemoryEntry,
  NewMemoryEntry as NewMemoryEntrySchema,
  scopeProblem,
  scopeRefs,
} from "./schema.ts";
// OB-64: wiki changes staged for their user's approval.
export {
  createWikiStaging,
  MAX_WIKI_PENDING,
  type StageReason,
  type StageWikiChange,
  WIKI_PREVIEW,
  type WikiStaging,
} from "./wiki/staging.ts";
