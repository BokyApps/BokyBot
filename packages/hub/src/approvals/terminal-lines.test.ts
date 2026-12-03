/**
 * SB-05's terminal line (RA-19): a command split over two `terminal_send` calls must ask
 * for root on the second one, and the card must show the whole line, not the tail.
 *
 * The tracker is a prompt, not a boundary (privileged.ts): it remembers what was typed on
 * the current line, and a tab completion of a helper's prefix, so the cheap split is seen.
 */
import { describe, expect, test } from "bun:test";
import { isPrivilegedCall, privilegedSummary } from "./privileged.ts";
import { createTerminalLines, hasLineContinuation } from "./terminal-lines.ts";

const send = (
  lines: ReturnType<typeof createTerminalLines>,
  text: string | undefined,
  options: {
    keys?: string[];
    session?: string;
    device?: string;
  } = {},
): string | null => {
  const args: Record<string, unknown> = {
    session: options.session ?? "term_one",
  };
  if (text !== undefined) args.text = text;
  if (options.keys !== undefined) args.keys = options.keys;
  return lines.classify(
    { tool: "terminal_send", args },
    options.device ?? "dev_one",
  );
};

const privileged = (line: string | null): boolean =>
  isPrivilegedCall(
    { tool: "terminal_send", args: { session: "term_one" } },
    line ?? undefined,
  );

describe("SB-05 a terminal's line", () => {
  test("`sud` then `o id\\r` is one `sudo id`: the second send asks and the card shows it whole", () => {
    const lines = createTerminalLines();
    const first = send(lines, "sud");
    expect(first).toBe("sud");
    expect(privileged(first)).toBe(false);

    const second = send(lines, "o id\r");
    expect(second).toBe("sudo id\r");
    expect(privileged(second)).toBe(true);
    // The card's one-line summary is the full line, not the `o id` that was typed.
    expect(
      privilegedSummary(
        { session: "term_one", text: "o id\r" },
        "homelab",
        "terminal_send",
        second ?? "",
      ),
    ).toContain("sudo id");
  });

  test("a helper typed without a newline is privileged when enter runs it", () => {
    const lines = createTerminalLines();
    send(lines, "sudo");
    const entered = send(lines, undefined, { keys: ["enter"] });
    expect(entered).toBe("sudo");
    expect(privileged(entered)).toBe(true);
  });

  test("a tab completion of a helper's prefix is privileged, and the line continues from it", () => {
    const lines = createTerminalLines();
    const completed = send(lines, "sud", { keys: ["tab"] });
    expect(completed).toBe("sudo ");
    expect(privileged(completed)).toBe(true);

    // The shell's line is `sudo ` now, so the rest is read from there.
    const rest = send(lines, "id\r");
    expect(rest).toBe("sudo id\r");
    expect(privileged(rest)).toBe(true);

    const su = createTerminalLines();
    expect(privileged(send(su, "su", { keys: ["tab"] }))).toBe(true);
  });

  test("after a finished line the next command is not privileged", () => {
    const lines = createTerminalLines();
    expect(privileged(send(lines, "sudo id\r"))).toBe(true);
    const next = send(lines, "ls\r");
    expect(next).toBe("ls\r");
    expect(privileged(next)).toBe(false);
  });

  test("several lines in one send are classified together, and only the tail is kept", () => {
    const lines = createTerminalLines();
    const both = send(lines, "ls\nsudo id\r");
    expect(both).toBe("ls\nsudo id\r");
    expect(privileged(both)).toBe(true);
    expect(send(lines, "pwd\r")).toBe("pwd\r");
  });

  test("ctrl+u and ctrl+c discard the line", () => {
    const lines = createTerminalLines();
    send(lines, "sud");
    send(lines, undefined, { keys: ["ctrl+u"] });
    const after = send(lines, "o id\r");
    expect(after).toBe("o id\r");
    expect(privileged(after)).toBe(false);

    send(lines, "sud");
    send(lines, undefined, { keys: ["ctrl+c"] });
    const cleared = send(lines, "o id\r");
    expect(cleared).toBe("o id\r");
    expect(privileged(cleared)).toBe(false);
  });

  test("sessions and devices do not share a line", () => {
    const lines = createTerminalLines();
    send(lines, "sud", { session: "term_one" });
    expect(privileged(send(lines, "o id\r", { session: "term_two" }))).toBe(
      false,
    );
    expect(privileged(send(lines, "o id\r", { device: "dev_two" }))).toBe(
      false,
    );
    // The original line is still there.
    expect(privileged(send(lines, "o id\r", { session: "term_one" }))).toBe(
      true,
    );
  });

  test("terminal_close forgets the session's line", () => {
    const lines = createTerminalLines();
    send(lines, "sud");
    expect(
      lines.classify(
        { tool: "terminal_close", args: { session: "term_one" } },
        "dev_one",
      ),
    ).toBeNull();
    expect(privileged(send(lines, "o id\r"))).toBe(false);
  });

  test("a line keeps its last 4096 characters, not its first", () => {
    const lines = createTerminalLines({ maxChars: 4 });
    send(lines, "sud");
    send(lines, "x".repeat(10));
    // A head-keeping cap would still hold `sud` and ask; the tail is `xxxx`.
    expect(privileged(send(lines, "o id\r"))).toBe(false);
  });

  test("at most 1024 sessions are tracked, and the oldest untouched one is evicted", () => {
    const lines = createTerminalLines({ maxSessions: 2 });
    send(lines, "sud", { session: "a" });
    send(lines, "sud", { session: "b" });
    send(lines, "sud", { session: "c" });
    expect(lines.size).toBe(2);

    expect(privileged(send(lines, "o id\r", { session: "a" }))).toBe(false);
    expect(privileged(send(lines, "o id\r", { session: "b" }))).toBe(true);
  });
});

