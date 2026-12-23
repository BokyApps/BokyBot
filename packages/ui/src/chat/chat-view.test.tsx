/**
 * U-03: what the chat view shows and how the composer decides. Rendered with `react-dom/server`
 * and tested through the pure helpers the components use, so no DOM is needed.
 *
 * The composer's wiring (a key press calls `keyVerdict`, a submit calls `composerSubmit`) is
 * one line each in `ChatView.tsx`; the decisions behind them are what these tests pin down.
 */
import { describe, expect, test } from "bun:test";
import {
  type Bot,
  BotId,
  type Conversation,
  ConversationId,
  DeviceId,
  type Message,
  MessageId,
  type ProviderView,
  type SecretRequest,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { BASE, encode, PRESETS } from "../bots/pixel-avatar.ts";
import {
  type Activity,
  avatarState,
  brainLabel,
  ChatView,
  completeMention,
  composerSubmit,
  failedSinceSuccess,
  findMentions,
  isBoundaryMessage,
  isVisibleMessage,
  keyVerdict,
  mentionCandidates,
  mentionQuery,
  mentionSlug,
  normalizeMention,
  previewText,
  providerSource,
  runErrorHint,
  textToSend,
  touchedDeviceIds,
  visibleMessages,
} from "./index.ts";

const streaming: Message = {
  ...f.answer,
  id: MessageId.parse("msg_stream0001"),
  text: "half an answer that is still being written",
  final: false,
};

const reasoningLike: Message = {
  ...f.answer,
  id: MessageId.parse("msg_reason0001"),
  text: "PRIVATE-REASONING: I should call the shell tool",
  final: false,
};

const systemNote: Message = {
  ...f.userMessage,
  id: MessageId.parse("msg_system0001"),
  role: "system",
  text: "SYSTEM-NOTE: policy text",
};

/** OB-62: the two dividers the Hub stores in a conversation. */
const restartLine: Message = {
  id: MessageId.parse("msg_restart001"),
  userId: f.answer.userId,
  conversationId: f.answer.conversationId,
  role: "system",
  text: "",
  final: true,
  boundary: { kind: "restart", label: "Boss restarted" },
  createdAt: f.answer.createdAt + 1_000,
};

const brainLine: Message = {
  id: MessageId.parse("msg_brain00001"),
  userId: f.answer.userId,
  conversationId: f.answer.conversationId,
  role: "system",
  text: "",
  final: true,
  boundary: { kind: "brain", label: "Boss now uses gpt-6-luna:high" },
  createdAt: f.answer.createdAt + 2_000,
};

/** The time the two lines read, as the view formats it. */
const clockTime = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

function view(overrides: Partial<Parameters<typeof ChatView>[0]> = {}): string {
  return renderToStaticMarkup(
    <ChatView
      conversations={[f.conversation]}
      selected={f.conversation}
      messages={[f.userMessage, f.answer]}
      onSelect={() => {}}
      onSend={async () => {}}
      {...overrides}
    />,
  );
}

describe("final answers only", () => {
  test("a streaming or reasoning-like assistant message is not a visible message", () => {
    expect(isVisibleMessage(streaming)).toBe(false);
    expect(isVisibleMessage(reasoningLike)).toBe(false);
    expect(isVisibleMessage(f.answer)).toBe(true);
    expect(isVisibleMessage(f.userMessage)).toBe(true);
  });

  test("a system message is not rendered either", () => {
    expect(isVisibleMessage(systemNote)).toBe(false);
  });

  test("the view does not render a non-final answer or a system note", () => {
    const html = view({
      messages: [f.userMessage, reasoningLike, streaming, systemNote, f.answer],
    });
    expect(html).not.toContain("PRIVATE-REASONING");
    expect(html).not.toContain("still being written");
    expect(html).not.toContain("SYSTEM-NOTE");
    expect(html).toContain("list files in ~ on the VM");
    expect(html).toContain("notes/");
  });

  test("visibleMessages keeps the order of what it keeps", () => {
    expect(
      visibleMessages([f.answer, streaming, f.userMessage]).map((m) => m.id),
    ).toEqual([f.answer.id, f.userMessage.id]);
  });
});

describe("a held secret is an open ask only while pending (U-34)", () => {
  // The card reads an injected clock, so the fixtures never depend on the wall clock.
  const NOW = f.quarantine.createdAt + 1_000;

  test("an expired hold no longer counts as asking, so an empty chat reads as empty", () => {
    const pending = view({
      messages: [],
      clock: () => NOW,
      quarantines: [{ ...f.quarantine, expiresAt: NOW + 60_000 }],
    });
    expect(pending).toContain("Spotted in output and scrubbed from chat");
    expect(pending).not.toContain("No messages yet.");

    const expired = view({
      messages: [],
      clock: () => NOW,
      quarantines: [{ ...f.quarantine, expiresAt: NOW - 60_000 }],
    });
    expect(expired).toContain("No messages yet.");
  });

  test("the card gets the injected clock: an expired hold renders its outcome, not a Keep", () => {
    const html = view({
      messages: [f.userMessage],
      clock: () => NOW,
      onQuarantineKeep: async () => {},
      quarantines: [{ ...f.quarantine, expiresAt: NOW - 60_000 }],
    });
    expect(html).toContain("expired and the value was deleted");
    expect(html).not.toContain("Keep…");
  });
});

describe("the composer's key decisions", () => {
  test("Enter sends, Shift+Enter is a newline, anything else is ignored", () => {
    expect(
      keyVerdict({ key: "Enter", shiftKey: false, isComposing: false }),
    ).toBe("send");
    expect(
      keyVerdict({ key: "Enter", shiftKey: true, isComposing: false }),
    ).toBe("newline");
    expect(keyVerdict({ key: "a", shiftKey: false, isComposing: false })).toBe(
      "ignore",
    );
  });

  test("the Enter that confirms an IME composition does not send", () => {
    expect(
      keyVerdict({ key: "Enter", shiftKey: false, isComposing: true }),
    ).toBe("ignore");
  });

  test("whitespace is not a message: the box trims, and a blank box sends nothing", () => {
    expect(textToSend("   \n\t ")).toBeUndefined();
    expect(textToSend("  hello \n")).toBe("hello");
  });

  test("a submit sends the trimmed text and leaves the box empty", () => {
    expect(composerSubmit("  hi there  ", true)).toEqual({
      text: "hi there",
      draftAfter: "",
    });
  });

  test("a submit with nothing to send, or with the composer disabled, does nothing", () => {
    expect(composerSubmit("   ", true)).toBeUndefined();
    expect(composerSubmit("hello", false)).toBeUndefined();
  });
});

describe("the view's structure", () => {
  test("a code block in a message carries a copy button", () => {
    const html = view({
      messages: [
        {
          ...f.answer,
          text: "Here:\n\n```sh\necho hi\n```",
        },
      ],
    });
    expect(html).toContain("<pre");
    expect(html).toContain("echo hi");
    expect(html).toContain(">Copy<");
  });

  test("with no conversation open, the composer is disabled and says why", () => {
    const html = view({ selected: undefined, messages: [] });
    expect(html).toContain("Choose a conversation to read it.");
    expect(html).toContain("Choose a conversation first");
    expect(html).toMatch(/<textarea[^>]*\sdisabled=""/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*\sdisabled=""/);
  });

  test("with a conversation open and text typed, nothing is disabled", () => {
    const html = view();
    expect(html).not.toMatch(/<textarea[^>]*\sdisabled=""/);
    expect(html).toContain("Back to conversations");
  });

  test("an open conversation with no final messages says so", () => {
    expect(view({ messages: [streaming] })).toContain("No messages yet");
  });

  test("a connection note is announced above the list", () => {
    expect(view({ note: "Lost the Hub — reconnecting…" })).toContain(
      'role="status"',
    );
    expect(view()).not.toContain('role="status"');
  });

  test("with no conversations the list says so", () => {
    expect(view({ conversations: [], selected: undefined })).toContain(
      "No conversations yet.",
    );
  });
});

describe("untrusted titles and text", () => {
  const hostile: Conversation = {
    ...f.conversation,
    title: '<img src=x onerror="alert(1)"><script>alert(2)</script>',
  };

  test("a hostile title renders as text, never as an element", () => {
    const html = view({ conversations: [hostile], selected: hostile });
    expect(html).not.toMatch(/<img[\s>]/i);
    expect(html).not.toMatch(/<script[\s>]/i);
    expect(html).toContain("&lt;img");
  });

  test("a hostile message renders as text, and its links stay http(s)", () => {
    const html = view({
      messages: [
        {
          ...f.answer,
          text: "<script>alert(1)</script> [x](javascript:alert(2)) [ok](https://example.com)",
        },
      ],
    });
    expect(html).not.toMatch(/<script[\s>]/i);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('href="https://example.com/"');
  });
});

describe("U-11, U-12 the bots in the side column", () => {
  const { primary: _primary, ...notPrimary } = f.boss;
  const bots: Bot[] = [
    {
      ...notPrimary,
      id: "bot_coder00001" as Bot["id"],
      name: "Coder",
      avatar: "preset:coder",
    },
    {
      ...f.boss,
      id: "bot_boss000001" as Bot["id"],
      name: "Boss",
      avatar: "preset:boss",
    },
  ];
  const withBoss: Conversation = {
    ...f.conversation,
    botId: "bot_boss000001" as Conversation["botId"],
  };
  const list = (overrides: Partial<Parameters<typeof ChatView>[0]> = {}) =>
    renderToStaticMarkup(
      <ChatView
        conversations={[withBoss]}
        selected={withBoss}
        messages={[]}
        onSelect={() => {}}
        onSend={() => Promise.resolve()}
        bots={bots}
        activeBotId={withBoss.botId}
        onSelectBot={() => {}}
        {...overrides}
      />,
    );
  const row = (html: string, name: string) =>
    html.match(
      new RegExp(`<button[^>]*aria-label="${name},[^"]*"[^>]*>`),
    )?.[0] ?? "";

  test("the primary bot is pinned first and starred, a row the size of the others (OB-86), and the open one is marked", () => {
    const html = list();
    const boss = html.indexOf('aria-label="Boss, primary bot');
    expect(boss).toBeGreaterThan(-1);
    expect(boss).toBeLessThan(html.indexOf('aria-label="Coder,'));
    expect(html).toContain("★");
    // OB-86: no big header avatar; every row's avatar is the same size.
    expect(html).not.toMatch(/class="pixel-sprite[^"]*size-24/);
    expect(html.match(/class="pixel-sprite[^"]*size-16/g)).toHaveLength(2);
    // The open one is marked for a screen reader, not by colour alone.
    expect(row(html, "Boss")).toContain('aria-current="true"');
    expect(row(html, "Coder")).not.toContain("aria-current");
  });

  test("D-03: the pinned bot is the one flagged primary, renamed or not, never a namesake called Boss", () => {
    const html = list({
      bots: [
        { ...notPrimary, id: "bot_boss000002" as Bot["id"], name: "Boss" },
        { ...f.boss, id: "bot_boss000001" as Bot["id"], name: "Chief" },
      ],
    });
    expect(html).toContain('aria-label="Chief, primary bot');
    expect(html).not.toContain('aria-label="Boss, primary bot');
    expect(html.indexOf('aria-label="Chief,')).toBeLessThan(
      html.indexOf('aria-label="Boss,'),
    );
  });

  test("each row has the bot's 64px avatar, its bold name, its last message and a status dot", () => {
    const html = list({
      activity: {
        [withBoss.id]: {
          steps: [],
          streaming: false,
          asking: false,
          seen: true,
          preview: "All done.",
        },
      },
      conversations: [withBoss],
    });
    expect(html).toMatch(/class="pixel-sprite[^"]*size-16/);
    expect(html).toContain(
      `data-avatar="${encode(PRESETS.find((p) => p.id === "coder")?.s ?? {})}"`,
    );
    expect(html).toContain("font-bold");
    // Coder has no conversation yet; Boss's preview is for the pinned row's screen reader.
    expect(html).toContain("No messages yet");
    expect(row(html, "Boss")).toContain("Idle: All done.");
    expect(
      html.match(/rounded-full border-2 border-surface bg-muted/g)?.length,
    ).toBe(2);
  });

  test("a row's avatar and dot follow its newest conversation's run", () => {
    const html = list({
      activity: {
        [withBoss.id]: {
          run: { ...f.run, status: "running" },
          steps: f.traceSteps.slice(0, 2),
          streaming: false,
          asking: false,
          seen: false,
        },
      },
    });
    expect(row(html, "Boss")).toContain("Working");
    expect(html).toContain('data-state="working"');
    expect(html).toContain("border-surface bg-ok");
  });

  test("the search button sits in the desktop sidebar header instead of a dedicated row, and the chat never offers to make one", () => {
    const html = list();
    expect(html).toContain('aria-label="Search bots"');
    expect(html).toMatch(
      /data-testid="sidebar-brand"[\s\S]*aria-label="Search bots"[\s\S]*aria-label="Bots"/,
    );
    expect(html.match(/aria-label="Search bots"/g)).toHaveLength(1);
    // Creating a bot is Settings' job (U-11), not a button here that cannot open the form.
    expect(html).not.toContain('aria-label="New bot"');
  });

  test("a long bot name is cut short in its row rather than widening the column", () => {
    const long = {
      ...f.boss,
      id: "bot_long0000001" as Bot["id"],
      name: "L".repeat(120),
    };
    const html = list({ bots: [...bots, long] });
    expect(html).toMatch(
      /<span class="block truncate font-bold" dir="auto">L{120}</,
    );
  });

  test("with no switch handler the bots are still listed, with no second flat list of titles", () => {
    const html = renderToStaticMarkup(
      <ChatView
        conversations={[withBoss]}
        selected={withBoss}
        messages={[]}
        onSelect={() => {}}
        onSend={() => Promise.resolve()}
        bots={bots}
      />,
    );
    expect(html).toContain('aria-label="Bots"');
    expect(html).not.toContain('aria-label="Conversations"');
  });

  test("a preview is untrusted text: one line, cut short, strips markdown, and never markup", () => {
    expect(previewText("Hi\n\n**there**\u0007 <img src=x>")).toBe(
      "Hi there <img src=x>",
    );
    expect(previewText("x".repeat(500))?.length).toBe(160);
    expect(previewText(" \n ")).toBeUndefined();
    // U-34/OB-86: a held secret reads as the chat's chip does, its label still text.
    expect(
      previewText("Key: [secret held: <b>GitHub</b>, q_held0001] ok"),
    ).toBe("Key: 🔒 Secret held: <b>GitHub</b> ok");
    expect(previewText("[secret held: no id] stays")).toBe(
      "[secret held: no id] stays",
    );
    const html = list({
      activity: {
        [withBoss.id]: {
          steps: [],
          streaming: false,
          asking: false,
          seen: true,
          preview: "<img src=x onerror=alert(1)>",
        },
      },
    });
    expect(html).not.toContain("<img");
  });

  test("a bot switched to with no conversation opens the pane with the composer ready, on a phone too", () => {
    const html = list({
      conversations: [],
      selected: undefined,
      activeBotId: bots[0]?.id,
      starting: bots[0],
    });
    // OB-57: the header is the bot's name, a new chat or not.
    expect(html).toMatch(/<h1[^>]*>(?:<[^>]+>)*Coder(?:<[^>]+>)*<\/h1>/);
    // The message pane is the screen (the list steps aside below md)...
    expect(html).toMatch(/<aside [^>]*class="hidden /);
    expect(html).toMatch(/<section class="flex /);
    // ...and the composer takes text: not the dead end of "Choose a conversation first".
    expect(html).not.toContain("Choose a conversation first");
    expect(html).not.toMatch(/<textarea[^>]*disabled=""/);
  });

  test("with no conversation and no new chat, the header names the active bot, so the pane never opens under a blank or stale name", () => {
    const html = list({
      conversations: [],
      selected: undefined,
      starting: undefined,
      activeBotId: bots[1]?.id,
    });
    expect(html).toMatch(/<h1[^>]*>(?:<[^>]+>)*Boss(?:<[^>]+>)*<\/h1>/);
    expect(html).not.toMatch(/<h1[^>]*>(?:<[^>]+>)*Coder(?:<[^>]+>)*<\/h1>/);
  });

  test('an active bot that matches no listed bot shows no header, so it never reads as a dangling "New chat with "', () => {
    const html = list({
      conversations: [],
      selected: undefined,
      starting: undefined,
      activeBotId: "bot_gone0000001" as Bot["id"],
    });
    expect(html).not.toContain("New chat with");
    expect(html).not.toContain("<h1");
  });
});

