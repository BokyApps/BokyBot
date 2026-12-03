/**
 * The model picker's reasoning controls (DF-12): one model with every effort level, and one
 * whose levels leave the saved effort out — so the picker's "not available on this model"
 * correction is in the proof (RF-17 scenario module).
 */
import type { ProviderView } from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { ModelPicker } from "../../src/brains/ModelPicker.tsx";
import { noBots, proofProviders } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

export const reasoningScreens: readonly Screen[] = [
  ...[false, true].map(
    (unavailable): Screen => ({
      name: unavailable
        ? "settings-reasoning-unavailable"
        : "settings-reasoning-luna",
      tab: "settings",
      render: () =>
        renderToStaticMarkup(
          <App
            initialTab="settings"
            settings={
              <section className="flex flex-col gap-4 p-4">
                <h2>ChatGPT bot reasoning</h2>
                <ModelPicker
                  client={noBots}
                  value={{
                    providerId: (proofProviders[0] as ProviderView).id,
                    model: "gpt-6-luna",
                  }}
                  initialProviders={[
                    {
                      ...(proofProviders[0] as ProviderView),
                      name: "ChatGPT (Plus / Pro)",
                      auth: "oauth",
                      subscription: "openai",
                      baseUrl: "https://chatgpt.com/backend-api/codex",
                      models: ["gpt-6-luna"],
                      reasoning: {
                        "gpt-6-luna": unavailable
                          ? { levels: ["low", "high"], default: "high" }
                          : {
                              levels: [
                                "none",
                                "minimal",
                                "low",
                                "medium",
                                "high",
                                "xhigh",
                                "max",
                              ],
                              default: "medium",
                            },
                      },
                    },
                  ]}
                  reasoningEffort="max"
                  onReasoningChange={() => {}}
                  onChange={() => {}}
                />
              </section>
            }
          />,
        ),
    }),
  ),
];
