/**
 * Pure Markdown section parser, selector, outliner, and patcher for wiki pages.
 * Ignores `##` inside ``` or ~~~ fences; keeps `###+` nested under parent `##`.
 */
export interface WikiSection {
  heading: string;
  raw: string;
  content: string;
  startLine: number;
  endLine: number;
  chars: number;
  lines: number;
  preview: string;
}
export interface ParsedSections {
  preamble: string;
  sections: WikiSection[];
}
export interface SectionOutlineEntry {
  heading: string;
  chars: number;
  lines: number;
  preview: string;
}
export interface SelectedSections {
  preamble: string;
  matched: WikiSection[];
  unmatched: string[];
  available: SectionOutlineEntry[];
}
export type SectionAction = "replace" | "append" | "delete";
export interface SectionPatchInput {
  section: string;
  action: SectionAction;
  content?: string | undefined;
}
export interface SectionPatchResult {
  body: string;
  heading: string;
  action: SectionAction;
  createdSection: boolean;
  found: boolean;
}

const H2_RE = /^##[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`+|~+)[ \t]*$/;
const FENCE_LINE_RE = /^[ ]{0,3}(?:`{3,}[^`]*|~{3,}.*)$/;
const HR_LINE_RE = /^[ ]{0,3}(?:[-*_][ \t]*){3,}$/;
const BULLET_LINE_RE = /^[ \t]*[-*+][ \t]+/;

export const stripHeadingPrefix = (text: string) =>
  text
    .trim()
    .replace(/^#+\s*/, "")
    .trim();

export const normalizeHeading = (text: string) =>
  stripHeadingPrefix(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function sectionPreview(contentLines: readonly string[]): string {
  for (const line of contentLines) {
    const t = line.trim();
    if (!t || FENCE_LINE_RE.test(t) || HR_LINE_RE.test(t)) continue;
    const c = t.replace(/\s+/g, " ");
    return c.length <= 100 ? c : `${c.slice(0, 99).trimEnd()}…`;
  }
  return "";
}

function trimBlankTail(
  lines: readonly string[],
  end: number,
  minEnd: number,
): number {
  let out = end;
  while (out > minEnd && lines[out - 1]?.trim() === "") out--;
  return out;
}

function trimBlankLines(text: string): string {
  const trimmed = text
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/(?:\n[ \t]*)+$/, "");
  return trimmed.trim() ? trimmed : "";
}

interface FenceState {
  char: "`" | "~" | null;
  len: number;
}

function stepFenceState(line: string, state: FenceState): boolean {
  if (state.char !== null) {
    const token = FENCE_CLOSE_RE.exec(line)?.[1];
    if (token?.[0] === state.char && token.length >= state.len) {
      state.char = null;
      state.len = 0;
    }
    return true;
  }
  const open = FENCE_OPEN_RE.exec(line)?.[1];
  if (
    open &&
    (open[0] === "~" ||
      !line.slice(line.indexOf(open) + open.length).includes("`"))
  ) {
    state.char = open[0] as "`" | "~";
    state.len = open.length;
    return true;
  }
  return false;
}

function closeUnclosedFence(text: string): string {
  const state: FenceState = { char: null, len: 0 };
  for (const line of text.split("\n")) {
    stepFenceState(line, state);
  }
  if (state.char === null) return text;
  return `${text}\n${state.char.repeat(state.len)}`;
}

export function parseSections(body: string): ParsedSections {
  const normalized = body.replace(/\r\n?/g, "\n");
  if (!normalized) return { preamble: "", sections: [] };
  const lines = (
    normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  ).split("\n");

  const headings: { index: number; heading: string }[] = [];
  const fence: FenceState = { char: null, len: 0 };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (stepFenceState(line, fence)) continue;
    const h2 = H2_RE.exec(line)?.[1];
    if (h2) headings.push({ index: i, heading: h2.trim() });
  }

  const preamble = lines
    .slice(0, trimBlankTail(lines, headings[0]?.index ?? lines.length, 0))
    .join("\n");

  const sections: WikiSection[] = headings.map((cur, h) => {
    const endIdx = trimBlankTail(
      lines,
      headings[h + 1]?.index ?? lines.length,
      cur.index + 1,
    );
    const slice = lines.slice(cur.index, endIdx);
    const bodyLines = slice.slice(1);
    const raw = slice.join("\n");
    return {
      heading: cur.heading,
      raw,
      content: trimBlankLines(bodyLines.join("\n")),
      startLine: cur.index + 1,
      endLine: endIdx,
      chars: raw.length,
      lines: slice.length,
      preview: sectionPreview(bodyLines),
    };
  });

  return { preamble, sections };
}

export const extractOutline = (body: string): SectionOutlineEntry[] =>
  parseSections(body).sections.map(({ heading, chars, lines, preview }) => ({
    heading,
    chars,
    lines,
    preview,
  }));

