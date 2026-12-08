import { describe, expect, test } from "bun:test";
import type { BotId, ConversationId, TaskId } from "@bokybot/protocol";
import {
  buildPreview,
  cleanPreviewText,
  clipPreviewText,
  clipWithTrim,
  joinTruncated,
  joinWithContext,
  PREVIEW_BODY_MAX,
  PREVIEW_MAX_BYTES,
  PREVIEW_NAME_MAX,
  type PreviewInput,
} from "./preview.ts";

/** These cases are about cleaning and capping, not secrets: scrub nothing. */
const keep = (text: string) => text;

const conversationId = "cnv_0123456789ab" as ConversationId;
const botId = "bot_0123456789ab" as BotId;
const taskId = "tsk_0123456789ab" as TaskId;
const decode = (bytes: Uint8Array) =>
  JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;

describe("preview cleaning (the modelText rules, R13)", () => {
  test("control characters become spaces so words stay apart", () => {
    expect(cleanPreviewText("hello\u0000\u0007\n\tworld")).toBe("hello world");
    expect(cleanPreviewText("a\u009fb")).toBe("a b");
    expect(cleanPreviewText("line\u2028break")).toBe("line break");
  });

  test("every Unicode Cf character goes, including bidi and zero-width", () => {
    expect(cleanPreviewText("pay\u202Epal")).toBe("paypal");
    expect(cleanPreviewText("ze\u200Bro")).toBe("zero");
    expect(cleanPreviewText("\uFEFFstart")).toBe("start");
    expect(cleanPreviewText("a\u2066b\u2069c")).toBe("abc");
  });

  test("a selector pair hidden behind a zero-width character still goes", () => {
    expect(cleanPreviewText("a\uFE0E\u200B\uFE0Fb")).toBe("ab");
  });

  test("U+FE00–FE0D, U+E0100–E01EF and a run of two or more U+FE0E/F go", () => {
    expect(cleanPreviewText("a\uFE00b\uFE01c")).toBe("abc");
    expect(cleanPreviewText("a\u{E0100}b\u{E01EF}c")).toBe("abc");
    expect(cleanPreviewText("a\uFE0E\uFE0Fb")).toBe("ab");
    // A lone presentation selector is ordinary text, as `modelText` allows it.
    expect(cleanPreviewText("a\uFE0Eb")).toBe("a\uFE0Eb");
  });

  test("whitespace runs collapse to one space and the result is trimmed", () => {
    expect(cleanPreviewText("  a \n\n b\t\tc  ")).toBe("a b c");
    expect(cleanPreviewText("\n\n")).toBe("");
  });
});

describe("cutting text", () => {
  test("a body longer than 160 code points is cut with an ellipsis at 160", () => {
    const cut = clipPreviewText("a".repeat(400), PREVIEW_BODY_MAX);
    expect(Array.from(cut).length).toBe(PREVIEW_BODY_MAX);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.slice(0, -1)).toBe("a".repeat(PREVIEW_BODY_MAX - 1));
  });

  test("a surrogate pair at the boundary is never split", () => {
    // 159 ASCII characters then an emoji: the 160th code point is the whole emoji.
    const text = `${"a".repeat(159)}😀tail`;
    const cut = clipPreviewText(text, 160);
    expect(cut).toBe(`${"a".repeat(159)}…`);
    expect(cut.includes("\uD83D")).toBe(false);
    expect(() => new TextEncoder().encode(cut)).not.toThrow();
  });

  test("names are cut at 80 code points, not UTF-16 units", () => {
    const cut = clipPreviewText("é".repeat(100), PREVIEW_NAME_MAX);
    expect(Array.from(cut).length).toBe(PREVIEW_NAME_MAX);
    expect(cut.endsWith("…")).toBe(true);
  });
});

