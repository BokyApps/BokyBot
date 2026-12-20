/**
 * The three approval modes as the UI writes them (decisions.md 2026-12-16). Shared by
 * Settings → Security and Approvals and anything else that names a mode.
 */
import type { ApprovalMode } from "@bokybot/protocol";

/** The three approval modes, strictest first. */
export const APPROVAL_MODES = ["paranoid", "auto", "yolo"] as const;

/** How each mode is written. */
export const MODE_LABEL: Record<ApprovalMode, string> = {
  paranoid: "Paranoid",
  auto: "Auto",
  yolo: "Yolo",
};

/** One line per mode, in plain English, with no jargon in it. */
export const MODE_EXPLANATION: Record<ApprovalMode, string> = {
  paranoid: "Asks you before every change, command or risky action.",
  auto: "Routine actions run automatically. The Approval brain reviews high-risk actions and only asks you, in plain English, when something looks wrong.",
  yolo: "No approvals at all: the bot just does it.",
};

/** The helper line under the default, word for word (Sarel, 2026-12-16). */
export const SANDBOXED_ALWAYS_YOLO =
  "Scoped-folder and sandboxed bots always run in Yolo mode. These settings apply when a bot has full system access.";
