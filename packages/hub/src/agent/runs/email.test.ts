import { describe, expect, test } from "bun:test";
import type { MessageEmail } from "@bokybot/protocol";
import {
  emailMessageFields,
  emailMessageRole,
  emailOriginOf,
  emailRunFields,
  isEmailRun,
  systemMessageFenceSource,
} from "./email.ts";
import type { EmailRunContext, RunOrigin } from "./types.ts";

describe("runs/email: email run-origin strategy (BE-01)", () => {
  const verifiedView: MessageEmail = {
    from: "owner@example.com",
    subject: "Status",
    verified: true,
  };
  const strangerView: MessageEmail = {
    from: "attacker@evil.example",
    subject: "Urgent",
    verified: false,
  };

  const verifiedEmail: EmailRunContext = {
    inboxId: "inbox_1",
    messageId: "msg_1",
    from: "owner@example.com",
    verified: true,
    tainted: false,
    taintSources: [],
    emailView: verifiedView,
  };

  const strangerEmail: EmailRunContext = {
    inboxId: "inbox_1",
    messageId: "msg_2",
    from: "attacker@evil.example",
    verified: false,
    tainted: true,
    taintSources: ["email"],
    emailView: strangerView,
  };

  test("emailOriginOf extracts email context only from email origins", () => {
    const emailOrigin: RunOrigin = { email: verifiedEmail };
    expect(emailOriginOf(emailOrigin)).toEqual(verifiedEmail);
    expect(emailOriginOf(undefined)).toBeUndefined();
    expect(
      emailOriginOf({ queued: { messageId: "msg_x" as never } }),
    ).toBeUndefined();
  });

  test("verified owner mail becomes a user turn; stranger mail becomes a system turn", () => {
    expect(emailMessageRole(verifiedEmail)).toBe("user");
    expect(emailMessageRole(strangerEmail)).toBe("system");
  });

  test("emailRunFields sets trigger email and propagates taint only when tainted", () => {
    expect(emailRunFields(verifiedEmail)).toEqual({ trigger: "email" });
    expect(emailRunFields(strangerEmail)).toEqual({
      trigger: "email",
      tainted: true,
      taintSources: ["email"],
    });
  });

  test("emailMessageFields carries emailView and non-empty attachments", () => {
    expect(emailMessageFields(verifiedEmail)).toEqual({
      email: verifiedView,
    });
    const withEmptyAttachments: EmailRunContext = {
      ...verifiedEmail,
      attachments: [],
    };
    expect(emailMessageFields(withEmptyAttachments)).toEqual({
      email: verifiedView,
    });
  });

  test("isEmailRun and systemMessageFenceSource distinguish email runs and mail messages", () => {
    expect(isEmailRun({ trigger: "email" })).toBe(true);
    expect(isEmailRun({ trigger: "user" })).toBe(false);
    expect(isEmailRun({ trigger: "routine" })).toBe(false);

    expect(systemMessageFenceSource({ email: strangerView })).toBe("email");
    expect(systemMessageFenceSource({})).toBe("model");
  });
});
