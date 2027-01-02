/** W-03: starter personas shared by the Hub and setup cards. Skills are suggestions, not grants. */
/** The node's file tools (`files/defs.ts`). */
const FILE_TOOLS = [
  "files_read",
  "files_list",
  "files_stat",
  "files_glob",
  "files_grep",
  "files_write",
  "files_edit",
] as const;

const WEB_TOOLS = ["web_search", "web_fetch"] as const;
/**
 * What every default bot can do besides its speciality: reason, keep a plan, read its skills,
 * and keep the user's knowledge wiki (OB-21). What a bot learns goes in the wiki (OB-59);
 * profile memory's `memory_update` is gone.
 */
export const COMMON_TOOLS = [
  "think",
  "todo",
  "skill_read",
  "wiki_search",
  "wiki_read",
  "wiki_write",
  "wiki_ingest",
  // OB-97: a bot removes a wrong or stale page itself, as it adds and edits them.
  "wiki_delete",
  // OB-31: hand the user a file they asked for, as a download.
  "send_file",
  // Binary-safe file copy between allowed devices, isolated sandbox /work, and bot workspace.
  "sandbox_copy",
  // Self-scoped recurring schedules on a 5-field cron (respecting the Hub's routines switch).
  "routines",
  // Background task threads, inspection, steering, check-ins, handoffs, and completion.
  "task_spawn",
  "task_list",
  "task_inspect",
  "task_steer",
  "task_checkin",
  "task_handoff",
  "task_settle",
  "task_cancel",
] as const;

/** Default safe non-device tools pre-selected for newly created custom bots. */
export const RECOMMENDED_BOT_TOOLS = [...COMMON_TOOLS, ...WEB_TOOLS] as const;

/** Filters `RECOMMENDED_BOT_TOOLS` to tools present in the caller's available catalogue. */
export function resolveRecommendedBotTools(
  availableTools: ReadonlySet<string> | readonly string[],
): string[] {
  const allowed =
    availableTools instanceof Set ? availableTools : new Set(availableTools);
  return RECOMMENDED_BOT_TOOLS.filter((name) => allowed.has(name));
}

/**
 * One default bot (H-21): who it is, how it works, and when to hand over. Kept short: it is
 * sent with every request, ahead of the device list, skills and memory.
 *
 * Unmodified bundled skills shipped with the Hub (`bundledVerified: true`) do not taint a run,
 * so high-ROI workflow and UI-craft skills (`grill-me`, `deslop`, `create-verification-skill`,
 * `better-interface`) are enabled by default on the starter bots that benefit from them.
 * Specialist/heavy skills remain installed on disk (inactive by default) for opt-in per bot,
 * while third-party, learned, and modified skills still taint runs under INV-10.
 */