describe("U-12 the avatar state, from the run's events", () => {
  const live = (over: Partial<Activity>): Activity => ({
    run: { ...f.run, status: "running" },
    steps: [],
    streaming: false,
    asking: false,
    seen: false,
    ...over,
  });

  test("no run is idle, and typing to the bot is listening, as is a queued run", () => {
    expect(avatarState(undefined)).toBe("idle");
    expect(avatarState(undefined, true)).toBe("listening");
    expect(avatarState(live({ run: { ...f.run, status: "queued" } }))).toBe(
      "listening",
    );
  });

  test("a running run thinks, works while a tool call has no result, and talks while its answer streams", () => {
    expect(avatarState(live({ steps: f.traceSteps.slice(0, 1) }))).toBe(
      "thinking",
    );
    expect(avatarState(live({ steps: f.traceSteps.slice(0, 2) }))).toBe(
      "working",
    );
    expect(avatarState(live({ steps: f.traceSteps.slice(0, 3) }))).toBe(
      "thinking",
    );
    expect(
      avatarState(live({ steps: f.traceSteps.slice(0, 3), streaming: true })),
    ).toBe("talking");
    // A tool call open while text streams is still work.
    expect(avatarState(live({ steps: f.traceSteps, streaming: true }))).toBe(
      "working",
    );
  });

  test("an approval or a secret request waiting on the user is needs-review", () => {
    expect(
      avatarState(live({ run: { ...f.run, status: "awaiting_approval" } })),
    ).toBe("review");
    expect(avatarState(live({ asking: true }))).toBe("review");
  });

  test("a finished run is done or blocked until seen, then idle; a cancelled one is just over", () => {
    expect(avatarState(live({ run: f.run }))).toBe("done");
    expect(avatarState(live({ run: f.run, seen: true }))).toBe("idle");
    const failed = { ...f.run, status: "failed" as const };
    expect(avatarState(live({ run: failed }))).toBe("error");
    expect(avatarState(live({ run: failed, seen: true }))).toBe("idle");
    expect(avatarState(live({ run: { ...f.run, status: "cancelled" } }))).toBe(
      "idle",
    );
  });
});

