/**
 * One transcript row (U-03, U-12, U-15, U-23, OB-80), extracted from
 * `ConversationPane` (RF-16). The row keeps its original markup exactly: the face the
 * reply carries, the email chip, the waiting line, the device chips and the trace button.
 */
import type {
  Attachment,
  Bot,
  Device,
  Message,
  TraceStep,
} from "@bokybot/protocol";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import type { State } from "../bots/pixel-avatar.ts";
import { Markdown } from "../shared/markdown.tsx";
import { AttachmentList } from "./AttachmentList.tsx";
import { touchedDeviceIds } from "./activity.ts";
import { SpeakMessage } from "./ChatVoice.tsx";
import { DeviceChipView, deviceChip } from "./TracePanel.tsx";
import {
  type DayDivider,
  formatMessageFullTimestamp,
  formatMessageTime,
} from "./timestamp.ts";
import type { XPostEmbeds } from "./XPostCard.tsx";

export function MessageRow({
  message,
  last,
  live,
  bot,
  userAvatar,
  devices,
  stepsByRun,
  voiceTts,
  xPosts,
  doneAnimationRunId,
  onDone,
  onOpenTrace,
  showAttachment,
  dayDivider,
}: {
  message: Message;
  /** True on the latest reply while no thought bubble carries the live state (U-12). */
  last: boolean;
  /** The open conversation's avatar state, on that latest reply's face. */
  live: State;
  /** The chat's bot: whose face a reply carries, and who a waiting message names. */
  bot: Bot | undefined;
  userAvatar: string | undefined;
  devices: readonly Device[];
  stepsByRun: Readonly<Record<string, readonly TraceStep[]>>;
  /** The bot can speak this message aloud (ChatVoice's `tts`). */
  voiceTts: boolean;
  /** OB-80: the embeds for a bot's standalone X post link. */
  xPosts: XPostEmbeds | undefined;
  doneAnimationRunId: string | undefined;
  onDone: ((runId: string) => void) | undefined;
  onOpenTrace: ((runId: string | undefined) => void) | undefined;
  /** Opens a sent image full size (the pane's history-entry lightbox). */
  showAttachment: (attachment: Attachment) => void;
  /** Optional local calendar day divider shown above the first message of that day. */
  dayDivider?: DayDivider | undefined;
}) {
  const mine = message.role === "user";
  // U-12: whose face a reply carries. The bot is only drawn when the chat
  // knows who is answering: a reply from a bot this session never listed
  // (`bot.list` failed, the bot was deleted) shows no face rather than a
  // made-up one.
  const face = !mine && bot;
  // The devices this reply's run touched, oldest first. User messages
  // carry no run; a reply whose trace is gone shows no chips.
  const touched =
    !mine && message.runId
      ? touchedDeviceIds(stepsByRun[message.runId] ?? [])
      : [];
  const timeText = formatMessageTime(message.createdAt);
  const timeTitle = formatMessageFullTimestamp(message.createdAt);
  const createdDate = Number.isFinite(message.createdAt)
    ? new Date(message.createdAt)
    : undefined;
  const timeIso =
    createdDate && !Number.isNaN(createdDate.getTime())
      ? createdDate.toISOString()
      : undefined;
  const hasTrace = Boolean(message.runId && onOpenTrace);
  return (
    <li className="chat-message-row flex min-w-0 flex-col gap-3">
      {dayDivider ? (
        <div
          data-testid="chat-day-divider"
          className="flex justify-center py-0.5"
        >
          <time
            dateTime={dayDivider.key}
            className="rounded-full border border-border bg-surface-2 px-2.5 py-0.5 text-[11px] font-medium text-muted"
          >
            {dayDivider.label}
          </time>
        </div>
      ) : null}
      <div
        className={`flex min-w-0 items-end gap-2 ${mine ? "justify-end" : "justify-start"}`}
      >
        {/* U-12: the bot's avatar beside its own answers, in the run's state on
          the latest one while no thought bubble carries it. */}
        {face ? (
          <BotAvatar
            avatar={face.avatar}
            state={last ? live : "idle"}
            {...(doneAnimationRunId
              ? {
                  doneRunId: doneAnimationRunId,
                  onDone,
                }
              : {})}
          />
        ) : null}
        {/* The avatar, its gap and the bubble's pixel edges take 4rem of the row. */}
        <div
          className={`pixel-bubble min-w-0 max-w-[calc(100%-4rem)] px-3.5 py-2.5 md:max-w-[72%] ${
            mine ? "pixel-bubble-mine" : "pixel-bubble-bot"
          }`}
        >
          <span className="sr-only">{mine ? "You: " : "Assistant: "}</span>
          {message.email ? (
            <p
              className={`mb-1 flex flex-wrap items-center gap-1 text-xs ${
                message.email.verified ? "text-accent" : "text-muted"
              }`}
              title={[
                message.email.spf ? `SPF ${message.email.spf}` : undefined,
                message.email.dkim ? `DKIM ${message.email.dkim}` : undefined,
                message.email.dmarc
                  ? `DMARC ${message.email.dmarc}`
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
            >
              <span aria-hidden="true">📧</span>
              <span className="min-w-0 wrap-anywhere">
                {message.email.from}
              </span>
              <span className="rounded-full bg-surface-2 px-2 py-0.5">
                {message.email.verified
                  ? "verified sender ✓"
                  : "unverified sender"}
              </span>
            </p>
          ) : null}
          <Markdown
            text={message.text}
            // OB-80: a card only for a bot's reply; another person's message
            // in a shared chat keeps the link it wrote.
            xPosts={message.role === "assistant" ? xPosts : undefined}
          />
          {message.waiting ? (
            // OB-63: the message is stored and queued for the going run; its next
            // `message.updated` without the flag takes this line away.
            <p className="mt-1 text-xs text-muted">
              Waiting for {bot?.name ?? "the bot"}
            </p>
          ) : null}
          {!mine && voiceTts ? <SpeakMessage messageId={message.id} /> : null}
          {message.requestedBy ? (
            <p className="mt-1 text-xs text-muted">
              Requested by {message.requestedBy.name}
            </p>
          ) : null}
          {/* U-23: images the answer's run produced, fetched by id. OB-48: a person's
            own upload too, as a thumbnail that opens full size. */}
          {message.attachments && message.attachments.length > 0 ? (
            <div className="mt-2">
              <AttachmentList
                attachments={message.attachments}
                onOpenImage={showAttachment}
              />
            </div>
          ) : null}
          {touched.length > 0 ? (
            <ul
              aria-label="Devices this reply used"
              className="mt-2 flex flex-wrap gap-1"
            >
              {touched.map((id) => (
                <li key={id}>
                  <DeviceChipView chip={deviceChip(devices, id)} />
                </li>
              ))}
            </ul>
          ) : null}
          {hasTrace || timeText !== "" ? (
            <div
              className={`mt-1 flex items-center gap-3 ${
                hasTrace ? "justify-between" : "justify-end"
              }`}
            >
              {hasTrace && onOpenTrace ? (
                <button
                  type="button"
                  onClick={() => onOpenTrace(message.runId)}
                  className="min-h-11 cursor-pointer text-xs text-accent hover:underline"
                >
                  Show trace
                </button>
              ) : null}
              {timeText !== "" ? (
                <time
                  data-testid="message-timestamp"
                  {...(timeIso ? { dateTime: timeIso } : {})}
                  {...(timeTitle ? { title: timeTitle } : {})}
                  className="shrink-0 select-none text-[11px] leading-none tabular-nums text-muted"
                >
                  {timeText}
                </time>
              ) : null}
            </div>
          ) : null}
        </div>
        {mine && userAvatar ? (
          <BotAvatar avatar={userAvatar} className="size-12" />
        ) : null}
      </div>
    </li>
  );
}
