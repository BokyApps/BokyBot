import { describe, expect, test } from "bun:test";
import { type Message, MessageId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  isBoundaryMessage,
  isVisibleMessage,
  visibleMessages,
} from "./messages.ts";

/** A stranger's mail (BE-01): a `system` message that is visible because it carries `email`. */
const mail: Message = {
  ...f.answer,
  id: MessageId.parse("msg_mail000001"),
  role: "system",
  email: { from: "stranger@example.com", verified: false },
};

/** OB-62's divider row: `system`, `final`, and a `boundary` instead of anything said. */
const divider: Message = {
  ...f.answer,
  id: MessageId.parse("msg_bound000001"),
  role: "system",
  text: "",
  boundary: { kind: "restart" },
};

describe("which transcript rows are chat messages at all (RF-16)", () => {
  test("a divider is a boundary message; anything a person or bot said is not", () => {
    expect(isBoundaryMessage(divider)).toBe(true);
    expect(isBoundaryMessage(f.answer)).toBe(false);
    expect(isBoundaryMessage(f.userMessage)).toBe(false);
  });

  test("a stranger's mail shows although a plain system message does not (BE-01)", () => {
    expect(isVisibleMessage(mail)).toBe(true);
    expect(isVisibleMessage({ ...mail, email: undefined })).toBe(false);
  });

  test("visibleMessages keeps the mail and the divider with the messages", () => {
    expect(
      visibleMessages([f.userMessage, mail, divider]).map((m) => m.id),
    ).toEqual([f.userMessage.id, mail.id, divider.id]);
  });
});