describe("U-12 avatars and pixel bubbles in the conversation", () => {
  const coder: Bot = {
    ...f.boss,
    id: BotId.parse("bot_coder00001"),
    name: "Coder",
    avatar: "preset:coder",
  };
  const withCoder: Conversation = { ...f.conversation, botId: coder.id };
  const coderLook = `data-avatar="${encode(PRESETS.find((p) => p.id === "coder")?.s ?? {})}"`;
  const mine = `preset:${encode(PRESETS[0]?.s ?? {})}`;

  test("a reply is a pixel bubble with its bot's avatar; your message is one on the right with yours", () => {
    const html = view({
      bots: [coder],
      selected: withCoder,
      conversations: [withCoder],
      userAvatar: mine,
    });
    // The pane's two bubbles; the side column's bot row has its own.
    const pane = html.slice(html.indexOf("</aside>"));
    expect(pane.match(/data-avatar=/g)?.length).toBe(2);
    expect(html).toContain(coderLook);
    expect(html).toContain(`data-avatar="${mine.slice("preset:".length)}"`);
    expect(html).toMatch(/class="pixel-sprite[^"]*size-12/);
    expect(html).toMatch(/class="pixel-bubble [^"]*pixel-bubble-mine"/);
    // Your avatar after your bubble (right), Coder's before its answer (left).
    expect(html.indexOf("pixel-bubble-mine")).toBeLessThan(
      html.indexOf(`data-avatar="${mine.slice("preset:".length)}"`),
    );
    expect(html.indexOf(coderLook)).toBeLessThan(
      html.indexOf("pixel-bubble-bot"),
    );
    // The bubble leaves room for the avatar on a phone.
    expect(html).toContain("max-w-[calc(100%-4rem)]");
  });

  test("a bot whose avatar key this build doesn't know gets the plain head", () => {
    const odd: Bot = { ...coder, name: "Robot", avatar: "preset:robot-7" };
    const conversation = { ...withCoder, botId: odd.id };
    const html = view({
      bots: [odd],
      selected: conversation,
      conversations: [conversation],
    });
    expect(html).toContain(`data-avatar="${encode(BASE)}"`);
  });

  test("with no bot to name (a failed bot list) no face is invented", () => {
    const html = view({
      bots: [],
      selected: withCoder,
      conversations: [withCoder],
    });
    expect(html).not.toContain("data-avatar=");
    expect(html).toContain("pixel-bubble-bot");
  });

  test("while the run works, the thought bubble's avatar is in the run's state", () => {
    const run = { ...f.run, status: "running" as const };
    const html = view({
      bots: [coder],
      selected: withCoder,
      conversations: [withCoder],
      activeRun: run,
      activity: {
        [withCoder.id]: {
          run,
          steps: f.traceSteps.slice(0, 2),
          streaming: false,
          asking: false,
          seen: false,
        },
      },
    });
    expect(html).toContain("Thinking");
    // The answer's idle avatar and the bubble's working one, both Coder's.
    const pane = html.slice(html.indexOf("</aside>"));
    expect(pane.match(new RegExp(coderLook, "g"))?.length).toBe(2);
    expect(pane.match(/data-state="working"/g)?.length).toBe(1);
    expect(pane.indexOf('data-state="working"')).toBeGreaterThan(
      pane.indexOf('data-state="idle"'),
    );
  });

  test("with no thought bubble, the latest reply carries the state: done until the chat is seen", () => {
    const html = view({
      bots: [coder],
      selected: withCoder,
      conversations: [withCoder],
      activity: {
        [withCoder.id]: {
          run: f.run,
          steps: [],
          streaming: false,
          asking: false,
          seen: false,
        },
      },
    });
    expect(html).toContain('data-state="done"');
  });

  test("a finished bot stays done in the roster while a different chat is open", () => {
    const other: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_different0001"),
      botId: f.boss.id,
    };
    const html = view({
      bots: [coder, f.boss],
      selected: other,
      conversations: [withCoder, other],
      activity: {
        [withCoder.id]: {
          run: f.run,
          steps: [],
          streaming: false,
          asking: false,
          seen: false,
        },
      },
    });

    expect(html).toContain(coderLook);
    expect(html).toContain('data-state="done"');
  });
});

