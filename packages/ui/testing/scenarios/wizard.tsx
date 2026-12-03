/**
 * U-10/U-37: the first-run wizard's steps, as static pages. Nothing is asked of the Hub while
 * they render: the states that need a click (a sign-in code, a refusal) are not drawn here
 * (RF-17 scenario module).
 */

import { createStore } from "@bokybot/client";
import type { Device, ProviderView } from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import {
  OnboardingWizard,
  type WizardClient,
} from "../../src/onboarding/OnboardingWizard.tsx";
import type { Step } from "../../src/onboarding/onboarding.ts";
import { authApi } from "../../src/settings/auth-api.ts";
import { proofProviders } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/** The wizard as a static page: nothing is asked of the Hub while it renders. */
function wizardScreen(
  start: Step,
  devices: readonly Device[] = [],
  providers: readonly ProviderView[] = [],
): string {
  const hub = authApi({
    fetch: async () => {
      throw new Error("no hub while the proof renders");
    },
  });
  return renderToStaticMarkup(
    <OnboardingWizard
      client={{ store: createStore() } as unknown as WizardClient}
      api={hub}
      totp={false}
      origin="https://hub.example.test"
      live
      devices={devices}
      start={start}
      initialProviders={providers}
      onFinish={() => {}}
    />,
  );
}

export const wizardScreens: readonly Screen[] = [
  // U-10: the wizard's steps. Static, so the Hub is a stub that is never asked anything: the
  // states that need a click (a sign-in code, a refusal) are not drawn here.
  {
    name: "wizard-passkey",
    tab: "chats",
    render: () => wizardScreen("passkey"),
  },
  {
    name: "wizard-brain",
    tab: "chats",
    render: () => wizardScreen("brain"),
  },
  {
    // U-37/OB-89: the brain step once a provider is on the Hub: Test it, pick a model, and
    // share with the household. Seeded, because a static render runs no effects.
    name: "wizard-brain-setup",
    tab: "chats",
    render: () =>
      wizardScreen("brain", [], [proofProviders[0] as ProviderView]),
  },
];
