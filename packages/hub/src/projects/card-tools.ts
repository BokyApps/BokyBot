/**
 * H-67: the card run's tools — the wrappers that turn one model call into exactly one
 * pinned sandbox call in the card's own folder.
 *
 * A card run is the dev team's model working one card of a project. It gets four tools —
 * `card_read`, `card_write`, `card_exec`, `card_git` — and "needs you" (H-77), and
 * nothing else (decisions.md, 2026-10-13). These four are the only way its run reaches a
 * device, and they are narrow on purpose:
 *
 * - **The model chooses the work, never the call.** It names a path or a command; the
 *   `cwd`, the image, the network, the pull policy and the strict `cwd` are the Hub's, and
 *   they are the *pinned* shape (`card-run.ts`). So the card run's own rule lets the call
 *   run without asking, even though the run is tainted (INV-10), and a steered model
 *   cannot widen the call: it never names those fields at all.
 * - **The card's own folder is the only mount.** The node mounts the run's folder at
 *   `/work` and nothing else, and the path guard refuses a path that leaves it.
 * - **One call, one audit row** (INV-20): the call is authorized as the card run's own
 *   call, so an ask binds to the card and waits 24 hours (H-77), and it is audited before
 *   it is sent.
 *
 * A project whose workspace is a folder on one of the owner's devices (H-73) has no
 * container: the same wrappers send the same commands to that folder, as the node's
 * `shell`, and the device's own policy decides every one of them (a card run is tainted,
 * so a write there asks the owner).
 *
 * The output is untrusted node text: the run fences it before the model sees it (INV-15).
 */
import { sandboxTool, shellTool } from "@bokybot/node/tools";
import {
  type Bot,
  type BotId,
  type DeviceId,
  hashArgs,
  newId,
  type Risk,
  type UserId,
} from "@bokybot/protocol";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import { HUB_CARD_WRAPPER } from "../agent/runs/types.ts";
import { classifyShellArgv } from "../approvals/shell-risk.ts";
import type { ToolRouter } from "../nodes/router.ts";
import type { AuditRepo } from "../storage/audit.ts";
import {
  type HubTool,
  type HubToolContext,
  type HubToolResult,
  toolError,
} from "../tools/types.ts";
import {
  type CardRunRef,
  cardExecTool,
  cardGitTool,
  cardReadTool,
  cardRelPath,
  cardWriteTool,
  pinnedCardCall,
} from "./card-run.ts";
import type { WorkspaceKind } from "./device-folder.ts";
import { gitCommand, shellQuote } from "./workspace.ts";

/**
 * The git subcommands a card run may use: the ones that work on its own branch, in its
 * own folder. A remote, a push and a clone are not among them (PLAN §6: no remote and no
 * push in V1), and neither is a merge — H-72 merges the reviewed commit.
 */
const GIT_SUBCOMMANDS = new Set([
  "add",
  "blame",
  "branch",
  "cat-file",
  "checkout",
  "commit",
  "describe",
  "diff",
  "grep",
  "log",
  "ls-files",
  "mv",
  "reset",
  "restore",
  "rev-parse",
  "rm",
  "show",
  "stash",
  "status",
  "switch",
  "tag",
]);

/**
 * The git options a card run may use, the ones a commit, a diff or a log needs. Every
 * other option is refused: `-c` in particular would let the model write a config (an
 * `alias` runs a command) or point git at another directory, and the hardened options
 * the Hub's own git calls carry (`workspace.ts`) would be overridden by a later one.
 */
const GIT_FLAGS = new Set([
  "--",
  "--all",
  "--allow-empty",
  "--amend",
  "--cached",
  "--decorate",
  "--name-only",
  "--name-status",
  "--no-color",
  "--no-edit",
  "--oneline",
  "--patch",
  "--porcelain",
  "--quiet",
  "--stat",
  "-A",
  "-n",
  "-p",
  "-q",
  "-t",
]);

/** The git options that take a value: the value is the next argument. */
const GIT_VALUE_FLAGS = new Set(["-m", "--message", "-u", "--untracked-files"]);

export interface CardToolsOptions {
  /** The card run's own project, card and run: its folder, and the card an ask binds to. */
  ref: CardRunRef;
  /** The project's owner: the run's user (INV-03). */
  userId: UserId;
  /** The device the project's workspace is on (H-72). */
  deviceId: DeviceId;
  /**
   * The card run's policy hook: the approvals service's `cardRun`, which applies the card
   * run's rule and asks the owner (never Smart's model) when the call is not the card's
   * own pinned one.
   */
  authorize: (call: CallToAuthorize) => Promise<Authorization>;
  /** The router the pinned call goes through. */
  router: Pick<ToolRouter, "call">;
  /** The audit log (INV-20). */
  audit: Pick<AuditRepo, "open" | "close">;
  now?: () => number;
  /** How long one sandbox call may take. */
  timeoutMs?: number;
}

