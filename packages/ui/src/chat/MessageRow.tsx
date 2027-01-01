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
  Run,
  TraceStep,
} from "@bokybot/protocol";
import { useEffect, useRef } from "react";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import type { State } from "../bots/pixel-avatar.ts";
import { Markdown } from "../shared/markdown.tsx";
import { AttachmentList } from "./AttachmentList.tsx";
import { touchedDeviceIds } from "./activity.ts";
import { runModelInfo } from "./brain-label.ts";
import { SpeakMessage } from "./ChatVoice.tsx";
import { DesktopLinkList } from "./DesktopLinkList.tsx";
import {
  dampSwipeOffset,
  isInsideHorizontalScroller,
  replySenderLabel,
  replySnippet,
  resolveMessageReply,
  SWIPE_AXIS_LOCK_PX,
  SWIPE_EDGE_GUARD_PX,
  SWIPE_FLICK_MIN_PX,
  SWIPE_FLICK_VELOCITY,
  SWIPE_LONG_PRESS_MS,
  SWIPE_TRIGGER_PX,
} from "./reply.ts";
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
  run,
  stepsByRun,
  voiceTts,
  xPosts,
  doneAnimationRunId,
  onDone,
  onOpenTrace,
  showAttachment,
  dayDivider,
  messagesById,
  onReply,
  onJumpToMessage,
  highlighted = false,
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
  /** Optional Run record that produced this assistant message (for model mismatch badge). */
  run?: Run | undefined;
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
  /** Optional lookup of mounted messages to resolve quote fallback when `replyTo` is absent. */
  messagesById?: ReadonlyMap<string, Message> | undefined;
  /** Selects this message as the active reply target (mobile swipe & desktop reply button). */
  onReply?: ((message: Message) => void) | undefined;
  /** Scrolls to and briefly highlights the quoted original message. */
  onJumpToMessage?: ((messageId: Message["id"]) => void) | undefined;
  /** True while this bubble is highlighted after jumping from a quoted reply. */
  highlighted?: boolean | undefined;
}) {
  const mine = message.role === "user";
  const mismatchLabel =
    !mine && run?.modelMismatch ? runModelInfo(run)?.mismatchLabel : undefined;
  const canReply = Boolean(
    onReply &&
      !message.boundary &&
      (message.role !== "system" || Boolean(message.email)) &&
      (message.role !== "assistant" || message.final),
  );
  const resolvedReply = resolveMessageReply(message, messagesById);
  const quoteSender = resolvedReply
    ? replySenderLabel(resolvedReply.role, bot?.name)
    : undefined;
  const canJumpToQuote = Boolean(
    resolvedReply &&
      onJumpToMessage &&
      (!messagesById || messagesById.has(resolvedReply.messageId)),
  );
  const rowRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const iconRef = useRef<HTMLSpanElement>(null);
  const onReplyRef = useRef(onReply);
  onReplyRef.current = onReply;
  const messageRef = useRef(message);
  messageRef.current = message;

  useEffect(() => {
    if (!canReply) return;
    const rowEl = rowRef.current;
    if (!rowEl) return;
    const contentEl = contentRef.current;
    const iconEl = iconRef.current;

    interface SwipeGesture {
      touchId: number;
      startX: number;
      startY: number;
      startTime: number;
      lastX: number;
      lastTime: number;
      locked: "none" | "horizontal" | "vertical";
      offset: number;
      vx: number;
      vibrated: boolean;
    }

    let gesture: SwipeGesture | null = null;

    const findTouch = (
      list: TouchList | undefined,
      id: number,
    ): Touch | undefined => {
      if (!list) return undefined;
      for (let i = 0; i < list.length; i += 1) {
        const touch = list[i];
        if (touch && touch.identifier === id) return touch;
      }
      return undefined;
    };

    const countTouchesInRow = (
      touches: TouchList | undefined,
      el: HTMLElement,
    ): number => {
      if (!touches) return 0;
      let count = 0;
      for (let i = 0; i < touches.length; i += 1) {
        const t = touches[i];
        if (t && t.target instanceof Node && el.contains(t.target)) {
          count += 1;
        }
      }
      return count;
    };

    const hasTouchTargets = (touches: TouchList | undefined): boolean => {
      if (!touches) return false;
      for (let i = 0; i < touches.length; i += 1) {
        if (touches[i]?.target instanceof Node) return true;
      }
      return false;
    };

    const findTouchInRow = (
      touches: TouchList | undefined,
      el: HTMLElement,
    ): Touch | undefined => {
      if (!touches) return undefined;
      for (let i = 0; i < touches.length; i += 1) {
        const t = touches[i];
        if (t && t.target instanceof Node && el.contains(t.target)) {
          return t;
        }
      }
      return undefined;
    };

    const activeRowTouchCount = (e: TouchEvent): number => {
      const targetTouchCount = e.targetTouches?.length ?? 0;
      if (hasTouchTargets(e.touches)) {
        return Math.max(countTouchesInRow(e.touches, rowEl), targetTouchCount);
      }
      return (e.targetTouches ?? e.touches)?.length ?? 0;
    };

    const prefersReducedMotion = (): boolean =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const hasExpandedSelection = (): boolean => {
      if (
        typeof window === "undefined" ||
        typeof window.getSelection !== "function"
      ) {
        return false;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) return false;
      if (
        (sel.anchorNode && rowEl.contains(sel.anchorNode)) ||
        (sel.focusNode && rowEl.contains(sel.focusNode))
      ) {
        return true;
      }
      if (typeof sel.containsNode === "function") {
        try {
          return sel.containsNode(rowEl, true);
        } catch {
          return false;
        }
      }
      return false;
    };

    const resetVisuals = () => {
      const currentContent = contentRef.current;
      const currentIcon = iconRef.current;
      if (currentContent) {
        currentContent.classList.remove("message-swipe-dragging");
        currentContent.classList.remove("message-swipe-snap");
        currentContent.style.transform = "";
      }
      if (currentIcon) {
        currentIcon.classList.remove("message-swipe-dragging");
        currentIcon.classList.remove("message-swipe-snap");
        currentIcon.style.opacity = "";
        currentIcon.style.transform = "";
      }
    };

    const snapBack = () => {
      if (prefersReducedMotion()) {
        resetVisuals();
        return;
      }
      const currentContent = contentRef.current;
      const currentIcon = iconRef.current;
      if (currentContent) {
        currentContent.classList.remove("message-swipe-dragging");
        currentContent.classList.add("message-swipe-snap");
        currentContent.style.transform = "";
      }
      if (currentIcon) {
        currentIcon.classList.remove("message-swipe-dragging");
        currentIcon.classList.add("message-swipe-snap");
        currentIcon.style.opacity = "";
        currentIcon.style.transform = "";
      }
    };

    const abortGesture = (snap: boolean) => {
      const g = gesture;
      gesture = null;
      if (!g) return;
      if (snap && g.locked === "horizontal") {
        snapBack();
      } else {
        resetVisuals();
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (activeRowTouchCount(e) !== 1) {
        abortGesture(true);
        return;
      }
      // Cancel any in-flight snap-back immediately so a new touch starts cleanly from zero.
      resetVisuals();
      if (
        hasExpandedSelection() ||
        isInsideHorizontalScroller(e.target, rowEl)
      ) {
        gesture = null;
        return;
      }
      const touch =
        e.targetTouches?.[0] ??
        findTouchInRow(e.touches, rowEl) ??
        e.touches?.[0] ??
        e.changedTouches?.[0];
      if (!touch) {
        gesture = null;
        return;
      }
      // Reserve viewport left/right edges for OS back/forward gesture navigation.
      if (
        typeof window !== "undefined" &&
        window.innerWidth > SWIPE_EDGE_GUARD_PX * 2 &&
        (touch.clientX <= SWIPE_EDGE_GUARD_PX ||
          touch.clientX >= window.innerWidth - SWIPE_EDGE_GUARD_PX)
      ) {
        gesture = null;
        return;
      }
      const now = e.timeStamp || Date.now();
      gesture = {
        touchId: touch.identifier ?? 0,
        startX: touch.clientX,
        startY: touch.clientY,
        startTime: now,
        lastX: touch.clientX,
        lastTime: now,
        locked: "none",
        offset: 0,
        vx: 0,
        vibrated: false,
      };
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!gesture) return;
      if (activeRowTouchCount(e) > 1 || hasExpandedSelection()) {
        abortGesture(true);
        return;
      }
      const touch = findTouch(e.touches, gesture.touchId);
      if (!touch) return;
      const dx = touch.clientX - gesture.startX;
      const dy = touch.clientY - gesture.startY;
      const now = e.timeStamp || Date.now();
      if (gesture.locked === "vertical") return;
      if (gesture.locked === "none") {
        // Yield after a stationary hold so mobile long-press text selection is never hijacked.
        if (now - gesture.startTime > SWIPE_LONG_PRESS_MS) {
          gesture.locked = "vertical";
          return;
        }
        if (Math.hypot(dx, dy) < SWIPE_AXIS_LOCK_PX) return;
        if (Math.abs(dy) > Math.abs(dx) * 0.85 || dx >= 0) {
          gesture.locked = "vertical";
          return;
        }
        gesture.locked = "horizontal";
        contentRef.current?.classList.remove("message-swipe-snap");
        contentRef.current?.classList.add("message-swipe-dragging");
        iconRef.current?.classList.remove("message-swipe-snap");
        iconRef.current?.classList.add("message-swipe-dragging");
      }
      if (e.cancelable) e.preventDefault();
      const offset = dampSwipeOffset(dx);
      const dt = Math.max(1, now - gesture.lastTime);
      gesture.vx = (touch.clientX - gesture.lastX) / dt;
      gesture.lastX = touch.clientX;
      gesture.lastTime = now;
      gesture.offset = offset;

      const currentContent = contentRef.current;
      if (currentContent) {
        currentContent.style.transform = `translateX(${offset}px)`;
      }
      const progress = Math.min(1, -offset / SWIPE_TRIGGER_PX);
      const currentIcon = iconRef.current;
      if (currentIcon) {
        currentIcon.style.opacity = String(progress);
        const scale = 0.6 + 0.4 * progress + (progress >= 1 ? 0.08 : 0);
        currentIcon.style.transform = `scale(${scale.toFixed(3)})`;
      }
      if (-offset >= SWIPE_TRIGGER_PX && !gesture.vibrated) {
        gesture.vibrated = true;
        try {
          if (typeof navigator !== "undefined") navigator.vibrate?.(10);
        } catch {
          // Ignore environments where vibrate is restricted.
        }
      }
    };

    const finish = (cancelled: boolean) => {
      const g = gesture;
      gesture = null;
      if (!g) return;
      const triggered =
        !cancelled &&
        g.locked === "horizontal" &&
        (-g.offset >= SWIPE_TRIGGER_PX ||
          (-g.offset >= SWIPE_FLICK_MIN_PX && g.vx <= SWIPE_FLICK_VELOCITY));
      if (g.locked === "horizontal") {
        snapBack();
      }
      if (triggered) {
        onReplyRef.current?.(messageRef.current);
      }
    };

    const matchesTrackedTouch = (e: TouchEvent): boolean => {
      if (!gesture) return false;
      if (findTouch(e.changedTouches, gesture.touchId)) return true;
      if (e.touches && e.touches.length === 0) return true;
      return false;
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (!matchesTrackedTouch(e)) return;
      finish(false);
    };
    const onTouchCancel = (e: TouchEvent) => {
      if (!matchesTrackedTouch(e)) return;
      finish(true);
    };
    const onContextMenu = () => {
      abortGesture(true);
    };
    const onSelectionChange = () => {
      if (gesture && hasExpandedSelection()) {
        abortGesture(true);
      }
    };
    const onWindowBlur = () => {
      gesture = null;
      resetVisuals();
    };
    const onContentTransitionEnd = (e: Event) => {
      if (e.target !== contentEl) return;
      if (gesture?.locked === "horizontal") return;
      const prop = (e as Partial<TransitionEvent>).propertyName;
      if (prop && prop !== "transform") return;
      contentEl?.classList.remove("message-swipe-snap");
    };
    const onIconTransitionEnd = (e: Event) => {
      if (e.target !== iconEl) return;
      if (gesture?.locked === "horizontal") return;
      const prop = (e as Partial<TransitionEvent>).propertyName;
      if (prop && prop !== "transform") return;
      iconEl?.classList.remove("message-swipe-snap");
    };

    rowEl.addEventListener("touchstart", onTouchStart, { passive: true });
    rowEl.addEventListener("touchmove", onTouchMove, { passive: false });
    rowEl.addEventListener("touchend", onTouchEnd, { passive: true });
    rowEl.addEventListener("touchcancel", onTouchCancel, { passive: true });
    rowEl.addEventListener("contextmenu", onContextMenu);
    contentEl?.addEventListener("transitionend", onContentTransitionEnd);
    contentEl?.addEventListener("transitioncancel", onContentTransitionEnd);
    iconEl?.addEventListener("transitionend", onIconTransitionEnd);
    iconEl?.addEventListener("transitioncancel", onIconTransitionEnd);
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      rowEl.removeEventListener("touchstart", onTouchStart);
      rowEl.removeEventListener("touchmove", onTouchMove);
      rowEl.removeEventListener("touchend", onTouchEnd);
      rowEl.removeEventListener("touchcancel", onTouchCancel);
      rowEl.removeEventListener("contextmenu", onContextMenu);
      contentEl?.removeEventListener("transitionend", onContentTransitionEnd);
      contentEl?.removeEventListener(
        "transitioncancel",
        onContentTransitionEnd,
      );
      iconEl?.removeEventListener("transitionend", onIconTransitionEnd);
      iconEl?.removeEventListener("transitioncancel", onIconTransitionEnd);
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("blur", onWindowBlur);
      gesture = null;
      resetVisuals();
    };
  }, [canReply]);

  const replyButton = canReply ? (
    <button
      type="button"
      aria-label="Reply to message"
      title="Reply"
      onClick={() => onReply?.(message)}
      className="message-reply-btn mb-7 inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full border border-transparent text-muted hover:border-border hover:bg-surface-2 hover:text-fg focus-visible:border-accent focus-visible:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <span aria-hidden="true" className="icon-mask icon-reply size-3.5" />
    </button>
  ) : null;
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
    <li
      data-message-id={message.id}
      className="chat-message-row flex min-w-0 flex-col gap-3"
    >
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
        ref={rowRef}
        className="message-row-wrap relative -mx-2 flex min-w-0 items-end overflow-x-clip px-2"
      >
        {canReply ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-3 flex items-center"
          >
            <span
              ref={iconRef}
              data-testid="swipe-reply-indicator"
              className="message-swipe-icon mb-6 flex size-8 items-center justify-center rounded-full border border-border bg-surface-2 text-accent"
            >
              <span
                aria-hidden="true"
                className="icon-mask icon-reply size-4"
              />
            </span>
          </div>
        ) : null}
        <div
          ref={contentRef}
          data-testid="message-swipe-content"
          className={`message-swipe-content flex min-w-0 flex-1 items-end gap-2 ${mine ? "justify-end" : "justify-start"}`}
        >
          {/* U-12: the bot's avatar beside its own answers, in the run's state on
            the latest one while no thought bubble carries it. */}
          {face ? (
            <BotAvatar
              avatar={face.avatar}
              state={last ? live : "idle"}
              className="chat-msg-avatar size-12"
              {...(doneAnimationRunId
                ? {
                    doneRunId: doneAnimationRunId,
                    onDone,
                  }
                : {})}
            />
          ) : null}
          {mine ? replyButton : null}
          {/* The avatar, its gap and the bubble's pixel edges take 4rem of the row. */}
          <div
            data-highlighted={highlighted ? "true" : undefined}
            className={`pixel-bubble min-w-0 max-w-[calc(100%-4rem)] px-3.5 py-2.5 md:max-w-[72%] ${
              mine ? "pixel-bubble-mine" : "pixel-bubble-bot"
            }${highlighted ? " message-jump-highlight" : ""}`}
          >
            <span className="sr-only">{mine ? "You: " : "Assistant: "}</span>
            {resolvedReply && quoteSender ? (
              canJumpToQuote ? (
                <button
                  type="button"
                  data-testid="quoted-reply"
                  onClick={() => onJumpToMessage?.(resolvedReply.messageId)}
                  aria-label={`Jump to quoted message from ${quoteSender}`}
                  className="mb-2 flex w-full min-w-0 cursor-pointer flex-col items-start gap-0.5 rounded-r border-l-[3px] border-accent bg-surface-2 px-2.5 py-1.5 text-left transition-colors hover:bg-bg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                >
                  <span
                    dir="auto"
                    className="max-w-full truncate text-[11px] font-semibold leading-tight text-accent [unicode-bidi:isolate]"
                  >
                    {quoteSender}
                  </span>
                  <span
                    dir="auto"
                    className="line-clamp-2 w-full break-words text-xs leading-snug text-muted [unicode-bidi:isolate]"
                  >
                    {replySnippet(
                      resolvedReply.text,
                      resolvedReply.hasAttachments,
                    )}
                  </span>
                </button>
              ) : (
                <div
                  data-testid="quoted-reply"
                  data-unavailable="true"
                  className="mb-2 flex w-full min-w-0 flex-col items-start gap-0.5 rounded-r border-l-[3px] border-accent/60 bg-surface-2 px-2.5 py-1.5 text-left"
                >
                  <span
                    dir="auto"
                    className="max-w-full truncate text-[11px] font-semibold leading-tight text-accent [unicode-bidi:isolate]"
                  >
                    {quoteSender}
                  </span>
                  <span
                    dir="auto"
                    className="line-clamp-2 w-full break-words text-xs leading-snug text-muted [unicode-bidi:isolate]"
                  >
                    {replySnippet(
                      resolvedReply.text,
                      resolvedReply.hasAttachments,
                    )}
                  </span>
                </div>
              )
            ) : null}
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
            {message.text.trim() !== "" ? (
              <Markdown
                text={message.text}
                // OB-80: a card only for a bot's reply; another person's message
                // in a shared chat keeps the link it wrote.
                xPosts={message.role === "assistant" ? xPosts : undefined}
              />
            ) : null}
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
              <div
                className={
                  message.text.trim() !== "" ||
                  message.waiting ||
                  (!mine && voiceTts) ||
                  message.requestedBy
                    ? "mt-2"
                    : ""
                }
              >
                <AttachmentList
                  attachments={message.attachments}
                  onOpenImage={showAttachment}
                />
              </div>
            ) : null}
            {message.desktops && message.desktops.length > 0 ? (
              <div className="mt-2">
                <DesktopLinkList
                  desktops={message.desktops}
                  devices={devices}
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
            {hasTrace || mismatchLabel || timeText !== "" ? (
              <div
                className={`mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 ${
                  hasTrace || mismatchLabel ? "justify-between" : "justify-end"
                }`}
              >
                {(hasTrace && onOpenTrace) || mismatchLabel ? (
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {hasTrace && onOpenTrace ? (
                      <button
                        type="button"
                        onClick={() => onOpenTrace(message.runId)}
                        className="min-h-11 cursor-pointer text-xs text-accent hover:underline"
                      >
                        Show trace
                      </button>
                    ) : null}
                    {mismatchLabel ? (
                      hasTrace && onOpenTrace ? (
                        <button
                          type="button"
                          data-testid="message-model-mismatch"
                          title={mismatchLabel}
                          onClick={() => onOpenTrace(message.runId)}
                          className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border border-warning/40 bg-warning/12 px-2 py-0.5 text-start text-[11px] font-medium leading-tight text-warning hover:bg-warning/20 wrap-anywhere"
                        >
                          <span aria-hidden="true">⚠</span>
                          <span>{mismatchLabel}</span>
                        </button>
                      ) : (
                        <span
                          role="status"
                          data-testid="message-model-mismatch"
                          title={mismatchLabel}
                          className="inline-flex max-w-full items-center gap-1 rounded-full border border-warning/40 bg-warning/12 px-2 py-0.5 text-start text-[11px] font-medium leading-tight text-warning wrap-anywhere"
                        >
                          <span aria-hidden="true">⚠</span>
                          <span>{mismatchLabel}</span>
                        </span>
                      )
                    ) : null}
                  </div>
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
          {!mine ? replyButton : null}
          {mine && userAvatar ? (
            <BotAvatar avatar={userAvatar} className="size-12" />
          ) : null}
        </div>
      </div>
    </li>
  );
}
