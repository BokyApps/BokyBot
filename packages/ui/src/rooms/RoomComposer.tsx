/**
 * The message box. Optionally asks one room bot to answer: that bot's owner still has to
 * approve the turn (or the room is autonomous and every bot is on a metered API brain).
 */
import type { BotId, RoomBot } from "@bokybot/protocol";
import { ROOM_USER_MESSAGE_MAX } from "@bokybot/protocol";
import { useId, useState } from "react";
import { displayName, errorText } from "./rooms-model.ts";
import { primaryButton, textField } from "./styles.ts";

export function RoomComposer({
  bots,
  currentUserId,
  disabled,
  onSend,
}: {
  bots: readonly RoomBot[];
  currentUserId: string | undefined;
  disabled: boolean;
  onSend: (text: string, targetBotId: BotId | undefined) => Promise<void>;
}) {
  const messageId = useId();
  const targetId = useId();
  const [text, setText] = useState("");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const send = async () => {
    const trimmed = text.trim();
    if (trimmed === "" || busy || disabled) return;
    setBusy(true);
    setError(undefined);
    try {
      const bot = bots.find((b) => b.botId === target);
      await onSend(trimmed, bot?.botId);
      setText("");
      setTarget("");
    } catch (err) {
      setError(errorText(err, "Couldn't send that message."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      aria-label="Send a message"
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <label htmlFor={messageId} className="sr-only">
        Message
      </label>
      <textarea
        id={messageId}
        className={`${textField} min-h-20 resize-y`}
        rows={3}
        maxLength={ROOM_USER_MESSAGE_MAX}
        placeholder="Write to the room…"
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <label htmlFor={targetId} className="text-xs text-muted">
            Ask a bot to reply (optional)
          </label>
          <select
            id={targetId}
            className={textField}
            value={target}
            disabled={disabled || bots.length === 0}
            onChange={(e) => setTarget(e.currentTarget.value)}
          >
            <option value="">Just post, don't ask a bot</option>
            {bots.map((bot) => (
              <option key={bot.botId} value={bot.botId}>
                {bot.ownerUserId === currentUserId
                  ? `${displayName(bot.name)} (yours)`
                  : `${displayName(bot.name)} (${displayName(bot.ownerDisplayName)}'s)`}
              </option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          className={primaryButton}
          disabled={disabled || busy || text.trim() === ""}
        >
          {busy ? "Sending…" : "Send"}
        </button>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </form>
  );
}
