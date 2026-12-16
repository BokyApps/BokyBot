/**
 * The cards that ask in the conversation's flow (U-14, U-33, U-34, U-36, RD-01, RA-25),
 * extracted from `ConversationPane` (RF-16): pending approvals, browser handovers, live
 * screen-control grants, secret requests, held secrets and project offers, oldest first,
 * each after the messages and the thought bubble. The markup is the pane's, unchanged.
 */
import type { ScreenSessionGrant } from "@bokybot/client";
import type {
  Approval,
  Bot,
  BrowserHelp,
  Conversation,
  ConversationId,
  DesktopHelp,
  Device,
  Run,
  SecretQuarantine,
  SecretRequest,
  Task,
  TaskId,
} from "@bokybot/protocol";
import type { ReactNode } from "react";
import {
  BrowserHelpCard,
  browserHelpMinutesLeft,
} from "../devices/BrowserHelpCard.tsx";
import {
  DesktopHelpCard,
  desktopHelpMinutesLeft,
} from "../devices/DesktopHelpCard.tsx";
import {
  ScreenSessionNotice,
  screenSessionKey,
  screenSessionMinutesLeft,
} from "../devices/ScreenSessionNotice.tsx";
import { QuarantineCard } from "../quarantine/QuarantineCard.tsx";
import { visible } from "../shared/text.ts";
import { SecretCard, secretLeavesNoCard } from "../vault/SecretCard.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import type { ChatViewProps } from "./types.ts";

/**
 * The device a secret's `file` use writes to (U-33), or a `terminal` use types into
 * (OB-92), when it is one we know.
 */
function deviceOf(
  request: SecretRequest,
  devices: readonly Device[],
): Device | undefined {
  const use = request.use;
  return use.kind === "file" || use.kind === "terminal" || use.kind === "sudo"
    ? devices.find((d) => d.id === use.deviceId)
    : undefined;
}

/** A task's title as its card frame shows it, with a fallback for an untitled one. */
function taskTitle(task: Task): string {
  const title = visible(task.title).trim();
  return title === "" ? "Untitled task" : title;
}

/**
 * The label on a card mirrored from another thread of the bot whose task record is not
 * here (a topic, or a task thread that has not synced yet).
 */
export function mirroredSourceLabel(
  conversation: Conversation | undefined,
): string {
  const title =
    conversation === undefined ? "" : visible(conversation.title).trim();
  return title === "" ? "From task" : `From thread: ${title}`;
}

function SourceCardFrame({
  conversationId,
  conversation,
  onOpenConversation,
  children,
}: {
  conversationId: ConversationId;
  conversation: Conversation | undefined;
  onOpenConversation: ((id: ConversationId) => void) | undefined;
  children: ReactNode;
}) {
  return (
    <div
      data-testid={`source-card-${conversationId}`}
      className="flex flex-col gap-1.5 rounded-card border border-border bg-surface-2/60 p-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs">
        <span
          className="min-w-0 flex-1 truncate font-medium text-fg"
          dir="auto"
        >
          {mirroredSourceLabel(conversation)}
        </span>
        {onOpenConversation && conversation !== undefined ? (
          <button
            type="button"
            onClick={() => onOpenConversation(conversation.id)}
            className="shrink-0 rounded-card px-2 py-1 font-medium text-accent hover:bg-surface"
          >
            Open thread →
          </button>
        ) : null}
      </div>
      {children}
    </div>
  );
}

