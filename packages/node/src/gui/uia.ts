/**
 * Windows UI Automation (UIA) provider behind `GuiBackend` (N-20 / Phase 2).
 *
 * Uses two fixed, zero-interpolation PowerShell scripts passed via
 * `-NoProfile -NonInteractive -EncodedCommand <utf16le-base64>`. Dynamic parameters
 * (`maxNodes`, `runtimeId`, `action`, `text`) travel strictly over stdin as JSON — never
 * interpolated into PowerShell source and never placed in argv.
 *
 * Security invariants:
 * - `IsPassword === true` values are redacted INSIDE PowerShell before writing stdout,
 *   and stripped a second time during TypeScript Zod parsing + `sanitizeNode`.
 * - Wired into `Win32Backend` (with SEC-40 named-pipe owner SID verification in
 *   `win32-endpoint.ts`).
 */
import { z } from "zod";
import {
  type A11yActionKind,
  A11yBoundsSchema,
  type A11yNode,
  isInteractiveRole,
  isPasswordInput,
  MAX_DEPTH_DEFAULT,
  MAX_REFS_DEFAULT,
  MAX_REFS_HARD,
  normalizeRole,
  sanitizeNode,
} from "../a11y/index.ts";
import { UIA_RUNTIME_ID_RE } from "./helper.ts";
import { bunRunner, type RunCommand } from "./helper-backend.ts";

export { UIA_RUNTIME_ID_RE } from "./helper.ts";

