/**
 * H-67: a card run's fixed tool set and the calls it may make.
 *
 * A card run is not a bot: it is the dev team's model working one card of a project, on
 * the card's branch, in the card's own folder (H-72). Two rules make it safe to let a
 * tainted run write files and run commands:
 *
 * - **A fixed tool set.** The run gets files, exec and git *in the project's workspace*
 *   and "needs you" — and nothing else. No `web_*`, no browser, no memory, no routines,
 *   no `subagent` or `delegate` (decisions.md, 2026-10-13), so the network-off project
 *   sandbox (INV-09) has no Hub-side way out. The set is fixed rather than a bot's: a
 *   card run is the owner's, and no model chooses its tools.
 * - **The pinned call.** A call runs without asking only when the *dispatched* call carries
 *   the card's own folder as its `cwd`, `network: false`, the Hub's pinned project image,
 *   `pull: "never"` and `strictCwd: true` (Sarel 2026-10-13, `decisions.md`). The check is
 *   on the call, not on a project setting: another `cwd`, `network: true` or another image
 *   is not the card's call, so it asks. It holds for card runs only — a chat run's sandbox
 *   exec on the same device still asks. A destructive call always asks, and a risk the
 *   device's owner denied stays denied.
 *
 * The rules live here; the enforcement point is the approvals service
 * (`approvals/service.ts`), where every other policy decision is made. The wrappers that
 * dispatch these calls, and the run that offers the set, land with the card run itself
 * (H-67's next slice).
 */

import { posix } from "node:path";
import {
  type CardId,
  defineTool,
  type ProjectId,
  type Risk,
  type RunId,
  type ToolDef,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Verdict } from "../approvals/policy.ts";
import { deviceFolderVerdict, type WorkspaceKind } from "./device-folder.ts";
import { PROJECT_IMAGE, runCwd } from "./workspace.ts";

/**
 * The card run's fixed tool set (H-67): files, exec and git in the project's workspace,
 * plus "needs you". The names are the Hub's own; a card run never gets a node's raw
 * `sandbox` or `files_*` tool, whose paths and mounts it would choose itself.
 */
export const CARD_RUN_TOOLS = [
  "card_read",
  "card_write",
  "card_exec",
  "card_git",
  "needs_you",
] as const;
export type CardRunTool = (typeof CARD_RUN_TOOLS)[number];

/** Longest path a card run may name inside its own folder. */
const CARD_PATH_MAX = 4096;
/** Longest command a card run may run. */
const CARD_COMMAND_MAX = 100_000;
/** Longest file a card run may write. */
const CARD_CONTENT_MAX = 100_000;

/** Read a file from the card's own folder. */
export const cardReadTool = defineTool({
  name: "card_read",
  description:
    "Read a file from this card's own folder in the project's workspace and return its text.",
  params: z.object({
    path: z
      .string()
      .min(1)
      .max(CARD_PATH_MAX)
      .describe(
        "The file's path, relative to this card's folder. A path that leaves the folder is refused.",
      ),
  }),
  targetable: false,
  risk: "read",
});

/** Write a file in the card's own folder. */
export const cardWriteTool = defineTool({
  name: "card_write",
  description:
    "Write a text file in this card's own folder in the project's workspace, creating or replacing it.",
  params: z.object({
    path: z
      .string()
      .min(1)
      .max(CARD_PATH_MAX)
      .describe(
        "The file's path, relative to this card's folder. A path that leaves the folder is refused.",
      ),
    content: z
      .string()
      .max(CARD_CONTENT_MAX)
      .describe("The file's new content."),
  }),
  targetable: false,
  risk: "write",
});

/** Run a command in the card's own folder, in the project's network-off sandbox. */
export const cardExecTool = defineTool({
  name: "card_exec",
  description:
    "Run a command line in this card's own folder in the project's workspace (no network) and return its output and exit code.",
  params: z.object({
    command: z
      .string()
      .min(1)
      .max(CARD_COMMAND_MAX)
      .describe("The command line to run."),
  }),
  targetable: false,
  risk: "exec",
});