function TaskCardFrame({
  task,
  bots,
  currentBotId,
  onOpenTask,
  children,
}: {
  task: Task;
  bots: readonly Bot[];
  currentBotId: Bot["id"] | undefined;
  onOpenTask: ((taskId: TaskId) => void) | undefined;
  children: ReactNode;
}) {
  const assignedBot =
    currentBotId !== undefined && task.botId !== currentBotId
      ? bots.find((b) => b.id === task.botId)
      : undefined;
  return (
    <div
      data-testid={`task-card-${task.id}`}
      className="flex flex-col gap-1.5 rounded-card border border-border bg-surface-2/60 p-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 font-medium text-accent">
            Background task
          </span>
          <span className="min-w-0 truncate font-medium text-fg" dir="auto">
            {taskTitle(task)}
          </span>
          {assignedBot ? (
            <span
              className="shrink-0 rounded-full border border-border bg-surface px-2 py-0.5 text-muted"
              dir="auto"
            >
              {visible(assignedBot.name)}
            </span>
          ) : null}
        </div>
        {onOpenTask ? (
          <button
            type="button"
            onClick={() => onOpenTask(task.id)}
            className="shrink-0 rounded-card px-2 py-1 font-medium text-accent hover:bg-surface"
          >
            Open task →
          </button>
        ) : null}
      </div>
      {children}
    </div>
  );
}

