/**
 * Every built-in node tool's spec, and nothing that runs them. The Hub imports this
 * (`@bokybot/node/tools`) to show the tools to the model and validate calls, as tools.ts
 * intends: a node only names the tools it has, it never describes them (I-01).
 */
import {
  DEVICE_TOOL_NAMES,
  type DeviceToolName,
  type ToolDef,
} from "@bokybot/protocol";
import { browserTool } from "./browser/def.ts";
import { codingCliTool } from "./coding-cli/def.ts";
import { appOpenTool } from "./desktop/def.ts";
import { DESKTOP_TOOL_NAME, desktopTool } from "./desktop-box/def.ts";
import { deviceDiagnosticsTool } from "./diagnostics/def.ts";
import {
  filesEdit,
  filesGlob,
  filesGrep,
  filesList,
  filesRead,
  filesStat,
  filesWrite,
} from "./files/defs.ts";
import {
  GUI_TOOL_NAMES,
  guiBatchTool,
  guiKeyboardTool,
  guiMouseTool,
  guiScreenshotTool,
  guiWindowsTool,
} from "./gui/def.ts";
import { sandboxTool } from "./sandbox/sandbox.ts";
import { shellTool } from "./shell/shell.ts";
import {
  terminalCloseTool,
  terminalOpenTool,
  terminalReadTool,
  terminalSendTool,
} from "./terminal/def.ts";

export { browserTool, MAX_SELECTOR_CHARS, PROFILE_RE } from "./browser/def.ts";
export { codingCliTool } from "./coding-cli/def.ts";
export { appOpenTool } from "./desktop/def.ts";
export { DESKTOP_TOOL_NAME, desktopTool } from "./desktop-box/def.ts";
export {
  DIAGNOSTICS_SECTIONS,
  type DiagnosticsSection,
  DUMPSYS_SERVICE_RE,
  deviceDiagnosticsTool,
  MAX_DUMPSYS_SERVICES,
  MAX_LOGCAT_LINES,
} from "./diagnostics/def.ts";
export {
  filesEdit,
  filesGlob,
  filesGrep,
  filesList,
  filesRead,
  filesStat,
  filesWrite,
} from "./files/defs.ts";
export {
  GUI_TOOL_NAMES,
  guiBatchTool,
  guiKeyboardTool,
  guiMouseTool,
  guiScreenshotTool,
  guiWindowsTool,
} from "./gui/def.ts";
export { sandboxTool } from "./sandbox/sandbox.ts";
export { shellTool } from "./shell/shell.ts";
export {
  terminalCloseTool,
  terminalOpenTool,
  terminalReadTool,
  terminalSendTool,
} from "./terminal/def.ts";

/**
 * RA-24: the catalogue's device tools in one order. Keyed by `DEVICE_TOOL_NAMES` (from
 * `@bokybot/protocol`) so a name without a definition is a compile error, and the Hub's
 * node catalogue is exactly the list a full-access bot is offered.
 */
const BY_NAME: Record<DeviceToolName, ToolDef> = {
  shell: shellTool,
  files_read: filesRead,
  files_write: filesWrite,
  files_edit: filesEdit,
  files_list: filesList,
  files_glob: filesGlob,
  files_grep: filesGrep,
  files_stat: filesStat,
  sandbox: sandboxTool,
  browser: browserTool,
  coding_cli: codingCliTool,
  terminal_open: terminalOpenTool,
  terminal_send: terminalSendTool,
  terminal_read: terminalReadTool,
  terminal_close: terminalCloseTool,
  gui_screenshot: guiScreenshotTool,
  gui_mouse: guiMouseTool,
  gui_keyboard: guiKeyboardTool,
  gui_windows: guiWindowsTool,
  gui_batch: guiBatchTool,
  app_open: appOpenTool,
  desktop: desktopTool,
  device_diagnostics: deviceDiagnosticsTool,
};

export const DEVICE_TOOLS: readonly ToolDef[] = DEVICE_TOOL_NAMES.map(
  (name) => BY_NAME[name],
);

/**
 * RD-02: the tools that ask a person in every approval mode and taint the run as
 * `screen` — N-20's host GUI tools (`gui_batch` included) plus the desktop box. A 10-minute screen-control grant
 * covers them (`approvals/service.ts`); nothing else does.
 */
export const SCREEN_TOOL_NAMES = [
  ...GUI_TOOL_NAMES,
  DESKTOP_TOOL_NAME,
] as const;

/**
 * All tools covered by one unified computer-use `screen_session` approval (10 min):
 * the host GUI tools (`gui_batch` included), the desktop box, and `app_open`. `app_open` stays out of
 * `SCREEN_TOOL_NAMES` so it is not forced to always-ask in Auto mode, yet once screen
 * control is approved for a task/conversation, launching apps never triggers a second prompt.
 */
export const COMPUTER_USE_SESSION_TOOLS = [
  ...SCREEN_TOOL_NAMES,
  "app_open",
] as const;
