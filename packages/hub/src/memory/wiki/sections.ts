/**
 * Pure Markdown section parser, selector, outliner, and patcher for wiki pages.
 * Tracks fenced code blocks so `##` lines inside ``` or ~~~ fences are ignored,
 * while keeping `###` and deeper subheadings grouped inside their parent `##` section.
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
const BACKTICK_FENCE_OPEN_RE = /^[ ]{0,3}(`{3,})[^`]*$/;
const TILDE_FENCE_OPEN_RE = /^[ ]{0,3}(~{3,})/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`+|~+)[ \t]*$/;
const FENCE_LINE_RE = /^[ ]{0,3}(?:`{3,}[^`]*|~{3,}.*)$/;
const HR_LINE_RE = /^[ ]{0,3}(?:[-*_][ \t]*){3,}$/;
const BULLET_LINE_RE = /^[ \t]*[-*+][ \t]+/;

export function stripHeadingPrefix(text: string): string {
  return text
    .trim()
    .replace(/^#+\s*/, "")
    .trim();
}

export function normalizeHeading(text: string): string {
  return stripHeadingPrefix(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function sectionPreview(contentLines: readonly string[]): string {
  for (const line of contentLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (FENCE_LINE_RE.test(trimmed) || HR_LINE_RE.test(trimmed)) continue;
    const collapsed = trimmed.replace(/\s+/g, " ");
    return collapsed.length <= 100
      ? collapsed
      : `${collapsed.slice(0, 99).trimEnd()}…`;
  }
  return "";
}

function trimTrailingBlankLines(
  lines: readonly string[],
  start: number,
  end: number,
  minEnd = start,
): number {
  let out = end;
  while (out > minEnd && lines[out - 1]?.trim() === "") out--;
  return out;
}

export function parseSections(body: string): ParsedSections {
  const normalized = body.replace(/\r\n?/g, "\n");
  if (!normalized) return { preamble: "", sections: [] };
  const withoutSingleTrailingNewline = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  const lines = withoutSingleTrailingNewline.split("\n");

  const headings: { index: number; heading: string }[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (fenceChar !== null) {
      const close = FENCE_CLOSE_RE.exec(line);
      const token = close?.[1];
      if (token && token[0] === fenceChar && token.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const btOpen = BACKTICK_FENCE_OPEN_RE.exec(line);
    if (btOpen?.[1]) {
      fenceChar = "`";
      fenceLen = btOpen[1].length;
      continue;
    }
    const tildeOpen = TILDE_FENCE_OPEN_RE.exec(line);
    if (tildeOpen?.[1]) {
      fenceChar = "~";
      fenceLen = tildeOpen[1].length;
      continue;
    }

    const h2 = H2_RE.exec(line);
    if (h2?.[1]) {
      headings.push({ index: i, heading: h2[1].trim() });
    }
  }

  const firstHeading = headings[0]?.index ?? lines.length;
  const preambleEnd = trimTrailingBlankLines(lines, 0, firstHeading, 0);
  const preamble = lines.slice(0, preambleEnd).join("\n");

  const sections: WikiSection[] = [];
  for (let h = 0; h < headings.length; h++) {
    const current = headings[h];
    if (!current) continue;
    const nextIdx = headings[h + 1]?.index ?? lines.length;
    const endIdx = trimTrailingBlankLines(
      lines,
      current.index,
      nextIdx,
      current.index + 1,
    );
    const slice = lines.slice(current.index, endIdx);
    const bodyLines = slice.slice(1);
    const raw = slice.join("\n");
    sections.push({
      heading: current.heading,
      raw,
      content: bodyLines.join("\n").trim(),
      startLine: current.index + 1,
      endLine: endIdx,
      chars: raw.length,
      lines: slice.length,
      preview: sectionPreview(bodyLines),
    });
  }

  return { preamble, sections };
}

export function extractOutline(body: string): SectionOutlineEntry[] {
  return parseSections(body).sections.map((s) => ({
    heading: s.heading,
    chars: s.chars,
    lines: s.lines,
    preview: s.preview,
  }));
}

function findMatchingSectionIndices(
  sections: readonly WikiSection[],
  requested: string,
): number[] {
  const clean = stripHeadingPrefix(requested);
  if (!clean) return [];
  const lower = clean.toLowerCase();
  const norm = normalizeHeading(requested);

  const exact: number[] = [];
  for (let i = 0; i < sections.length; i++) {
    if (sections[i]?.heading.toLowerCase() === lower) exact.push(i);
  }
  if (exact.length > 0) return exact;

  if (norm.length > 0) {
    const normExact: number[] = [];
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      if (s && normalizeHeading(s.heading) === norm) normExact.push(i);
    }
    if (normExact.length > 0) return normExact;
  }

  if (norm.length >= 2) {
    const prefix: number[] = [];
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      if (s && normalizeHeading(s.heading).startsWith(norm)) prefix.push(i);
    }
    if (prefix.length > 0) return prefix;

    const substring: number[] = [];
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      if (s && normalizeHeading(s.heading).includes(norm)) substring.push(i);
    }
    if (substring.length > 0) return substring;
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
    const indices = findMatchingSectionIndices(parsed.sections, req);
    if (indices.length === 0) {
      unmatched.push(req);
      continue;
    }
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
    available: parsed.sections.map((s) => ({
      heading: s.heading,
      chars: s.chars,
      lines: s.lines,
      preview: s.preview,
    })),
  };
}

function cleanPatchContent(rawContent: string, targetHeading: string): string {
  let text = rawContent
    .replace(/\r\n?/g, "\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/(?:\n[ \t]*)+$/, "");
  if (!text.trim()) return "";

  const lines = text.split("\n");
  const first = lines[0] ?? "";
  const h2 = H2_RE.exec(first);
  if (h2?.[1]) {
    const targetNorm = normalizeHeading(targetHeading);
    const firstNorm = normalizeHeading(h2[1]);
    const same =
      h2[1].trim().toLowerCase() === targetHeading.trim().toLowerCase() ||
      (targetNorm.length > 0 && firstNorm === targetNorm);
    if (same) {
      text = lines
        .slice(1)
        .join("\n")
        .replace(/^(?:[ \t]*\n)+/, "")
        .replace(/(?:\n[ \t]*)+$/, "");
      if (!text.trim()) return "";
    }
  }
  return text;
}

function findPatchTargetIndex(
  sections: readonly WikiSection[],
  cleanHeading: string,
): number {
  const lower = cleanHeading.toLowerCase();
  for (let i = 0; i < sections.length; i++) {
    if (sections[i]?.heading.toLowerCase() === lower) return i;
  }
  const norm = normalizeHeading(cleanHeading);
  if (norm.length > 0) {
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      if (s && normalizeHeading(s.heading) === norm) return i;
    }
  }
  return -1;
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (line.trim() !== "") return line;
  }
  return "";
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split("\n")) {
    if (line.trim() !== "") return line;
  }
  return "";
}

