/**
 * Canonical sample values for every protocol type. The fake hub, fake node and tests
 * all build on these, so keep them valid and realistic.
 */
import type {
  Approval,
  Attachment,
  Bot,
  BotGatewayView,
  BrowserHelp,
  Conversation,
  DesktopBoxView,
  DesktopDeviceView,
  DesktopHelp,
  Device,
  DeviceId,
  DeviceInfo,
  DeviceUpdateView,
  Event,
  GitAccountView,
  GitRepoSummary,
  HubSettings,
  McpConnectorView,
  Message,
  ModelPreset,
  Provider,
  RecipeView,
  RoomDetail,
  RoomMessage,
  RoomSnapshot,
  RoomTurn,
  Routine,
  Run,
  SecretQuarantine,
  SecretRequest,
  Task,
  TraceStep,
  User,
  VaultItem,
} from "../src/index.ts";
import {
  ApprovalId,
  AttachmentId,
  BotGatewayId,
  BotId,
  BrowserHelpId,
  ConnectorId,
  ConversationId,
  DesktopBoxId,
  DesktopHelpId,
  DeviceId as DeviceIdSchema,
  GitAccountId,
  MessageId,
  ModelPresetId,
  ProviderId,
  QuarantineId,
  quarantinePlaceholder,
  RecipeId,
  RoomId,
  RoomMessageId,
  RoomTurnId,
  RoutineId,
  RunId,
  SecretRequestId,
  TaskId,
  ToolCallId,
  TraceStepId,
  UserId,
} from "../src/index.ts";

const T0 = 1_791_000_000_000; // 2026-10-03, fixed so fixtures are deterministic

/** DF-65: suites exercising cut areas explicitly turn them on in FakeHub setup. */
export const enabledHubSettings: HubSettings = {
  features: { sharing: true, routines: true, projects: true, devices: true },
  runtimeSandbox: true,
};

export const ids = {
  owner: UserId.parse("usr_owner0001"),
  member: UserId.parse("usr_member0001"),
  pc: DeviceIdSchema.parse("dev_pc000001"),
  vm: DeviceIdSchema.parse("dev_vm000001"),
  phone: DeviceIdSchema.parse("dev_phone0001"),
  boss: BotId.parse("bot_boss0001"),
  provider: ProviderId.parse("prv_deepseek01"),
  modelPreset: ModelPresetId.parse("mdl_fast000001"),
  conversation: ConversationId.parse("cnv_conv0001"),
  userMessage: MessageId.parse("msg_user0001"),
  answer: MessageId.parse("msg_answer01"),
  run: RunId.parse("run_run00001"),
  call1: ToolCallId.parse("call_call0001"),
  call2: ToolCallId.parse("call_call0002"),
  approval: ApprovalId.parse("apr_appr0001"),
  routine: RoutineId.parse("rtn_morning01"),
  routineRun: RunId.parse("run_routine01"),
  secretRequest: SecretRequestId.parse("srq_secret0001"),
  browserHelp: BrowserHelpId.parse("bhp_help0001"),
  quarantine: QuarantineId.parse("q_held0001"),
  connector: ConnectorId.parse("con_bokydo0001"),
  shot: AttachmentId.parse("att_shot00001"),
  taskConversation1: ConversationId.parse("cnv_task0001"),
  taskConversation2: ConversationId.parse("cnv_task0002"),
  task1: TaskId.parse("tsk_task0001"),
  task2: TaskId.parse("tsk_task0002"),
  recipe: RecipeId.parse("rcp_recipe0001"),
  desktopBox: DesktopBoxId.parse("dsb_desk0000001"),
  desktopHelp: DesktopHelpId.parse("dhf_help0001"),
  gitAccount: GitAccountId.parse("git_forgejo01"),
  botGateway: BotGatewayId.parse("bgw_tg000001"),
  room: RoomId.parse("rm_room0001"),
  roomMessage: RoomMessageId.parse("rmm_msg0001"),
  roomTurn: RoomTurnId.parse("rmt_turn0001"),
  step: (n: number) =>
    TraceStepId.parse(`stp_step${String(n).padStart(4, "0")}`),
};

export const owner: User = {
  id: ids.owner,
  displayName: "Sarel",
  role: "owner",
  createdAt: T0,
  disabled: false,
};

