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

  // Prominent Stop button calls onStopRun, and is the ONLY Stop button while composer is mounted.
  const stopBtn = q.getByTestId("composer-stop");
  expect(stopBtn.className).not.toContain("text-white");
  expect(stopBtn.className).toContain("text-fg");
  const stopIcon = stopBtn.querySelector<HTMLElement>('[aria-hidden="true"]');
  const stopLabel = stopBtn.querySelector<HTMLElement>(
    "span:not([aria-hidden])",
  );
  expect(stopIcon?.className).toContain("text-danger");
  expect(stopLabel?.className).toContain("text-fg");
  const supervisionBar = q.getByTestId("live-supervision-bar");
  expect(
    rtl.within(supervisionBar).queryByRole("button", { name: /Stop/i }),
  ).toBeNull();
  expect(q.getAllByRole("button", { name: /^Stop$/ })).toHaveLength(1);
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

test("LiveSupervisionBar retains its Stop button when missingModel hides the composer", async () => {
  const stopped: string[] = [];
  const view = rtl.render(
    <ChatView
      conversations={[f.conversation]}
      bots={[
        {
          ...f.boss,
          model: undefined,
          modelPresetId: undefined,
          brain: undefined,
        },
      ]}
      selected={f.conversation}
      messages={[f.userMessage]}
      activeRun={{ ...f.run, status: "running" }}
      onSelect={() => {}}
      onSend={async () => {}}
      onStopRun={(runId) => stopped.push(runId)}
    />,
  );
  const q = rtl.within(view.container);
  expect(q.queryByTestId("composer-stop")).toBeNull();
  const supervisionBar = q.getByTestId("live-supervision-bar");
  const fallbackStop = rtl
    .within(supervisionBar)
    .getByRole("button", { name: /Stop/i });
  await rtl.act(async () => {
    rtl.fireEvent.click(fallbackStop);
  });
  expect(stopped).toEqual([f.run.id]);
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

test("global Escape stops an active run even when focus is outside the textarea", () => {
  const stopped: string[] = [];
  const activeRun = { ...f.run, status: "running" as const };
  rtl.render(
    <ChatView
      conversations={[f.conversation]}
      bots={[f.boss]}
      selected={f.conversation}
      messages={[f.userMessage]}
      activeRun={activeRun}
      onSelect={() => {}}
      onSend={async () => {}}
      onStopRun={(id) => stopped.push(id)}
    />,
  );
  rtl.fireEvent.keyDown(document, { key: "Escape" });
  expect(stopped).toEqual([activeRun.id]);
});