/** Run a git command in the card's own folder, on the card's branch. */
export const cardGitTool = defineTool({
  name: "card_git",
  description:
    "Run a git command in this card's own folder in the project's workspace, on this card's branch, and return its output.",
  params: z.object({
    args: z
      .array(z.string().max(CARD_PATH_MAX))
      .min(1)
      .max(64)
      .describe("The git arguments, without the `git` itself."),
  }),
  targetable: false,
  risk: "exec",
});

/** The card run's own tools, in the fixed set's order. */
export const CARD_RUN_TOOL_DEFS: readonly ToolDef[] = [
  cardReadTool,
  cardWriteTool,
  cardExecTool,
  cardGitTool,
];

/**
 * The card run's tool list: exactly the fixed set, whatever else the Hub knows. A tool
 * the set doesn't name is not offered, so a call to it is refused as an unknown tool by
 * the loop's own rule. `needs_you` is the projects service's own tool (H-77), so it
 * comes from the catalogue this is given, not from here.
 */
export function cardRunTools(known: readonly ToolDef[]): ToolDef[] {
  const byName = new Map(known.map((def) => [def.spec.name, def]));
  const out: ToolDef[] = [];
  for (const name of CARD_RUN_TOOLS) {
    const def = byName.get(name);
    if (def) out.push(def);
  }
  return out;
}

/** The card run a call belongs to: its project, its card and its run. */
export interface CardRunRef {
  projectId: ProjectId;
  cardId: CardId;
  runId: RunId;
  /**
   * Where the run's folder is: H-72's sandbox (the Hub's own host, or the owner's device's
   * sandbox) or H-73's device folder. The sandbox's auto-approve never applies to a device
   * folder (Sarel 2026-10-13, `decisions.md`), so the rule has to know which one it is.
   */
  workspace: CardWorkspace;
}

/**
 * Where a card run's folder lives (H-72, H-73). `sandbox` is the project's sandbox — the
 * Hub's own host or the owner's device's sandbox — and the only place the sandbox's
 * auto-approve applies. `device-folder` is a folder on one of the owner's devices, where
 * the device's own policy decides (device-folder.ts).
 */
export type CardWorkspace = WorkspaceKind;

/**
 * The shape of the card run's own sandbox call: the card's folder (the only mount), no
 * network, the Hub's pinned project image, never a pull and a strict `cwd`. It is the
 * same shape `cardSandboxCall` (H-72) builds, without the command: the command is the
 * model's, the rest is the Hub's.
 */
export function pinnedCardCall(ref: CardRunRef): {
  cwd: string;
  network: false;
  image: string;
  pull: "never";
  strictCwd: true;
} {
  return {
    cwd: runCwd(ref.projectId, ref.cardId, ref.runId),
    network: false,
    image: PROJECT_IMAGE,
    pull: "never",
    strictCwd: true,
  };
}

/**
 * Whether a dispatched call is the card run's own pinned call. Everything is compared
 * exactly, and a missing field is not a match: the node's own defaults (`pull:
 * "missing"`, `network: false`) would let a call pull an image or run untied, so only
 * the pinned shape counts.
 *
 * A device folder (H-73) has no container: the call is a plain command in the card's own
 * folder on the device, so the pinned shape there is the folder alone, and none of the
 * sandbox's fields may be on it.
 */
export function isPinnedCardCall(
  args: Record<string, unknown>,
  ref: CardRunRef,
): boolean {
  const pinned = pinnedCardCall(ref);
  if (ref.workspace === "device-folder") {
    return (
      args.cwd === pinned.cwd &&
      args.network === undefined &&
      args.image === undefined &&
      args.pull === undefined &&
      args.strictCwd === undefined
    );
  }
  return (
    args.cwd === pinned.cwd &&
    args.network === pinned.network &&
    args.image === pinned.image &&
    args.pull === pinned.pull &&
    args.strictCwd === pinned.strictCwd
  );
}