export const member: User = {
  id: ids.member,
  displayName: "Partner",
  role: "member",
  createdAt: T0 + 1000,
  disabled: false,
};

export const vmInfo: DeviceInfo = {
  os: "linux",
  osVersion: "Ubuntu 24.04",
  arch: "x64",
  hostname: "boky-vm",
  username: "boky",
  homeDir: "/home/boky",
  shells: ["bash", "sh"],
  tools: [
    { name: "git", version: "2.43.0", path: "/usr/bin/git" },
    { name: "docker", version: "27.3.1" },
  ],
  nodeVersion: "0.0.0",
};

export const pcInfo: DeviceInfo = {
  os: "windows",
  osVersion: "11 24H2",
  arch: "x64",
  hostname: "SAREL-PC",
  username: "sarel",
  homeDir: "C:\\Users\\sarel",
  shells: ["pwsh", "cmd"],
  tools: [{ name: "git" }, { name: "node", version: "24.1.0" }],
  nodeVersion: "0.0.0",
};

function device(
  id: DeviceId,
  name: string,
  kind: Device["kind"],
  info?: DeviceInfo,
): Device {
  return {
    id,
    userId: ids.owner,
    name,
    kind,
    ...(info
      ? { info, status: "online" as const, lastSeenAt: T0 + 5000 }
      : { status: "offline" as const }),
    sharedWith: [],
    policy: {
      read: "auto",
      write: "ask",
      exec: "ask",
      destructive: "ask",
      autoWhenTainted: [],
    },
    createdAt: T0,
  };
}

export const deviceUpdate: DeviceUpdateView = {
  deviceId: ids.vm,
  online: true,
  nodeVersion: vmInfo.nodeVersion,
  nodeCommit: null,
  targetName: "bokybot-node-linux-x64",
  updateAvailable: true,
  pushSupported: true,
  stage: "downloading",
  progressPct: 40,
  updateId: "nup_0123456789abcdef",
};

export const vm = device(ids.vm, "VM", "server", vmInfo);
export const pc = device(ids.pc, "Sarel's PC", "desktop", pcInfo);
export const phone = device(ids.phone, "Phone", "mobile");

export const provider: Provider = {
  id: ids.provider,
  userId: ids.owner,
  scope: "hub",
  kind: "openai-compatible",
  name: "DeepSeek",
  baseUrl: "https://api.deepseek.com/v1",
  auth: "api_key",
  secretRef: "vault:prv_deepseek01",
  models: ["deepseek-chat", "deepseek-reasoner"],
  enabled: true,
  createdAt: T0,
};

/** DA-02: a named model the owner shared, with the sampling defaults many bots reuse. */
export const modelPreset: ModelPreset = {
  id: ids.modelPreset,
  userId: ids.owner,
  scope: "hub",
  name: "Fast",
  providerId: ids.provider,
  model: "deepseek-chat",
  temperature: 0.2,
  thinkingBudget: 4096,
  createdAt: T0,
};

export const boss: Bot = {
  id: ids.boss,
  userId: ids.owner,
  name: "Boss",
  avatar: "preset:boss",
  instructions: "You are Boss. Be concise. Only give the final answer.",
  model: { providerId: ids.provider, model: "deepseek-chat" },
  tools: ["shell", "files_read", "files_write", "files_list"],
  skills: [],
  allowedDevices: "all",
  visibility: "personal",
  sandbox: { mode: "sandboxed" },
  createdAt: T0,
  updatedAt: T0,
  primary: true,
};

export const conversation: Conversation = {
  id: ids.conversation,
  userId: ids.owner,
  botId: ids.boss,
  title: "Files on the VM",
  createdAt: T0 + 10_000,
  updatedAt: T0 + 20_000,
  // OB-61: Boss's fixture history is the main chat, so picking Boss opens it.
  kind: "main",
};

export const userMessage: Message = {
  id: ids.userMessage,
  userId: ids.owner,
  conversationId: ids.conversation,
  role: "user",
  text: "list files in ~ on the VM and create hello.txt on my PC",
  final: true,
  deviceId: ids.phone,
  createdAt: T0 + 10_000,
};

export const answer: Message = {
  id: ids.answer,
  userId: ids.owner,
  conversationId: ids.conversation,
  role: "assistant",
  text: "Your VM home has `notes/` and `backup.sh`. I created `hello.txt` on your PC.",
  final: true,
  runId: ids.run,
  createdAt: T0 + 19_000,
};

