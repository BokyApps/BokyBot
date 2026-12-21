import type { A11yBounds, A11yNode, A11yViewport } from "./types.ts";

export const MAX_REFS_DEFAULT = 200;
export const MAX_REFS_HARD = 500;
export const MAX_DEPTH_DEFAULT = 10;
export const MAX_DEPTH_HARD = 25;
export const MAX_NAME_CHARS = 160;
export const MAX_VALUE_CHARS = 120;

/** AT-SPI2 role constant for password text inputs (`ATSPI_ROLE_PASSWORD_TEXT`). */
export const ATSPI_ROLE_PASSWORD_TEXT = 40;

export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "slider",
  "spinbutton",
  "treeitem",
  "password_text",
  "toggle_button",
  "push_button",
  "check_box",
  "radio_button",
  "menu_item",
  "page_tab",
  "entry",
  "text_field",
  "edit",
]);

const ROLE_ALIASES: Readonly<Record<string, string>> = {
  "push button": "button",
  push_button: "button",
  pushbutton: "button",
  "toggle button": "toggle_button",
  toggle_button: "toggle_button",
  togglebutton: "toggle_button",
  "password text": "password_text",
  password_text: "password_text",
  password: "password_text",
  "check box": "checkbox",
  check_box: "checkbox",
  "radio button": "radio",
  radio_button: "radio",
  "combo box": "combobox",
  combo_box: "combobox",
  "list box": "listbox",
  list_box: "listbox",
  "page tab": "tab",
  page_tab: "tab",
  "tab item": "tab",
  tab_item: "tab",
  "menu item": "menuitem",
  menu_item: "menuitem",
  "check menu item": "menuitemcheckbox",
  check_menu_item: "menuitemcheckbox",
  "radio menu item": "menuitemradio",
  radio_menu_item: "menuitemradio",
  entry: "textbox",
  edit: "textbox",
  "text field": "textbox",
  text_field: "textbox",
  "text box": "textbox",
  text_box: "textbox",
  "search box": "searchbox",
  search_box: "searchbox",
  "spin button": "spinbutton",
  spin_button: "spinbutton",
  "tree item": "treeitem",
  tree_item: "treeitem",
  hyperlink: "link",
  "static text": "text",
  static_text: "text",
};

const SENSITIVE_AUTOCOMPLETE_TOKENS: ReadonlySet<string> = new Set([
  "current-password",
  "new-password",
  "one-time-code",
  "cc-number",
  "cc-csc",
  "cc-exp",
  "cc-exp-month",
  "cc-exp-year",
]);

/** Whitespace control chars + Unicode line/paragraph separators replaced with spaces. */
const BREAK_WS_RE = /[\t\n\v\f\r\u2028\u2029]/g;

/**
 * C0/C1 control characters, Unicode format/bidi/tag characters (`\p{Cf}`, including
 * RLO/LRO/PDF/LRI/RLI/FSI/PDI, ZWSP, BOM, and `U+E0000..U+E007F`), and non-presentation
 * variation selectors (matching `@bokybot/protocol`'s anti-spoofing rule).
 */
const STRIP_UNSAFE_RE =
  /\p{Cc}|\p{Cf}|[\u{E0100}-\u{E01EF}]|[\uFE00-\uFE0D]|[\uFE0E\uFE0F]{2,}/gu;

export interface PasswordInputInfo {
  role?: string;
  atspiRoleId?: number;
  htmlType?: string;
  autocomplete?: string;
  isPassword?: boolean;
}

export interface SanitizeNodeOptions {
  viewport?: A11yViewport;
  redact?: (s: string) => string;
  interactiveOnly?: boolean;
  maxDepth?: number;
  maxNameChars?: number;
  maxValueChars?: number;
}

/** Normalizes ARIA, AT-SPI2, and UIA role strings to canonical lowercase names. */
export function normalizeRole(raw: string): string {
  const collapsed = raw
    .trim()
    .toLowerCase()
    .replace(/[-]+/g, " ")
    .replace(/\s+/g, " ");
  if (collapsed === "") return "";
  const direct = ROLE_ALIASES[collapsed];
  if (direct !== undefined) return direct;
  const underscored = collapsed.replace(/ /g, "_");
  return ROLE_ALIASES[underscored] ?? underscored;
}

export function isInteractiveRole(role: string): boolean {
  return INTERACTIVE_ROLES.has(normalizeRole(role));
}

/**
 * Detects password, OTP, and payment card fields across HTML, ARIA, AT-SPI2, and UIA.
 * Values from matching fields must never be echoed or persisted.
 */
export function isPasswordInput(info: PasswordInputInfo): boolean {
  if (info.isPassword === true) return true;
  if (info.atspiRoleId === ATSPI_ROLE_PASSWORD_TEXT) return true;
  if (info.role !== undefined && normalizeRole(info.role) === "password_text") {
    return true;
  }
  if (info.htmlType?.trim().toLowerCase() === "password") return true;
  if (info.autocomplete !== undefined) {
    const tokens = info.autocomplete.trim().toLowerCase().split(/\s+/);
    for (const token of tokens) {
      if (SENSITIVE_AUTOCOMPLETE_TOKENS.has(token)) return true;
    }
  }
  return false;
}