export function patchMarkdownSection(
  body: string,
  patch: SectionPatchInput,
): SectionPatchResult {
  const cleanHeading = stripHeadingPrefix(patch.section);
  if (!cleanHeading) {
    throw new Error("section heading is required");
  }

  const parsed = parseSections(body);
  const targetIndex = findPatchTargetIndex(parsed.sections, cleanHeading);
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
    const remaining = parsed.sections
      .filter((_, i) => i !== targetIndex)
      .map((s) => s.raw);
    const parts = [parsed.preamble.trimEnd(), ...remaining].filter(
      (p) => p.length > 0,
    );
    return {
      body: parts.length > 0 ? `${parts.join("\n\n")}\n` : "",
      heading,
      action: "delete",
      createdSection: false,
      found: true,
    };
  }

  const cleanContent = cleanPatchContent(patch.content ?? "", heading);
  const renderedSections = parsed.sections.map((s) => s.raw);
  let createdSection = false;

  if (patch.action === "replace") {
    const replacement = cleanContent
      ? `## ${heading}\n\n${cleanContent}`
      : `## ${heading}`;
    if (existing) {
      renderedSections[targetIndex] = replacement;
    } else {
      renderedSections.push(replacement);
      createdSection = true;
    }
  } else {
    // append
    if (existing) {
      if (cleanContent) {
        if (!existing.content) {
          renderedSections[targetIndex] = `## ${heading}\n\n${cleanContent}`;
        } else {
          const joiner =
            BULLET_LINE_RE.test(lastNonEmptyLine(existing.content)) &&
            BULLET_LINE_RE.test(firstNonEmptyLine(cleanContent))
              ? "\n"
              : "\n\n";
          renderedSections[targetIndex] =
            `## ${heading}\n\n${existing.content}${joiner}${cleanContent}`;
        }
      }
    } else {
      const created = cleanContent
        ? `## ${heading}\n\n${cleanContent}`
        : `## ${heading}`;
      renderedSections.push(created);
      createdSection = true;
    }
  }

  const parts = [parsed.preamble.trimEnd(), ...renderedSections].filter(
    (p) => p.length > 0,
  );
  return {
    body: parts.length > 0 ? `${parts.join("\n\n")}\n` : "",
    heading,
    action: patch.action,
    createdSection,
    found: existing !== undefined,
  };
}
