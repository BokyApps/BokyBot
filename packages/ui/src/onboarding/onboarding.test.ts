/**
 * U-10: the wizard's decisions, as plain functions. The screens themselves are in
 * `onboarding-wizard.test.tsx`.
 */
import { describe, expect, test } from "bun:test";
import { ClientToHub, ErrorCode, PROVIDER_PRESETS } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  activeDevices,
  addParams,
  addProblem,
  DEFAULT_KEY_PRESET,
  defaultBots,
  firstStep,
  formFor,
  httpsLink,
  initialKeyForm,
  KEY_PRESETS,
  keyFormReducer,
  needsReauth,
  nextStep,
  pollDelay,
  primaryBot,
  refusalText,
  signInOutcome,
  TEST_ATTEMPTS,
  testWithRetry,
} from "./onboarding.ts";

const preset = (id: string) => {
  const p = PROVIDER_PRESETS.find((x) => x.id === id);
  if (!p) throw new Error(`no preset ${id}`);
  return p;
};

describe("the steps", () => {
  test("the wizard moves from setup straight to chat", () => {
    expect(nextStep("passkey")).toBe("brain");
    expect(nextStep("brain")).toBe("bots");
    expect(nextStep("bots")).toBe("bots");
  });
});

describe("Hub facts decide setup (W-05)", () => {
  test("every combination starts at the earliest unfinished Hub step, regardless of stale browser flags", () => {
    const g = globalThis as { localStorage?: unknown };
    const previous = g.localStorage;
    g.localStorage = {
      getItem: (key: string) => (key === "bokybot.onboarded.v1" ? "1" : "bots"),
      setItem: () => {
        throw new Error("must not write browser progress");
      },
    };
    try {
      for (const passkeys of [0, 1])
        for (const passkeySkipped of [false, true])
          for (const bossHasModel of [false, true])
            for (const bossOnRuntime of [false, true]) {
              const expected =
                passkeys === 0 && !passkeySkipped
                  ? "passkey"
                  : bossHasModel || bossOnRuntime
                    ? undefined
                    : "brain";
              expect(
                firstStep({
                  passkeys,
                  passkeySkipped,
                  bossHasModel,
                  bossOnRuntime,
                }),
              ).toBe(expected);
            }
      expect(
        firstStep({
          passkeys: 0,
          passkeySkipped: false,
          passkeysAvailable: false,
          bossHasModel: false,
          bossOnRuntime: false,
        }),
      ).toBe("brain");
    } finally {
      g.localStorage = previous;
    }
  });

  test("a revoked device does not count as one set up", () => {
    const revoked = { ...f.pc, revokedAt: 1 };
    expect(activeDevices([revoked, f.phone]).map((d) => d.id)).toEqual([
      f.phone.id,
    ]);
  });
});

describe("links for a sign-in page", () => {
  test("only an https address is linked", () => {
    expect(httpsLink("https://accounts.x.ai/device")).toBe(
      "https://accounts.x.ai/device",
    );
  });

  test("a plain, script, data or unparseable address is refused, not linked", () => {
    for (const uri of [
      "http://accounts.x.ai/device",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "not a url",
      "",
    ]) {
      expect(httpsLink(uri)).toBeUndefined();
    }
  });

  test("the poll wait follows the Hub's hint, within one to thirty seconds", () => {
    expect(pollDelay(0)).toBe(1000);
    expect(pollDelay(5000)).toBe(5000);
    expect(pollDelay(10 ** 9)).toBe(30_000);
    expect(pollDelay(Number.NaN)).toBe(5000);
  });
});