function stripUnsafeText(raw: string): string {
  return raw
    .replace(BREAK_WS_RE, " ")
    .replace(STRIP_UNSAFE_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateClean(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  let cut = maxChars - 1;
  // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
  const lastCode = text.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return `${text.slice(0, cut).trimEnd()}…`;
}

/**
 * Strips control, bidi, and Unicode tag characters, optionally applies `redact`,
 * collapses whitespace, and truncates cleanly to `maxChars` with an ellipsis if needed.
 */
export function cleanA11yText(
  raw: string,
  maxChars: number,
  redact?: (s: string) => string,
): string {
  const stripped = stripUnsafeText(raw);
  const redacted =
    redact !== undefined ? stripUnsafeText(redact(stripped)) : stripped;
  return truncateClean(redacted, maxChars);
}

/**
 * Verifies a rectangle has positive finite dimensions and (when a viewport is supplied)
 * intersects `[0, viewport.width] × [0, viewport.height]` to block off-screen VPI traps.
 */
export function isVisibleBounds(
  bounds: A11yBounds | undefined,
  viewport?: A11yViewport,
): boolean {
  if (bounds === undefined) return false;
  const { x, y, width, height } = bounds;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return false;
  }
  if (width <= 0 || height <= 0) return false;
  if (
    viewport !== undefined &&
    Number.isFinite(viewport.width) &&
    Number.isFinite(viewport.height) &&
    viewport.width > 0 &&
    viewport.height > 0
  ) {
    const x2 = x + width;
    const y2 = y + height;
    if (x2 <= 0 || x >= viewport.width || y2 <= 0 || y >= viewport.height) {
      return false;
    }
  }
  return true;
}

function cleanAndRedact(
  raw: string,
  maxChars: number,
  redact?: (s: string) => string,
): string {
  return cleanA11yText(raw, maxChars, redact);
}

/**
 * Filters hidden, over-depth, off-screen, or non-interactive nodes, strips password values,
 * removes spoofing/control characters, and applies optional secret redaction.
 */
export function sanitizeNode(
  node: A11yNode,
  opts?: SanitizeNodeOptions,
): A11yNode | null {
  if (node.hidden === true) return null;

  const maxDepth =
    opts?.maxDepth !== undefined
      ? Math.min(Math.max(0, Math.floor(opts.maxDepth)), MAX_DEPTH_HARD)
      : MAX_DEPTH_DEFAULT;
  if (node.depth !== undefined && node.depth > maxDepth) {
    return null;
  }

  if (
    node.bounds !== undefined &&
    !isVisibleBounds(node.bounds, opts?.viewport)
  ) {
    return null;
  }

  const role = normalizeRole(node.role);
  if (
    opts?.interactiveOnly === true &&
    node.interactive !== true &&
    !isInteractiveRole(role)
  ) {
    return null;
  }

  const maxNameChars = opts?.maxNameChars ?? MAX_NAME_CHARS;
  const maxValueChars = opts?.maxValueChars ?? MAX_VALUE_CHARS;
  const password = isPasswordInput(
    node.isPassword !== undefined
      ? { role, isPassword: node.isPassword }
      : { role },
  );

  const sanitized: A11yNode = {
    role,
    name: cleanAndRedact(node.name, maxNameChars, opts?.redact),
    source: node.source,
  };

  if (password) {
    sanitized.isPassword = true;
  } else if (node.value !== undefined) {
    sanitized.value = cleanAndRedact(node.value, maxValueChars, opts?.redact);
  }

  if (node.description !== undefined) {
    sanitized.description = cleanAndRedact(
      node.description,
      maxNameChars,
      opts?.redact,
    );
  }
  if (node.disabled !== undefined) sanitized.disabled = node.disabled;
  if (node.focused !== undefined) sanitized.focused = node.focused;
  if (node.checked !== undefined) sanitized.checked = node.checked;
  if (node.selected !== undefined) sanitized.selected = node.selected;
  if (node.expanded !== undefined) sanitized.expanded = node.expanded;
  if (node.bounds !== undefined) sanitized.bounds = { ...node.bounds };
  if (node.windowId !== undefined) sanitized.windowId = node.windowId;
  if (node.windowApp !== undefined) {
    sanitized.windowApp = cleanAndRedact(
      node.windowApp,
      maxNameChars,
      opts?.redact,
    );
  }
  if (node.windowTitle !== undefined) {
    sanitized.windowTitle = cleanAndRedact(
      node.windowTitle,
      maxNameChars,
      opts?.redact,
    );
  }
  if (node.depth !== undefined) sanitized.depth = node.depth;
  if (node.interactive !== undefined) sanitized.interactive = node.interactive;
  if (node.backendHandle !== undefined) {
    sanitized.backendHandle = node.backendHandle;
  }
  if (node.actionsSupported !== undefined) {
    sanitized.actionsSupported = [...node.actionsSupported];
  }

  return sanitized;
}
