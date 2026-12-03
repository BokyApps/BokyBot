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
  DesktopHelp,
  Device,
  SecretQuarantine,
  SecretRequest,
} from "@bokybot/protocol";
import { BrowserHelpCard } from "../devices/BrowserHelpCard.tsx";
import { DesktopHelpCard } from "../devices/DesktopHelpCard.tsx";
import {
  ScreenSessionNotice,
  screenSessionKey,
} from "../devices/ScreenSessionNotice.tsx";
import type { ProjectOfferView } from "../projects/StartProjectCard.tsx";
import { StartProjectCard } from "../projects/StartProjectCard.tsx";
import { QuarantineCard } from "../quarantine/QuarantineCard.tsx";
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
  projectOffers,
  onStartProject,
  onCancelProject,
  busyProjectOfferId,
  projectOfferError,
  onOpenProject,
  projectDevices,
  onPickProjectDevice,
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
  projectOffers: readonly ProjectOfferView[];
  onStartProject: ChatViewProps["onStartProject"];
  onCancelProject: ChatViewProps["onCancelProject"];
  busyProjectOfferId: ChatViewProps["busyProjectOfferId"];
  projectOfferError: ChatViewProps["projectOfferError"];
  onOpenProject: ChatViewProps["onOpenProject"];
  projectDevices: ChatViewProps["projectDevices"];
  onPickProjectDevice: ChatViewProps["onPickProjectDevice"];
}) {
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
              />
            </div>
          </li>
        ))}
      {/* RD-01: the bot's browser needs a person (a CAPTCHA, a 2FA code, a login).
          The card is the bot's owner's only; Take over opens the live view. */}
      {browserHelps.map((help) => (
        <li key={help.id} className="flex justify-start">
          <div className="min-w-0 max-w-[88%] md:max-w-[72%]">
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
            />
          </div>
        </li>
      ))}
      {/* RD-05: a bot's desktop box needs its owner (a CAPTCHA, a 2FA code, a
          sign-in). Open desktop opens the box in its own tab; Done, or closing that
          tab, hands it back and the run carries on. */}
      {desktopHelps.map((help) => (
        <li key={help.id} className="flex justify-start">
          <div className="min-w-0 max-w-[88%] md:max-w-[72%]">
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
            />
          </div>
        </li>
      ))}
      {/* RA-25: a live screen-control grant, with the time left and Stop. One per
          bot/device/conversation the person allowed for 10 minutes. */}
      {screenSessions.map((session) => {
        const key = screenSessionKey(session);
        return (
          <li key={key} className="flex justify-start">
            <div className="min-w-0 max-w-[88%] md:max-w-[72%]">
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
              />
            </div>
          </li>
        );
      })}
      {/* U-33: secret requests, as approvals: pending ones ask, the rest stay
          as their outcome. */}
      {secretRequests.map((request) => (
        // OB-95: a sudo password that was taken leaves only a passing toast (fixed), so
        // its row takes no space or gap in the list.
        <li
          key={request.id}
          className={
            secretLeavesNoCard(request) ? "contents" : "flex justify-start"
          }
        >
          <div
            className={
              secretLeavesNoCard(request)
                ? "contents"
                : "w-full min-w-0 max-w-[88%] md:max-w-[72%]"
            }
          >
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
          </div>
        </li>
      ))}
      {/* U-34: held secrets, as the other cards: a pending one asks, a decided one
          stays as its outcome. */}
      {quarantines.map((quarantine) => (
        <li key={quarantine.id} className="flex justify-start">
          <div className="w-full min-w-0 max-w-[88%] md:max-w-[72%]">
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
            />
          </div>
        </li>
      ))}
      {/* U-36: project offers (P-11's `project.proposed`), after the secret
          requests. A pending one asks Start or Cancel; a resolved one stays as
          its outcome, and a started one links to the project's screen. */}
      {projectOffers.map((offer) => (
        <li key={offer.id} className="flex justify-start">
          <div className="w-full min-w-0 max-w-[88%] md:max-w-[72%]">
            <StartProjectCard
              offer={offer}
              busy={offer.id === busyProjectOfferId}
              error={
                projectOfferError?.id === offer.id
                  ? projectOfferError.message
                  : undefined
              }
              onStart={onStartProject}
              onCancel={onCancelProject}
              onOpenProject={onOpenProject}
              devices={projectDevices}
              onPickDevice={onPickProjectDevice}
            />
          </div>
        </li>
      ))}
    </>
  );
}
