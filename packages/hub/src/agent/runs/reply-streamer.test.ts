import { expect, test } from "bun:test";
import type { ConversationId, RunId, UserId } from "@bokybot/protocol";
import type { EventInput } from "../../stream/event-stream.ts";
import { createReplyStreamer } from "./shared.ts";

test("createReplyStreamer throttles run.text deltas, scrubs secrets, suppresses [[SILENT]], and clears on reset", () => {
  const emitted: { userId: UserId; event: EventInput }[] = [];
  let nowMs = 1000;
  const streamer = createReplyStreamer({
    stream: {
      emitLive(userId, event) {
        emitted.push({ userId, event });
      },
    },
    scrub: (s) => s.replaceAll("sk-secret-123", "[redacted]"),
    now: () => nowMs,
    userId: "usr_1" as UserId,
    runId: "run_1" as RunId,
    conversationId: "conv_1" as ConversationId,
    flushMs: 80,
  });

  // First delta emits immediately with scrubbing applied.
  streamer.append("Hello sk-secret-123");
  expect(emitted).toHaveLength(1);
  expect(emitted[0]?.event).toEqual({
    type: "run.text",
    data: {
      runId: "run_1" as RunId,
      conversationId: "conv_1" as ConversationId,
      text: "Hello [redacted]",
    },
  });

  // Subsequent delta within flushMs is buffered until flush or elapsed time.
  nowMs += 20;
  streamer.append(" world");
  expect(emitted).toHaveLength(1);

  nowMs += 70;
  streamer.append("!");
  expect(emitted).toHaveLength(2);
  expect(emitted[1]?.event).toMatchObject({
    type: "run.text",
    data: { text: "Hello [redacted] world!" },
  });

  // Reset clears the live draft (e.g. before a tool call).
  streamer.reset();
  expect(emitted).toHaveLength(3);
  expect(emitted[2]?.event).toMatchObject({
    type: "run.text",
    data: { text: "" },
  });

  // [[SILENT]] marker is not flashed to the user.
  nowMs += 100;
  streamer.append("[[SILENT]]");
  streamer.flush();
  expect(emitted).toHaveLength(3);
});
