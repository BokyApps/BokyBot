/**
 * U-35: the Project Mode dev team. A saved team (two distinct worker models, per H-69), and a
 * Hub whose providers aren't ready yet (RF-17 scenario module).
 */
import type { ProviderView } from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { DevTeamPanel } from "../../src/projects/DevTeamPanel.tsx";
import { proofApi, proofProviders } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/** No socket: the dev-team panel's own calls are never made in a static render. */
const noDevTeam = {
  devTeamGet: () => new Promise<never>(() => {}),
  devTeamSet: () => new Promise<never>(() => {}),
  providerList: () => new Promise<never>(() => {}),
};

/** The Project Mode section inside Settings (U-35). */
function devTeamScreen(
  props: Omit<Parameters<typeof DevTeamPanel>[0], "api" | "totp" | "client">,
): string {
  return renderToStaticMarkup(
    <App
      initialTab="settings"
      settings={
        <DevTeamPanel
          api={proofApi}
          totp={false}
          client={noDevTeam}
          {...props}
        />
      }
    />,
  );
}

export const devTeamScreens: readonly Screen[] = [
  {
    name: "settings-dev-team",
    tab: "settings",
    render: () =>
      devTeamScreen({
        initialTeam: {
          tiers: {
            high: {
              providerId: (proofProviders[0] as ProviderView).id,
              model: "anthropic/claude-sonnet-4",
            },
            medium: {
              providerId: (proofProviders[0] as ProviderView).id,
              model: "openai/gpt-5",
            },
            low: {
              providerId: (proofProviders[0] as ProviderView).id,
              model: "anthropic/claude-sonnet-4",
            },
          },
          orchestrator: {
            providerId: (proofProviders[0] as ProviderView).id,
            model: "openai/gpt-5",
          },
        },
        initialProviders: proofProviders,
      }),
  },
  {
    name: "settings-dev-team-no-provider",
    tab: "settings",
    render: () =>
      devTeamScreen({
        initialTeam: null,
        initialProviders: [],
      }),
  },
];
