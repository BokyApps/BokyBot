/**
 * U-32: the providers section. Four states: the owner's list, a member's list (no Share), the
 * add section open with both sign-ins offered, and an empty Hub (RF-17 scenario module).
 */
import type { ProviderView } from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { ProvidersPanel } from "../../src/brains/ProvidersPanel.tsx";
import { proofApi, proofProviders } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/** No socket: the panel's own calls are never made in a static render. */
const noProviders = {
  providerList: () => new Promise<never>(() => {}),
  providerAdd: () => new Promise<never>(() => {}),
  providerUpdate: () => new Promise<never>(() => {}),
  providerRemove: () => new Promise<never>(() => {}),
  providerTest: () => new Promise<never>(() => {}),
  providerSubscriptions: () => Promise.resolve({ subscriptions: [] }),
  providerSignIn: () => new Promise<never>(() => {}),
  providerSignInPoll: () => new Promise<never>(() => {}),
  // U-32: the bots whose model this screen picks. None here, so the section stays out
  // of the proof screen.
  botList: () => new Promise<never>(() => {}),
  botSetModel: () => new Promise<never>(() => {}),
};

/** A member's view: their own key, and the owner's provider shared with everyone. */
const proofMemberProviders: ProviderView[] = [
  {
    id: "prv_proof000003" as ProviderView["id"],
    scope: "user",
    kind: "anthropic",
    name: "Anthropic API",
    baseUrl: "https://api.anthropic.com",
    auth: "api_key",
    models: ["claude-sonnet-4-5"],
    enabled: true,
    createdAt: 1_791_000_000_000,
    mine: true,
    hasKey: true,
  },
  {
    id: "prv_proof000001" as ProviderView["id"],
    scope: "hub",
    kind: "openai-compatible",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    auth: "api_key",
    models: ["anthropic/claude-sonnet-4", "openai/gpt-5"],
    enabled: true,
    createdAt: 1_791_000_000_000,
    mine: false,
    hasKey: true,
  },
];

/** The providers section inside Settings, as the owner unless `owner: false`. */
function providersScreen(
  props: Omit<
    Parameters<typeof ProvidersPanel>[0],
    "api" | "totp" | "client" | "owner"
  > & { owner?: boolean },
): string {
  return renderToStaticMarkup(
    <App
      initialTab="settings"
      settings={
        <ProvidersPanel
          api={proofApi}
          totp={false}
          client={noProviders}
          owner
          {...props}
        />
      }
    />,
  );
}

export const providerScreens: readonly Screen[] = [
  {
    name: "settings-providers",
    tab: "settings",
    render: () => providersScreen({ initialProviders: proofProviders }),
  },
  {
    name: "settings-providers-member",
    tab: "settings",
    render: () =>
      providersScreen({ owner: false, initialProviders: proofMemberProviders }),
  },
  {
    name: "settings-providers-add",
    tab: "settings",
    render: () =>
      providersScreen({
        initialProviders: proofProviders,
        initialAdding: true,
        initialSubscriptions: [
          { subscription: "xai", label: "Grok", availability: "available" },
          {
            subscription: "openai",
            label: "ChatGPT",
            availability: "available",
          },
        ],
      }),
  },
  {
    name: "settings-providers-empty",
    tab: "settings",
    render: () => providersScreen({ initialProviders: [] }),
  },
];