describe("adding a provider by key", () => {
  test("the key-taking presets are offered, and no sign-in preset is", () => {
    expect(KEY_PRESETS.some((p) => p.auth === "subscription")).toBe(false);
    expect(KEY_PRESETS.map((p) => p.id)).toContain("openrouter");
    expect(KEY_PRESETS.map((p) => p.id)).toContain("ollama-local");
  });

  test("a missing name, key or address is named, and the value is not", () => {
    const openrouter = preset("openrouter");
    expect(addProblem(openrouter, { ...formFor(openrouter), name: " " })).toBe(
      "Give it a name.",
    );
    expect(addProblem(openrouter, formFor(openrouter))).toBe(
      "Paste the API key first.",
    );
    const custom = preset("custom");
    expect(
      addProblem(custom, { ...formFor(custom), key: "sk-typed-value" }),
    ).toBe("Enter the address the provider gives you.");
  });

  test("a complete form has no problem, and the local server needs no key", () => {
    const openrouter = preset("openrouter");
    expect(
      addProblem(openrouter, { ...formFor(openrouter), key: "sk-typed-value" }),
    ).toBeUndefined();
    const ollama = preset("ollama-local");
    expect(addProblem(ollama, formFor(ollama))).toBeUndefined();
  });

  test("the key goes out only as apiKey, and a local address needs the person's tick", () => {
    const openrouter = preset("openrouter");
    const sent = addParams(openrouter, {
      ...formFor(openrouter),
      key: "sk-typed-value",
    });
    expect(sent).toEqual({
      name: "OpenRouter",
      kind: "openai-compatible",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-typed-value",
    });

    const ollama = preset("ollama-local");
    const untick = addParams(ollama, formFor(ollama));
    expect(untick).not.toHaveProperty("allowPrivateHost");
    expect(untick).not.toHaveProperty("apiKey");
    const ticked = addParams(ollama, {
      ...formFor(ollama),
      onOwnNetwork: true,
    });
    expect(ticked).toHaveProperty("allowPrivateHost", true);

    // The tick is honoured for a preset with a fixed address too (BUG-03).
    const openrouterTicked = addParams(openrouter, {
      ...formFor(openrouter),
      key: "sk-typed-value",
      onOwnNetwork: true,
    });
    expect(openrouterTicked).toHaveProperty("allowPrivateHost", true);
  });

  test("a pasted key's surrounding whitespace is trimmed before it is sent", () => {
    const openrouter = preset("openrouter");
    const sent = addParams(openrouter, {
      ...formFor(openrouter),
      key: "  sk-typed-value\n",
    });
    expect(sent).toHaveProperty("apiKey", "sk-typed-value");
  });

  test("every preset's add parameters pass provider.add's schema, so no preset is a dead end", () => {
    for (const p of KEY_PRESETS) {
      const form = formFor(p);
      const sent = addParams(p, {
        ...form,
        // Only `custom` starts without an address, and asks for one.
        baseUrl:
          form.baseUrl ||
          (p.baseUrlEditable ? "https://llm.example.com/v1" : ""),
        key: p.auth === "api_key" ? "sk-test-0123456789" : "",
        onOwnNetwork: p.baseUrlEditable === true,
      });
      const parsed = ClientToHub["provider.add"].params.safeParse(sent);
      expect({ preset: p.id, ok: parsed.success }).toEqual({
        preset: p.id,
        ok: true,
      });
    }
  });

  test("a refusal says what to fix in fixed words, and never echoes the Hub's message", () => {
    const echoed = {
      code: ErrorCode.InvalidParams,
      message: "apiKey sk-SECRET-ECHO is not valid",
    };
    const text = refusalText(echoed);
    expect(text).toContain("https://");
    expect(text).not.toContain("sk-SECRET-ECHO");
    expect(refusalText({ code: -1, message: "sk-SECRET-ECHO" })).not.toContain(
      "sk-SECRET-ECHO",
    );
  });

  test("a private-host refusal says to tick the toggle, not the generic line (BUG-03)", () => {
    const text = refusalText({
      code: ErrorCode.InvalidParams,
      message:
        "baseUrl: on a private network; confirm it is your own server to allow it",
      data: { reason: "private_host" },
    });
    expect(text).toContain("on my own network");
    expect(text).not.toContain("didn't accept");
  });

  test("an owner-only refusal says so, and never sends a member to a toggle they won't get (BUG-03)", () => {
    const text = refusalText({
      code: ErrorCode.InvalidParams,
      message: "baseUrl: only the Hub's owner may use that address",
      data: { reason: "owner_only" },
    });
    expect(text).toBe(
      "Only the Hub's owner can add a provider at that address.",
    );
    expect(text).not.toContain("on my own network");
  });

  test("a step-up refusal is recognised on both the RPC and the HTTP route", () => {
    expect(needsReauth({ code: ErrorCode.ReauthRequired })).toBe(true);
    expect(needsReauth({ code: "reauth_required" })).toBe(true);
    expect(needsReauth({ code: ErrorCode.Forbidden })).toBe(false);
  });
});

describe("testing a provider", () => {
  test("a refusal because another test is running is waited out, and the test then works", async () => {
    let calls = 0;
    const waited: number[] = [];
    const r = await testWithRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw { code: ErrorCode.Conflict };
        return { ok: true, models: ["m1"] };
      },
      async (ms) => {
        waited.push(ms);
      },
    );
    expect(r.ok).toBe(true);
    expect(calls).toBe(2);
    expect(waited.length).toBe(1);
  });

  test("a test refused every time gives up and says so, rather than trying forever", async () => {
    let calls = 0;
    await expect(
      testWithRetry(
        async () => {
          calls += 1;
          throw { code: ErrorCode.Conflict };
        },
        async () => {},
      ),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    expect(calls).toBe(TEST_ATTEMPTS);
  });

  test("a refusal that is not a conflict is the caller's, and is not tried again", async () => {
    let calls = 0;
    await expect(
      testWithRetry(
        async () => {
          calls += 1;
          throw { code: ErrorCode.InvalidParams };
        },
        async () => {},
      ),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(calls).toBe(1);
  });
});