describe("U-15 reply device chips", () => {
  const devices = [f.vm, f.pc, f.phone];

  test("touchedDeviceIds lists tool devices in first-touch order, deduped", () => {
    expect(touchedDeviceIds(f.traceSteps)).toEqual([f.ids.vm, f.ids.pc]);
  });

  test("reasoning, notes and Hub-side tools contribute nothing", () => {
    expect(touchedDeviceIds([])).toEqual([]);
  });

  test("a reply shows a chip per touched device", () => {
    const html = view({
      messages: [f.answer],
      devices,
      stepsByRun: { [f.run.id]: f.traceSteps },
    });
    expect(html).toContain("VM");
    expect(html).toContain("Sarel&#x27;s PC");
    expect(html).toContain('aria-label="Devices this reply used"');
  });

  test("a reply with no steps, or an unknown device, shows no invented name", () => {
    const bare = view({ messages: [f.answer], devices });
    expect(bare).not.toContain("Devices this reply used");
    const call = f.traceSteps.find((s) => s.kind === "tool_call");
    if (call?.kind !== "tool_call") throw new Error("no tool_call fixture");
    const unknown = view({
      messages: [f.answer],
      devices: [f.phone],
      stepsByRun: {
        [f.run.id]: [{ ...call, deviceId: DeviceId.parse("dev_missing0001") }],
      },
    });
    expect(unknown).toContain(">device<");
    expect(unknown).not.toContain("Phone");
  });
});

