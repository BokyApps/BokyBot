/**
 * The Hub's ordered migration registry (RF-13).
 *
 * Where a migration lives:
 *  - `legacy-v0-v99.ts` is **frozen**: migrations v1..v99, byte-for-byte as they shipped.
 *    Never edit it. Every live Hub pins each migration's SQL checksum in
 *    `schema_migrations` and refuses to start on a mismatch, so an edit breaks every
 *    deployed database; `migrate.test.ts` pins a digest over the list to catch drift.
 *  - From v100 on, every migration MUST live in its own file in this directory, named
 *    `vNNN_<name>.ts` (version zero-padded to three digits, e.g. `v100_widgets.ts`),
 *    exporting its single `Migration`, and be registered in `V100_PLUS_MIGRATIONS`
 *    below, in order. `migrate.test.ts` checks the directory against the registry on
 *    every run, so a missing file, a stray one, or a badly named one fails the build
 *    rather than a Hub start.
 *
 * The runner's rules are unchanged: numbers are 1..N with no gaps, each migration runs in
 * its own transaction, and a shipped migration is never edited — the next one fixes
 * forward. See `legacy-v0-v99.ts`'s header and `migrate.ts` for the rest.
 */

import type { Migration } from "./legacy-v0-v99.ts";
import { LEGACY_MIGRATIONS } from "./legacy-v0-v99.ts";
import { v100HubConfigSettings } from "./v100_hub_config_settings.ts";
import { v101ApprovalBrain } from "./v101_approval_brain.ts";
import { v102DropDefaultBrain } from "./v102_drop_default_brain.ts";
import { v103SecretDelivery } from "./v103_secret_delivery.ts";
import { v104DropModelTrust } from "./v104_drop_model_trust.ts";
import { v105WikiDeleteTool } from "./v105_wiki_delete_tool.ts";
import { v106RuntimeAntigravity } from "./v106_runtime_antigravity.ts";
import { v107VaultSudo } from "./v107_vault_sudo.ts";
import { v108BotKanbanProjects } from "./v108_bot_kanban_projects.ts";
import { v109ProjectRoomNotes } from "./v109_project_room_notes.ts";
import { v110GitRepos } from "./v110_git_repos.ts";
import { v111VaultSshKey } from "./v111_vault_ssh_key.ts";
import { v112GitAccountUnverified } from "./v112_git_account_unverified.ts";
import { v113AgentProjects } from "./v113_agent_projects.ts";
import { v114TasksAndBrainSwarm } from "./v114_tasks_and_brain_swarm.ts";
import { v115PurgeLegacyProjectEvents } from "./v115_purge_legacy_project_events.ts";
import { v116TaskCheckins } from "./v116_task_checkins.ts";
import { v117PushSubscriptionSummary } from "./v117_push_subscription_summary.ts";
import { v118PurelymailBotEmail } from "./v118_purelymail_bot_email.ts";
import { v119NotificationPreferences } from "./v119_notification_preferences.ts";
import { v120ComposioLinkAccounts } from "./v120_composio_link_accounts.ts";
import { v121ConversationContextHandoff } from "./v121_conversation_context_handoff.ts";
import { v122RemoveConversationContextHandoff } from "./v122_remove_conversation_context_handoff.ts";
import { v123BotProactive } from "./v123_bot_proactive.ts";
import { v124ExternalApps } from "./v124_external_apps.ts";
import { v125ReliabilitySecurity } from "./v125_reliability_security.ts";
import { v126ThreeModeApprovals } from "./v126_three_mode_approvals.ts";
import { v127BotDeviceApprovalModes } from "./v127_bot_device_approval_modes.ts";
import { v128UserUiPreferences } from "./v128_user_ui_preferences.ts";
import { v129DeviceDefaultName } from "./v129_device_default_name.ts";
import { v130UserDictationPreferences } from "./v130_user_dictation_preferences.ts";
import { v131TaskCancelTool } from "./v131_task_cancel_tool.ts";
import { v132MessageReplies } from "./v132_message_replies.ts";
import { v133McpOauthStaticClientAndGooglePresets } from "./v133_mcp_oauth_static_client_and_google_presets.ts";

export type { Migration };
export { LEGACY_MIGRATIONS };

/**
 * Migrations v100 and later, one per file (`vNNN_<name>.ts`), in order. To add one:
 * create its file in this directory, then list it here.
 */
export const V100_PLUS_MIGRATIONS: readonly Migration[] = [
  v100HubConfigSettings,
  v101ApprovalBrain,
  v102DropDefaultBrain,
  v103SecretDelivery,
  v104DropModelTrust,
  v105WikiDeleteTool,
  v106RuntimeAntigravity,
  v107VaultSudo,
  v108BotKanbanProjects,
  v109ProjectRoomNotes,
  v110GitRepos,
  v111VaultSshKey,
  v112GitAccountUnverified,
  v113AgentProjects,
  v114TasksAndBrainSwarm,
  v115PurgeLegacyProjectEvents,
  v116TaskCheckins,
  v117PushSubscriptionSummary,
  v118PurelymailBotEmail,
  v119NotificationPreferences,
  v120ComposioLinkAccounts,
  v121ConversationContextHandoff,
  v122RemoveConversationContextHandoff,
  v123BotProactive,
  v124ExternalApps,
  v125ReliabilitySecurity,
  v126ThreeModeApprovals,
  v127BotDeviceApprovalModes,
  v128UserUiPreferences,
  v129DeviceDefaultName,
  v130UserDictationPreferences,
  v131TaskCancelTool,
  v132MessageReplies,
  v133McpOauthStaticClientAndGooglePresets,
];

/** Every migration the runner knows: the frozen v1..v99 block, then v100+ per-file. */
export const MIGRATIONS: readonly Migration[] = [
  ...LEGACY_MIGRATIONS,
  ...V100_PLUS_MIGRATIONS,
];