export const run: Run = {
  id: ids.run,
  userId: ids.owner,
  conversationId: ids.conversation,
  botId: ids.boss,
  triggerMessageId: ids.userMessage,
  status: "succeeded",
  trigger: "user",
  originDeviceId: ids.phone,
  model: { providerId: ids.provider, model: "deepseek-chat" },
  tainted: true,
  taintSources: ["shell"],
  usage: { inputTokens: 1200, outputTokens: 180, reasoningTokens: 90 },
  startedAt: T0 + 10_100,
  finishedAt: T0 + 19_000,
};

/** H-30: every weekday at 7, in Sarel's timezone; ran once and succeeded. */
export const routine: Routine = {
  id: ids.routine,
  userId: ids.owner,
  botId: ids.boss,
  conversationId: ids.conversation,
  title: "Morning VM check",
  prompt:
    "Check the VM's disk space and last night's backup, and tell me if anything is off.",
  cron: "0 7 * * MON-FRI",
  timezone: "Africa/Johannesburg",
  enabled: true,
  nextRunAt: T0 + 86_400_000,
  lastRunAt: T0 + 30_000,
  lastRunId: ids.routineRun,
  lastStatus: "succeeded",
  createdAt: T0 + 20_000,
  updatedAt: T0 + 30_000,
};

export const routineRun: Run = {
  ...run,
  id: ids.routineRun,
  trigger: "routine",
  routineId: ids.routine,
  tainted: false,
  taintSources: [],
  startedAt: T0 + 30_000,
  finishedAt: T0 + 31_000,
};

const stepBase = {
  userId: ids.owner,
  runId: ids.run,
  conversationId: ids.conversation,
};

export const traceSteps: TraceStep[] = [
  {
    ...stepBase,
    id: ids.step(0),
    index: 0,
    kind: "reasoning",
    text: "Two devices are involved: list on the VM, write on the PC.",
    startedAt: T0 + 10_200,
    endedAt: T0 + 11_000,
    usage: { inputTokens: 1000, outputTokens: 40, reasoningTokens: 40 },
  },
  {
    ...stepBase,
    id: ids.step(1),
    index: 1,
    kind: "tool_call",
    callId: ids.call1,
    tool: "files_list",
    args: { path: "~" },
    deviceId: ids.vm,
    risk: "read",
    startedAt: T0 + 11_000,
  },
  {
    ...stepBase,
    id: ids.step(2),
    index: 2,
    kind: "tool_result",
    callId: ids.call1,
    deviceId: ids.vm,
    status: "ok",
    output: "notes/\nbackup.sh\n",
    truncated: false,
    trust: "untrusted",
    source: "shell",
    startedAt: T0 + 11_000,
    endedAt: T0 + 11_400,
  },
  {
    ...stepBase,
    id: ids.step(3),
    index: 3,
    kind: "tool_call",
    callId: ids.call2,
    tool: "files_write",
    args: { path: "~/hello.txt", content: "hello\n" },
    deviceId: ids.pc,
    risk: "write",
    startedAt: T0 + 12_000,
  },
  {
    ...stepBase,
    id: ids.step(4),
    index: 4,
    kind: "note",
    level: "info",
    text: "Waiting for approval.",
    startedAt: T0 + 12_001,
  },
];

/**
 * One image a tool produced and the Hub kept (U-23): what a message, a tool result or a
 * client's `GET /api/attachments/<id>` refers to.
 */
export const attachment: Attachment = {
  id: ids.shot,
  mediaType: "image/png",
  size: 2048,
  name: "shot.png",
};

/** OB-78d: a saved recipe as the owner's screen lists it. */
export const recipeView: RecipeView = {
  id: ids.recipe,
  userId: ids.owner,
  name: "Fixture images",
  service: "nanogpt",
  slot: "image",
  hosts: ["nano-gpt.com"],
  version: 1,
  status: "active",
  draft: false,
  lastTest: { at: T0 + 103_000, ok: true },
  createdAt: T0,
  updatedAt: T0 + 103_000,
};