describe("OB-90 committed terminal state and submission reliability", () => {
  const call = (
    text: string | undefined,
    opts: { keys?: string[]; session?: string } = {},
  ) => {
    const args: Record<string, unknown> = {
      session: opts.session ?? "term_one",
    };
    if (text !== undefined) args.text = text;
    if (opts.keys !== undefined) args.keys = opts.keys;
    return { tool: "terminal_send", args };
  };

  test("inspect is read-only until commit, and commit advances the session version", () => {
    const lines = createTerminalLines();
    const c1 = call("rm ");
    const i1 = lines.inspect(c1, "dev_one");
    expect(i1).toMatchObject({
      submitted: false,
      line: "rm ",
      submittedLine: "",
      reliable: true,
      version: 0,
    });
    // Inspecting again sees the exact same uncommitted state.
    const i2 = lines.inspect(call("x\r"), "dev_one");
    expect(i2?.submittedLine).toBe("x");
    expect(i2?.version).toBe(0);

    lines.commit(c1, "dev_one");
    expect(lines.versionOf(c1, "dev_one")).toBe(1);
    const i3 = lines.inspect(call("x\r"), "dev_one");
    expect(i3).toMatchObject({
      submitted: true,
      submittedLine: "rm x",
      reliable: true,
      version: 1,
    });
  });

  test("split > stays unsubmitted mid-line and produces one reliable submission on Enter", () => {
    const lines = createTerminalLines();
    for (const chunk of ["echo hi ", ">"]) {
      const c = call(chunk);
      const i = lines.inspect(c, "dev_one");
      expect(i?.submitted).toBe(false);
      lines.commit(c, "dev_one");
    }
    const sub = lines.inspect(call(" out.txt\r"), "dev_one");
    expect(sub).toMatchObject({
      submitted: true,
      submittedLine: "echo hi > out.txt",
      reliable: true,
    });
  });

  test("cursor movement, editing, history keys, and ANSI escapes mark submission unreliable", () => {
    const lines = createTerminalLines();
    expect(
      lines.inspect(call(undefined, { keys: ["up", "enter"] }), "dev_one")
        ?.reliable,
    ).toBe(false);

    const left = call("rm x", { keys: ["left"] });
    lines.commit(left, "dev_one");
    expect(lines.inspect(call("y\r"), "dev_one")?.reliable).toBe(false);

    // ctrl+c clears the ambiguous state.
    lines.commit(call(undefined, { keys: ["ctrl+c"] }), "dev_one");
    expect(lines.inspect(call("ls\r"), "dev_one")?.reliable).toBe(true);

    // ANSI escape sequence in text marks the line unreliable.
    lines.commit(call("ls \x1b[A"), "dev_one");
    expect(lines.inspect(call("\r"), "dev_one")?.reliable).toBe(false);
  });

  test("truncation and line continuations mark submission (and next line) unreliable", () => {
    const short = createTerminalLines({ maxChars: 8 });
    short.commit(call("rm 123456"), "dev_one");
    expect(short.inspect(call("789\r"), "dev_one")?.reliable).toBe(false);

    const cont = createTerminalLines();
    const first = call("echo \\\r");
    expect(cont.inspect(first, "dev_one")?.reliable).toBe(false);
    cont.commit(first, "dev_one");
    // Next line runs inside PS2 continuation -> still unreliable.
    expect(cont.inspect(call("rm x\r"), "dev_one")?.reliable).toBe(false);
    // Clearing resets continuation state.
    cont.commit(call(undefined, { keys: ["ctrl+c"] }), "dev_one");
    expect(cont.inspect(call("rm x\r"), "dev_one")?.reliable).toBe(true);
  });

  test("hasLineContinuation detects shell continuations without false positives", () => {
    expect(hasLineContinuation("rm -rf /tmp/x")).toBe(false);
    expect(hasLineContinuation("echo hi > out.txt")).toBe(false);
    expect(hasLineContinuation("cat <<< 'hi'")).toBe(false);
    expect(hasLineContinuation("echo \\\\")).toBe(false);
    expect(hasLineContinuation("echo \\")).toBe(true);
    expect(hasLineContinuation("echo 'unclosed")).toBe(true);
    expect(hasLineContinuation('echo "unclosed')).toBe(true);
    expect(hasLineContinuation("echo a &&")).toBe(true);
    expect(hasLineContinuation("echo a |")).toBe(true);
    expect(hasLineContinuation("cat <<EOF")).toBe(true);
  });
});