/** Fixed PowerShell script for UIA tree extraction. Zero dynamic interpolation. */
export const UIA_TREE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  // Override process manifest DPI awareness for this thread BEFORE loading UIAutomationClient
  // so UIA BoundingRectangle matches Win32Backend BitBlt/SendInput 1:1 on mixed-DPI displays.
  'try { Add-Type -Namespace BokyDpi -Name Native -MemberDefinition \'[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr SetThreadDpiAwarenessContext(System.IntPtr dpiContext); [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(System.IntPtr dpiContext);\' -ErrorAction SilentlyContinue; [void][BokyDpi.Native]::SetThreadDpiAwarenessContext([System.IntPtr](-4)); [void][BokyDpi.Native]::SetProcessDpiAwarenessContext([System.IntPtr](-4)) } catch {}',
  "Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes",
  "$raw = [Console]::In.ReadToEnd()",
  "$cfg = if ($raw) { $raw | ConvertFrom-Json } else { [pscustomobject]@{} }",
  "$maxNodes = if ($cfg.maxNodes) { [int]$cfg.maxNodes } else { 200 }",
  "$maxDepth = if ($cfg.maxDepth) { [int]$cfg.maxDepth } else { 10 }",
  "$interactiveOnly = if ($null -ne $cfg.interactiveOnly) { [bool]$cfg.interactiveOnly } else { $true }",
  "$maxVisited = 3000; $visited = 0",
  "$interactiveTypes = @('Button','CheckBox','ComboBox','Edit','Hyperlink','ListItem','MenuItem','RadioButton','Slider','Spinner','TabItem','TreeItem','SplitButton','DataItem')",
  "$root = [System.Windows.Automation.AutomationElement]::RootElement",
  "$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker",
  "$nodes = New-Object System.Collections.Generic.List[object]",
  "$queue = New-Object System.Collections.Generic.Queue[object]",
  "$win = $walker.GetFirstChild($root)",
  "while ($win -ne $null) {",
  "  $wApp = ''",
  "  try { $p = Get-Process -Id $win.Current.ProcessId -ErrorAction SilentlyContinue; if ($p) { $wApp = [string]$p.ProcessName } } catch {}",
  "  if ($wApp.Length -gt 180) { $wApp = $wApp.Substring(0, 180) }",
  "  $wTitle = [string]$win.Current.Name",
  "  if ($wTitle.Length -gt 300) { $wTitle = $wTitle.Substring(0, 300) }",
  "  $queue.Enqueue(@{ el = $win; depth = 0; app = $wApp; title = $wTitle })",
  "  $win = $walker.GetNextSibling($win)",
  "}",
  "while ($queue.Count -gt 0 -and $nodes.Count -lt $maxNodes -and $visited -lt $maxVisited) {",
  "  $visited++",
  "  $item = $queue.Dequeue()",
  "  $el = $item.el; $depth = $item.depth",
  "  try {",
  "    $cur = $el.Current",
  "    if (-not $cur.IsOffscreen) {",
  "      $rid = ($el.GetRuntimeId() -join '.')",
  "      $isPwd = [bool]$cur.IsPassword",
  "      $val = $null; $checked = $null",
  "      $pats = @()",
  "      $vp = $null",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {",
  "        $pats += 'type'",
  "        if (-not $isPwd) { $val = [string]$vp.Current.Value; if ($val.Length -gt 300) { $val = $val.Substring(0, 300) } }",
  "      }",
  "      $ip = $null",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $pats += 'click' }",
  "      $tp = $null",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {",
  "        if ($pats -notcontains 'click') { $pats += 'click' }",
  "        $ts = [string]$tp.Current.ToggleState",
  "        if ($ts -eq 'On') { $checked = $true } elseif ($ts -eq 'Off') { $checked = $false } elseif ($ts -eq 'Indeterminate') { $checked = 'mixed' }",
  "      }",
  "      $sp = $null",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sp)) { $pats += 'select' }",
  "      $rect = $cur.BoundingRectangle",
  "      $finiteRect = (-not [double]::IsNaN($rect.X)) -and (-not [double]::IsInfinity($rect.X)) -and (-not [double]::IsNaN($rect.Y)) -and (-not [double]::IsInfinity($rect.Y)) -and (-not [double]::IsNaN($rect.Width)) -and (-not [double]::IsInfinity($rect.Width)) -and (-not [double]::IsNaN($rect.Height)) -and (-not [double]::IsInfinity($rect.Height))",
  "      if ($rid -and $finiteRect -and $rect.Width -gt 0 -and $rect.Height -gt 0) {",
  "        $ct = ($cur.ControlType.ProgrammaticName -replace '^ControlType\\.', '')",
  "        $isInteractive = $isPwd -or ($interactiveTypes -contains $ct) -or ($pats -contains 'click') -or ($pats -contains 'type') -or ($pats -contains 'select')",
  "        if ((-not $interactiveOnly) -or $isInteractive) {",
  "          $nameStr = [string]$cur.Name",
  "          if ($nameStr.Length -gt 300) { $nameStr = $nameStr.Substring(0, 300) }",
  "          $nodes.Add([pscustomobject]@{",
  "            runtimeId = $rid; role = $ct; name = $nameStr;",
  "            value = $(if ($isPwd) { $null } else { $val });",
  "            isPassword = $isPwd; disabled = (-not $cur.IsEnabled); focused = [bool]$cur.HasKeyboardFocus; checked = $checked;",
  "            bounds = @{ x = [math]::Round($rect.X); y = [math]::Round($rect.Y); width = [math]::Round($rect.Width); height = [math]::Round($rect.Height) };",
  "            windowApp = $item.app; windowTitle = $item.title; depth = $depth; actions = $pats",
  "          })",
  "        }",
  "      }",
  "    }",
  "    if ($depth -lt $maxDepth) {",
  "      $child = $walker.GetFirstChild($el)",
  "      while ($child -ne $null) {",
  "        $queue.Enqueue(@{ el = $child; depth = ($depth + 1); app = $item.app; title = $item.title })",
  "        $child = $walker.GetNextSibling($child)",
  "      }",
  "    }",
  "  } catch {}",
  "}",
  "@{ available = $true; nodes = $nodes } | ConvertTo-Json -Compress -Depth 6",
].join("\n");

