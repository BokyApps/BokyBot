/**
 * The Capabilities section of Settings (OB-75/OB-78d/OB-69d): configured and empty, a pooled
 * Grok source with its Account select, per-row Test results, and the vault-key recipe groups
 * (RF-17 scenario module).
 */
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { CapabilitiesPanel } from "../../src/connectors/CapabilitiesPanel.tsx";
import {
  capabilityOffers,
  capabilityRecipes,
  capabilitySelections,
  capabilitySourceOffers,
  capabilityVaultKeys,
} from "../capabilities.ts";
import type { Screen } from "./harness.tsx";

/** No socket: the panel's reads are never made in a static render. */
const noCapabilities = {
  capabilityList: () => new Promise<never>(() => {}),
  capabilitySet: () => new Promise<never>(() => {}),
  capabilityTest: () => new Promise<never>(() => {}),
  recipeList: () => new Promise<never>(() => {}),
  recipeDelete: () => new Promise<never>(() => {}),
  recipeApprove: () => new Promise<never>(() => {}),
  subscribeEvents: () => () => {},
};

export const capabilityScreens: readonly Screen[] = [
  ...[false, true].map(
    (configured): Screen => ({
      name: configured
        ? "settings-capabilities-configured"
        : "settings-capabilities-empty",
      tab: "settings",
      render: () =>
        renderToStaticMarkup(
          <App
            initialTab="settings"
            settings={
              <CapabilitiesPanel
                client={noCapabilities}
                initial={{
                  offers: configured
                    ? capabilityOffers
                    : capabilityOffers.filter((o) => o.slot !== "video"),
                  sourceOffers: configured
                    ? capabilitySourceOffers
                    : capabilitySourceOffers.filter((o) => o.slot !== "video"),
                  vaultKeys: capabilityVaultKeys,
                  selections: configured ? capabilitySelections : {},
                  allSelections: configured ? capabilitySelections : {},
                  ...(configured
                    ? {}
                    : {
                        hints: [
                          {
                            slot: "video" as const,
                            hint: "Add an xAI key to the vault to generate video.",
                          },
                        ],
                      }),
                }}
              />
            }
          />,
        ),
    }),
  ),
  // OB-69d: a pooled Grok source with its Account select (a named account), and the same
  // list open so every option is in a still screenshot.
  {
    name: "settings-capabilities-pooled-account",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          initialTab="settings"
          settings={
            <CapabilitiesPanel
              client={noCapabilities}
              initial={{
                offers: capabilityOffers,
                sourceOffers: capabilitySourceOffers,
                vaultKeys: capabilityVaultKeys,
                selections: {
                  ...capabilitySelections,
                  x_search: {
                    source: {
                      kind: "brain",
                      brainId: "harness:grok:default",
                    },
                    model: "default",
                    accountId: "a-second",
                  },
                },
                allSelections: {
                  ...capabilitySelections,
                  x_search: {
                    source: {
                      kind: "brain",
                      brainId: "harness:grok:default",
                    },
                    model: "default",
                    accountId: "a-second",
                  },
                },
              }}
              initialPooledAccounts={{
                grok: [
                  {
                    runtimeId: "grok",
                    accountId: "default",
                    email: "sarel@example.com",
                    status: "active",
                    disabled: false,
                  },
                  {
                    runtimeId: "grok",
                    accountId: "a-second",
                    email: "work@example.com",
                    status: "active",
                    disabled: false,
                  },
                ],
              }}
              showOptions
            />
          }
        />,
      ),
  },
  // OB-75: each row's Test result sits under its own row. One screen shows a generated
  // image and the Hub's fixed failure sentence, so both a media result and an error row are
  // in the proof. (The bytes are an attachment the Hub serves at /api/attachments/<id>; a
  // static file render shows the typed image box.)
  {
    name: "settings-capabilities-test-results",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          initialTab="settings"
          settings={
            <CapabilitiesPanel
              client={noCapabilities}
              initial={{
                offers: capabilityOffers,
                sourceOffers: capabilitySourceOffers,
                selections: capabilitySelections,
                allSelections: capabilitySelections,
              }}
              initialTests={{
                image: {
                  phase: "ok",
                  output: "Image generated.",
                  attachments: [f.attachment],
                },
                web_search: {
                  phase: "error",
                  message:
                    "This xAI subscription has no credits left. Add an xAI API key to the vault.",
                },
              }}
            />
          }
        />,
      ),
  },
  // OB-78d: the vault-key groups with their recipes and "Set up…" entries (the selects are
  // listboxes here, because a still page cannot open a dropdown), and one saved recipe per
  // status in "Recipes Boss made".
  {
    name: "settings-capabilities-recipes",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          initialTab="settings"
          settings={
            <CapabilitiesPanel
              client={noCapabilities}
              initial={{
                offers: capabilityOffers,
                sourceOffers: capabilitySourceOffers,
                vaultKeys: capabilityVaultKeys,
                selections: capabilitySelections,
                allSelections: capabilitySelections,
              }}
              initialRecipes={capabilityRecipes}
              showOptions
            />
          }
        />,
      ),
  },
];
