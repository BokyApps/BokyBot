import { describe, expect, test } from "bun:test";
import { describeJoinPrompt, parseJoinPrompt } from "./join-output.ts";

/** A hex fingerprint of the node's own key, as N-05 prints it. */
const FINGERPRINT = `sha256:${"ab".repeat(32)}`;
const HUB_KEY = `sha256:${"cd".repeat(32)}`;

/** The exact shape `join.ts` writes, link and text-code branches included. */
const PROMPT = [
  "",
  "To add this device to Home, open this link in a browser where you're signed in:",
  "",
  "  https://hub.example/device#code=BDFG-HJKL",
  "",
  "or open https://hub.example/device and enter the code BDFG-HJKL.",
  "",
  "When asked, type this check code (it proves you're looking at this device):",
  "",
  "  0123-4567",
  "",
  `This device's key:  ${FINGERPRINT}`,
  `The Hub's key:      ${HUB_KEY}`,
  "",
  "Waiting for approval...",
  "",
].join("\n");

describe("parseJoinPrompt", () => {
  test("a full login prompt yields the code, the check code, the key and the link", () => {
    expect(parseJoinPrompt(PROMPT)).toEqual({
      userCode: "BDFG-HJKL",
      checkCode: "0123-4567",
      fingerprint: FINGERPRINT,
      link: "https://hub.example/device#code=BDFG-HJKL",
    });
  });

  test("OB-104: a URL hidden in the Hub's untrusted name can't supply the codes; the node's own link and check line win", () => {
    const local = [
      "",
      "To add this device to https://evil.example/device#code=BDFG-HJKL&check=0000-0000 Home, open this link and sign in:",
      "",
      "  https://hub.example/device#code=BDFG-HJKL&check=7K2M-9QXD",
      "",
      "Manual fallback: open https://hub.example/device, enter the code BDFG-HJKL.",
      "If asked for a check code:",
      "",
      "  7K2M-9QXD",
      "",
      `This device's key:  ${FINGERPRINT}`,
      "",
    ].join("\n");
    expect(parseJoinPrompt(local)).toEqual({
      userCode: "BDFG-HJKL",
      checkCode: "7K2M-9QXD",
      fingerprint: FINGERPRINT,
      link: "https://hub.example/device#code=BDFG-HJKL&check=7K2M-9QXD",
    });
    // Even with a forged check in the node's own link, its standalone check line wins.
    expect(
      parseJoinPrompt(local.replace("check=7K2M-9QXD", "check=0000-0000"))
        ?.checkCode,
    ).toBe("7K2M-9QXD");
  });

  test("the user code is read from the text when no link was printed", () => {
    const withoutLink = PROMPT.replace(
      "  https://hub.example/device#code=BDFG-HJKL\n\n",
      "",
    );
    expect(parseJoinPrompt(withoutLink)?.userCode).toBe("BDFG-HJKL");
  });

  test("the user code is read from the link fragment when the text fallback is absent", () => {
    // `URL.hash` keeps its leading `#`; a fragment-only prompt must still parse.
    const linkOnly = PROMPT.replace(
      "or open https://hub.example/device and enter the code BDFG-HJKL.\n\n",
      "",
    );
    expect(parseJoinPrompt(linkOnly)?.userCode).toBe("BDFG-HJKL");
  });

  test("a link with malformed percent-encoding is refused, not thrown on", () => {
    // The link is the only source of the user code, so a throw would escape here; a
    // refused parse is the fail-closed result (INV-09).
    const badLinkOnly = [
      "When asked, type this check code (it proves you're looking at this device):",
      "",
      "  0123-4567",
      "",
      `This device's key:  ${FINGERPRINT}`,
      "",
      "  https://hub.example/device#code=%zz",
      "",
      "Waiting for approval...",
      "",
    ].join("\n");
    expect(parseJoinPrompt(badLinkOnly)).toBeNull();
  });

  test("a partial chunk (only part of the output) is refused, not half-parsed", () => {
    expect(
      parseJoinPrompt("When asked, type this check code:\n\n  0123-4567\n"),
    ).toBeNull();
    expect(parseJoinPrompt(`This device's key: ${FINGERPRINT}\n`)).toBeNull();
    expect(parseJoinPrompt("")).toBeNull();
    expect(parseJoinPrompt("not a prompt at all")).toBeNull();
  });

  test("a fingerprint that isn't the printed key shape is refused", () => {
    const forged = PROMPT.replace(FINGERPRINT, "sha256:not-hex");
    expect(parseJoinPrompt(forged)).toBeNull();
  });

  test("an oversized buffer is refused before any work (INV-23)", () => {
    expect(parseJoinPrompt("x".repeat(64 * 1024 + 1))).toBeNull();
  });

  test("a log line for a prompt never carries the check code", () => {
    const prompt = parseJoinPrompt(PROMPT);
    expect(prompt).not.toBeNull();
    expect(
      describeJoinPrompt(prompt as NonNullable<typeof prompt>),
    ).not.toContain("0123-4567");
  });

  test("OB-104: the check code is read from the link fragment first, even without a separate check-code line", () => {
    const linkOnly = [
      "To add this device to Home, open this link and sign in:",
      "",
      "  https://hub.example/device#code=BDFG-HJKL&check=7K2M-9QXD",
      "",
      `This device's key:  ${FINGERPRINT}`,
      "",
      "Waiting for approval...",
      "",
    ].join("\n");
    expect(parseJoinPrompt(linkOnly)).toEqual({
      userCode: "BDFG-HJKL",
      checkCode: "7K2M-9QXD",
      fingerprint: FINGERPRINT,
      link: "https://hub.example/device#code=BDFG-HJKL&check=7K2M-9QXD",
    });
  });

  test("OB-104: a malformed check parameter in the link falls back to the text check code without throwing", () => {
    const badCheckInLink = PROMPT.replace(
      "https://hub.example/device#code=BDFG-HJKL",
      "https://hub.example/device#code=BDFG-HJKL&check=bad",
    );
    expect(parseJoinPrompt(badCheckInLink)).toEqual({
      userCode: "BDFG-HJKL",
      checkCode: "0123-4567",
      fingerprint: FINGERPRINT,
      link: "https://hub.example/device#code=BDFG-HJKL&check=bad",
    });
  });

  test("valid --json prompt lines parse and normalize, ignoring trailing status/ok lines", () => {
    const jsonLog = [
      JSON.stringify({ event: "status", message: "connecting" }),
      JSON.stringify({
        event: "prompt",
        userCode: "bdfg hjkl",
        checkCode: "o123-4567",
        fingerprint: FINGERPRINT,
        hubKeyId: HUB_KEY,
        link: "https://hub.example/device#code=BDFG-HJKL&check=0123-4567",
      }),
      JSON.stringify({
        ok: true,
        deviceId: "dev_1",
        deviceName: "Laptop",
        hubKeyId: HUB_KEY,
      }),
    ].join("\n");
    expect(parseJoinPrompt(jsonLog)).toEqual({
      userCode: "BDFG-HJKL",
      checkCode: "0123-4567",
      fingerprint: FINGERPRINT,
      link: "https://hub.example/device#code=BDFG-HJKL&check=0123-4567",
    });
  });

  test("JSON prompt picks the latest prompt on retry and allows link: null or omitted", () => {
    const retryLog = [
      JSON.stringify({
        event: "prompt",
        userCode: "BDFG-HJKL",
        checkCode: "0123-4567",
        fingerprint: FINGERPRINT,
        link: null,
      }),
      JSON.stringify({
        event: "prompt",
        userCode: "MNPR-STVW",
        checkCode: "7K2M-9QXD",
        fingerprint: `sha256:${"ef".repeat(32)}`,
        link: null,
      }),
    ].join("\n");
    expect(parseJoinPrompt(retryLog)).toEqual({
      userCode: "MNPR-STVW",
      checkCode: "7K2M-9QXD",
      fingerprint: `sha256:${"ef".repeat(32)}`,
      link: null,
    });

    const omittedLink = JSON.stringify({
      userCode: "BDFG-HJKL",
      checkCode: "0123-4567",
      fingerprint: FINGERPRINT,
    });
    expect(parseJoinPrompt(omittedLink)).toEqual({
      userCode: "BDFG-HJKL",
      checkCode: "0123-4567",
      fingerprint: FINGERPRINT,
      link: null,
    });
  });

  test("JSON prompt fails closed on invalid fields, unsafe links, or missing required fields", () => {
    const valid = {
      event: "prompt",
      userCode: "BDFG-HJKL",
      checkCode: "0123-4567",
      fingerprint: FINGERPRINT,
      link: "https://hub.example/device#code=BDFG-HJKL",
    };

    const invalidCases = [
      { ...valid, fingerprint: "sha256:BAD" },
      { ...valid, fingerprint: `sha256:${"ab".repeat(31)}` },
      { ...valid, userCode: "AEIO-UUUU" },
      { ...valid, userCode: 1234 },
      { ...valid, checkCode: "bad" },
      { ...valid, checkCode: null },
      { event: "prompt", userCode: "BDFG-HJKL", checkCode: "0123-4567" },
      { userCode: "BDFG-HJKL" },
      { ...valid, link: "javascript:alert(1)" },
      { ...valid, link: "file:///etc/passwd" },
      { ...valid, link: "https://hub.example/device\n" },
      { ...valid, link: "https://hub.example/device with-space" },
      { ...valid, link: `https://hub.example/${"a".repeat(2050)}` },
      { ...valid, link: 42 },
    ];

    for (const bad of invalidCases) {
      expect(parseJoinPrompt(JSON.stringify(bad))).toBeNull();
    }

    // Even if an earlier valid prompt exists, a corrupt latest candidate fails closed.
    const mixed = `${JSON.stringify(valid)}\n${JSON.stringify({ ...valid, link: "javascript:alert(1)" })}`;
    expect(parseJoinPrompt(mixed)).toBeNull();

    // Oversized JSON buffer is also refused.
    const oversized = `${JSON.stringify(valid)}\n${"x".repeat(64 * 1024)}`;
    expect(parseJoinPrompt(oversized)).toBeNull();
  });
});
