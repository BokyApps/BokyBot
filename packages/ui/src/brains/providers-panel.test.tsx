/**
 * U-32's providers section, rendered from props. There is no DOM runner in this package
 * (everything is `renderToStaticMarkup`), so this covers what the markup says: that a key is
 * never in it, that the add section opens on a preset that works, that only the sign-ins the
 * Hub offers are buttons, and that a member is never offered what the Hub refuses them. What
 * `provider.add` does with the form's params is in `providers-add.test.ts`, against the Hub.
 */
import { describe, expect, test } from "bun:test";
import type { Bot, BotId, ProviderView } from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { KEY_PRESETS } from "../onboarding/onboarding.ts";
import { authApi } from "../settings/auth-api.ts";
import {
  type ProvidersClient,
  ProvidersPanel,
  type Subscription,
  stateOf,
} from "./ProvidersPanel.tsx";

const api = authApi({ fetch: () => new Promise<never>(() => {}) });
const never = () => new Promise<never>(() => {});

const client: ProvidersClient = {
  providerList: never,
  providerAdd: never,
  providerUpdate: never,
  providerRemove: never,
  providerTest: never,
  providerSubscriptions: never,
  providerSignIn: never,
  providerSignInPoll: never,
  botList: never,
};

const provider = (over: Partial<ProviderView> = {}): ProviderView => ({
  id: "prv_0123456789ab" as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: "My OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  auth: "api_key",
  models: ["m1", "m2"],
  enabled: true,
  createdAt: 1_791_000_000_000,
  mine: true,
  hasKey: true,
  ...over,
});

/** A panel whose list is already there: no effect runs in a static render. */
function panel(
  providers: readonly ProviderView[],
  opts: {
    owner?: boolean;
    adding?: boolean;
    subscriptions?: readonly Subscription[];
    bots?: readonly Bot[];
  } = {},
) {
  return renderToStaticMarkup(
    <ProvidersPanel
      client={client}
      api={api}
      totp={false}
      owner={opts.owner ?? true}
      initialProviders={providers}
      {...(opts.bots ? { initialBots: opts.bots } : {})}
      initialAdding={opts.adding ?? false}
      {...(opts.subscriptions
        ? { initialSubscriptions: opts.subscriptions }
        : {})}
    />,
  );
}

const bot = (over: Partial<Bot> = {}): Bot => ({
  id: "bot_0123456789ab" as BotId,
  userId: "usr_owner00001" as Bot["userId"],
  name: "Boss",
  avatar: "preset:boss",
  instructions: "Run the household.",
  model: undefined,
  tools: [],
  skills: [],
  allowedDevices: "all",
  visibility: "personal",
  sandbox: { mode: "sandboxed" },
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_000_000,
  ...over,
});

const count = (haystack: string, needle: string) =>
  haystack.split(needle).length - 1;