/** Fixed PowerShell script for UIA semantic actions. Zero dynamic interpolation. */
export const UIA_ACT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes",
  "$req = [Console]::In.ReadToEnd() | ConvertFrom-Json",
  "$parts = @($req.runtimeId -split '\\.' | ForEach-Object { [int]$_ })",
  "$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::RuntimeIdProperty, [int[]]$parts)",
  "$el = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Subtree, $cond)",
  "if ($null -eq $el) { @{ ok = $false; reason = 'not_found' } | ConvertTo-Json -Compress; exit 0 }",
  "if ($req.action -eq 'focus') { $el.SetFocus(); @{ ok = $true } | ConvertTo-Json -Compress; exit 0 }",
  "if ($req.action -eq 'click') {",
  "  $ip = $null",
  "  if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke(); @{ ok = $true } | ConvertTo-Json -Compress; exit 0 }",
  "  $tp = $null",
  "  if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) { $tp.Toggle(); @{ ok = $true } | ConvertTo-Json -Compress; exit 0 }",
  "  @{ ok = $false; reason = 'unsupported_pattern' } | ConvertTo-Json -Compress; exit 0",
  "}",
  "if ($req.action -eq 'type') {",
  "  $vp = $null",
  "  if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) { $vp.SetValue([string]$req.text); @{ ok = $true } | ConvertTo-Json -Compress; exit 0 }",
  "  @{ ok = $false; reason = 'unsupported_pattern' } | ConvertTo-Json -Compress; exit 0",
  "}",
  "if ($req.action -eq 'select') {",
  "  $sp = $null",
  "  if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sp)) { $sp.Select(); @{ ok = $true } | ConvertTo-Json -Compress; exit 0 }",
  "  @{ ok = $false; reason = 'unsupported_pattern' } | ConvertTo-Json -Compress; exit 0",
  "}",
  "@{ ok = $false; reason = 'unsupported_action' } | ConvertTo-Json -Compress",
].join("\n");

const UIA_TREE_ENCODED = encodePowerShell(UIA_TREE_SCRIPT);
const UIA_ACT_ENCODED = encodePowerShell(UIA_ACT_SCRIPT);

const uiaNodeSchema = z.object({
  runtimeId: z.string().regex(UIA_RUNTIME_ID_RE).max(128),
  role: z.string().max(64),
  name: z.string().max(400).default(""),
  value: z.string().max(400).nullable().optional(),
  isPassword: z.boolean().optional(),
  disabled: z.boolean().optional(),
  focused: z.boolean().optional(),
  checked: z
    .union([z.boolean(), z.literal("mixed")])
    .nullable()
    .optional(),
  bounds: A11yBoundsSchema.optional(),
  windowApp: z.string().max(200).optional(),
  windowTitle: z.string().max(400).optional(),
  depth: z.number().int().min(0).max(64).optional(),
  actions: z
    .array(z.enum(["click", "focus", "type", "select"]))
    .max(8)
    .optional(),
});

const uiaTreeOutputSchema = z.object({
  available: z.boolean(),
  nodes: z.array(uiaNodeSchema).max(MAX_REFS_HARD),
});

const uiaActOutputSchema = z.object({
  ok: z.boolean(),
  reason: z
    .string()
    .regex(/^[a-z0-9_]{1,40}$/)
    .optional(),
});

const decoder = new TextDecoder();

/** Encodes a fixed PowerShell script for `-EncodedCommand` (UTF-16LE base64). */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export interface UiaProviderOptions {
  /** Injectable command runner for deterministic unit tests. Default: `bunRunner`. */
  readonly run?: RunCommand;
  /** Executable name or path. Default: `"powershell.exe"`. */
  readonly powershellPath?: string;
}

export interface UiaTreeOptions {
  readonly interactiveOnly?: boolean;
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly allowWindow?: (app: string, title: string) => boolean;
}

export interface UiaTreeResult {
  readonly available: boolean;
  readonly nodes: A11yNode[];
  readonly reason?: string;
}

export interface UiaActionRequest {
  readonly runtimeId: string;
  readonly action: "click" | "focus" | "type" | "select";
  readonly text?: string;
}

export interface UiaActionResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export class UiaProvider {
  private readonly run: RunCommand;
  private readonly powershellPath: string;

  constructor(options: UiaProviderOptions = {}) {
    this.run = options.run ?? bunRunner;
    this.powershellPath = options.powershellPath ?? "powershell.exe";
  }

