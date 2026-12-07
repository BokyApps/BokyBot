import { z } from "zod";

/**
 * Entity ids are `<prefix>_<body>`. The prefix is checked by each schema, so a
 * device id can never be accepted where a user id is expected (and vice versa).
 * Ids are opaque: never parse meaning out of the body.
 */
export const ID_PREFIXES = {
  user: "usr",
  device: "dev",
  bot: "bot",
  conversation: "cnv",
  message: "msg",
  run: "run",
  traceStep: "stp",
  toolCall: "call",
  provider: "prv",
  modelPreset: "mdl",
  approval: "apr",
  skillProposal: "skp",
  skillCuratorProposal: "skc",
  routine: "rtn",
  secretRequest: "srq",
  // P-09: the placeholder a quarantined value leaves reads `[secret held: …, q_…]`.
  quarantine: "q",
  secretSource: "src",
  memoryWrite: "mwr",
  wikiWrite: "wwr",
  pushSubscription: "psh",
  attachment: "att",
  project: "prj",
  projectProposal: "ppr",
  card: "crd",
  cardNote: "cnt",
  needsYouBatch: "nyb",
  lesson: "lsn",
  // CN-04a: one connected email account or calendar feed.
  connector: "con",
  // OB-78c: a recipe Boss built and saved, as distinct from a built-in file's id.
  recipe: "rcp",
  // RD-01: one time-limited handover of the bot's browser to its owner.
  browserHelp: "bhp",
  // BE-01: one of the owner's own email addresses, verified by a code.
  emailAddress: "ema",
  // RD-02: one desktop box on one device.
  desktopBox: "dsb",
  // RD-05: one time-limited hand-off of a desktop box to its owner.
  desktopHelp: "dhf",
  // GitHub / Forgejo account PAT connection for bot & project repository access.
  gitAccount: "git",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

const BODY = "[A-Za-z0-9]{6,64}";

function idSchema<K extends IdKind>(kind: K) {
  const re = new RegExp(`^${ID_PREFIXES[kind]}_${BODY}$`);
  return z
    .string()
    .regex(re, `expected a ${kind} id (${ID_PREFIXES[kind]}_…)`)
    .brand<`${K}Id`>();
}

export const UserId = idSchema("user");
export type UserId = z.infer<typeof UserId>;
export const DeviceId = idSchema("device");
export type DeviceId = z.infer<typeof DeviceId>;
export const BotId = idSchema("bot");
export type BotId = z.infer<typeof BotId>;
export const ConversationId = idSchema("conversation");
export type ConversationId = z.infer<typeof ConversationId>;
export const MessageId = idSchema("message");
export type MessageId = z.infer<typeof MessageId>;
export const RunId = idSchema("run");
export type RunId = z.infer<typeof RunId>;
export const TraceStepId = idSchema("traceStep");
export type TraceStepId = z.infer<typeof TraceStepId>;
export const ToolCallId = idSchema("toolCall");
export type ToolCallId = z.infer<typeof ToolCallId>;
export const ProviderId = idSchema("provider");
export type ProviderId = z.infer<typeof ProviderId>;
export const ModelPresetId = idSchema("modelPreset");
export type ModelPresetId = z.infer<typeof ModelPresetId>;
export const ApprovalId = idSchema("approval");
export type ApprovalId = z.infer<typeof ApprovalId>;
export const SkillProposalId = idSchema("skillProposal");
export type SkillProposalId = z.infer<typeof SkillProposalId>;
export const SkillCuratorProposalId = idSchema("skillCuratorProposal");
export type SkillCuratorProposalId = z.infer<typeof SkillCuratorProposalId>;
export const RoutineId = idSchema("routine");
export type RoutineId = z.infer<typeof RoutineId>;
export const SecretRequestId = idSchema("secretRequest");
export type SecretRequestId = z.infer<typeof SecretRequestId>;
export const QuarantineId = idSchema("quarantine");
export type QuarantineId = z.infer<typeof QuarantineId>;
export const SecretSourceId = idSchema("secretSource");
export type SecretSourceId = z.infer<typeof SecretSourceId>;
export const MemoryWriteId = idSchema("memoryWrite");
export type MemoryWriteId = z.infer<typeof MemoryWriteId>;
export const WikiWriteId = idSchema("wikiWrite");
export type WikiWriteId = z.infer<typeof WikiWriteId>;
export const PushSubscriptionId = idSchema("pushSubscription");
export type PushSubscriptionId = z.infer<typeof PushSubscriptionId>;
export const AttachmentId = idSchema("attachment");
export type AttachmentId = z.infer<typeof AttachmentId>;
export const ProjectId = idSchema("project");
export type ProjectId = z.infer<typeof ProjectId>;
export const ProjectProposalId = idSchema("projectProposal");
export type ProjectProposalId = z.infer<typeof ProjectProposalId>;
export const CardId = idSchema("card");
export type CardId = z.infer<typeof CardId>;
export const CardNoteId = idSchema("cardNote");
export type CardNoteId = z.infer<typeof CardNoteId>;
export const NeedsYouBatchId = idSchema("needsYouBatch");
export type NeedsYouBatchId = z.infer<typeof NeedsYouBatchId>;
export const LessonId = idSchema("lesson");
export type LessonId = z.infer<typeof LessonId>;
export const ConnectorId = idSchema("connector");
export type ConnectorId = z.infer<typeof ConnectorId>;
export const RecipeId = idSchema("recipe");
export type RecipeId = z.infer<typeof RecipeId>;
export const BrowserHelpId = idSchema("browserHelp");
export type BrowserHelpId = z.infer<typeof BrowserHelpId>;
export const EmailAddressId = idSchema("emailAddress");
export type EmailAddressId = z.infer<typeof EmailAddressId>;
export const DesktopBoxId = idSchema("desktopBox");
export type DesktopBoxId = z.infer<typeof DesktopBoxId>;
export const DesktopHelpId = idSchema("desktopHelp");
export type DesktopHelpId = z.infer<typeof DesktopHelpId>;
export const GitAccountId = idSchema("gitAccount");
export type GitAccountId = z.infer<typeof GitAccountId>;

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32, lowercase

/** A new random id (130 bits of entropy) for the given entity kind. */
export function newId<K extends IdKind>(
  kind: K,
  randomBytes: (size: number) => Uint8Array = (size) =>
    crypto.getRandomValues(new Uint8Array(size)),
): z.infer<ReturnType<typeof idSchema<K>>> {
  const bytes = randomBytes(26);
  let body = "";
  for (const b of bytes) body += ALPHABET[b & 31];
  return `${ID_PREFIXES[kind]}_${body}` as z.infer<
    ReturnType<typeof idSchema<K>>
  >;
}