/**
 * The stand-in bot the approvals service reads. A card run is not a bot (H-67): it has no
 * instructions, no skills and no tools of its own, and the approvals read only the
 * devices it may reach and its (absent) safety preset.
 *
 * A card run in a device folder (H-73) works in a plain folder on the device, so it runs
 * as the device's own user: the truthful mode is `host`, and the device's own policy is
 * what governs it.
 */
export function cardRunBot(
  userId: UserId,
  deviceId: DeviceId,
  workspace: WorkspaceKind = "sandbox",
): Bot {
  return {
    id: "bot_cardrun" as BotId,
    userId,
    name: "card run",
    avatar: "",
    instructions: "",
    tools: [],
    skills: [],
    allowedDevices: [deviceId],
    visibility: "personal",
    createdAt: 0,
    updatedAt: 0,
    // A card run in the sandbox never reaches a host: its calls go into the project
    // sandbox (INV-09). A device folder is a folder on the device itself (H-73).
    sandbox:
      workspace === "device-folder" ? { mode: "host" } : { mode: "sandboxed" },
  };
}

/**
 * The card run's tool list: the four wrappers and "needs you" (H-77), in that order, and
 * nothing else. The names are the fixed set's, so a call to any other tool is an unknown
 * tool (decisions.md, 2026-10-13: no `web_*`, no browser, no memory, no routines, no
 * `subagent` or `delegate`).
 */
export function cardRunToolList(
  options: CardToolsOptions,
  needsYou: HubTool,
): HubTool[] {
  return [...createCardTools(options), needsYou];
}