/**
 * The path a card run names, relative to its own folder, or null when it names anything
 * else: an absolute path, one that climbs out with `..`, or one with a NUL in it. The
 * card's own folder is the only thing a card run may touch (INV-09, INV-16).
 *
 * The path stays relative: the node mounts the run's folder at `/work` and the call's
 * `cwd` is that mount, so a relative path is the same file on both sides.
 */
export function cardRelPath(path: string): string | null {
  if (path.includes("\0")) return null;
  const clean = posix.normalize(path);
  if (posix.isAbsolute(clean)) return null;
  if (clean === ".." || clean.startsWith("../")) return null;
  return clean;
}

/** What one card-run call does. */
export type CardRunVerdict =
  | { decision: "allow" }
  | { decision: "deny"; reason: string }
  | { decision: "needs-you"; reason: "policy" | "tainted" };

/**
 * What one card-run call does (H-67). `verdict` is the device policy's own verdict
 * (approvals/policy.ts) for the *kind* of call the model made; the card run's rule then
 * applies on top of it:
 *
 * - a risk the device's owner denied stays denied (fail closed): the card run's grant
 *   never overrides a deny (INV-12) — neither the kind of call's deny nor the deny of the
 *   risk the node is told to carry (`dispatchedVerdict`: a card run's `card_read` is a
 *   `sandbox` exec, so a device that denied exec denied that call too);
 * - a destructive call always asks: neither YOLO nor "auto even when tainted" reaches it
 *   (PLAN §6);
 * - a read the device asks about asks the owner, like any other run's;
 * - a call that is not the card's own pinned call asks the owner, in every mode and in
 *   every workspace: another folder, the network, another image;
 * - the card's own pinned call runs without asking, in Manual, in Smart and in YOLO
 *   alike, although the run is tainted (INV-10, decisions.md 2026-10-13);
 * - anything else asks the owner — never Smart's model, and never YOLO.
 *
 * The grant is the sandbox's (H-72). A device folder (H-73) never gets it: the device's
 * own policy decides there (device-folder.ts), so an ask there is the owner's to answer.
 */
export function decideCardRunCall(input: {
  verdict: Verdict;
  /**
   * The policy's verdict for the risk the node is told to carry, when it is not the kind
   * of call's own risk. Only its deny is taken: an ask is the card's rule to make.
   */
  dispatchedVerdict?: Verdict;
  risk: Risk;
  /** The dispatched call's arguments. */
  args: Record<string, unknown>;
  ref: CardRunRef;
}): CardRunVerdict {
  const { verdict, risk, args, ref } = input;
  if (verdict.decision === "deny") {
    return { decision: "deny", reason: verdict.reason };
  }
  const dispatched = input.dispatchedVerdict;
  if (dispatched?.decision === "deny") {
    // The owner denied the risk the node is told to carry (INV-12): the call is a command,
    // and a device that denied commands denied it, whatever the model meant to read.
    return { decision: "deny", reason: dispatched.reason };
  }
  if (risk === "destructive") {
    // A destructive call asks even when the device's policy allows it (PLAN §6): neither
    // YOLO nor "auto even when tainted" reaches it.
    return { decision: "needs-you", reason: "policy" };
  }
  if (risk === "read" && verdict.decision === "ask") {
    // A read follows the device's read setting, as it does everywhere (H-73).
    return { decision: "needs-you", reason: verdict.reason };
  }
  if (!isPinnedCardCall(args, ref)) {
    // A call that is not the card's own asks the owner, in every mode and in every
    // workspace (decisions.md, 2026-10-13). The sandbox's grant is for the card's own
    // call, and a device folder never gets that grant at all — so the check is what
    // keeps a folder's call inside the card's folder.
    return {
      decision: "needs-you",
      reason: verdict.decision === "ask" ? verdict.reason : "policy",
    };
  }
  if (ref.workspace === "device-folder") {
    // H-73: a device folder never gets the sandbox's grant (Sarel 2026-10-13). The
    // device's own policy decides there, so an ask is the owner's to answer.
    return deviceFolderVerdict(verdict, risk);
  }
  // The card's own pinned call runs without asking, although the run is tainted (INV-10).
  return { decision: "allow" };
}
