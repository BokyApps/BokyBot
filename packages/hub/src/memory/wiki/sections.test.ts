import { describe, expect, test } from "bun:test";
import { parseSections, patchMarkdownSection } from "./sections.ts";

describe("wiki/sections: indentation preservation and fence auto-closing", () => {
  test("preserves leading horizontal indentation on first-line code and sub-bullets across parse and append", () => {
    const codeBody = [
      "# Snippets",
      "",
      "## Code",
      "",
      "    const first = 1;",
      "    const second = 2;",
      "",
      "## List",
      "",
      "  - nested first",
      "  - nested second",
      "",
    ].join("\n");

    const parsed = parseSections(codeBody);
    expect(parsed.sections[0]?.content).toBe(
      "    const first = 1;\n    const second = 2;",
    );
    expect(parsed.sections[1]?.content).toBe(
      "  - nested first\n  - nested second",
    );

    const appendedCode = patchMarkdownSection(codeBody, {
      section: "Code",
      action: "append",
      content: "    const third = 3;",
    });
    expect(appendedCode.body).toContain(
      "## Code\n\n    const first = 1;\n    const second = 2;\n\n    const third = 3;",
    );

    const appendedBullets = patchMarkdownSection(codeBody, {
      section: "List",
      action: "append",
      content: "  - nested third",
    });
    expect(appendedBullets.body).toContain(
      "## List\n\n  - nested first\n  - nested second\n  - nested third",
    );
  });

  test("auto-closes unclosed backtick and tilde fences with matching char and length without swallowing later sections", () => {
    const base = [
      "# Runbook",
      "",
      "## Commands",
      "",
      "Old content.",
      "",
      "## Follow-up",
      "",
      "Must remain a distinct section.",
      "",
    ].join("\n");

    // Unclosed triple backtick fence
    const backtickRes = patchMarkdownSection(base, {
      section: "Commands",
      action: "replace",
      content: "```bash\necho hello",
    });
    const backtickParsed = parseSections(backtickRes.body);
    expect(backtickParsed.sections.map((s) => s.heading)).toEqual([
      "Commands",
      "Follow-up",
    ]);
    expect(backtickParsed.sections[0]?.content).toBe(
      "```bash\necho hello\n```",
    );
    expect(backtickParsed.sections[1]?.content).toBe(
      "Must remain a distinct section.",
    );

    // Unclosed 4-tilde fence containing a shorter 3-tilde line inside
    const tildeRes = patchMarkdownSection(base, {
      section: "Commands",
      action: "append",
      content: "~~~~md\n## Not a real heading\n~~~\nstill inside",
    });
    const tildeParsed = parseSections(tildeRes.body);
    expect(tildeParsed.sections.map((s) => s.heading)).toEqual([
      "Commands",
      "Follow-up",
    ]);
    expect(tildeParsed.sections[0]?.content).toContain("\n~~~~");
    expect(tildeParsed.sections[1]?.content).toBe(
      "Must remain a distinct section.",
    );

    // Properly closed fence and inline backticks are not altered
    const closedRes = patchMarkdownSection(base, {
      section: "Commands",
      action: "replace",
      content: "Use ```inline``` or:\n```ts\nconst ok = true;\n```",
    });
    const closedParsed = parseSections(closedRes.body);
    expect(closedParsed.sections[0]?.content).toBe(
      "Use ```inline``` or:\n```ts\nconst ok = true;\n```",
    );
  });
});
