import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Message, Run } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { ConversationPane } from "./ConversationPane.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const msg = (over: Partial<Message> = {}): Message => ({
  id: f.ids.userMessage,
  userId: f.owner.id,
  conversationId: f.conversation.id,
  role: "user",
  text: "hello sysadmin",
  final: true,
  createdAt: 100,
  ...over,
});

const failedRun = (over: Partial<Run> = {}): Run => ({
  ...f.run,
  status: "failed",
  trigger: "user",
  triggerMessageId: f.ids.userMessage,
  error: { code: "runtime_unavailable", message: "failed" },
  ...over,
});

function basePane(over: Partial<Parameters<typeof ConversationPane>[0]> = {}) {
  return (
    <ConversationPane
      voice={undefined}
      selected={f.conversation}
      starting={undefined}
      headerBot={f.boss}
      messages={[msg()]}
      onBack={() => {}}
      onSend={async () => {}}
      upload={undefined}
      initialComposer={undefined}
      activeRun={undefined}
      failedRuns={[]}
      lastRun={undefined}
      approvals={[]}
      onApproval={undefined}
      busyApprovalId={undefined}
      approvalError={undefined}
      browserHelps={[]}
      onTakeOver={undefined}
      busyBrowserHelpId={undefined}
      browserHelpError={undefined}
      desktopHelps={[]}
      onDesktopOpen={undefined}
      onDesktopDone={undefined}
      openedDesktopHelpId={undefined}
      busyDesktopHelpId={undefined}
      desktopHelpError={undefined}
      screenSessions={[]}
      onEndScreenSession={undefined}
      busyScreenSessionKey={undefined}
      screenSessionError={undefined}
      secretRequests={[]}
      onSecretSubmit={undefined}
      onSecretCancel={undefined}
      busySecretId={undefined}
      secretError={undefined}
      quarantines={[]}
      onQuarantineKeep={undefined}
      onQuarantineDiscard={undefined}
      busyQuarantineId={undefined}
      quarantineError={undefined}
      projectOffers={[]}
      onStartProject={undefined}
      onCancelProject={undefined}
      busyProjectOfferId={undefined}
      projectOfferError={undefined}
      onOpenProject={undefined}
      projectDevices={[]}
      onPickProjectDevice={undefined}
      devices={[]}
      stepsByRun={{}}
      trace={undefined}
      onOpenTrace={undefined}
      onStopRun={undefined}
      stoppingRunId={undefined}
      stopError={undefined}
      onOpenSettings={undefined}
      bots={[f.boss]}
      doneAnimationRunId={undefined}
      onDoneAnimationComplete={undefined}
      live="idle"
      userAvatar={undefined}
      now={1000}
      onTyping={() => {}}
      providers={[]}
      onNewTopic={undefined}
      onOpenChats={undefined}
      initialMoreOpen={undefined}
      onUpdateTopic={undefined}
      onDeleteTopic={undefined}
      onRestart={undefined}
      share={undefined}
      onShareApplied={undefined}
      onChangeBrain={undefined}
      brainClient={undefined}
      me={f.owner.id}
      xPosts={undefined}
      {...over}
    />
  );
}

test("top-right Brain button appears on an empty draft chat before the first message is sent", () => {
  const view = rtl.render(
    basePane({
      selected: undefined,
      starting: f.boss,
      messages: [],
      onChangeBrain: async () => {},
      brainClient: {
        brainList: async () => ({ brains: [] }),
        providerList: async () => ({ providers: [] }),
      } as never,
    }),
  );
  expect(
    rtl.within(view.container).getByRole("button", { name: "Brain" }),
  ).toBeTruthy();
});

test("Retry button resends a failed user text message and is omitted for attachment or routine runs", async () => {
  const sent: string[] = [];
  const view = rtl.render(
    basePane({
      failedRuns: [failedRun()],
      onSend: async (text) => {
        sent.push(text);
      },
    }),
  );
  const retry = rtl
    .within(view.container)
    .getByRole("button", { name: "Retry" });
  await rtl.act(async () => {
    rtl.fireEvent.click(retry);
  });
  expect(sent).toEqual(["hello sysadmin"]);

  view.rerender(
    basePane({
      messages: [
        msg({
          attachments: [
            {
              id: "att_1" as never,
              mediaType: "image/png",
              size: 100,
              name: "a.png",
            },
          ],
        }),
      ],
      failedRuns: [failedRun()],
    }),
  );
  expect(
    rtl.within(view.container).queryByRole("button", { name: "Retry" }),
  ).toBeNull();

  view.rerender(
    basePane({
      failedRuns: [failedRun({ trigger: "routine" })],
    }),
  );
  expect(
    rtl.within(view.container).queryByRole("button", { name: "Retry" }),
  ).toBeNull();
});

test("starter prompt chips render on an empty chat and send when clicked", async () => {
  const sent: string[] = [];
  const view = rtl.render(
    basePane({
      selected: undefined,
      starting: f.boss,
      messages: [],
      onSend: async (text) => {
        sent.push(text);
      },
    }),
  );
  const chip = rtl
    .within(view.container)
    .getByRole("button", { name: "What can you help me with?" });
  await rtl.act(async () => {
    rtl.fireEvent.click(chip);
  });
  expect(sent).toEqual(["What can you help me with?"]);
});
