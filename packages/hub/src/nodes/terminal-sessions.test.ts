import { describe, expect, test } from "bun:test";
import type {
  BotId,
  ConversationId,
  DeviceId,
  RunId,
  UserId,
} from "@bokybot/protocol";
import {
  createTerminalSessions,
  type ObservedTerminalCall,
} from "./terminal-sessions.ts";

const SESSION = "term_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const ALICE = "usr_alice" as UserId;
const BOB = "usr_bob" as UserId;
const BOT = "bot_one" as BotId;
const OTHER_BOT = "bot_two" as BotId;
const RUN = "run_one" as RunId;
const LATER_RUN = "run_two" as RunId;
const CONV = "cnv_one" as ConversationId;
const OTHER_CONV = "cnv_two" as ConversationId;
const PC = "dev_pc" as DeviceId;

const screen = (body: string, row = 1, col = 0, state = "running") =>
  `[terminal ${SESSION} · ${state} · 120x40 · cursor row ${row} col ${col}]\n${body}`;

const opened = (
  over: Partial<ObservedTerminalCall> = {},
): ObservedTerminalCall => ({
  userId: ALICE,
  botId: BOT,
  runId: RUN,
  conversationId: CONV,
  deviceId: PC,
  tool: "terminal_open",
  args: { command: "sudo apt remove mattermost" },
  status: "ok",
  output: screen(
    "$ sudo apt remove mattermost\n[sudo] password for sarel: ",
    1,
    27,
  ),
  ...over,
});

const caller = {
  userId: ALICE,
  botId: BOT,
  runId: RUN,
  conversationId: CONV,
};

describe("OB-92: the Hub's record of the terminal sessions a run opened", () => {
  test("a session opened by this run, or this bot in this conversation, is found with its device", () => {
    const sessions = createTerminalSessions();
    sessions.observe(opened());
    const found = sessions.find(SESSION, caller);
    expect(found?.deviceId).toBe(PC);
    // A later run of the same bot in the same conversation may still type into it.
    expect(sessions.find(SESSION, { ...caller, runId: LATER_RUN })).not.toBe(
      null,
    );
  });

  test("another user, another bot or another conversation's run gets nothing, alike", () => {
    const sessions = createTerminalSessions();
    sessions.observe(opened());
    const later = { runId: LATER_RUN };
    expect(sessions.find(SESSION, { ...caller, userId: BOB })).toBe(null);
    expect(
      sessions.find(SESSION, { ...caller, ...later, botId: OTHER_BOT }),
    ).toBe(null);
    expect(
      sessions.find(SESSION, {
        ...caller,
        ...later,
        conversationId: OTHER_CONV,
      }),
    ).toBe(null);
    expect(sessions.find("term_bbbbbbbbbb", caller)).toBe(null);
  });

  test("a failed open, a close, an exit or no_session forgets the session", () => {
    const failed = createTerminalSessions();
    failed.observe(opened({ status: "error" }));
    expect(failed.find(SESSION, caller)).toBe(null);

    for (const end of [
      { tool: "terminal_close", output: screen("$ ", 1, 2, "exited (code 0)") },
      { tool: "terminal_read", output: screen("$ ", 1, 2, "exited (code 1)") },
      {
        tool: "terminal_send",
        status: "error",
        output: "no such terminal session",
        errorCode: "no_session",
      },
    ]) {
      const sessions = createTerminalSessions();
      sessions.observe(opened());
      sessions.observe(opened({ args: { session: SESSION }, ...end }));
      expect(sessions.find(SESSION, caller)).toBe(null);
    }
  });

  test("another bot's result for the same id moves nothing", () => {
    const sessions = createTerminalSessions();
    sessions.observe(opened());
    sessions.observe(
      opened({
        botId: OTHER_BOT,
        tool: "terminal_close",
        args: { session: SESSION },
      }),
    );
    expect(sessions.find(SESSION, caller)).not.toBe(null);
  });

  test("the record is bounded: the least recently seen session is evicted", () => {
    const sessions = createTerminalSessions({ maxSessions: 2 });
    for (const id of ["term_a1", "term_a2", "term_a3"]) {
      sessions.observe(
        opened({
          output: `[terminal ${id} · running · 120x40 · cursor row 0 col 2]\n$ `,
        }),
      );
    }
    expect(sessions.size).toBe(2);
    expect(sessions.find("term_a1", caller)).toBe(null);
    expect(sessions.find("term_a3", caller)).not.toBe(null);
  });
});