describe("the providers list", () => {
  test("with nothing set up it says so, and offers the way in", () => {
    const html = panel([]);
    expect(html).toContain("Providers");
    expect(html).toContain("Add provider");
    expect(html).toContain("No providers yet");
  });

  test("a provider shows its state, its address and its models", () => {
    const html = panel([provider()]);
    expect(html).toContain("My OpenRouter");
    expect(html).toContain("key stored");
    expect(html).toContain("2 models");
    expect(html).toContain("https://openrouter.ai/api/v1");
    expect(html).not.toContain("everyone on this Hub");
  });

  test("each repeated button names its provider, so a screen reader can tell two rows apart", () => {
    const html = panel([
      provider(),
      provider({ id: "prv_0123456789cd" as ProviderView["id"], name: "Other" }),
    ]);
    expect(html).toContain('aria-label="Test My OpenRouter"');
    expect(html).toContain('aria-label="Test Other"');
    expect(html).toContain('aria-label="Remove My OpenRouter"');
    expect(html).not.toContain("Share with family");
  });

  test("the key is never in the markup, whatever the provider's state", () => {
    for (const p of [
      provider(),
      provider({ hasKey: false, name: "Ollama here" }),
      provider({ enabled: false }),
    ]) {
      const html = panel([p]);
      expect(html).not.toContain("secretRef");
      expect(html).not.toContain("vault:");
      expect(html).not.toContain('type="password"');
    }
  });

  test("a provider's state reads as what it is, and a signed-in subscription never as 'signing in'", () => {
    expect(stateOf(provider())).toBe("key stored");
    expect(stateOf(provider({ hasKey: false }))).toBe("no key");
    expect(stateOf(provider({ enabled: false }))).toBe("off");
    const signedIn = provider({ auth: "oauth", subscription: "xai" });
    expect(stateOf(signedIn)).toBe("signed in");
    const html = panel([signedIn]);
    expect(html).not.toContain("signing in");
    // The subscription by its catalog name, not the Hub's internal id.
    expect(html).toContain("Grok (SuperGrok / X Premium)");
    expect(html).not.toContain(">xai<");
  });

  test("a ChatGPT subscription row says what it speaks, not its stored openai-compatible kind (D-01)", () => {
    const html = panel([
      provider({ auth: "oauth", subscription: "openai", baseUrl: undefined }),
    ]);
    expect(html).toContain("ChatGPT subscription (Responses API)");
    expect(html).not.toContain("openai-compatible");
    // A key row keeps its kind.
    expect(panel([provider()])).toContain("openai-compatible");
  });
});

describe("who may share and remove", () => {
  test("the owner manages providers privately, including subscriptions", () => {
    const html = panel([provider()]);
    expect(html).not.toContain("Share with family");
    expect(html).toContain("Remove");

    const subscribed = panel([
      provider({ auth: "oauth", subscription: "xai" }),
    ]);
    // The apostrophe is HTML-encoded in the markup, so the assertion stops before it.
    expect(subscribed).not.toContain("spends your plan on everyone");
  });

  test("a member is never offered Share: the Hub refuses it to anyone but the owner", () => {
    const html = panel(
      [provider(), provider({ auth: "oauth", subscription: "openai" })],
      { owner: false },
    );
    expect(html).not.toContain("Share");
    expect(html).not.toContain("spends your plan on everyone");
    // Their own provider is still theirs to test and remove.
    expect(html).toContain('aria-label="Remove My OpenRouter"');
    expect(html).toContain('aria-label="Test My OpenRouter"');
  });

  test("an already-shared provider has nothing left to share, and someone else's is read-only", () => {
    const ownShared = panel([provider({ scope: "hub" })]);
    expect(ownShared).not.toContain("everyone on this Hub");
    expect(ownShared).not.toContain("Share with family");
    expect(ownShared).toContain("Remove");

    const theirs = panel([
      provider({ scope: "hub", mine: false, name: "Family key" }),
    ]);
    expect(theirs).not.toContain("everyone on this Hub");
    expect(theirs).not.toContain("Share with family");
    expect(theirs).not.toContain("Remove");
    expect(theirs).toContain('aria-label="Test Family key"');
  });
});