describe("U-15 @-mentions in the composer", () => {
  const devices = [f.vm, f.pc, f.phone];

  test("normalizeMention folds case and punctuation", () => {
    expect(normalizeMention("Home-VM")).toBe("homevm");
    expect(normalizeMention("PC")).toBe("pc");
  });

  test("findMentions resolves @tokens to devices in order, deduped", () => {
    expect(findMentions("@vm list ~ and @PC write hi", devices)).toEqual([
      f.vm,
      f.pc,
    ]);
    expect(findMentions("@vm then @vm again", devices)).toEqual([f.vm]);
    expect(findMentions("no mentions here", devices)).toEqual([]);
    expect(findMentions("@starship go", devices)).toEqual([]);
  });

  test("an email address is not a mention", () => {
    expect(findMentions("mail me at user@host", devices)).toEqual([]);
  });

  test("mentionQuery finds the token being typed before the cursor", () => {
    expect(mentionQuery("@v", 2)).toBe("v");
    expect(mentionQuery("hi @vm", 6)).toBe("vm");
    expect(mentionQuery("hi @vm ", 7)).toBeUndefined();
    expect(mentionQuery("hi @vm plz", 9)).toBeUndefined();
    expect(mentionQuery("no at here", 5)).toBeUndefined();
  });

  test("mentionCandidates completes by name prefix", () => {
    expect(mentionCandidates("v", devices)).toEqual([f.vm]);
    expect(mentionCandidates("", devices)).toEqual(devices);
    expect(mentionCandidates("zzz", devices)).toEqual([]);
  });

  test("mentionSlug is the @-form of a device name", () => {
    expect(mentionSlug(f.vm)).toBe("vm");
    expect(mentionSlug(f.pc)).toBe("sarel-s-pc");
  });

  test("completeMention replaces the typed token and parks the cursor after it", () => {
    expect(completeMention("@v", 2, f.vm)).toEqual({
      draft: "@vm ",
      cursor: 4,
    });
    expect(completeMention("hi @v", 5, f.vm)).toEqual({
      draft: "hi @vm ",
      cursor: 7,
    });
    expect(completeMention("plain text", 5, f.vm)).toBeUndefined();
  });
});

describe("U-14 approvals in the conversation", () => {
  const denied = {
    ...f.approval,
    status: "denied" as const,
    decidedBy: f.owner.id,
  };

  test("a pending approval asks in the flow, with buttons when a responder is wired", () => {
    // The rest of the view has its own buttons (conversation rows, Send), so the card's
    // are matched by their labels. Without a responder the card shows what is asked,
    // and no way to answer it.
    const plain = view({ approvals: [f.approval] });
    expect(plain).toContain("Approval needed");
    expect(plain).not.toContain(">Deny<");
    // A policy ask, so "Always for this device" is on offer (canAlways).
    const policyAsk = { ...f.approval, reason: "policy" as const };
    const wired = view({ approvals: [policyAsk], onApproval: async () => {} });
    expect(wired.match(/>Deny</g)?.length).toBe(1);
    expect(wired.match(/>Approve</g)?.length).toBe(1);
    expect(wired).toContain("Always for this device");
  });

  test("OB-24: a decided approval leaves the chat, and is not asked again", () => {
    const approved = { ...denied, status: "approved" as const };
    const html = view({
      approvals: [denied, approved],
      onApproval: async () => {},
    });
    expect(html).not.toContain("Denied.");
    expect(html).not.toContain("Approved.");
    expect(html).not.toContain("Approval needed");
    expect(html).not.toContain(">Deny<");
    expect(html).not.toContain(">Approve<");
  });

  test("the card names the device it would run on when the Hub said which", () => {
    const html = view({ approvals: [f.approval], devices: [f.pc, f.vm] });
    // f.approval's deviceId is the PC; the name renders escaped, as text.
    expect(html).toContain("files_write");
    expect(html).toContain(`on ${f.pc.name.replace(/'/g, "&#x27;")}`);
  });

  test("a conversation whose only content is a pending card is not 'no messages yet'", () => {
    const html = view({ messages: [], approvals: [f.approval] });
    expect(html).not.toContain("No messages yet");
    expect(html).toContain("Approval needed");
  });

  test("approvals of other conversations never leak into the open one", () => {
    // The container filters by conversation (selectConversationApprovals); the view
    // renders exactly what it is handed, so an empty list shows no card.
    const html = view({ approvals: [] });
    expect(html).not.toContain("Approval needed");
  });
});

describe("ChatView attachments (U-23)", () => {
  test("an answer's images render inline, fetched by id", () => {
    const html = view({
      messages: [{ ...f.answer, attachments: [f.attachment] }],
    });
    expect(html).toContain(`src="/api/attachments/${f.attachment.id}"`);
    expect(html.match(/<img/g)).toHaveLength(1);
  });

  test("an answer without attachments shows no image", () => {
    const html = view({ messages: [f.answer] });
    expect(html).not.toContain("/api/attachments/");
  });
});

