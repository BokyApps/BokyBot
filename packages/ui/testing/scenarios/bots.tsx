/**
 * The bots screens (U-11/U-12/OB-40/BUG-01): the owner's and a member's bot cards, the edit
 * form with its model picker, the avatar builder, the chat's switcher, every badge state in
 * the list with Boss's chat as pixel bubbles, and the avatar animation sheet (RF-17 scenario
 * module).
 */
import {
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import {
  type Bot,
  BotId,
  ConversationId,
  type Message,
  MessageId,
  type Run,
  RunId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { BotsPanel } from "../../src/bots/BotsPanel.tsx";
import {
  encode,
  FPS,
  frameUrl,
  PRESETS,
  STATES,
  type State,
} from "../../src/bots/pixel-avatar.ts";
import { chatClient } from "./clients.tsx";
import {
  memberBots,
  noBots,
  proofApi,
  proofBotEditing,
  proofBots,
  proofProviders,
} from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/**
 * U-12: one bot per avatar state, each with a conversation whose latest run puts it there, and
 * Boss's chat open on the mockup's exchange. Boss's run has just finished (after the page
 * opened, so it is not seen yet), so Boss is "done" in the list and on its latest reply.
 */
const look = (id: string) =>
  `preset:${encode(PRESETS.find((p) => p.id === id)?.s ?? {})}`;
const STATE_BOTS: readonly [string, string, State, string][] = [
  ["Boss", "preset:boss", "done", "I have successfully completed your task!"],
  ["Coder", "preset:coder", "working", "I am working on the build fix now."],
  ["Researcher", "preset:researcher", "thinking", "Let me look into that."],
  ["SysAdmin", "preset:sysadmin", "talking", "You're absolutely right! I…"],
  ["Scout", look("beanie-glasses"), "listening", "Ready when you are."],
  ["Planner", look("yellow-visor"), "review", "This needs your approval."],
  ["Mailer", look("teal-mask"), "error", "The mail server refused me."],
  ["Robo", look("robot-straw"), "idle", "Nothing on my plate."],
];
const RUN_STATUS: Record<State, Run["status"]> = {
  idle: "succeeded",
  listening: "queued",
  thinking: "running",
  talking: "running",
  working: "running",
  done: "succeeded",
  review: "awaiting_approval",
  error: "failed",
};
const stateBots: Bot[] = STATE_BOTS.map(([name, avatar], i) => ({
  ...(proofBots[0] as Bot),
  id: BotId.parse(`bot_state0000${i}`),
  name,
  avatar,
}));
function statesClient(): HubClient {
  const now = Date.now();
  const state: HubState = { ...initialState, lastSeq: 42 };
  const put = <K extends keyof HubState>(k: K, key: string, v: unknown) => {
    (state as unknown as Record<string, Record<string, unknown>>)[k] = {
      ...(state[k] as Record<string, unknown>),
      [key]: v,
    };
  };
  STATE_BOTS.forEach(([name, , st, last], i) => {
    const bot = stateBots[i] as Bot;
    const conversationId = ConversationId.parse(`cnv_state0000${i}`);
    const runId = RunId.parse(`run_state0000${i}`);
    const msg = (n: number, role: Message["role"], text: string): Message => ({
      ...f.answer,
      id: MessageId.parse(`msg_state${i}000${n}`),
      conversationId,
      role,
      text,
      final: true,
      createdAt: f.answer.createdAt + n * 1_000,
      ...(role === "user" ? { runId: undefined } : { runId }),
    });
    const all =
      i === 0
        ? [
            msg(1, "assistant", "Tell me more about the plan"),
            msg(2, "user", "I want to do this and that and bla bla bla"),
            msg(3, "assistant", "Okay I will work on that for you."),
            msg(4, "assistant", last),
          ]
        : [msg(1, "user", `Hi ${name}`), msg(2, "assistant", last)];
    if (st === "talking")
      all.push({ ...msg(3, "assistant", "Streaming…"), final: false });
    const { finishedAt: _, ...open } = f.run;
    const ended = RUN_STATUS[st] === "succeeded" || RUN_STATUS[st] === "failed";
    put("conversations", conversationId, {
      ...f.conversation,
      id: conversationId,
      botId: bot.id,
      title: `Chat with ${name}`,
      updatedAt: f.conversation.updatedAt + (10 - i) * 1_000,
    });
    put("messages", conversationId, { all, final: all.filter((m) => m.final) });
    put("runs", runId, {
      ...open,
      id: runId,
      conversationId,
      botId: bot.id,
      status: RUN_STATUS[st],
      // Ended after the page opened, so the badge is not seen yet; Robo's ended before.
      ...(ended
        ? { finishedAt: st === "idle" ? f.run.startedAt : now + 60_000 }
        : {}),
    });
    put("runIds", conversationId, [runId]);
    put(
      "steps",
      runId,
      st === "working"
        ? f.traceSteps.slice(0, 2)
        : st === "thinking"
          ? f.traceSteps.slice(0, 1)
          : [],
    );
  });
  return {
    ...chatClient(false),
    store: createStore(state),
  } as unknown as HubClient;
}

/**
 * U-12: every state side by side, animating as the app does: each state's frames over its
 * whole cycle, precomputed with the real `frameUrl`, stepped by one shared ticker at `FPS`
 * (the app's ticker, inlined, since the proof pages are static HTML). Reduced motion holds
 * the key frames. Open it in a browser to record it.
 */
const CYCLE: Record<State, number> = {
  idle: 112,
  listening: 36,
  thinking: 12,
  talking: 42,
  working: 4,
  done: 24,
  review: 6,
  error: 24,
};
function statesSheet(): string {
  const looks = ["boss", "coder", "researcher", "robot-straw"].map(
    (id) =>
      PRESETS.find((p) => p.id === id) ??
      (PRESETS[0] as (typeof PRESETS)[number]),
  );
  const frames: string[] = [];
  const index = new Map<string, number>();
  const seq: Record<string, number[]> = {};
  const cells: string[] = [];
  for (const p of looks)
    for (const st of STATES) {
      const key = `${p.id}:${st.k}`;
      seq[key] = Array.from({ length: CYCLE[st.k] }, (_, fi) => {
        const u = frameUrl(p.s, st.k, fi, false);
        if (!index.has(u)) index.set(u, frames.push(u) - 1);
        return index.get(u) as number;
      });
      cells.push(
        `<li class="flex flex-col items-center gap-1 text-xs text-muted"><span class="pixel-sprite block size-24 rounded-md bg-surface-2" data-anim="${key}" style='background-image:${frameUrl(p.s, st.k, 0, true)}'></span>${st.n}</li>`,
      );
    }
  return `<main class="p-4"><h1 class="text-xl font-semibold">Avatar states, at ${FPS} fps</h1>
<ul aria-label="States" class="mt-4 grid grid-cols-4 gap-3 md:grid-cols-8">${cells.join("")}</ul></main>
<script>
var F = ${JSON.stringify(frames)}, S = ${JSON.stringify(seq)}, f = 0;
var els = document.querySelectorAll("[data-anim]");
if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
  setInterval(function () {
    f++;
    for (var i = 0; i < els.length; i++) {
      var s = S[els[i].getAttribute("data-anim")];
      els[i].style.backgroundImage = F[s[f % s.length]];
    }
  }, ${1000 / FPS});
</script>`;
}

export const botScreens: readonly Screen[] = [
  // U-11: the bots section, and the chat's switcher.
  {
    name: "settings-bots",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          initialTab="settings"
          settings={
            <BotsPanel
              client={noBots}
              api={proofApi}
              owner={true}
              initialBots={proofBots}
            />
          }
        />,
      ),
  },
  {
    // U-12: the pixel avatar builder, open on Coder: preview, state sheet, drawers, presets.
    name: "settings-bots-builder",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          initialTab="settings"
          settings={
            <BotsPanel
              client={noBots}
              api={proofApi}
              owner={true}
              // One bot, so the open form starts near the top of the screenshot.
              initialBots={[proofBots[1] as Bot]}
              initialEditing={proofBots[1]?.id as string}
              initialOpenSections={["avatar"]}
            />
          }
        />,
      ),
  },
  {
    name: "settings-bots-member",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          initialTab="settings"
          settings={
            <BotsPanel
              client={noBots}
              api={proofApi}
              owner={false}
              initialBots={memberBots}
            />
          }
        />,
      ),
  },
  {
    // BUG-01: the open edit form with its model picker, on a bot that already has a model.
    name: "settings-bots-edit",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          initialTab="settings"
          settings={
            <BotsPanel
              client={noBots}
              api={proofApi}
              owner={true}
              initialBots={[
                {
                  ...proofBotEditing,
                  visibility: "shared",
                  sharedWith: [f.member.id],
                },
              ]}
              initialMembers={[
                {
                  userId: f.member.id,
                  loginName: "Family member",
                  role: "member",
                  disabled: false,
                  createdAt: 1,
                },
              ]}
              initialEditing={proofBotEditing.id}
              initialProviders={proofProviders}
              initialOpenSections={["instructions", "brain"]}
            />
          }
        />,
      ),
  },
  {
    name: "chats-bot-switcher",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialBots={proofBots}
        />,
      ),
  },
  {
    // Switched to a bot with no conversation yet: the pane is open (on a phone too) and
    // the composer is ready, so the first message starts one.
    name: "chats-bot-new",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true)}
          initialTab="chats"
          initialBots={proofBots}
          initialBotId={(proofBots[2] as Bot).id}
        />,
      ),
  },
  {
    // U-12: every badge state in the list, and Boss's chat as pixel bubbles.
    name: "chats-bots-states",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={statesClient()}
          initialTab="chats"
          initialConversationId={ConversationId.parse("cnv_state00000")}
          initialBots={stateBots}
        />,
      ),
  },
  {
    // The same bots with no chat open: on a phone, the list is the screen.
    name: "chats-bots-list",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={statesClient()}
          initialTab="chats"
          initialBots={stateBots}
        />,
      ),
  },
  {
    name: "avatar-states",
    tab: "chats",
    render: statesSheet,
  },
  {
    name: "chats-empty",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App client={chatClient(false)} initialTab="chats" />,
      ),
  },
];