  /** Queries Windows UIA controls using the fixed encoded PowerShell script. */
  async getTree(options: UiaTreeOptions = {}): Promise<UiaTreeResult> {
    const interactiveOnly = options.interactiveOnly ?? true;
    const maxNodes = Math.min(
      MAX_REFS_HARD,
      Math.max(1, options.maxNodes ?? MAX_REFS_DEFAULT),
    );
    const maxDepth = options.maxDepth ?? MAX_DEPTH_DEFAULT;

    let result: Awaited<ReturnType<RunCommand>>;
    try {
      result = await this.run(
        [
          this.powershellPath,
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          UIA_TREE_ENCODED,
        ],
        { stdin: JSON.stringify({ maxNodes, maxDepth, interactiveOnly }) },
      );
    } catch {
      return { available: false, nodes: [], reason: "uia_unavailable" };
    }

    if (result.code !== 0) {
      return { available: false, nodes: [], reason: "uia_failed" };
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(decoder.decode(result.stdout).trim());
    } catch {
      return { available: false, nodes: [], reason: "uia_invalid_json" };
    }

    const parsed = uiaTreeOutputSchema.safeParse(rawJson);
    if (!parsed.success) {
      return { available: false, nodes: [], reason: "uia_invalid_schema" };
    }
    if (!parsed.data.available) {
      return { available: false, nodes: [] };
    }

    const nodes: A11yNode[] = [];
    for (const item of parsed.data.nodes) {
      if (nodes.length >= maxNodes) break;
      const app = item.windowApp ?? "";
      const title = item.windowTitle ?? "";
      if (
        options.allowWindow !== undefined &&
        !options.allowWindow(app, title)
      ) {
        continue;
      }

      const role = normalizeRole(item.role);
      const password = isPasswordInput({
        role,
        ...(item.isPassword !== undefined
          ? { isPassword: item.isPassword }
          : {}),
      });
      const actions: A11yActionKind[] = ["focus", ...(item.actions ?? [])];
      const uniqueActions = [...new Set(actions)];
      const interactive =
        password ||
        isInteractiveRole(role) ||
        uniqueActions.includes("click") ||
        uniqueActions.includes("type");
      if (interactiveOnly && !interactive) continue;

      const rawNode: A11yNode = {
        role: password ? "password_text" : role,
        name: item.name,
        source: "uia",
        interactive,
        backendHandle: { kind: "uia", runtimeId: item.runtimeId },
        actionsSupported: uniqueActions,
        ...(password ? { isPassword: true } : {}),
        ...(!password && item.value !== null && item.value !== undefined
          ? { value: item.value }
          : {}),
        ...(item.disabled !== undefined ? { disabled: item.disabled } : {}),
        ...(item.focused !== undefined ? { focused: item.focused } : {}),
        ...(item.checked !== null && item.checked !== undefined
          ? { checked: item.checked }
          : {}),
        ...(item.bounds !== undefined ? { bounds: item.bounds } : {}),
        ...(app !== "" ? { windowApp: app } : {}),
        ...(title !== "" ? { windowTitle: title } : {}),
        ...(item.depth !== undefined ? { depth: item.depth } : {}),
      };

      const sanitized = sanitizeNode(rawNode, { interactiveOnly, maxDepth });
      if (sanitized !== null) nodes.push(sanitized);
    }

    return { available: true, nodes };
  }

  /** Invokes a UIA pattern (`InvokePattern`, `ValuePattern`, `SetFocus`, `SelectionItemPattern`). */
  async performAction(req: UiaActionRequest): Promise<UiaActionResult> {
    if (!UIA_RUNTIME_ID_RE.test(req.runtimeId)) {
      return { ok: false, reason: "invalid_runtime_id" };
    }
    let result: Awaited<ReturnType<RunCommand>>;
    try {
      result = await this.run(
        [
          this.powershellPath,
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          UIA_ACT_ENCODED,
        ],
        {
          stdin: JSON.stringify({
            runtimeId: req.runtimeId,
            action: req.action,
            ...(req.text !== undefined ? { text: req.text } : {}),
          }),
        },
      );
    } catch {
      return { ok: false, reason: "uia_unavailable" };
    }

    if (result.code !== 0) {
      return { ok: false, reason: "uia_failed" };
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(decoder.decode(result.stdout).trim());
    } catch {
      return { ok: false, reason: "uia_invalid_json" };
    }

    const parsed = uiaActOutputSchema.safeParse(rawJson);
    if (!parsed.success) {
      return { ok: false, reason: "uia_invalid_schema" };
    }
    return parsed.data.ok
      ? { ok: true }
      : { ok: false, reason: parsed.data.reason ?? "uia_action_rejected" };
  }
}