describe("landing in a chat with Boss", () => {
  test("W-07: setup's Boss is the Hub's primary bot by id, renamed or re-avatarred, and no primary is no Boss", () => {
    const chief = { ...f.boss, name: "Chief", avatar: "preset:px1-abc" };
    expect(primaryBot({ bots: [chief], primaryBotId: chief.id })).toBe(chief);
    expect(primaryBot({ bots: [f.boss] })).toBeUndefined();
    expect(
      primaryBot({
        bots: [f.boss],
        primaryBotId: "bot_gone" as typeof f.boss.id,
      }),
    ).toBeUndefined();
  });

  test("the four default bots are picked out by their preset avatars, never a bot the owner made", () => {
    const coder = {
      ...f.boss,
      id: "bot_coder00001" as typeof f.boss.id,
      name: "Coder",
      avatar: "preset:coder",
    };
    const custom = {
      ...f.boss,
      id: "bot_custom0001" as typeof f.boss.id,
      name: "My Bot",
      avatar: "preset:default",
    };
    expect(defaultBots([f.boss, coder, custom]).map((b) => b.id)).toEqual([
      f.boss.id,
      coder.id,
    ]);
  });
});

describe("the add-a-key form", () => {
  const KEY = "sk-or-v1-TESTKEY-0123456789abcdef";
  const typed = (state = initialKeyForm()) =>
    keyFormReducer(state, { type: "edit", patch: { key: KEY } });

  test("the key is in the form until the call settles, because the call needs it", () => {
    const sending = keyFormReducer(typed(), { type: "sending" });
    expect(sending.sending).toBe(true);
    expect(sending.form.key).toBe(KEY);
  });

  test("a provider added clears the key, and the page never holds it again", () => {
    const sent = keyFormReducer(typed(), { type: "sending" });
    const added = keyFormReducer(sent, { type: "added", name: "OpenRouter" });
    expect(added.form.key).toBe("");
    expect(added.sending).toBe(false);
    expect(added.message).toEqual({ tone: "ok", text: "OpenRouter is added." });
    expect(JSON.stringify(added)).not.toContain(KEY);
  });

  test("a refused call clears the key too, and its message never holds the key", () => {
    const sent = keyFormReducer(typed(), { type: "sending" });
    const refused = keyFormReducer(sent, {
      type: "refused",
      reauth: false,
      text: refusalText({
        code: ErrorCode.InvalidParams,
        message: `apiKey ${KEY} is not valid`,
      }),
    });
    expect(refused.form.key).toBe("");
    expect(refused.message?.tone).toBe("error");
    expect(JSON.stringify(refused)).not.toContain(KEY);
  });

  test("a call that needs a fresh sign-in asks to confirm, and the key is not kept for a retry", () => {
    const sent = keyFormReducer(typed(), { type: "sending" });
    const asked = keyFormReducer(sent, {
      type: "refused",
      reauth: true,
      text: "Confirm it's you first.",
    });
    expect(asked.confirm).toBe(true);
    expect(asked.form.key).toBe("");
    const confirmed = keyFormReducer(asked, { type: "confirmed", ok: true });
    expect(confirmed.confirm).toBe(false);
    expect(confirmed.form.key).toBe("");
    expect(JSON.stringify(confirmed)).not.toContain(KEY);
  });

  test("a form that can't be sent keeps what was typed, and says what is missing", () => {
    const problem = keyFormReducer(initialKeyForm(), {
      type: "problem",
      text: "Paste the API key first.",
    });
    expect(problem.sending).toBe(false);
    expect(problem.message?.text).toBe("Paste the API key first.");
    const withKey = typed(problem);
    expect(withKey.form.key).toBe(KEY);
  });

  test("switching provider starts the new one with an empty key", () => {
    const switched = keyFormReducer(typed(), {
      type: "choose",
      presetId: "openrouter",
    });
    expect(switched.presetId).toBe("openrouter");
    expect(switched.form.key).toBe("");
    expect(switched.form.name).toBe("OpenRouter");
  });

  test("the form starts on the default provider, with nothing typed", () => {
    const start = initialKeyForm();
    expect(start.presetId).toBe(DEFAULT_KEY_PRESET.id);
    expect(start.form.key).toBe("");
    expect(start.confirm).toBe(false);
  });
});

describe("a sign-in poll", () => {
  test("a pending sign-in keeps waiting", () => {
    expect(signInOutcome({ status: "pending" } as never)).toEqual({
      kind: "wait",
    });
  });

  test("an approved sign-in adds the provider the Hub returned, so its models can be listed", () => {
    const provider = { name: "Grok" };
    expect(
      signInOutcome({
        status: "ok",
        provider,
      } as never),
    ).toEqual({ kind: "added", provider } as never);
  });

  test("a refused, expired or failed sign-in ends with fixed words, never the Hub's error", () => {
    const failed = signInOutcome({
      status: "failed",
      error: { code: -32603, message: "upstream said SECRET-DETAIL" },
    } as never);
    expect(failed.kind).toBe("ended");
    expect(JSON.stringify(failed)).not.toContain("SECRET-DETAIL");
    for (const status of ["denied", "expired"] as const) {
      expect(signInOutcome({ status } as never).kind).toBe("ended");
    }
  });
});
