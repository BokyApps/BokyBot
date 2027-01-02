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
import { v134QuarantineContext } from "./v134_quarantine_context.ts";
import { v135MessageDesktops } from "./v135_message_desktops.ts";
import { v136BossDesktopTool } from "./v136_boss_desktop_tool.ts";
import { v137BotGateways } from "./v137_bot_gateways.ts";
import { v138TaskQueueLanes } from "./v138_task_queue_lanes.ts";
import { v139BotPermissionGrants } from "./v139_bot_permission_grants.ts";
import { v140TaskOutcome } from "./v140_task_outcome.ts";
import { v141ComputerUseBrain } from "./v141_computer_use_brain.ts";
import { v142ErrorRecoveryAndBackupBrain } from "./v142_error_recovery_and_backup_brain.ts";
import { v143TaskBrainOverride } from "./v143_task_brain_override.ts";
import { v144BrainSubtaskGuardrails } from "./v144_brain_subtask_guardrails.ts";
import { v145MemoryOverhaul } from "./v145_memory_overhaul.ts";
import { v146TaskCheckinWatch } from "./v146_task_checkin_watch.ts";
import { v147WebSearchRouting } from "./v147_web_search_routing.ts";
import { v148AntigravityConcurrency } from "./v148_antigravity_concurrency.ts";
import { v149HistoryRetentionAndToolTelemetry } from "./v149_history_retention_and_tool_telemetry.ts";
import { v150TaskCrashRecoveries } from "./v150_task_crash_recoveries.ts";
import { v151DevicePendingUpdates } from "./v151_device_pending_updates.ts";
import { v152MultiuserRuntimeAccounts } from "./v152_multiuser_runtime_accounts.ts";
import { v153ShareableBrains } from "./v153_shareable_brains.ts";
import { v154BotSharedDevices } from "./v154_bot_shared_devices.ts";
import { v155MultiUserRooms } from "./v155_multi_user_rooms.ts";
import { v156BotSubtaskGuardrails } from "./v156_bot_subtask_guardrails.ts";
import { v157SandboxHostDevice } from "./v157_sandbox_host_device.ts";
import { v158UpstreamModelTransparency } from "./v158_upstream_model_transparency.ts";
import { v159GoogleColabMcpAndQuotaProject } from "./v159_google_colab_mcp_and_quota_project.ts";
import { v160GoogleWorkspaceMcpUpgrade } from "./v160_google_workspace_mcp_upgrade.ts";
import { v161UserMustChangePassword } from "./v161_user_must_change_password.ts";
import { v162VercelTokenPass } from "./v162_vercel_token_pass.ts";
import { v163ConversationCompactions } from "./v163_conversation_compactions.ts";
import { v164DeviceSharePermissions } from "./v164_device_share_permissions.ts";

export type { Migration };
export { LEGACY_MIGRATIONS };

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
  v134QuarantineContext,
  v135MessageDesktops,
  v136BossDesktopTool,
  v137BotGateways,
  v138TaskQueueLanes,
  v139BotPermissionGrants,
  v140TaskOutcome,
  v141ComputerUseBrain,
  v142ErrorRecoveryAndBackupBrain,
  v143TaskBrainOverride,
  v144BrainSubtaskGuardrails,
  v145MemoryOverhaul,
  v146TaskCheckinWatch,
  v147WebSearchRouting,
  v148AntigravityConcurrency,
  v149HistoryRetentionAndToolTelemetry,
  v150TaskCrashRecoveries,
  v151DevicePendingUpdates,
  v152MultiuserRuntimeAccounts,
  v153ShareableBrains,
  v154BotSharedDevices,
  v155MultiUserRooms,
  v156BotSubtaskGuardrails,
  v157SandboxHostDevice,
  v158UpstreamModelTransparency,
  v159GoogleColabMcpAndQuotaProject,
  v160GoogleWorkspaceMcpUpgrade,
  v161UserMustChangePassword,
  v162VercelTokenPass,
  v163ConversationCompactions,
  v164DeviceSharePermissions,
];

export const MIGRATIONS: readonly Migration[] = [
  ...LEGACY_MIGRATIONS,
  ...V100_PLUS_MIGRATIONS,
];