describe("BUG-02 a bot with no model is not silent", () => {
  const noModel: Bot = { ...f.boss, model: undefined };

  test("the chat says the bot has no model and points at Settings instead of the composer", () => {
    const html = view({
      bots: [noModel],
      activeBotId: noModel.id,
      onOpenSettings: () => {},
    });
    expect(html).toContain("This bot has no model yet");
    expect(html).toContain("Pick one in Settings");
    // The composer is gone, so a send can't vanish into a run that fails at once.
    expect(html).not.toContain("Message (Enter sends");
  });

  test("a bot with a model keeps its composer and says nothing about a missing one", () => {
    const html = view({ bots: [f.boss], activeBotId: f.boss.id });
    expect(html).not.toContain("This bot has no model yet");
    expect(html).toContain("Message (Enter sends");
  });

  test("DF-57/OB-89: a bot on a harness brain keeps its composer, and a bot with no brain of its own shows the missing-model notice", () => {
    const onClaude: Bot = {
      ...noModel,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    };
    const harness = view({ bots: [onClaude], activeBotId: onClaude.id });
    expect(harness).not.toContain("This bot has no model yet");
    expect(harness).toContain("Message (Enter sends");
    const bare = view({
      bots: [noModel],
      activeBotId: noModel.id,
    });
    expect(bare).toContain("This bot has no model yet");
  });

  test("an unknown bot (its list not loaded) does not block the composer", () => {
    const html = view({ bots: [], activeBotId: undefined });
    expect(html).not.toContain("This bot has no model yet");
    expect(html).toContain("Message (Enter sends");
  });
});

describe("F1: a failed run says why in the conversation", () => {
  const failed = (message: string, code = "provider_error") => ({
    ...f.run,
    status: "failed" as const,
    error: { code, message },
  });

  test("the hint names the fix for a refused key and for a rate limit, and nothing else", () => {
    const key = "Check the provider key in Settings > Brains.";
    const busy = "The model is rate limited, try again or pick another model.";
    const hint = (m: string, code?: string) =>
      runErrorHint({ code: code ?? "provider_error", message: m });
    expect(hint("the provider answered HTTP 401")).toBe(key);
    expect(hint("the provider answered HTTP 403 (forbidden)")).toBe(key);
    expect(hint("the provider answered HTTP 429")).toBe(busy);
    expect(hint("rate limit", "rate_limited")).toBe(busy);
    expect(hint("the provider answered HTTP 500")).toBeUndefined();
    expect(hint("token 4010 expired")).toBeUndefined();
  });

  test("a failure a later run succeeded past is no longer shown; one after the last success is", () => {
    const run = (id: string, status: "succeeded" | "failed" | "running") => ({
      ...f.run,
      id: id as typeof f.run.id,
      status,
    });
    const shown = failedSinceSuccess([
      run("r1", "failed"),
      run("r2", "succeeded"),
      run("r3", "failed"),
      undefined,
      run("r4", "running"),
      run("r5", "failed"),
    ]).map((r) => r.id);
    expect(shown).toEqual(["r3", "r5"] as (typeof f.run.id)[]);
    expect(
      failedSinceSuccess([run("r1", "failed"), run("r2", "succeeded")]),
    ).toEqual([]);
  });

  test("the error sits under the message that started the run, with its hint", () => {
    const html = view({
      messages: [f.userMessage],
      failedRuns: [failed("the provider answered HTTP 401")],
    });
    expect(html).toContain("The run failed");
    // Announced to a screen reader, politely: old failures show again on every visit.
    expect(html).toMatch(/role="status"[^>]*><p[^>]*>The run failed/);
    expect(html).toContain("the provider answered HTTP 401");
    expect(html).toContain("Check the provider key in Settings &gt; Brains.");
    expect(html).not.toContain("No messages yet");
    expect(html.indexOf("The run failed")).toBeGreaterThan(
      html.indexOf(f.userMessage.text),
    );
  });

  test("the error message is untrusted: plain text, never markup or a link", () => {
    const html = view({
      messages: [f.userMessage],
      failedRuns: [
        failed(
          "<img src=x onerror=alert(1)> **bold** [x](https://evil.example)",
        ),
      ],
    });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<strong>");
    expect(html).not.toContain('href="https://evil.example"');
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; **bold**");
  });

  test("a failed run whose message isn't shown still says why, after the last message", () => {
    const html = view({
      messages: [f.userMessage, f.answer],
      // A routine's run, say: no message of the user's started it.
      failedRuns: [
        (({ triggerMessageId: _, ...r }) => r)(
          failed("the provider answered HTTP 500"),
        ),
      ],
    });
    expect(html).toContain("the provider answered HTTP 500");
    expect(html.indexOf("The run failed")).toBeGreaterThan(
      html.indexOf("Your VM home has"),
    );
  });
});

