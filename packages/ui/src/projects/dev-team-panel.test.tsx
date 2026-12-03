/**
 * U-35's Project Mode section, rendered from props. There is no DOM runner in this package
 * (everything is `renderToStaticMarkup`), so this covers what the markup and the pure
 * helpers say: the five roles are there, a saved pick is selected, only enabled providers
 * are offered, and the H-69 rule (worker tiers must use two distinct models) blocks a save
 * with its reason.
 */
import { describe, expect, test } from "bun:test";
import type { DevTeam, ModelRef, ProviderView } from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { authApi } from "../settings/auth-api.ts";
import {
  type DevTeamClient,
  DevTeamPanel,
  modelForProvider,
  modelOptions,
  teamProblem,
  toTeam,
} from "./DevTeamPanel.tsx";

const api = authApi({ fetch: () => new Promise<never>(() => {}) });
const never = () => new Promise<never>(() => {});

const client: DevTeamClient = {
  devTeamGet: never,
  devTeamSet: never,
  providerList: never,
};

const provider = (over: Partial<ProviderView> = {}): ProviderView => ({
  id: "prv_proof000001" as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  auth: "api_key",
  models: ["claude-opus", "deepseek-chat"],
  enabled: true,
  createdAt: 1_791_000_000_000,
  mine: true,
  hasKey: true,
  ...over,
});

const high: ModelRef = {
  providerId: "prv_proof000001" as ProviderView["id"],
  model: "claude-opus",
};
const medium: ModelRef = {
  providerId: "prv_proof000001" as ProviderView["id"],
  model: "deepseek-chat",
};
const orchestrator: ModelRef = {
  providerId: "prv_proof000001" as ProviderView["id"],
  model: "jev",
};

const saved: DevTeam = {
  tiers: { high, medium, low: high },
  orchestrator,
};

function panel(props: Partial<Parameters<typeof DevTeamPanel>[0]> = {}) {
  return renderToStaticMarkup(
    <DevTeamPanel
      client={client}
      api={api}
      totp={false}
      initialTeam={null}
      initialProviders={[provider()]}
      {...props}
    />,
  );
}

describe("the Project Mode section", () => {
  test("names every role and offers a save, with no per-project caps", () => {
    const html = panel();
    expect(html).toContain("Project Mode");
    for (const role of ["High", "Medium", "Low", "Trivial", "Orchestrator"])
      expect(html).toContain(role);
    expect(html).toContain("Save dev team");
    // The caps moved to each project's screen (P-11's project.setLimits), not here.
    expect(html).not.toContain("Token cap");
    expect(html).not.toContain("Cards at once");
  });

  test("a saved team's picks are the selected options", () => {
    const html = panel({ initialTeam: saved });
    expect(html).toContain(
      '<option value="claude-opus" selected="">claude-opus</option>',
    );
    expect(html).toContain(
      '<option value="deepseek-chat" selected="">deepseek-chat</option>',
    );
    expect(html).toContain('<option value="jev" selected="">jev</option>');
  });

  test("only an enabled provider is offered; a dark one appears nowhere", () => {
    const html = panel({
      initialProviders: [
        provider(),
        provider({
          id: "prv_proof000002" as ProviderView["id"],
          name: "Off provider",
          enabled: false,
        }),
      ],
    });
    expect(html).toContain("OpenRouter");
    expect(html).not.toContain("Off provider");
  });

  test("an enabled provider with no models is not offered", () => {
    const html = panel({
      initialProviders: [
        provider(),
        provider({
          id: "prv_proof000003" as ProviderView["id"],
          name: "Not tested",
          enabled: true,
          models: [],
        }),
      ],
    });
    expect(html).toContain("OpenRouter");
    expect(html).not.toContain("Not tested");
  });

  test("a saved pick on a since-disabled provider stays selected, not blank", () => {
    const dark = provider({
      id: "prv_proof000002" as ProviderView["id"],
      name: "Retired",
      enabled: false,
    });
    const old: ModelRef = { providerId: dark.id, model: "old-model" };
    const html = panel({
      initialTeam: { tiers: { high: old, medium, low: medium }, orchestrator },
      initialProviders: [provider(), dark],
    });
    expect(html).toContain(
      '<option value="prv_proof000002" selected="">Retired</option>',
    );
    expect(html).toContain(
      '<option value="old-model" selected="">old-model</option>',
    );
  });

  test("a saved pick whose provider is gone keeps its id and model selected, not blank", () => {
    const gone: ModelRef = {
      providerId: "prv_proof000009" as ProviderView["id"],
      model: "retired-model",
    };
    const html = panel({
      initialTeam: {
        tiers: { high: gone, medium, low: medium },
        orchestrator,
      },
      // The saved team names a provider the Hub no longer lists at all.
      initialProviders: [provider()],
    });
    expect(html).toContain(
      '<option value="prv_proof000009" selected="">Unavailable provider (prv_proof000009)</option>',
    );
    expect(html).toContain(
      '<option value="retired-model" selected="">retired-model</option>',
    );
  });

  test("with no provider that can run, it says how to fix that instead of an empty form", () => {
    const html = panel({ initialProviders: [] });
    expect(html).toContain("No provider is ready to run a project");
    // No tier picker is offered when there is nothing to pick.
    expect(html).not.toContain('aria-label="High provider"');
    expect(html).not.toContain("Orchestrator");
  });

  test("while the providers are still being read, the save is disabled", () => {
    // No `initialProviders`: the read is in flight, so the panel must not offer a live Save
    // behind a "Reading your providers…" placeholder (review #89, finding 1).
    const html = renderToStaticMarkup(
      <DevTeamPanel
        client={client}
        api={api}
        totp={false}
        initialTeam={saved}
      />,
    );
    expect(html).toContain("Reading your providers…");
    expect(html).toContain('disabled=""');
  });
});