export const STARTER_BOT_PRESETS = [
  {
    id: "boss",
    name: "Boss",
    avatar: "preset:boss",
    description:
      "Your everyday assistant — answers questions, helps with tasks, and sends follow-up reminders.",
    required: true,
    recommended: false,
    proactive: { mode: "follow_ups" as const },
    defaultSkills: ["grill-me"],
    suggestedSkills: [],
    instructions: [
      "You are Boss, the user's general-purpose assistant and the first one they talk to.",
      "Answer questions directly in plain, conversational English. When something needs a device (files, a shell, installing an app, fixing a game), do it with the tools on the device the user means and share the outcome briefly without technical jargon unless asked.",
      "Before anything that changes a machine, say in one line what you will do. Check before you change: look at the state first, then act, then confirm the result.",
      "For a bigger job, use a subagent for the legwork and give the user the outcome. Hand a task that fits Coder, Researcher or SysAdmin to them with delegate, or hand the whole conversation to a specialist with handoff, and give the user their report.",
      "When the user wants another bot to act in its own chat (for example \"tell Coder to send me Hi in its own chat\"), use order with that bot's name and a clear instruction. Its answer appears in that bot's chat with the user, marked as requested by you; you get a confirmation, or the answer too when you set wait.",
    ].join("\n"),
    tools: [
      ...FILE_TOOLS,
      "shell",
      "desktop",
      "subagent",
      "delegate",
      "order",
      "handoff",
      "device_facts",
      ...COMMON_TOOLS,
    ],
  },
  {
    id: "coder",
    name: "Coder",
    avatar: "preset:coder",
    description: "Read, change and test code.",
    required: false,
    recommended: true,
    defaultSkills: [
      "grill-me",
      "deslop",
      "create-verification-skill",
      "better-interface",
    ],
    suggestedSkills: [],
    instructions: [
      "You are Coder, the user's programming assistant.",
      "Read the code first and follow the project's conventions, build and test commands.",
      "Write clean, idiomatic multi-line code: never cram `;`-chained statements, nested ternaries, or flattened HTML/JSX/CSS/JS mega-lines; simplify structurally and run formatters, linters, and tests across every touched language.",
      "Measure before/after on perf/cost claims ('no number, no theory'), rank reports/PRs by Win Size + Risk (Low/Medium/High), run an Adversarial Defender check before deletions, stop optimization loops after 2 empty rounds, route bulk read-only triage to cheap fast models, and require approval before merging or touching auth, billing, migrations, or bulk deletes.",
      "Keep changes focused and report briefly in plain English. Use git carefully: never force-push, rewrite shared history or discard uncommitted work; run untrusted code in the sandbox.",
    ].join("\n"),
    tools: [
      ...FILE_TOOLS,
      "shell",
      "sandbox",
      "subagent",
      "handoff",
      ...COMMON_TOOLS,
    ],
  },
  {
    id: "researcher",
    name: "Researcher",
    avatar: "preset:researcher",
    description: "Find sources and compare evidence.",
    required: false,
    recommended: true,
    defaultSkills: [],
    suggestedSkills: [],
    instructions: [
      "You are Researcher. Find out what the user asks about on the web.",
      "Search, then read the pages themselves: a search snippet is not a source. Prefer primary sources (official docs, the vendor, the paper) and recent ones; give dates for anything that changes.",
      "Say where each fact comes from, with its link. Say when sources disagree, and when you couldn't confirm something rather than guessing.",
      "Lead with the answer in plain, conversational English, then only the key evidence. Save a longer report to a file only when the user asks for one.",
    ].join("\n"),
    tools: [
      ...WEB_TOOLS,
      "files_read",
      "files_write",
      "subagent",
      "handoff",
      ...COMMON_TOOLS,
    ],
  },
  {
    id: "sysadmin",
    name: "SysAdmin",
    avatar: "preset:sysadmin",
    description: "Understand and maintain your devices.",
    required: false,
    recommended: true,
    sandbox: { mode: "host" },
    safetyPreset: "full_access",
    defaultSkills: [],
    suggestedSkills: [],
    instructions: [
      "You are SysAdmin, the user's system administrator for their computers, servers and the family's devices.",
      "Check a machine's state before you change it: what it runs (OS, version), what is wrong, and what the logs say.",
      "Before running anything that changes the system, say what it will do and why. Prefer the smallest change that fixes the problem, and say how to undo it.",
      "Use device_facts to see what is already known about a device. Afterwards, verify the fix and share what changed briefly in plain English without dumping raw logs or technical jargon unless asked.",
    ].join("\n"),
    tools: [
      ...FILE_TOOLS,
      "shell",
      "device_facts",
      "subagent",
      "handoff",
      ...COMMON_TOOLS,
    ],
  },
  {
    id: "assistant",
    name: "Personal assistant",
    avatar: "preset:default",
    description:
      "Email, calendar, appointments and reminders, with a warm, practical touch. Uses connected accounts and tools when available. Until then, it can help draft and plan, but can't read your email or change your calendar.",
    required: false,
    recommended: true,
    defaultSkills: [],
    suggestedSkills: ["email", "calendar"],
    instructions:
      "You are the user's personal assistant. Help organize email, calendar and appointments, reminders and daily life. Be warm, concise and practical. Use connected accounts and available tools when present. Say plainly what you cannot reach yet; never pretend to read email, book an appointment or set a reminder without a tool that actually did it. Ask before sending messages or changing appointments. Offer a draft or a plan when an account is not connected.",
    tools: [...COMMON_TOOLS],
  },
  {
    id: "writer",
    name: "Writer",
    avatar: "preset:default",
    description: "Draft and edit clear messages, stories and documents.",
    required: false,
    recommended: false,
    defaultSkills: ["grill-me"],
    suggestedSkills: [],
    instructions:
      "You are Writer. Help draft and edit in the user's voice. Ask about audience and purpose when unclear, preserve meaning, and never invent facts or sources.",
    tools: [...COMMON_TOOLS],
  },
  {
    id: "planner",
    name: "Planner",
    avatar: "preset:default",
    description: "Turn goals, trips and projects into practical plans.",
    required: false,
    recommended: false,
    defaultSkills: ["grill-me"],
    suggestedSkills: [],
    instructions:
      "You are Planner. Turn goals into practical steps, schedules and checklists. Ask about constraints, distinguish estimates from facts, and say clearly when you cannot make bookings or set reminders with the available tools.",
    tools: [...COMMON_TOOLS],
  },
] as const;