describe("OB-57 the chat header names the bot and its brain as model:effort", () => {
  const boss: Bot = {
    ...f.boss,
    model: { providerId: f.ids.provider, model: "gpt-6-luna" },
  };
  const meta = (html: string) =>
    /data-testid="chat-model-meta"[^>]*>([^<]*)</.exec(html)?.[1];
  const title = (html: string) => /<h1[^>]*>([^<]*)</.exec(html)?.[1];
  // OB-67: the providers the header reads a source name from, as `provider.list` returns
  // them.
  const providerView = (over: Partial<ProviderView> = {}): ProviderView => ({
    ...f.provider,
    mine: true,
    hasKey: true,
    ...over,
  });
  const deepseek = providerView();
  const openrouter = providerView({
    id: "prv_openrouter01" as ProviderView["id"],
    name: "OpenRouter",
  });
  const providers = [deepseek, openrouter];

  test("the top line is the bot's name, not the conversation's title", () => {
    const html = view({
      bots: [boss],
      selected: { ...f.conversation, title: "Docker on Homelab" },
    });
    expect(title(html)).toBe(boss.name);
    expect(html).not.toContain("Docker on Homelab</h1>");
  });

  // A run that names no model of its own: the bot's model is what answered.
  const { model: _model, ...run } = f.run;

  test("an API brain shows the level its newest run reported", () => {
    const html = view({
      bots: [boss],
      lastRun: { ...run, reasoningEffort: "high" },
    });
    expect(meta(html)).toBe("gpt-6-luna:high");
  });

  test("an API run that sent no level claims none, not the bot's setting (DF-12)", () => {
    const html = view({
      bots: [{ ...boss, reasoningEffort: "xhigh" }],
      lastRun: run,
    });
    expect(meta(html)).toBe("gpt-6-luna");
    expect(html).not.toContain("provider default");
  });

  test("the model a run actually answered with wins over the bot's (a fallback)", () => {
    expect(
      brainLabel(
        {
          ...f.run,
          model: { providerId: f.ids.provider, model: "gpt-6-sol" },
          reasoningEffort: "low",
        },
        boss,
      ),
    ).toBe("gpt-6-sol:low");
  });

  test("an API brain names the provider it runs on, said as an API", () => {
    expect(brainLabel(undefined, boss, { providers })).toBe(
      "gpt-6-luna · DeepSeek API",
    );
    expect(meta(view({ bots: [boss], providers }))).toBe(
      "gpt-6-luna · DeepSeek API",
    );
  });

  test("an API fallback names the provider that answered, not the bot's own", () => {
    expect(
      brainLabel(
        {
          ...f.run,
          model: { providerId: openrouter.id, model: "gpt-6-sol" },
          reasoningEffort: "low",
        },
        boss,
        { providers },
      ),
    ).toBe("gpt-6-sol:low · OpenRouter API");
  });

  test("a provider whose own label says API keeps it once", () => {
    expect(providerSource({ id: deepseek.id, name: "xAI API" })).toBe(
      "xAI API",
    );
    // A sign-in provider is named by its subscription, whatever its display label.
    expect(
      providerSource({ id: deepseek.id, name: "Grok", subscription: "xai" }),
    ).toBe("SuperGrok sub");
    expect(
      providerSource({
        id: deepseek.id,
        name: "ChatGPT",
        subscription: "openai",
      }),
    ).toBe("ChatGPT sub");
  });

  test("in a group chat another bot's newest run lends this bot neither its model nor its level (Sol, #470)", () => {
    const other = {
      ...run,
      botId: "bot_other0000001" as Bot["id"],
      model: { providerId: f.ids.provider, model: "gpt-6-sol" },
      reasoningEffort: "low" as const,
    };
    expect(brainLabel(other, { ...boss, reasoningEffort: "high" })).toBe(
      "gpt-6-luna:high",
    );
  });

  test("before any run the bot's own model and level show", () => {
    expect(brainLabel(undefined, { ...boss, reasoningEffort: "none" })).toBe(
      "gpt-6-luna:none",
    );
    expect(meta(view({ bots: [boss] }))).toBe("gpt-6-luna");
  });

  test("a harness brain shows its model, level and subscription even though its runs report none", () => {
    const codex: Bot = {
      ...f.boss,
      brain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
        model: "gpt-6-luna",
        reasoning: "high",
      } as Bot["brain"] & object,
    };
    expect(brainLabel(f.run, codex)).toBe("gpt-6-luna:high · ChatGPT sub");
    const bare: Bot = {
      ...f.boss,
      brain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
      } as Bot["brain"] & object,
    };
    expect(brainLabel(undefined, bare)).toBe("Codex · ChatGPT sub");
    expect(meta(view({ bots: [codex] }))).toBe("gpt-6-luna:high · ChatGPT sub");
  });

  test("Claude Code runs on the Claude sub, and Grok on the SuperGrok sub", () => {
    const claude: Bot = {
      ...f.boss,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "claude-opus-5-5",
        reasoning: "max",
      } as Bot["brain"] & object,
    };
    expect(brainLabel(undefined, claude)).toBe(
      "claude-opus-5-5:max · Claude sub",
    );
    const grok: Bot = {
      ...f.boss,
      brain: {
        kind: "harness",
        runtimeId: "grok",
        accountId: "default",
        model: "grok-5",
        reasoning: "low",
      } as Bot["brain"] & object,
    };
    expect(brainLabel(undefined, grok)).toBe("grok-5:low · SuperGrok sub");
  });

  test("a harness shorthand shows the harness and its subscription", () => {
    const claude: Bot = {
      ...f.boss,
      brain: {
        kind: "runtime",
        runtimeId: "claude-code",
        accountId: "default",
      } as Bot["brain"] & object,
    };
    expect(brainLabel(undefined, claude)).toBe("Claude Code · Claude sub");
  });

  test("a secondary direct harness account still names the subscription it draws on", () => {
    const secondary: Bot = {
      ...f.boss,
      brain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "a-work",
        model: "gpt-6-luna",
      },
    };
    expect(brainLabel(undefined, secondary)).toBe("gpt-6-luna · ChatGPT sub");
  });

  test("a source the client cannot know is left off rather than guessed", () => {
    // OpenCode and Command Code can sit on a subscription or an API key; the client sees
    // no sign of which, so the line keeps the model alone.
    const opencode: Bot = {
      ...f.boss,
      brain: {
        kind: "harness",
        runtimeId: "opencode",
        accountId: "default",
        model: "zen-free",
      } as Bot["brain"] & object,
    };
    expect(brainLabel(undefined, opencode)).toBe("zen-free");
    // A provider the caller's list does not include (another user's, or gone).
    expect(brainLabel(undefined, boss, { providers: [openrouter] })).toBe(
      "gpt-6-luna",
    );
    expect(brainLabel(undefined, boss, { providers: [] })).toBe("gpt-6-luna");
  });

  test("a bot with no brain of its own shows nothing (OB-89: no Hub default)", () => {
    const plain: Bot = { ...f.boss };
    delete (plain as { model?: unknown }).model;
    delete (plain as { brain?: unknown }).brain;
    expect(meta(view({ bots: [plain] }))).toBeUndefined();
    expect(brainLabel(undefined, plain, { providers })).toBeUndefined();
    expect(brainLabel(undefined, plain)).toBeUndefined();
  });
});

