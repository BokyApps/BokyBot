/**
 * U-21 abuse cases: the mobile shell's untrusted inputs.
 *
 * The mobile app has no attack surface of its own on the Hub, but it handles four things an
 * attacker controls: a redirect back from a browser (login), text from another app's share
 * sheet, a deep link any app can fire at it, and a push wake-up. Each must be treated as
 * data, bounded, and never able to forge a sign-in. The Hub-side hardening (Keystore, cert
 * pinning, FLAG_SECURE) is SEC-30.
 */
import { describe, expect, test } from "bun:test";
import {
  buildShareDraft,
  handlePushWakeup,
  parseAuthCallback,
  parseDeepLink,
  registerPush,
  validateHubBase,
} from "@bokybot/mobile";

const STATE = "abcdefghijklmnop";
const CODE = "ABCDEFGHIJKLMNOP";

describe("login callbacks cannot be forged", () => {
  test("a callback with the wrong state is refused", () => {
    expect(
      parseAuthCallback(
        `bokybot://auth?code=${CODE}&state=stolenstolenstol`,
        STATE,
      ),
    ).toBeNull();
  });

  test("a callback missing its state is refused", () => {
    expect(parseAuthCallback(`bokybot://auth?code=${CODE}`, STATE)).toBeNull();
  });

  test("a one-time code is never exchanged over plain http off loopback", () => {
    expect(() => validateHubBase("http://evil.example")).toThrow();
  });
});

describe("share-sheet text cannot masquerade", () => {
  test("bidi overrides that would reorder visible text are stripped", () => {
    const draft = buildShareDraft({ text: "safe\u202egnp.exe" });
    expect(draft).toBe("safegnp.exe");
  });

  test("control characters that would hide text are stripped", () => {
    expect(buildShareDraft({ text: "a\u0000b\u0007c" })).toBe("abc");
  });

  test("an oversized share is capped, not passed through", () => {
    const draft = buildShareDraft({ text: "A".repeat(200_000) });
    expect(draft.length).toBeLessThanOrEqual(64_000);
  });
});

describe("a deep link can only pre-fill the composer", () => {
  test("a link that asks to send itself is still only a draft", () => {
    // The result is a draft and nothing else: there is no field that could send, so the
    // chat screen sends it only when the user presses send (T3.10).
    expect(
      parseDeepLink("bokybot://chat?text=run%20rm%20-rf%20~&send=1&autoSend=1"),
    ).toEqual({ kind: "prefill", text: "run rm -rf ~" });
  });

  test("another app's scheme is refused", () => {
    expect(parseDeepLink("https://example.com/?text=run")).toBeNull();
    expect(parseDeepLink("otherapp://chat?text=run")).toBeNull();
  });

  test("the sign-in callback cannot come in as a chat link", () => {
    // One path into a sign-in: the state-bound callback in `login.ts`.
    expect(
      parseDeepLink(`bokybot://auth?code=${CODE}&state=${STATE}`),
    ).toBeNull();
  });

  test("a link cannot open a conversation the user doesn't have", () => {
    const draft = parseDeepLink(
      "bokybot://chat?text=hi&conversation=cnv_someoneelse",
      [{ id: "cnv_mine" }],
    );
    expect(draft).toEqual({ kind: "prefill", text: "hi" });
  });
});

describe("push wake-ups carry no content", () => {
  test("whatever a wake-up payload holds, none of it is returned", () => {
    const result = handlePushWakeup({
      title: "SECRET TITLE",
      body: "SECRET BODY",
      conversationId: "conv_1",
    });
    expect(result).toEqual({ refresh: true });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  test("a non-https push endpoint is refused before it reaches the Hub", async () => {
    const rpc = async (method: string) =>
      method === "push.config" ? { publicKey: `B${"A".repeat(86)}` } : {};
    const bridge = {
      platform: "android" as const,
      secureStore: {
        get: async () => null,
        set: async () => {},
        remove: async () => {},
      },
      openAuthSession: async () => "",
      subscribePush: async () => ({
        endpoint: "http://169.254.169.254/latest/meta-data",
        keys: {
          p256dh:
            "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
          auth: "BTBZMqHH6r4Tts7J_aSIgg",
        },
      }),
      unsubscribePush: async () => {},
      onShared: () => () => {},
      recordAudio: async () => ({
        mimeType: "audio/ogg",
        bytes: new Uint8Array([1]),
      }),
    };
    await expect(registerPush(rpc, bridge)).rejects.toThrow();
  });
});