/** CN-01b: a connected MCP server as the event carries it, never a token. */
export const mcpServerView: McpConnectorView = {
  id: ids.connector,
  catalogueId: "bokydo",
  name: "BokyDo",
  address: "https://todo.example.com/mcp",
  toolCount: 1,
  status: "connected",
  tools: [
    {
      name: "mcp_bokydo_search_tasks",
      title: "Search tasks",
      risk: "read",
    },
  ],
  createdAt: T0,
  updatedAt: T0 + 106_000,
};

export const approval: Approval = {
  id: ids.approval,
  userId: ids.owner,
  runId: ids.run,
  conversationId: ids.conversation,
  callId: ids.call2,
  deviceId: ids.pc,
  tool: "files_write",
  risk: "write",
  summary: "Write `~/hello.txt` on Sarel's PC",
  args: { path: "~/hello.txt", content: "hello\n" },
  // hashArgs(args), checked by a test
  argsHash:
    "sha256:82a6682d7c506378f693d88a27a678aaa40a0a651d7202aed56a74eb3138a2e8",
  reason: "tainted",
  status: "pending",
  createdAt: T0 + 12_001,
  expiresAt: T0 + 12_001 + 15 * 60_000,
};

/** A bot asking for a key it will add as a provider (P-08). Never holds the value. */
export const secretRequest: SecretRequest = {
  id: ids.secretRequest,
  userId: ids.owner,
  botId: ids.boss,
  runId: ids.run,
  conversationId: ids.conversation,
  callId: ids.call1,
  label: "OpenRouter API key",
  purpose: "To add OpenRouter as a provider, as you asked.",
  use: { kind: "provider", preset: "openrouter", name: "OpenRouter" },
  tainted: false,
  status: "pending",
  createdAt: T0 + 40_000,
  expiresAt: T0 + 40_000 + 15 * 60_000,
};

/**
 * RD-01: the bot's browser hit a CAPTCHA on example.com and asks its owner to take over.
 * Never carries anything the person typed.
 */
export const browserHelp: BrowserHelp = {
  id: ids.browserHelp,
  userId: ids.owner,
  runId: ids.run,
  conversationId: ids.conversation,
  botId: ids.boss,
  deviceId: ids.pc,
  host: "example.com",
  reason: "a CAPTCHA is in the way",
  status: "waiting",
  createdAt: T0 + 44_000,
  expiresAt: T0 + 44_000 + 10 * 60_000,
};

/**
 * RD-05: the bot's desktop box hit a 2FA prompt and it asks its owner to finish it. The
 * card opens the box with the same cookie flow Settings → Devices uses.
 */
export const desktopHelp: DesktopHelp = {
  id: ids.desktopHelp,
  userId: ids.owner,
  runId: ids.run,
  conversationId: ids.conversation,
  botId: ids.boss,
  deviceId: ids.pc,
  boxId: ids.desktopBox,
  reason: "the site wants a 2FA code",
  status: "waiting",
  createdAt: T0 + 44_000,
  expiresAt: T0 + 44_000 + 10 * 60_000,
};

/** A key the bot read in a file on the PC, held for its owner (P-09). Never the value. */
export const quarantine: SecretQuarantine = {
  id: ids.quarantine,
  userId: ids.owner,
  runId: ids.run,
  botId: ids.boss,
  kind: "api_key",
  label: "OpenAI-style key",
  source: { kind: "file", deviceId: ids.pc, path: "~/projects/app/.env" },
  placeholder: quarantinePlaceholder("OpenAI-style key", ids.quarantine),
  status: "pending",
  createdAt: T0 + 60_000,
  expiresAt: T0 + 60_000 + 24 * 60 * 60_000,
};

// ── Wire fixtures (P-01) ────────────────────────────────────────────────────────

const { finishedAt: _, ...runningRun } = run;

export const taskWorking: Task = {
  id: ids.task1,
  userId: ids.owner,
  botId: ids.boss,
  conversationId: ids.taskConversation1,
  sourceConversationId: ids.conversation,
  title: "Configure Caddy reverse proxy",
  prompt: "Check Caddyfile and configure TLS headers on the server.",
  state: "working",
  lastRunId: ids.run,
  lastRunStatus: "running",
  createdBy: { kind: "bot", botId: ids.boss },
  createdAt: T0 + 62_000,
  updatedAt: T0 + 64_000,
};