describe("the add section", () => {
  test("it opens on a preset that can be added as it stands, not on a sign-in", () => {
    const html = panel([], { adding: true });
    // U-10's default: Anthropic, which takes a key and has a fixed address.
    expect(html).toContain(
      '<option value="anthropic" selected="">Anthropic API</option>',
    );
    expect(html).toContain('type="password"');
    expect(html).toContain('autoComplete="new-password"');
  });

  test("the key form offers every key preset and no subscription, which only Sign in can add", () => {
    const html = panel([], { adding: true });
    for (const p of KEY_PRESETS) {
      expect(html).toContain(`<option value="${p.id}"`);
    }
    expect(html).not.toContain('value="grok"');
    expect(html).not.toContain('value="chatgpt"');
    expect(count(html, "<option ")).toBe(KEY_PRESETS.length);
  });

  test("a fixed address is not offered for editing, but the network toggle is", () => {
    const html = panel([], { adding: true });
    // Anthropic's address is the Hub's default: no address field, so the name, the key and
    // the "on my own network" tick are the inputs (BUG-03 offers the tick for every preset).
    expect(count(html, "<input")).toBe(3);
    expect(html).toContain('type="checkbox"');
  });

  test("a member is not offered the network toggle: only the owner may confirm a private or proxy address", () => {
    const html = panel([], { adding: true, owner: false });
    expect(html).not.toContain('type="checkbox"');
  });

  test("Grok and ChatGPT are offered exactly when the Hub says it offers them", () => {
    const both = panel([], {
      adding: true,
      subscriptions: [
        { subscription: "xai", label: "Grok", availability: "available" },
        { subscription: "openai", label: "ChatGPT", availability: "available" },
      ],
    });
    expect(both).toContain("Sign in with Grok");
    expect(both).toContain("Sign in with ChatGPT");

    // The owner's kill switch, and a Hub with no client id of its own: not a button, but
    // the owner is told which one it is instead of seeing nothing (H-17).
    const neither = panel([], {
      adding: true,
      subscriptions: [
        { subscription: "xai", label: "Grok", availability: "disabled" },
        {
          subscription: "openai",
          label: "ChatGPT",
          availability: "not_configured",
        },
      ],
    });
    expect(neither).not.toContain("Sign in with");
    expect(neither).toContain("Grok is turned off on this Hub");
    expect(neither).toContain("ChatGPT is not set up on this Hub");

    const onlyChatGpt = panel([], {
      adding: true,
      subscriptions: [
        { subscription: "xai", label: "Grok", availability: "disabled" },
        { subscription: "openai", label: "ChatGPT", availability: "available" },
      ],
    });
    expect(onlyChatGpt).not.toContain("Sign in with Grok");
    expect(onlyChatGpt).toContain("Sign in with ChatGPT");
    expect(onlyChatGpt).toContain("Grok is turned off on this Hub");
  });

  test("the sign-in screen says what signing in spends (S-02 guardrail 1)", () => {
    const html = panel([], {
      adding: true,
      subscriptions: [
        { subscription: "xai", label: "Grok", availability: "available" },
      ],
    });
    expect(html).toContain("Sign in with Grok");
    expect(html).toContain("spends your own plan");
  });

  test("a closed add section shows neither sign-in nor key", () => {
    const html = panel([], {
      subscriptions: [
        { subscription: "openai", label: "ChatGPT", availability: "available" },
      ],
    });
    expect(html).not.toContain("Sign in with");
    expect(html).not.toContain('type="password"');
    expect(html).toContain("Add provider");
  });
});

describe("each bot's model", () => {
  test("a bot shows the model it runs on, and one without says so", () => {
    const html = panel([provider()], {
      bots: [
        bot({
          model: {
            providerId: "prv_0123456789ab" as ProviderView["id"],
            model: "openai/gpt-5",
          },
        }),
        bot({ id: "bot_0123456789cd" as BotId, name: "Coder" }),
      ],
    });
    expect(html).toContain("Which model each bot runs on");
    expect(html).toContain("Boss");
    expect(html).toContain("openai/gpt-5");
    expect(html).toContain("Coder");
    expect(html).toContain("no model picked");
    expect(
      html.slice(html.indexOf('aria-label="Bot model summary"')),
    ).not.toContain("<select");
    expect(
      html.slice(html.indexOf('aria-label="Bot model summary"')),
    ).not.toContain("<input");
    expect(html).toContain('aria-label="Edit Boss"');
    expect(html).toContain("Hub default");
  });

  test("a bot summary names its provider and saved reasoning without offering other models", () => {
    const html = panel([provider()], {
      bots: [
        bot({
          model: {
            providerId: "prv_0123456789ab" as ProviderView["id"],
            model: "openai/gpt-5",
          },
          reasoningEffort: "xhigh",
        }),
      ],
    });
    expect(html).toContain("My OpenRouter");
    expect(html).toContain("xhigh");
    expect(
      html.slice(html.indexOf('aria-label="Bot model summary"')),
    ).not.toContain("<option");
  });
});
