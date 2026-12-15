import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { fixtures as f } from "@bokybot/protocol/testing";
import { approvalHeadline } from "./ApprovalCard.tsx";
import { ChatView } from "./ChatView.tsx";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

test("live streaming text replaces ThoughtBubble, Stop button & Escape cancel the active run, and extension slots render", async () => {
  const stopped: string[] = [];
  const view = rtl.render(
    <ChatView
      conversations={[f.conversation]}
      bots={[f.boss]}
      selected={f.conversation}
      messages={[f.userMessage]}
      activeRun={{ ...f.run, status: "running" }}
      liveText="Streaming reply **so far**"
      headerExtras={<span data-testid="header-slot">Extra</span>}
      composerAccessory={<span data-testid="composer-slot">Pill</span>}
      onSelect={() => {}}
      onSend={async () => {}}
      onStopRun={(runId) => stopped.push(runId)}
    />,
  );
  const q = rtl.within(view.container);

  // Live streaming reply is shown instead of ThoughtBubble.
  const liveRow = q.getByTestId("live-streaming-reply");
  expect(liveRow.textContent).toContain("Streaming reply so far");
  expect(q.queryByRole("button", { name: /thinking/i })).toBeNull();

  // Extension slots render cleanly.
  expect(q.getByTestId("header-slot").textContent).toBe("Extra");
  expect(q.getByTestId("composer-slot").textContent).toBe("Pill");

  // Prominent Stop button calls onStopRun.
  const stopBtn = q.getByTestId("composer-stop");
  await rtl.act(async () => {
    rtl.fireEvent.click(stopBtn);
  });
  expect(stopped).toEqual([f.run.id]);

  // Pressing Escape in the message textarea also stops the active run.
  const box = q.getByRole("textbox", { name: "Message" });
  await rtl.act(async () => {
    rtl.fireEvent.keyDown(box, { key: "Escape" });
  });
  expect(stopped).toEqual([f.run.id, f.run.id]);
});

test("approvalHeadline describes technical tool calls in plain English", () => {
  expect(
    approvalHeadline({
      ...f.approval,
      tool: "shell",
      risk: "destructive",
      args: { command: "rm -rf /tmp/foo" },
    }),
  ).toBe("Run a permanent command?");
  expect(
    approvalHeadline({
      ...f.approval,
      tool: "shell",
      risk: "exec",
      args: { command: "ls -la" },
    }),
  ).toBe("Run a command?");
  expect(
    approvalHeadline({
      ...f.approval,
      tool: "files_write",
      risk: "write",
    }),
  ).toBe("Write a file?");
  expect(
    approvalHeadline({
      ...f.approval,
      tool: "send_email",
      risk: "write",
    }),
  ).toBe("Send an email?");
});