export const task: Task = {
  id: ids.task2,
  userId: ids.owner,
  botId: ids.boss,
  conversationId: ids.taskConversation2,
  sourceConversationId: ids.conversation,
  title: "Audit nightly backups",
  prompt: "Verify backup retention and report disk usage.",
  state: "settled",
  lastRunId: ids.run,
  lastRunStatus: "succeeded",
  createdBy: { kind: "user" },
  createdAt: T0 + 65_000,
  updatedAt: T0 + 70_000,
  settledAt: T0 + 70_000,
};

/** The events a client sees for the sample run, in order. */
/** SV-01: a login as the Vault lists it. */
export const vaultItem: VaultItem = {
  id: "vlt_0123456789abcdefghjkmnpqrt",
  type: "login",
  name: "Facebook",
  sites: [{ host: "facebook.com", match: "domain" }],
  bots: "all",
  status: "active",
  source: "settings",
  hasUsername: true,
  hasPassword: true,
  hasTotp: true,
  hasNote: false,
  createdAt: T0,
  updatedAt: T0,
};

/** SV-03: an API key the web-search capability may use, with no expiry. */
export const vaultApiKey: VaultItem = {
  id: "vlt_00000000000000000000000001",
  type: "api_key",
  name: "Tavily",
  service: "tavily",
  hosts: ["api.tavily.com"],
  envName: "TAVILY_API_KEY",
  useFor: ["web_search"],
  bots: "all",
  status: "active",
  source: "settings",
  hasNote: false,
  createdAt: T0 + 1_000,
  updatedAt: T0 + 1_000,
};

/** SV-03: a card for one bot, expiring soon, as the list renders "Visa •••• 4242". */
export const vaultCard: VaultItem = {
  id: "vlt_00000000000000000000000002",
  type: "card",
  name: "Travel card",
  brand: "Visa",
  last4: "4242",
  bots: [ids.boss],
  status: "active",
  source: "settings",
  hasNote: true,
  expiresAt: T0 + 9 * 60_000,
  createdAt: T0 + 2_000,
  updatedAt: T0 + 2_000,
};

/** SV-03: a passkey imported from Bitwarden, and revoked so the list shows the badge. */
export const vaultPasskey: VaultItem = {
  id: "vlt_00000000000000000000000003",
  type: "passkey",
  name: "GitHub",
  rpId: "github.com",
  sites: [{ host: "github.com", match: "domain" }],
  bots: "all",
  status: "revoked",
  source: "import",
  hasNote: false,
  createdAt: T0 + 3_000,
  updatedAt: T0 + 3_000,
};

/** SSH private key fixture with derived non-secret public metadata. */
export const vaultSshKey: VaultItem = {
  id: "vlt_00000000000000000000000004",
  type: "ssh_key",
  name: "Prod Server",
  sshUsername: "deploy",
  hosts: ["203.0.113.10"],
  publicKey:
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeHubPublicKeyForTestingOnly00000000000000 bokybot@test",
  fingerprint: "SHA256:fakehubfingerprint00000000000000000000000000",
  keyType: "ed25519",
  hasPassphrase: false,
  bots: "all",
  status: "active",
  source: "settings",
  hasNote: false,
  createdAt: T0 + 4_000,
  updatedAt: T0 + 4_000,
};

/** RD-02: one running desktop box on the desktop device, and its device side. */
export const desktopBox: DesktopBoxView = {
  id: ids.desktopBox,
  deviceId: ids.pc,
  name: "Desktop",
  state: "running",
  createdAt: T0 + 2_000,
  lastUsedAt: T0 + 3_000,
};

export const desktopDevice: DesktopDeviceView = {
  deviceId: ids.pc,
  online: true,
  runtime: "podman",
  boxes: [desktopBox],
};

export const gitAccount: GitAccountView = {
  id: ids.gitAccount,
  provider: "forgejo",
  label: "Team Forgejo",
  baseUrl: "https://git.example.com",
  username: "alice",
  email: "alice@example.com",
  status: "connected",
  createdAt: T0,
  updatedAt: T0,
};

export const gitRepo: GitRepoSummary = {
  accountId: ids.gitAccount,
  provider: "forgejo",
  owner: "acme",
  name: "web-app",
  fullName: "acme/web-app",
  description: "Infrastructure manifests and runbooks",
  defaultBranch: "main",
  private: true,
  htmlUrl: "https://git.example.com/acme/web-app",
  cloneUrl: "https://git.example.com/acme/web-app.git",
};