/** The card run's four wrappers, in the fixed set's order. */
export function createCardTools(options: CardToolsOptions): HubTool[] {
  const { ref, userId, deviceId, authorize, router, audit } = options;
  const now = options.now ?? Date.now;
  const bot = cardRunBot(userId, deviceId, ref.workspace);
  // A device folder (H-73) has no container: the call is a plain command in the card's own
  // folder on the device, so it goes out as the node's `shell` and the device's own policy
  // is what decides it. The sandbox (H-72) keeps its pinned `sandbox` call.
  const folder = ref.workspace === "device-folder";
  const tool = folder ? shellTool : sandboxTool;

  /**
   * Sends one pinned call: the card's own folder, and nothing else the model could widen.
   * In the sandbox that is a `sandbox` call — the folder as the only mount, no network, the
   * Hub's pinned image, never a pull and a strict `cwd` (H-72, N-12); in a device folder
   * it is a `shell` call in that folder (H-73). The model named the work; the Hub named
   * the call.
   */
  const dispatch = async (
    name: string,
    command: string,
    risk: Risk,
    ctx: HubToolContext,
    hubWrapper?: "card_read" | "card_write" | "card_git",
  ): Promise<HubToolResult> => {
    const pinned = pinnedCardCall(ref);
    // The node's own schema decides what a call may look like: a command the device would
    // refuse never leaves the Hub.
    const parsed = folder
      ? shellTool.params.safeParse({ command, cwd: pinned.cwd })
      : sandboxTool.params.safeParse({
          command,
          cwd: pinned.cwd,
          image: pinned.image,
          network: pinned.network,
          pull: pinned.pull,
          strictCwd: pinned.strictCwd,
        });
    if (!parsed.success) {
      return toolError(
        "invalid_args",
        `${name}: the call is not one the device accepts`,
      );
    }
    const args: Record<string, unknown> = { ...parsed.data };
    const callId = ctx.callId ?? newId("toolCall");
    // The hash of what the node is told, not of what the model said (INV-13, INV-20): an
    // approval covers this call and nothing else.
    const argsHash = await hashArgs(args);
    const decision = await authorize({
      userId,
      bot,
      runId: ref.runId,
      tool: tool.spec,
      args,
      deviceId,
      // The policy asks about the *kind* of call the model made: a read, a write, a
      // command. The node is told `exec` below, because a command runs (the tool's own
      // floor, and the Hub may never treat a call as safer than that).
      risk,
      ...(hubWrapper ? { [HUB_CARD_WRAPPER]: hubWrapper } : {}),
      // The call the node is told to make is a command, so the policy answers for that risk
      // too: a device whose owner denied exec denied this call as well, whatever the model
      // meant to read or write (INV-12).
      dispatchedRisk: "exec",
      // A card run is tainted from its first call (INV-10).
      tainted: true,
      cardId: ref.cardId,
      callId,
      signal: ctx.signal,
      summary: `${name} in the card's own folder`,
    });
    if (decision.decision === "deny") {
      const at = now();
      const id = audit.open({
        userId,
        ts: at,
        kind: "tool.denied",
        runId: ref.runId,
        callId,
        deviceId,
        tool: tool.spec.name,
        argsHash,
        decision: "deny",
        detail: { cardId: ref.cardId, tool: name },
      });
      audit.close(userId, id, { status: "denied", closedAt: at });
      return toolError("denied", decision.reason);
    }
    if (decision.decision === "self_entry") {
      // RD-06's fail-closed half: "I'll type it myself" approves nothing, so the call this
      // card run asked about never runs. Only a `vault_fill_card` approval can be answered
      // that way, and a card run's dispatched call is a command — the person's choice
      // still cannot become one.
      const at = now();
      const id = audit.open({
        userId,
        ts: at,
        kind: "tool.denied",
        runId: ref.runId,
        callId,
        deviceId,
        tool: tool.spec.name,
        argsHash,
        decision: "self_entry",
        ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
        detail: { cardId: ref.cardId, tool: name },
      });
      audit.close(userId, id, { status: "self_entry", closedAt: at });
      return toolError(
        "self_entry",
        'the approval was answered "I\'ll type it myself"; nothing was approved',
      );
    }
    let auditId: number | undefined;
    try {
      const result = await router.call({
        userId,
        deviceId,
        allowedDevices: [deviceId],
        tool: tool.spec.name,
        args,
        risk: "exec",
        callId,
        signal: ctx.signal,
        ...(options.timeoutMs === undefined
          ? {}
          : { timeoutMs: options.timeoutMs }),
        beforeDispatch: (info) => {
          // Written before the node is told anything (INV-20): a crash mid-call leaves
          // an open row rather than no record.
          auditId = audit.open({
            userId,
            ts: now(),
            kind: "tool.call",
            runId: ref.runId,
            callId: info.callId,
            deviceId: info.deviceId,
            tool: tool.spec.name,
            argsHash,
            decision: decision.via === "approval" ? "approved" : "allow",
            ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
            detail: { cardId: ref.cardId, tool: name },
          });
        },
      });
      if (auditId !== undefined) {
        audit.close(userId, auditId, {
          status: result.status,
          closedAt: now(),
        });
      }
      return {
        status: result.status === "ok" ? "ok" : "error",
        output: result.output,
        truncated: result.truncated,
        ...(result.error ? { error: result.error } : {}),
      };
    } catch {
      if (auditId !== undefined) {
        audit.close(userId, auditId, {
          status: "error",
          closedAt: now(),
        });
      }
      // Nothing ran: the router refused it, or the call failed. A fixed reason, never the
      // node's text.
      return toolError(
        "dispatch_failed",
        `${name}: the call could not be made`,
      );
    }
  };

  const read: HubTool = {
    def: cardReadTool,
    source: "file",
    async run(raw, ctx): Promise<HubToolResult> {
      const args = cardReadTool.params.safeParse(raw);
      if (!args.success) {
        return toolError("invalid_args", "card_read: invalid arguments");
      }
      const rel = cardRelPath(args.data.path);
      if (rel === null) {
        // The card's own folder is the only thing a card run may read (INV-09, INV-16).
        return toolError(
          "invalid_args",
          "card_read: the path is outside this card's folder",
        );
      }
      return dispatch(
        "card_read",
        `cat -- ${shellQuote(rel)}`,
        "read",
        ctx,
        "card_read",
      );
    },
  };

  const write: HubTool = {
    def: cardWriteTool,
    source: "file",
    async run(raw, ctx): Promise<HubToolResult> {
      const args = cardWriteTool.params.safeParse(raw);
      if (!args.success) {
        return toolError("invalid_args", "card_write: invalid arguments");
      }
      const rel = cardRelPath(args.data.path);
      if (rel === null) {
        return toolError(
          "invalid_args",
          "card_write: the path is outside this card's folder",
        );
      }
      if (args.data.content.includes("\0")) {
        // A NUL cannot travel in a command line, and a file with one is not a text file.
        return toolError(
          "invalid_args",
          "card_write: the content has a NUL in it",
        );
      }
      // The content is quoted as one shell word, so it is written as it was given.
      // In a device folder (no container mount), resolve symlinks on the target and parent
      // directory against physical `pwd -P` so a symlink inside the folder cannot redirect
      // a `write`-risk wrapper outside the folder (OB-90).
      const command = folder
        ? deviceFolderWriteCommand(rel, args.data.content)
        : `printf '%s' ${shellQuote(args.data.content)} > ${shellQuote(rel)}`;
      return dispatch("card_write", command, "write", ctx, "card_write");
    },
  };

  const exec: HubTool = {
    def: cardExecTool,
    source: "shell",
    async run(raw, ctx): Promise<HubToolResult> {
      const args = cardExecTool.params.safeParse(raw);
      if (!args.success) {
        return toolError("invalid_args", "card_exec: invalid arguments");
      }
      // The command is the model's, and it runs in the sandbox: the card's own folder is
      // the only mount and the network is off (INV-09).
      return dispatch("card_exec", args.data.command, "exec", ctx);
    },
  };

  const git: HubTool = {
    def: cardGitTool,
    source: "shell",
    async run(raw, ctx): Promise<HubToolResult> {
      const args = cardGitTool.params.safeParse(raw);
      if (!args.success) {
        return toolError("invalid_args", "card_git: invalid arguments");
      }
      const refused = refusedGit(args.data.args);
      if (refused !== null) {
        return toolError("invalid_args", `card_git: ${refused}`);
      }
      // OB-90: classify the validated git argv BEFORE `gitCommand` prepends the Hub's
      // fixed `-c core.fsmonitor=false` hardening flags, so read-only `status`/`diff`/`log`
      // stay `exec` while destructive subcommands still elevate to `destructive`.
      const risk: Risk =
        gitRisk(args.data.args) === "destructive" ||
        classifyShellArgv(["git", ...args.data.args]) === "destructive"
          ? "destructive"
          : "exec";
      return dispatch(
        "card_git",
        gitCommand(args.data.args),
        risk,
        ctx,
        "card_git",
      );
    },
  };

  return [read, write, exec, git];
}

