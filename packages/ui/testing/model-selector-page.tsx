import { createStore } from "@bokybot/client";
import type { ProviderView } from "@bokybot/protocol";
import { createRoot } from "react-dom/client";
import {
  type ProvidersClient,
  ProvidersPanel,
} from "../src/brains/ProvidersPanel.tsx";
import {
  OnboardingWizard,
  type WizardClient,
} from "../src/onboarding/OnboardingWizard.tsx";
import { authApi } from "../src/settings/auth-api.ts";

let provider: ProviderView = {
  id: "prv_0123456789ab" as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: "Gateway",
  auth: "none",
  models: Array.from(
    { length: 320 },
    (_, i) => `model-${String(i).padStart(3, "0")}`,
  ),
  enabled: true,
  createdAt: 1,
  mine: true,
  hasKey: false,
  modelFilter: { mode: "only", ids: ["model-001"] },
  reasoning: { "model-001": { levels: ["low", "high"] } },
};
const never = () => new Promise<never>(() => {});
const client: ProvidersClient = {
  providerList: async () => ({ providers: [provider] }),
  providerUpdate: async (params) => {
    provider = {
      ...provider,
      ...(params.modelFilter ? { modelFilter: params.modelFilter } : {}),
    };
    return { provider };
  },
  providerAdd: never,
  providerRemove: never,
  providerTest: never,
  providerSubscriptions: async () => ({ subscriptions: [] }),
  providerSignIn: never,
  providerSignInPoll: never,
  botList: async () => ({ bots: [] }),
};
// DF-40: the wizard's brain step with a fresh large catalog, as the Hub answers its first test.
const catalog = provider.models;
let added: ProviderView = { ...provider, models: [] };
delete added.modelFilter;
delete added.reasoning;
const wizardClient = {
  providerList: async () => ({ providers: [added] }),
  providerSubscriptions: async () => ({ subscriptions: [] }),
  providerTest: async () => {
    added = {
      ...added,
      models: catalog,
      modelFilter: added.modelFilter ?? { mode: "only", ids: [] },
    };
    return { ok: true, models: catalog, modelFilter: added.modelFilter };
  },
  providerUpdate: async (
    params: Parameters<typeof client.providerUpdate>[0],
  ) => {
    added = {
      ...added,
      ...(params.modelFilter ? { modelFilter: params.modelFilter } : {}),
    };
    return { provider: added };
  },
  botList: async () => ({ bots: [] }),
  // DF-50: no agent CLIs, so the brain step opens on the API-key form this page is about.
  request: async () => ({ harnesses: [] }),
  store: createStore(),
} as unknown as WizardClient;
const root = document.getElementById("root");
if (!root) throw new Error("root missing");
createRoot(root).render(
  location.search === "?wizard" ? (
    <OnboardingWizard
      client={wizardClient}
      api={authApi({ fetch: never })}
      totp={false}
      origin={location.origin}
      live
      start="brain"
      onFinish={() => {
        document.title = "finished";
      }}
    />
  ) : (
    <main className="mx-auto max-w-3xl p-4">
      <ProvidersPanel
        client={client}
        api={authApi({ fetch: never })}
        totp={false}
        owner
        initialProviders={[provider]}
        initialBots={[]}
      />
    </main>
  ),
);