export const roomSnapshot: RoomSnapshot = {
  room: {
    id: ids.room,
    title: "Design sync",
    createdByUserId: ids.owner,
    turnPolicy: "human_gated",
    maxAutonomousHops: 4,
    autonomousHopsUsed: 0,
    status: "active",
    createdAt: T0,
    updatedAt: T0,
  },
  members: [
    {
      roomId: ids.room,
      userId: ids.owner,
      displayName: "Sarel",
      role: "owner",
      status: "active",
      joinedAt: T0,
    },
    {
      roomId: ids.room,
      userId: ids.member,
      displayName: "Partner",
      role: "member",
      status: "active",
      joinedAt: T0 + 1000,
    },
  ],
  bots: [
    {
      roomId: ids.room,
      botId: ids.boss,
      ownerUserId: ids.owner,
      name: "Boss",
      ownerDisplayName: "Sarel",
      brainKind: "api",
      riskyBrains: [],
      addedAt: T0,
    },
  ],
  governance: {
    requestedTurnPolicy: "human_gated",
    effectiveTurnMode: "human_gated",
    subscriptionHarnessInRoom: false,
    autonomousLocked: false,
    subscriptionBots: [],
    maxAutonomousHops: 4,
    autonomousHopsUsed: 0,
    autonomousHopsRemaining: 0,
    reason:
      "Each bot turn waits for its own owner to approve it. Switch the room to autonomous API mode to let metered API bots reply to each other for a few hops.",
  },
};

export const roomMessage: RoomMessage = {
  id: ids.roomMessage,
  roomId: ids.room,
  senderKind: "user",
  senderUserId: ids.owner,
  senderName: "Sarel",
  text: "Can the bots draft the plan?",
  createdAt: T0 + 2000,
};

export const roomTurn: RoomTurn = {
  id: ids.roomTurn,
  roomId: ids.room,
  targetBotId: ids.boss,
  targetBotName: "Boss",
  targetOwnerUserId: ids.owner,
  targetOwnerDisplayName: "Sarel",
  requestedByUserId: ids.member,
  sourceMessageId: ids.roomMessage,
  mode: "human_gated",
  hopNumber: 0,
  status: "pending_owner",
  createdAt: T0 + 3000,
  updatedAt: T0 + 3000,
};

export const roomDetail: RoomDetail = {
  ...roomSnapshot,
  messages: [roomMessage],
  turns: [roomTurn],
};

export const botGateway: BotGatewayView = {
  id: ids.botGateway,
  userId: ids.owner,
  botId: ids.boss,
  platform: "telegram",
  label: "Telegram Ops",
  enabled: true,
  status: "connected",
  hasCredentials: true,
  authHint: "••••7K2Q",
  accountLabel: "@boky_ops_bot",
  config: { platform: "telegram", pollTimeoutSec: 30 },
  chatMode: "dm_only",
  groupTriggerMode: "mention_or_reply",
  allowedSenders: ["123456789"],
  approverSenders: ["123456789"],
  allowedGroups: [],
  readScopes: [],
  forwardOwnerReplies: false,
  allowPrivateHost: false,
  qrAvailable: false,
  qrUpdatedAt: null,
  qrExpiresAt: null,
  blockedCount: 0,
  threadCount: 1,
  lastConnectedAt: T0 + 115_000,
  lastMessageAt: T0 + 116_000,
  lastError: null,
  createdAt: T0,
  updatedAt: T0 + 116_000,
};