/**
 * The risk of an allowed git command. One that throws away work git cannot give back — a
 * file's uncommitted changes (`restore`, `checkout -- <path>`) or a stash (`stash drop`,
 * `stash clear`) — is destructive, so it always asks the owner (PLAN §6, card-run.ts);
 * everything else is a command like any other.
 */
function gitRisk(argv: readonly string[]): Risk {
  const [subcommand, ...rest] = argv;
  const discards =
    subcommand === "restore" ||
    (subcommand === "checkout" && rest.includes("--")) ||
    (subcommand === "stash" && (rest[0] === "drop" || rest[0] === "clear"));
  return discards ? "destructive" : "exec";
}

/**
 * Why the git arguments are refused, or null when they are allowed. The subcommand must
 * be one of {@link GIT_SUBCOMMANDS} and every option one of {@link GIT_FLAGS} or
 * {@link GIT_VALUE_FLAGS}: a `-c` would write a config (an `alias` runs a command) and a
 * `--git-dir` would point git somewhere else, so neither is ever the model's to choose.
 */
function refusedGit(argv: readonly string[]): string | null {
  const [subcommand, ...rest] = argv;
  if (!subcommand) return "there are no arguments";
  if (subcommand.startsWith("-"))
    return "the first argument is not a git command";
  if (!GIT_SUBCOMMANDS.has(subcommand)) {
    return `git ${subcommand} is not one this card may run`;
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("-")) continue;
    if (GIT_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (!GIT_FLAGS.has(arg))
      return `the git option ${arg} is not one this card may use`;
  }
  return null;
}

/**
 * Symlink-safe write wrapper for a device-folder `card_write` (OB-90). Refuses if the
 * target path is itself a symlink (live or dangling) or if physical parent resolution
 * (`cd -P && pwd -P`) escapes the card folder's physical root.
 */
function deviceFolderWriteCommand(rel: string, content: string): string {
  const qRel = shellQuote(rel);
  const qContent = shellQuote(content);
  return [
    "set -e",
    "root=$(pwd -P)",
    `t=${qRel}`,
    'if [ -L "$t" ]; then echo "card_write: target is a symlink" >&2; exit 1; fi',
    'dir=$(dirname -- "$t")',
    'base=$(basename -- "$t")',
    'parent=$(cd -P -- "$dir" 2>/dev/null && pwd -P)',
    'case "$parent" in "$root"|"$root"/*) ;; *) echo "card_write: path resolves outside folder" >&2; exit 1 ;; esac',
    'if [ -L "$parent/$base" ]; then echo "card_write: target is a symlink" >&2; exit 1; fi',
    `printf '%s' ${qContent} > "$parent/$base"`,
  ].join("; ");
}