export function FlowCards({
  approvals,
  onApproval,
  busyApprovalId,
  approvalError,
  devices,
  browserHelps,
  onTakeOver,
  busyBrowserHelpId,
  browserHelpError,
  desktopHelps,
  onDesktopOpen,
  onDesktopDone,
  openedDesktopHelpId,
  busyDesktopHelpId,
  desktopHelpError,
  bots,
  now,
  screenSessions,
  onEndScreenSession,
  busyScreenSessionKey,
  screenSessionError,
  secretRequests,
  onSecretSubmit,
  onSecretCancel,
  busySecretId,
  secretError,
  quarantines,
  onQuarantineKeep,
  onQuarantineDiscard,
  busyQuarantineId,
  quarantineError,
  selectedConversationId,
  currentBotId,
  taskByConversation,
  runs,
  onOpenTask,
  conversations,
  onOpenConversation,
}: {
  approvals: readonly Approval[];
  onApproval: ChatViewProps["onApproval"];
  busyApprovalId: ChatViewProps["busyApprovalId"];
  approvalError: ChatViewProps["approvalError"];
  devices: readonly Device[];
  browserHelps: readonly BrowserHelp[];
  onTakeOver: ChatViewProps["onTakeOver"];
  busyBrowserHelpId: ChatViewProps["busyBrowserHelpId"];
  browserHelpError: ChatViewProps["browserHelpError"];
  desktopHelps: readonly DesktopHelp[];
  onDesktopOpen: ChatViewProps["onDesktopOpen"];
  onDesktopDone: ChatViewProps["onDesktopDone"];
  openedDesktopHelpId: ChatViewProps["openedDesktopHelpId"];
  busyDesktopHelpId: ChatViewProps["busyDesktopHelpId"];
  desktopHelpError: ChatViewProps["desktopHelpError"];
  bots: readonly Bot[];
  /** The clock the cards with a countdown read. */
  now: number;
  screenSessions: readonly ScreenSessionGrant[];
  onEndScreenSession: ChatViewProps["onEndScreenSession"];
  busyScreenSessionKey: ChatViewProps["busyScreenSessionKey"];
  screenSessionError: ChatViewProps["screenSessionError"];
  secretRequests: readonly SecretRequest[];
  onSecretSubmit: ChatViewProps["onSecretSubmit"];
  onSecretCancel: ChatViewProps["onSecretCancel"];
  busySecretId: ChatViewProps["busySecretId"];
  secretError: ChatViewProps["secretError"];
  quarantines: readonly SecretQuarantine[];
  onQuarantineKeep: ChatViewProps["onQuarantineKeep"];
  onQuarantineDiscard: ChatViewProps["onQuarantineDiscard"];
  busyQuarantineId: ChatViewProps["busyQuarantineId"];
  quarantineError: ChatViewProps["quarantineError"];
  selectedConversationId?: ConversationId | undefined;
  currentBotId?: Bot["id"] | undefined;
  taskByConversation?: Readonly<Record<string, Task>> | undefined;
  runs?: Readonly<Record<string, Run>> | undefined;
  onOpenTask?: ((taskId: TaskId) => void) | undefined;
  /** The bot's other threads, to name the source of a card mirrored from one. */
  conversations?: readonly Conversation[] | undefined;
  /** Opens the thread a mirrored card came from. */
  onOpenConversation?: ((id: ConversationId) => void) | undefined;
}) {
  const mirroredTaskFor = (
    conversationId: ConversationId | undefined,
  ): Task | undefined => {
    if (
      conversationId === undefined ||
      conversationId === selectedConversationId ||
      taskByConversation === undefined
    ) {
      return undefined;
    }
    return Object.hasOwn(taskByConversation, conversationId)
      ? taskByConversation[conversationId]
      : undefined;
  };

  const wrapTaskCard = (
    conversationId: ConversationId | undefined,
    card: ReactNode,
  ): ReactNode => {
    const task = mirroredTaskFor(conversationId);
    if (!task) {
      if (
        conversationId === undefined ||
        conversationId === selectedConversationId
      ) {
        return card;
      }
      return (
        <SourceCardFrame
          conversationId={conversationId}
          conversation={conversations?.find((c) => c.id === conversationId)}
          onOpenConversation={onOpenConversation}
        >
          {card}
        </SourceCardFrame>
      );
    }
    return (
      <TaskCardFrame
        task={task}
        bots={bots}
        currentBotId={currentBotId}
        onOpenTask={onOpenTask}
      >
        {card}
      </TaskCardFrame>
    );
  };

  return (
    <>
      {/* U-14: the conversation's pending approvals, oldest first, each asking
          with buttons. A decided one leaves the chat (OB-24, Sarel 2026-11-05: "keep
          the standard chat clean"); its outcome stays on its call in the trace. */}
      {approvals
        .filter((approval) => approval.status === "pending")
        .map((approval) => (
          <li key={approval.id} className="flex justify-start">
            <div className="min-w-0 max-w-[88%] md:max-w-[72%]">
              {wrapTaskCard(
                approval.conversationId,
                <ApprovalCard
                  approval={approval}
                  // Which device the call would run on, for "always for this
                  // device" (U-14): the user changes that device's policy.
                  deviceName={
                    approval.deviceId
                      ? devices.find((d) => d.id === approval.deviceId)?.name
                      : undefined
                  }
                  busy={approval.id === busyApprovalId}
                  error={
                    approvalError?.id === approval.id
                      ? approvalError.message
                      : undefined
                  }
                  // The container owns the call and catches its rejection; the card
                  // only reports what it was told to.
                  onRespond={onApproval}
                />,
              )}
            </div>
          </li>
        ))}
      {/* RD-01: the bot's browser needs a person (a CAPTCHA, a 2FA code, a login).
          The card is the bot's owner's only; Take over opens the live view. */}
      {browserHelps
        .filter(
          (help) =>
            (help.status === "waiting" || help.status === "watching") &&
            browserHelpMinutesLeft(help.expiresAt, now) > 0,
        )
        .map((help) => (
          <li key={help.id} className="flex justify-start">
            <div className="min-w-0 max-w-[88%] md:max-w-[72%]">
              {wrapTaskCard(
                help.conversationId,
                <BrowserHelpCard
                  help={help}
                  botName={bots.find((b) => b.id === help.botId)?.name}
                  now={now}
                  busy={help.id === busyBrowserHelpId}
                  error={
                    browserHelpError?.id === help.id
                      ? browserHelpError.message
                      : undefined
                  }
                  {...(onTakeOver ? { onTakeOver } : {})}
                />,
              )}
            </div>
          </li>
        ))}
      {/* RD-05: a bot's desktop box needs its owner (a CAPTCHA, a 2FA code, a
          sign-in). Open desktop opens the box in its own tab; Done, or closing that
          tab, hands it back and the run carries on. */}
      {desktopHelps
        .filter(
          (help) =>
            help.status === "waiting" &&
            desktopHelpMinutesLeft(help.expiresAt, now) > 0,
        )
        .map((help) => (
          <li key={help.id} className="flex justify-start">
            <div className="min-w-0 max-w-[88%] md:max-w-[72%]">
              {wrapTaskCard(
                help.conversationId,
                <DesktopHelpCard
                  help={help}
                  botName={bots.find((b) => b.id === help.botId)?.name}
                  now={now}
                  opened={help.id === openedDesktopHelpId}
                  busy={help.id === busyDesktopHelpId}
                  error={
                    desktopHelpError?.id === help.id
                      ? desktopHelpError.message
                      : undefined
                  }
                  {...(onDesktopOpen ? { onOpen: onDesktopOpen } : {})}
                  {...(onDesktopDone ? { onDone: onDesktopDone } : {})}
                />,
              )}
            </div>
          </li>
        ))}
      {/* RA-25: a live screen-control grant, with the time left and Stop. One per
          bot/device/conversation the person allowed for 10 minutes. */}
      {screenSessions
        .filter(
          (session) => screenSessionMinutesLeft(session.expiresAt, now) > 0,
        )
        .map((session) => {
          const key = screenSessionKey(session);
          return (
            <li key={key} className="flex justify-start">
              <div className="min-w-0 max-w-[88%] md:max-w-[72%]">
                {wrapTaskCard(
                  session.conversationId,
                  <ScreenSessionNotice
                    session={session}
                    deviceName={
                      devices.find((d) => d.id === session.deviceId)?.name
                    }
                    botName={bots.find((b) => b.id === session.botId)?.name}
                    now={now}
                    busy={key === busyScreenSessionKey}
                    error={
                      screenSessionError?.key === key
                        ? screenSessionError.message
                        : undefined
                    }
                    onStop={
                      onEndScreenSession
                        ? (s) => {
                            void onEndScreenSession(s);
                          }
                        : undefined
                    }
                  />,
                )}
              </div>
            </li>
          );
        })}
      {/* U-33: secret requests, as approvals: pending ones ask, the rest stay
          as their outcome. */}
      {secretRequests.map((request) => {
        const noCard = secretLeavesNoCard(request);
        const card = (
          <SecretCard
            request={request}
            botName={bots.find((b) => b.id === request.botId)?.name}
            deviceName={deviceOf(request, devices)?.name}
            busy={request.id === busySecretId}
            error={
              secretError?.id === request.id ? secretError.message : undefined
            }
            onSubmit={onSecretSubmit}
            onCancel={onSecretCancel}
          />
        );
        return (
          // OB-95: a sudo password that was taken leaves only a passing toast (fixed), so
          // its row takes no space or gap in the list.
          <li
            key={request.id}
            className={noCard ? "contents" : "flex justify-start"}
          >
            <div
              className={
                noCard
                  ? "contents"
                  : "w-full min-w-0 max-w-[88%] md:max-w-[72%]"
              }
            >
              {noCard ? card : wrapTaskCard(request.conversationId, card)}
            </div>
          </li>
        );
      })}
      {/* U-34: held secrets, as the other cards: a pending one asks, a decided one
          stays as its outcome. */}
      {quarantines.map((quarantine) => {
        const convId =
          quarantine.runId && runs && Object.hasOwn(runs, quarantine.runId)
            ? runs[quarantine.runId]?.conversationId
            : undefined;
        return (
          <li key={quarantine.id} className="flex justify-start">
            <div className="w-full min-w-0 max-w-[88%] md:max-w-[72%]">
              {wrapTaskCard(
                convId,
                <QuarantineCard
                  quarantine={quarantine}
                  botName={bots.find((b) => b.id === quarantine.botId)?.name}
                  devices={devices}
                  now={now}
                  busy={quarantine.id === busyQuarantineId}
                  error={
                    quarantineError?.id === quarantine.id
                      ? quarantineError.message
                      : undefined
                  }
                  onKeep={onQuarantineKeep}
                  onDiscard={onQuarantineDiscard}
                />,
              )}
            </div>
          </li>
        );
      })}
    </>
  );
}
