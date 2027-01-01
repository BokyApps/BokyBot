import {
  type BrowserToolOptions,
  type DesktopBrowser,
  DesktopBrowserError,
  registerBrowserTool,
} from "./browser/index.ts";
import {
  type CodingCliToolOptions,
  registerCodingCliTool,
} from "./coding-cli/index.ts";
import {
  type DesktopToolOptions,
  registerDesktopTools,
} from "./desktop/index.ts";
import {
  type DesktopBoxHandle,
  type DesktopBoxOptions,
  registerDesktopBox,
} from "./desktop-box/index.ts";
import { registerDiagnosticsTool } from "./diagnostics/index.ts";
import { type FilesToolsOptions, registerFilesTools } from "./files/index.ts";
import {
  type GuiToolOptions,
  registerGuiTools,
  registerScreenPreviewPublisher,
} from "./gui/index.ts";
import type { Node } from "./node.ts";
import type { Redactor } from "./redact.ts";
import {
  registerSandboxTool,
  type SandboxToolOptions,
} from "./sandbox/index.ts";
import { registerShellTool, type ShellToolOptions } from "./shell/index.ts";
import {
  registerTerminalTools,
  type TerminalToolOptions,
  type TerminalTools,
} from "./terminal/index.ts";

export interface BuiltinToolsOptions {
  files?: FilesToolsOptions;
  shell?: ShellToolOptions;
  sandbox?: SandboxToolOptions;
  browser?: BrowserToolOptions;
  codingCli?: CodingCliToolOptions;
  gui?: GuiToolOptions;
  desktop?: DesktopToolOptions;
  /** RD-02: the desktop box tools, its Hub methods and its tunnel. */
  desktopBox?: DesktopBoxOptions;
  /** RA-19: interactive terminal sessions (PTY). */
  terminal?: TerminalToolOptions;
  /** Optional live node `Redactor` wired into browser and desktop-box snapshots. */
  redactor?: Redactor;
  /** Optional custom redaction callback (overrides `redactor` when supplied). */
  redact?: (text: string) => string;
}

/** What the node holds on to after registration, to clean up when it stops. */
export interface BuiltinToolsHandle {
  /** Kills every live terminal session (RA-19); safe to call more than once. */
  closeAll(): void;
}

/**
 * Registers the tools every node ships with: `shell` (N-02), the `files_*` tools (N-03),
 * `sandbox` (N-11), `browser` (N-10), the GUI control tools (N-20), `app_open` (RA-20),
 * interactive terminals (RA-19) and the desktop box (RD-02). The CLI calls this before
 * `start()`.
 */
export function registerBuiltinTools(
  node: Node,
  options: BuiltinToolsOptions = {},
): BuiltinToolsHandle {
  registerShellTool(node, options.shell);
  registerFilesTools(node, options.files);
  registerSandboxTool(node, options.sandbox);
  // RD-04: the browser tool drives the desktop box's own browser for `desktop: true`. The
  // box is registered last (the hello's tool order stays as it was), so the browser tool
  // gets a delegate that reaches it at call time.
  let desktopBox: DesktopBoxHandle | undefined;
  const boxBrowser: DesktopBrowser = {
    open: (open) => {
      if (desktopBox === undefined) {
        return Promise.reject(
          new DesktopBrowserError({
            code: "no_desktop",
            message: "browser: this device can't run a desktop box",
          }),
        );
      }
      return desktopBox.browser.open(open);
    },
    handoff: {
      // RD-06: before the box extension has registered there is no box to name or hold;
      // the tool's ask then answers its own `no_desktop` sentence.
      boxId: () => desktopBox?.browser.handoff.boxId(),
      hold: (boxId, active) => {
        desktopBox?.browser.handoff.hold(boxId, active);
      },
    },
  };
  const redactor = options.redactor;
  const sharedRedact =
    options.redact ??
    (redactor !== undefined ? (s: string) => redactor.redact(s) : undefined);
  const browserRedact = options.browser?.redact ?? sharedRedact;
  const sharedHome = options.files?.home ?? options.sandbox?.home;
  const sharedPlatform = options.files?.platform ?? options.sandbox?.platform;
  const sharedProtected =
    options.files?.protectedPaths ?? options.sandbox?.protectedPaths;
  const sharedAllowed =
    options.files?.allowedSubpaths ?? options.sandbox?.allowedSubpaths;
  registerBrowserTool(node, {
    ...(sharedHome !== undefined ? { home: sharedHome } : {}),
    ...(sharedPlatform !== undefined ? { platform: sharedPlatform } : {}),
    ...(sharedProtected !== undefined
      ? { protectedPaths: sharedProtected }
      : {}),
    ...(sharedAllowed !== undefined ? { allowedSubpaths: sharedAllowed } : {}),
    ...options.browser,
    ...(browserRedact !== undefined ? { redact: browserRedact } : {}),
    desktop: options.browser?.desktop ?? boxBrowser,
  });
  registerCodingCliTool(node, options.codingCli);
  registerGuiTools(node, options.gui);
  const screenPreview = registerScreenPreviewPublisher(node, options.gui);
  registerDesktopTools(node, options.desktop);
  registerDiagnosticsTool(node, { advertise: false });
  const terminal: TerminalTools = registerTerminalTools(node, options.terminal);
  const desktopBoxRedact = options.desktopBox?.redact ?? sharedRedact;
  desktopBox = registerDesktopBox(node, {
    ...(sharedHome !== undefined ? { home: sharedHome } : {}),
    ...(sharedPlatform !== undefined ? { platform: sharedPlatform } : {}),
    ...(sharedProtected !== undefined
      ? { protectedPaths: sharedProtected }
      : {}),
    ...(sharedAllowed !== undefined ? { allowedSubpaths: sharedAllowed } : {}),
    ...options.desktopBox,
    ...(desktopBoxRedact !== undefined ? { redact: desktopBoxRedact } : {}),
  });
  return {
    closeAll: () => {
      screenPreview.close();
      terminal.closeAll();
      desktopBox?.close();
    },
  };
}