describe("DF-15 a reply another bot asked for", () => {
  test("the answer says which bot asked for it", () => {
    const html = view({
      messages: [
        { ...f.answer, requestedBy: { botId: f.boss.id, name: "Boss" } },
      ],
    });
    expect(html).toContain("Requested by Boss");
  });

  test("its conversation shows an unread dot until it is opened", () => {
    // OB-66: the bot's own row carries the unread count; there is no archived chat group.
    const html = view({
      selected: undefined,
      bots: [f.boss],
      activeBotId: f.boss.id,
      unread: { [f.conversation.id]: true },
    });
    expect(html).toMatch(/aria-label="Boss[^"]*, 1 unread/);
    expect(
      view({
        selected: undefined,
        bots: [f.boss],
        activeBotId: f.boss.id,
      }),
    ).not.toContain(", unread");
  });
});

describe("OB-62 a line where the bot's context starts fresh", () => {
  test("a restart line and a brain line render from the message list, with their labels and the time", () => {
    const html = view({
      messages: [f.userMessage, restartLine, f.answer, brainLine],
    });
    expect(html).toContain(
      `Fresh context · Boss restarted · ${clockTime(restartLine.createdAt)}`,
    );
    expect(html).toContain(
      `Boss now uses gpt-6-luna:high · ${clockTime(brainLine.createdAt)}`,
    );
    // Each is a separator with its own accessible name, not a message bubble: an `<hr>`
    // carries the separator role implicitly and names the line it divides.
    expect(html).toContain(
      `<hr aria-label="Fresh context · Boss restarted · ${clockTime(restartLine.createdAt)}"`,
    );
    expect(html).toContain(
      `<hr aria-label="Boss now uses gpt-6-luna:high · ${clockTime(brainLine.createdAt)}"`,
    );
    expect(html).toContain("border-dashed");
  });

  test("a divider is not a chat message but is kept with the list", () => {
    expect(isBoundaryMessage(restartLine)).toBe(true);
    expect(isBoundaryMessage(f.answer)).toBe(false);
    expect(isVisibleMessage(restartLine)).toBe(true);
    // The order the Hub lists them in is the order it draws them in.
    expect(
      visibleMessages([f.userMessage, restartLine, f.answer, brainLine]).map(
        (m) => m.id,
      ),
    ).toEqual([f.userMessage.id, restartLine.id, f.answer.id, brainLine.id]);
  });

  test("the dividers are drawn from the listed messages, so a reload shows them again", () => {
    // No local state carries them: a second render of the same conversation list has them.
    const first = view({ messages: [f.userMessage, restartLine, f.answer] });
    const reloaded = view({ messages: [f.userMessage, restartLine, f.answer] });
    expect(first).toContain("Fresh context · Boss restarted");
    expect(reloaded).toContain("Fresh context · Boss restarted");
  });
});

describe("OB-95: a resolved sudo card goes once the user writes again", () => {
  const sudo = (over: Partial<SecretRequest> = {}): SecretRequest => ({
    ...f.secretRequest,
    label: "Sudo password",
    use: { kind: "sudo", deviceId: f.pc.id },
    status: "cancelled",
    resolvedAt: f.userMessage.createdAt + 10,
    ...over,
  });
  const later: Message = {
    ...f.userMessage,
    id: MessageId.parse("msg_sudolater01"),
    text: "carry on",
    createdAt: f.userMessage.createdAt + 20,
  };

  test("a cancelled sudo card stays until the next user message, then is gone", () => {
    const before = view({ secretRequests: [sudo()] });
    expect(before).toContain("Cancelled. No sudo password was given.");
    const after = view({
      messages: [f.userMessage, f.answer, later],
      secretRequests: [sudo()],
    });
    expect(after).not.toContain("No sudo password was given");
  });

  test("an expired or unused sudo card goes the same way", () => {
    for (const over of [
      { status: "expired" as const },
      { status: "submitted" as const, delivery: "not_entered" as const },
    ]) {
      const html = view({
        messages: [f.userMessage, f.answer, later],
        secretRequests: [sudo(over)],
      });
      expect(html).not.toContain("sudo password was given");
      expect(html).not.toContain("Not used");
    }
  });

  test("a pending sudo card stays however many messages follow", () => {
    const html = view({
      messages: [f.userMessage, f.answer, later],
      secretRequests: [sudo({ status: "pending", resolvedAt: undefined })],
    });
    expect(html).toContain("asks for your sudo password");
  });

  test("other secret outcomes are not touched", () => {
    const html = view({
      messages: [f.userMessage, f.answer, later],
      secretRequests: [
        { ...f.secretRequest, status: "cancelled", resolvedAt: 1 },
      ],
    });
    expect(html).toContain("Cancelled. Nothing was sent.");
  });
});

describe("user message markdown and link presentation", () => {
  test("a user message renders markdown formatting and distinctly styled links", () => {
    const richUser: Message = {
      ...f.userMessage,
      text: "Check **this** and `ls` on [docs](https://example.com/docs) or https://example.org",
    };
    const html = view({
      messages: [richUser, f.answer],
    });
    expect(html).toContain("<strong>this</strong>");
    expect(html).toContain("<code>ls</code>");
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('href="https://example.org/"');
    expect(html).toContain("[&amp;_a]:text-[var(--link)]");
  });
});

describe("mobile chat header & unified composer card", () => {
  test("chat header uses @container/chathead and flex-nowrap (not flex-wrap) and composer uses a unified card with block textarea", () => {
    const html = view({ bots: [f.boss], activeBotId: f.boss.id });
    const headerMatch = html.match(/<header[^>]*>/);
    expect(headerMatch?.[0]).toBeDefined();
    expect(headerMatch?.[0]).toContain("@container/chathead");
    expect(headerMatch?.[0]).toContain("relative z-20");
    expect(headerMatch?.[0]).toContain("flex-nowrap");
    expect(headerMatch?.[0]).not.toContain("flex-wrap");

    expect(html).toContain('data-testid="composer-card"');
    expect(html).toContain("has-[textarea:focus-visible]:border-accent");
    expect(html).toContain("md:pb-[max(0.75rem,env(safe-area-inset-bottom))]");
    const textareaMatch = html.match(/<textarea[^>]*>/);
    expect(textareaMatch?.[0]).toContain("block");
    expect(textareaMatch?.[0]).toContain("chat-composer-input");
    expect(html).toContain("icon-send");
  });
});