describe("the v1 payload", () => {
  const input = (overrides: Partial<PreviewInput> = {}): PreviewInput => ({
    kind: "message",
    body: "Done — I created the Server bot",
    at: 1_762_750_000_000,
    conversationId,
    botId,
    botName: "Boss",
    ...overrides,
  });

  test("a message carries the ids, the bot's name, the title and the time", () => {
    expect(decode(buildPreview(input(), keep))).toEqual({
      v: 1,
      kind: "message",
      conversationId,
      botId,
      botName: "Boss",
      title: "Boss",
      body: "Done — I created the Server bot",
      at: 1_762_750_000_000,
    });
  });

  test("each kind keeps its shape", () => {
    for (const kind of ["message", "approval", "routine"] as const) {
      expect(decode(buildPreview(input({ kind }), keep)).kind).toBe(kind);
    }
    // A note has no bot or conversation: the title falls back and the optional ids go.
    expect(
      decode(
        buildPreview({ kind: "note", body: "2 cards moved", at: 1 }, keep),
      ),
    ).toEqual({
      v: 1,
      kind: "note",
      title: "BokyBot",
      body: "2 cards moved",
      at: 1,
    });
  });

  test("the body and names are cleaned and cut before they are encoded", () => {
    const payload = decode(
      buildPreview(
        input({
          body: `\u202E${"x".repeat(400)}`,
          botName: `\u200B${"Boss".repeat(40)}`,
        }),
        keep,
      ),
    );
    expect(Array.from(payload.body as string).length).toBe(160);
    expect(Array.from(payload.botName as string).length).toBe(80);
    expect(payload.title).toBe(payload.botName);
    expect(JSON.stringify(payload)).not.toContain("\u202E");
  });

  test("an enormous body still yields at most 2 KiB of UTF-8", () => {
    const bytes = buildPreview(
      input({
        body: "😀".repeat(100_000),
        botName: "😀".repeat(80),
      }),
      keep,
    );
    expect(bytes.length).toBeLessThanOrEqual(PREVIEW_MAX_BYTES);
    const payload = decode(bytes);
    expect(Array.from(payload.body as string).length).toBeLessThanOrEqual(
      PREVIEW_BODY_MAX,
    );
  });

  test("custom title, taskId, and summary kinds (error, task) keep bounds and caps", () => {
    const summaryTask = decode(
      buildPreview(
        {
          kind: "task",
          title: "Task completed — Boss",
          body: "Deploy release",
          at: 42,
          conversationId,
          taskId,
          botId,
          botName: "Boss",
        },
        keep,
      ),
    );
    expect(summaryTask).toEqual({
      v: 1,
      kind: "task",
      conversationId,
      taskId,
      botId,
      botName: "Boss",
      title: "Task completed — Boss",
      body: "Deploy release",
      at: 42,
    });

    const hugeError = buildPreview(
      {
        kind: "error",
        title: "Error — 😀".repeat(30),
        body: `Task failed: ${"😀".repeat(200)}`,
        at: 99,
      },
      keep,
    );
    expect(hugeError.length).toBeLessThanOrEqual(PREVIEW_MAX_BYTES);
    const decodedError = decode(hugeError);
    expect(decodedError.kind).toBe("error");
    expect(Array.from(decodedError.title as string).length).toBeLessThanOrEqual(
      PREVIEW_NAME_MAX,
    );
    expect(Array.from(decodedError.body as string).length).toBeLessThanOrEqual(
      PREVIEW_BODY_MAX,
    );
  });
});

describe("summary joining helpers", () => {
  test("clipWithTrim trims trailing spaces before ellipsis and respects surrogate pairs", () => {
    expect(clipWithTrim("hello world", 20)).toBe("hello world");
    expect(clipWithTrim("hello world", 7)).toBe("hello…");
    expect(clipWithTrim(`${"a".repeat(9)}😀tail`, 10)).toBe(
      `${"a".repeat(9)}…`,
    );
  });

  test("joinTruncated preserves primary and truncates long secondary within max code points", () => {
    expect(joinTruncated("Boss", "Short chat", " · ", 80)).toBe(
      "Boss · Short chat",
    );
    const joined = joinTruncated("Boss", "x".repeat(120), " · ", 80);
    expect(Array.from(joined).length).toBe(80);
    expect(joined.startsWith("Boss · ")).toBe(true);
    expect(joined.endsWith("…")).toBe(true);
    // When primary leaves fewer than 4 chars for secondary, falls back to primary.
    expect(joinTruncated("a".repeat(76), "Chat", " · ", 80)).toBe(
      "a".repeat(76),
    );
    expect(joinTruncated("", "Only chat", " · ", 80)).toBe("Only chat");
    expect(joinTruncated("Boss", "", " · ", 80)).toBe("Boss");
  });

  test("joinWithContext keeps trailing detail readable while truncating leading context", () => {
    expect(
      joinWithContext(
        "Very long task title ".repeat(10),
        "files_write on laptop",
        " · ",
        160,
      ),
    ).toMatch(/… · files_write on laptop$/);
    const res = joinWithContext(
      "Task ".repeat(50),
      "files_write on laptop",
      " · ",
      160,
    );
    expect(Array.from(res).length).toBeLessThanOrEqual(160);
    expect(res.endsWith(" · files_write on laptop")).toBe(true);
    expect(joinWithContext("", "Secret requested", " · ", 160)).toBe(
      "Secret requested",
    );
    expect(joinWithContext("Task", "x".repeat(160), " · ", 160)).toBe(
      "x".repeat(160),
    );
    expect(joinWithContext("Task", "x".repeat(165), " · ", 160)).toBe(
      `${"x".repeat(159)}…`,
    );
  });
});