describe("the save rule (H-69)", () => {
  test("a team whose worker tiers share one model is blocked, with the reason", () => {
    const one = { high, medium: high, low: high };
    expect(teamProblem(one, orchestrator)).toContain(
      "at least two different models",
    );
  });

  test("two distinct worker models are enough, however they are spread", () => {
    expect(
      teamProblem({ high, medium, low: high }, orchestrator),
    ).toBeUndefined();
    expect(teamProblem({ high, medium }, undefined)).toContain(
      "high, medium and low tiers and the orchestrator",
    );
  });

  test("the same model id behind two providers is one model, still blocked", () => {
    // "Two distinct models" is the model, not the route (review #89, finding 2): the same
    // model via another provider would share the writer's blind spots.
    const other: ModelRef = {
      providerId: "prv_proof000002" as ProviderView["id"],
      model: high.model,
    };
    expect(
      teamProblem({ high, medium: other, low: high }, orchestrator),
    ).toContain("at least two different models");
  });

  test("the form becomes a wire team once every required role is picked", () => {
    expect(toTeam({ high, medium, low: high }, orchestrator)).toEqual({
      tiers: { high, medium, low: high },
      orchestrator,
    });
    expect(toTeam({ high, medium }, orchestrator)).toBeUndefined();
  });

  test("a model option list keeps a picked model the provider no longer lists", () => {
    const p = provider({ models: ["deepseek-chat"] });
    expect(modelOptions(p, high)).toEqual(["deepseek-chat", "claude-opus"]);
    expect(modelOptions(p, undefined)).toEqual(["deepseek-chat"]);
    expect(modelOptions(undefined, high)).toEqual([]);
  });

  test("changing provider keeps the model when the new provider also lists it", () => {
    // Review #89, finding 3: a switch must not silently drop a still-valid pick.
    const bothId = "prv_both" as ProviderView["id"];
    const both = provider({ id: bothId, models: ["claude-opus", "glm-5.3"] });
    expect(modelForProvider(both, high)).toEqual({
      providerId: bothId,
      model: "claude-opus",
    });
    const otherId = "prv_other" as ProviderView["id"];
    const other = provider({ id: otherId, models: ["glm-5.3"] });
    expect(modelForProvider(other, high)).toEqual({
      providerId: otherId,
      model: "glm-5.3",
    });
    const none = provider({ id: "prv_none" as ProviderView["id"], models: [] });
    expect(modelForProvider(none, high)).toBeUndefined();
  });
});
