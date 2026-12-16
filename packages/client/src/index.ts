/*
 * @bokybot/client: the Hub client SDK shared by the web, desktop and mobile apps.
 *
 *   import { HubClient } from "@bokybot/client";
 *   import { HubProvider, useMessages } from "@bokybot/client/react";
 *
 * This entry has no React in it. Everything it returns from the Hub is untrusted text.
 */
export { needsUserConfirmation } from "./approval-confirm.ts";
export {
  type ApprovalSettings,
  applyApprovalSettingsEvent,
  effectiveModeFor,
  overrideFor,
  withOverride,
} from "./approval-settings.ts";
export {
  attachmentPath,
  attachmentUrl,
  type JpegExtent,
  jpegExtent,
  needsJpegRepair,
  normalizeJpegArrayBuffer,
  readBlobBytes,
  repairJpegLossless,
  UploadError,
  type UploadFileOptions,
  uploadFile,
} from "./attachments.ts";
export type { HubCache, IdbCacheOptions } from "./cache.ts";
export {
  CACHE_SCHEMA_VERSION,
  createIdbCache,
  noopCache,
  parseSnapshot,
} from "./cache.ts";
export type {
  ChatSendInput,
  ChatSendResult,
  ConnectionError,
  ConnectionInfo,
  ConnectionState,
  HubClientOptions,
  ReconnectOptions,
} from "./client.ts";
export { backoffDelay, HubClient, newClientMessageId } from "./client.ts";
export {
  DesktopOpenError,
  type OpenDesktopOptions,
  openDesktop,
} from "./desktop.ts";
export type { ClientErrorKind } from "./errors.ts";
export {
  ClientError,
  ErrorCode,
  HubUrlError,
  isTransient,
  RpcError,
} from "./errors.ts";
export type { HubKeyCheck, HubKeyStore } from "./hub-key.ts";
export {
  checkHubKey,
  defaultHubKeyStore,
  HUB_KEY_PINNING_ENFORCED,
  hubKeyStoreKey,
} from "./hub-key.ts";
export {
  type Context2D,
  countPaintedPixels,
  createPaintSurface,
  type DecodedImage,
  decodeImageBlob,
  meetsCoverage,
  type PaintCount,
  type PaintCoverage,
  type PaintSurface,
  paintOverWhite,
  paintSurfaceFactories,
  UnpaintedCanvasError,
} from "./image-canvas.ts";
export {
  createLiveTextStore,
  type LiveTextEntry,
  type LiveTextStore,
} from "./live-text.ts";
export type {
  ConversationMessages,
  HubState,
  HubStore,
  PersistedSnapshot,
  ScreenSessionGrant,
  SubagentActivity,
} from "./store.ts";
export {
  applyEvents,
  countRunningSubagents,
  createStore,
  fromSnapshot,
  initialState,
  MAX_TOMBSTONES,
  NO_BROWSER_HELPS,
  NO_DESKTOP_HELPS,
  NO_SUBAGENTS,
  NO_TASKS,
  reduce,
  SUBAGENT_TOOL,
  selectActiveRun,
  selectChatApprovals,
  selectChatBrowserHelps,
  selectChatDesktopHelps,
  selectChatQuarantines,
  selectChatScreenSessions,
  selectChatSecretRequests,
  selectConversation,
  selectConversationApprovals,
  selectConversationBrowserHelps,
  selectConversationQuarantines,
  selectConversationScreenSessions,
  selectConversationSecretRequests,
  selectConversations,
  selectDesktop,
  selectDevice,
  selectDevices,
  selectMessages,
  selectPendingApprovals,
  selectQuarantines,
  selectRoutedTasks,
  selectRun,
  selectRunApprovals,
  selectRunSubagents,
  selectTask,
  selectTaskByConversation,
  selectTasks,
  selectTaskTargetConversationId,
  selectTrace,
  selectUnattachedBotTasks,
  selectVaultItems,
  selectWaitingApprovals,
  selectWaitingBrowserHelps,
  selectWaitingDesktopHelpIds,
  selectWaitingDesktopHelps,
  selectWorkingTaskCount,
  toSnapshot,
} from "./store.ts";
export { hubKey, isLoopbackHost, normalizeHubUrl } from "./url.ts";

export const name = "@bokybot/client";