export const events: Event[] = [
  {
    seq: 1,
    ts: T0 + 5000,
    type: "device.status",
    data: { deviceId: ids.vm, status: "online", lastSeenAt: T0 + 5000 },
  },
  {
    seq: 2,
    ts: T0 + 10_000,
    type: "conversation.created",
    data: { conversation },
  },
  {
    seq: 3,
    ts: T0 + 10_000,
    type: "message.created",
    data: { message: userMessage },
  },
  {
    seq: 4,
    ts: T0 + 10_100,
    type: "run.started",
    data: { run: { ...runningRun, status: "running" } },
  },
  ...traceSteps.map(
    (step, i): Event => ({
      seq: 5 + i,
      ts: step.startedAt,
      type: "trace.step",
      data: { step },
    }),
  ),
  { seq: 10, ts: T0 + 12_001, type: "approval.requested", data: { approval } },
  {
    seq: 11,
    ts: T0 + 12_001,
    type: "run.updated",
    data: { run: { ...runningRun, status: "awaiting_approval" } },
  },
  {
    seq: 12,
    ts: T0 + 14_000,
    type: "approval.resolved",
    data: {
      approval: {
        ...approval,
        status: "approved",
        decidedBy: ids.owner,
        decidedAt: T0 + 14_000,
        scope: "once",
      },
    },
  },
  {
    seq: 13,
    ts: T0 + 18_500,
    type: "message.created",
    data: { message: { ...answer, text: "Your VM home has", final: false } },
  },
  {
    seq: 14,
    ts: T0 + 19_000,
    type: "message.updated",
    data: { message: answer },
  },
  { seq: 15, ts: T0 + 19_000, type: "run.finished", data: { run } },
  {
    seq: 16,
    ts: T0 + 19_500,
    type: "conversation.updated",
    data: { conversation },
  },
  { seq: 17, ts: T0 + 20_000, type: "device.updated", data: { device: pc } },
  {
    seq: 18,
    ts: T0 + 30_000,
    type: "conversation.deleted",
    data: { conversationId: ids.conversation },
  },
  // After the rest, so tests that replay a prefix of this list are unchanged.
  {
    seq: 19,
    ts: T0 + 40_000,
    type: "secret.requested",
    data: { request: secretRequest },
  },
  {
    seq: 20,
    ts: T0 + 52_000,
    type: "secret.resolved",
    data: {
      request: {
        ...secretRequest,
        status: "submitted",
        resolvedAt: T0 + 52_000,
      },
    },
  },
  {
    seq: 21,
    ts: T0 + 60_000,
    type: "secret.quarantined",
    data: { quarantine },
  },
  {
    seq: 22,
    ts: T0 + 70_000,
    type: "secret.quarantineResolved",
    data: {
      quarantine: { ...quarantine, status: "kept", resolvedAt: T0 + 70_000 },
    },
  },
  { seq: 24, ts: T0 + 85_000, type: "task.updated", data: { task } },
  {
    seq: 27,
    ts: T0 + 95_000,
    type: "task.deleted",
    data: {
      taskId: ids.task2,
      userId: ids.owner,
    },
  },
  {
    seq: 28,
    ts: T0 + 96_000,
    type: "runtime.login",
    data: {
      login: {
        runtimeId: "claude-code",
        state: "waiting",
        url: "https://claude.ai/oauth/authorize?code=true&state=abc",
        paste: true,
      },
    },
  },
  {
    seq: 29,
    ts: T0 + 97_000,
    type: "hub.settings.changed",
    data: {
      settings: {
        features: {
          sharing: false,
          routines: true,
          projects: true,
          devices: true,
        },
        runtimeSandbox: true,
      },
    },
  },
  // OB-01: a bot created or changed, by a client or by a bot's `create_bot`/`update_bot`.
  { seq: 30, ts: T0 + 98_000, type: "bot.changed", data: { bot: boss } },
  // RA-25: a screen-control grant, after the conversation's delete in this fixture stream;
  // the client store ignores it because the conversation is gone.
  {
    seq: 31,
    ts: T0 + 99_000,
    type: "screen_session.changed",
    data: {
      deviceId: ids.pc,
      botId: boss.id,
      conversationId: ids.conversation,
      expiresAt: T0 + 699_000,
    },
  },
  // SV-01: a vault item added, then deleted. Metadata only, never a value.
  {
    seq: 32,
    ts: T0 + 100_000,
    type: "vault.changed",
    data: { item: vaultItem },
  },
  {
    seq: 33,
    ts: T0 + 101_000,
    type: "vault.removed",
    data: { ids: [vaultItem.id] },
  },
  // OB-66: a bot deleted outright; a client reads `bot.list` again and drops it.
  { seq: 34, ts: T0 + 102_000, type: "bot.deleted", data: { botId: boss.id } },
  // OB-78c: a saved recipe changed; its owner's screen upserts it by id.
  {
    seq: 35,
    ts: T0 + 103_000,
    type: "recipe.changed",
    data: { recipe: recipeView },
  },
  // RD-01: the browser help card, after the conversation's delete in this fixture stream;
  // the client store ignores it because the conversation is gone.
  {
    seq: 36,
    ts: T0 + 104_000,
    type: "browser.help",
    data: { help: browserHelp },
  },
  // RD-02: a device's desktop side changed (a box started and is running).
  {
    seq: 37,
    ts: T0 + 105_000,
    type: "desktop.updated",
    data: { desktop: desktopDevice },
  },
  // CN-01b: the browser finished an MCP sign-in; the owner's open Settings tab upserts the
  // tile by connector id.
  {
    seq: 38,
    ts: T0 + 106_000,
    type: "mcpServer.changed",
    data: { server: mcpServerView },
  },
  // RD-05: the desktop hand-off card, like the browser one after the conversation's
  // delete; the client store ignores it for the same reason.
  {
    seq: 39,
    ts: T0 + 107_000,
    type: "desktop.help",
    data: { help: desktopHelp },
  },
  {
    seq: 41,
    ts: T0 + 109_000,
    type: "hub.update.changed",
    data: {
      status: {
        state: "available",
        mode: "docker-compose",
        channel: "release",
        canApply: true,
        currentVersion: "0.1.0",
        currentCommit: "1ff44ce",
        latestVersion: "0.2.0",
        latestCommit: "abc1234",
        releaseNotes: "1-click updates and bug fixes",
        releaseUrl: "https://github.com/BokyApps/BokyBot/releases/tag/v0.2.0",
        publishedAt: T0,
        checkedAt: T0 + 109_000,
        dismissedVersion: null,
        error: null,
        progressMessage: null,
        requestId: null,
      },
    },
  },
  {
    seq: 42,
    ts: T0 + 110_000,
    type: "device.deleted",
    data: { deviceId: ids.phone },
  },
  {
    seq: 43,
    ts: T0 + 111_000,
    type: "run.text",
    data: {
      runId: run.id,
      conversationId: ids.conversation,
      text: "Your VM home has",
    },
  },
  // A notification category toggled on another device: clients update the categories
  // they gate local notifications with. It wakes nobody.
  {
    seq: 44,
    ts: T0 + 112_000,
    type: "push.preferences.changed",
    data: {
      preferences: {
        messages: true,
        approvals: true,
        errors: true,
        routines: true,
        tasks: true,
      },
    },
  },
  // Account-wide approval mode changed on another device: clients sync live.
  {
    seq: 45,
    ts: T0 + 113_000,
    type: "user.approvalMode.changed",
    data: { mode: "auto" },
  },
  // A per-bot, per-device approval mode changed on another device: clients sync live.
  {
    seq: 46,
    ts: T0 + 114_000,
    type: "approval.botDeviceMode.changed",
    data: { botId: ids.boss, deviceId: ids.pc, mode: "yolo" },
  },
  // UI appearance preferences changed on another device: every connected client updates live.
  {
    seq: 47,
    ts: T0 + 115_000,
    type: "user.preferences.changed",
    data: {
      preferences: {
        themeScheme: "catppuccin",
        themeMode: "dark",
        dictationAutoSend: false,
        dictationLanguage: "af",
        dictationVocabulary: "BokyBot, Hilda",
        dictationShortcut: "Ctrl+Shift+Space",
      },
    },
  },
  {
    seq: 48,
    ts: T0 + 116_000,
    type: "device.update",
    data: { device: deviceUpdate },
  },
  {
    seq: 49,
    ts: T0 + 117_000,
    type: "gateway.changed",
    data: { gateway: botGateway },
  },
  {
    seq: 50,
    ts: T0 + 118_000,
    type: "gateway.deleted",
    data: { gatewayId: ids.botGateway, botId: ids.boss },
  },
  // User opened/read a conversation on one device: clear notifications across all devices.
  {
    seq: 51,
    ts: T0 + 119_000,
    type: "notifications.cleared",
    data: { conversationId: ids.conversation, scope: "conversation" },
  },
  {
    seq: 52,
    ts: T0 + 120_000,
    type: "room.updated",
    data: { roomId: ids.room, snapshot: roomSnapshot },
  },
  {
    seq: 53,
    ts: T0 + 121_000,
    type: "room.message.created",
    data: { roomId: ids.room, message: roomMessage },
  },
  {
    seq: 54,
    ts: T0 + 122_000,
    type: "room.turn.updated",
    data: { roomId: ids.room, turn: roomTurn },
  },
];