function matchIndices(
  sections: readonly WikiSection[],
  requested: string,
  allowFuzzy: boolean,
): number[] {
  const clean = stripHeadingPrefix(requested);
  if (!clean) return [];
  const lower = clean.toLowerCase();
  const norm = normalizeHeading(requested);
  const find = (pred: (s: WikiSection) => boolean) =>
    sections.flatMap((s, i) => (pred(s) ? [i] : []));

  const exact = find((s) => s.heading.toLowerCase() === lower);
  if (exact.length) return exact;
  if (norm) {
    const normExact = find((s) => normalizeHeading(s.heading) === norm);
    if (normExact.length) return normExact;
  }
  if (allowFuzzy && norm.length >= 2) {
    const prefix = find((s) => normalizeHeading(s.heading).startsWith(norm));
    if (prefix.length) return prefix;
    const sub = find((s) => normalizeHeading(s.heading).includes(norm));
    if (sub.length) return sub;
  }
  return [];
}

export function selectSections(
  body: string,
  requested: readonly string[],
): SelectedSections {
  const parsed = parseSections(body);
  const seen = new Set<number>();
  const matched: WikiSection[] = [];
  const unmatched: string[] = [];

  for (const req of requested) {
    const indices = matchIndices(parsed.sections, req, true);
    if (!indices.length) unmatched.push(req);
    for (const idx of indices) {
      if (seen.has(idx)) continue;
      seen.add(idx);
      const sec = parsed.sections[idx];
      if (sec) matched.push(sec);
    }
  }
  return {
    preamble: parsed.preamble,
    matched,
    unmatched,
    available: parsed.sections.map(({ heading, chars, lines, preview }) => ({
      heading,
      chars,
      lines,
      preview,
    })),
  };
}

function cleanPatchContent(rawContent: string, targetHeading: string): string {
  let text = trimBlankLines(rawContent.replace(/\r\n?/g, "\n"));
  if (!text) return "";
  const lines = text.split("\n");
  const h2 = H2_RE.exec(lines[0] ?? "")?.[1];
  if (h2) {
    const norm = normalizeHeading(targetHeading);
    if (
      h2.trim().toLowerCase() === targetHeading.trim().toLowerCase() ||
      (norm.length > 0 && normalizeHeading(h2) === norm)
    ) {
      text = trimBlankLines(lines.slice(1).join("\n"));
      if (!text) return "";
    }
  }
  return closeUnclosedFence(text);
}

export function patchMarkdownSection(
  body: string,
  patch: SectionPatchInput,
): SectionPatchResult {
  const cleanHeading = stripHeadingPrefix(patch.section);
  if (!cleanHeading) throw new Error("section heading is required");

  const parsed = parseSections(body);
  const targetIndex =
    matchIndices(parsed.sections, cleanHeading, false)[0] ?? -1;
  const existing = targetIndex >= 0 ? parsed.sections[targetIndex] : undefined;
  const heading = existing ? existing.heading : cleanHeading;

  if (patch.action === "delete") {
    if (!existing) {
      return {
        body,
        heading: cleanHeading,
        action: "delete",
        createdSection: false,
        found: false,
      };
    }
    const parts = [
      parsed.preamble.trimEnd(),
      ...parsed.sections.filter((_, i) => i !== targetIndex).map((s) => s.raw),
    ].filter(Boolean);
    return {
      body: parts.length ? `${parts.join("\n\n")}\n` : "",
      heading,
      action: "delete",
      createdSection: false,
      found: true,
    };
  }

  const cleanContent = cleanPatchContent(patch.content ?? "", heading);
  const rendered = parsed.sections.map((s) => s.raw);
  let createdSection = false;
  const sectionText = cleanContent
    ? `## ${heading}\n\n${cleanContent}`
    : `## ${heading}`;

  if (patch.action === "replace") {
    if (existing) rendered[targetIndex] = sectionText;
    else {
      rendered.push(sectionText);
      createdSection = true;
    }
  } else if (!existing) {
    rendered.push(sectionText);
    createdSection = true;
  } else if (cleanContent) {
    if (!existing.content) {
      rendered[targetIndex] = sectionText;
    } else {
      const prevLines = existing.content.split("\n").filter((l) => l.trim());
      const nextLines = cleanContent.split("\n").filter((l) => l.trim());
      const joiner =
        BULLET_LINE_RE.test(prevLines.at(-1) ?? "") &&
        BULLET_LINE_RE.test(nextLines[0] ?? "")
          ? "\n"
          : "\n\n";
      rendered[targetIndex] =
        `## ${heading}\n\n${existing.content}${joiner}${cleanContent}`;
    }
  }

  const parts = [parsed.preamble.trimEnd(), ...rendered].filter(Boolean);
  return {
    body: parts.length ? `${parts.join("\n\n")}\n` : "",
    heading,
    action: patch.action,
    createdSection,
    found: existing !== undefined,
  };
}
