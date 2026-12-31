/**
 * The room's transcript. Every line says who spoke: a person, or a bot with its owner and the
 * kind of brain it runs on. Message text is untrusted: it is drawn as plain text, never as
 * markup, with hidden and reordering characters made visible.
 */
import type { RoomBot, RoomMessage } from "@bokybot/protocol";
import { useEffect, useRef } from "react";
import { BrainKindPill, OwnerBadge } from "./badges.tsx";
import { displayName, visibleBlock } from "./rooms-model.ts";
import { pillBase } from "./styles.ts";

function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function MessageRow({
  message,
  bot,
  currentUserId,
}: {
  message: RoomMessage;
  bot: RoomBot | undefined;
  currentUserId: string | undefined;
}) {
  if (message.senderKind === "system") {
    return (
      <li className="px-2 py-1 text-center text-xs text-muted wrap-anywhere">
        {visibleBlock(message.text)}
      </li>
    );
  }
  const isBot = message.senderKind === "bot";
  const mine = !isBot && message.senderUserId === currentUserId;
  const sender = displayName(message.senderName);
  const ownerName = message.ownerDisplayName ?? bot?.ownerDisplayName;
  const ownerIsMe =
    bot !== undefined && currentUserId !== undefined
      ? bot.ownerUserId === currentUserId
      : false;
  return (
    <li
      data-sender-kind={message.senderKind}
      aria-label={`${isBot ? "Bot" : "Person"} ${sender}`}
      className={`flex min-w-0 flex-col gap-1 rounded-card border p-3 ${
        mine ? "border-accent/40 bg-accent/10" : "border-border bg-surface"
      }`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 text-sm font-semibold text-fg wrap-anywhere">
          {sender}
        </span>
        <span
          className={`${pillBase} ${
            isBot ? "border-accent/40 text-accent" : "border-border text-muted"
          }`}
        >
          {isBot ? "Bot" : "Person"}
        </span>
        {isBot && ownerName !== undefined ? (
          <OwnerBadge ownerName={ownerName} mine={ownerIsMe} />
        ) : null}
        {isBot && bot ? (
          <BrainKindPill
            kind={bot.brainKind}
            labels={bot.riskyBrains.map((r) => r.label)}
          />
        ) : null}
        <time
          dateTime={new Date(message.createdAt).toISOString()}
          className="ml-auto text-xs text-muted"
        >
          {clock(message.createdAt)}
        </time>
      </div>
      <p className="whitespace-pre-wrap text-sm text-fg wrap-anywhere">
        {visibleBlock(message.text)}
      </p>
    </li>
  );
}

export function RoomTranscript({
  messages,
  bots,
  currentUserId,
}: {
  messages: readonly RoomMessage[];
  bots: readonly RoomBot[];
  currentUserId: string | undefined;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const count = messages.length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when a message arrives
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count]);
  return (
    <div
      ref={scroller}
      className="min-h-48 flex-1 overflow-y-auto rounded-card border border-border p-2"
    >
      {count === 0 ? (
        <p className="p-3 text-sm text-muted">
          No messages yet. Say hello, or ask one of the bots to reply.
        </p>
      ) : (
        <ol
          role="log"
          aria-label="Room messages"
          aria-live="polite"
          className="flex flex-col gap-2"
        >
          {messages.map((message) => (
            <MessageRow
              key={message.id}
              message={message}
              bot={bots.find((b) => b.botId === message.senderBotId)}
              currentUserId={currentUserId}
            />
          ))}
        </ol>
      )}
    </div>
  );
}
