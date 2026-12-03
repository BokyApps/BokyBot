/**
 * Turns a stored `Provider` row into a working `LlmProvider` (H-04, H-24).
 *
 * Secret resolution is the caller's job (H-16 reads `secretRef` from the vault), so the key
 * arrives here as a value and never touches storage or the row. Every refusal is a
 * `ProviderSetupError` naming the rule, never the key or the URL.
 */
import type { Provider } from "@bokybot/protocol";
import {
  AnthropicConfigError,
  type AnthropicOptions,
  AnthropicProvider,
  DEFAULT_ANTHROPIC_BASE_URL,
} from "./anthropic.ts";
import {
  type OpenAiCompatibleOptions,
  OpenAiCompatibleProvider,
  ProviderConfigError,
} from "./openai-compatible.ts";
import type { FetchLike, LlmProvider } from "./types.ts";

export type ProviderSetupCode =
  | "disabled"
  | "unsupported_kind"
  | "unsupported_auth"
  | "missing_base_url"
  | "missing_key"
  | "unexpected_key"
  | "missing_mock"
  | "invalid_config";

export class ProviderSetupError extends Error {
  constructor(
    readonly code: ProviderSetupCode,
    message: string,
  ) {
    super(message);
    this.name = "ProviderSetupError";
  }
}

export interface ProviderDeps {
  /** The plaintext key behind `provider.secretRef`, for `auth: "api_key"`. */
  apiKey?: string | undefined;
  /**
   * What a `kind: "mock"` provider answers with: a P-06 `MockLlm` in tests and e2e. Passed in
   * rather than built here so no testing code ships in the Hub.
   */
  mock?: LlmProvider | undefined;
  fetch?: FetchLike | undefined;
  /** Adapter tuning (timeouts, limits); the URL and key always come from the row. */
  options?:
    | (Omit<OpenAiCompatibleOptions, "baseUrl" | "apiKey" | "fetch"> &
        Omit<AnthropicOptions, "baseUrl" | "apiKey" | "fetch">)
    | undefined;
}

/** Builds the provider for `row`, or throws `ProviderSetupError`. */
export function createLlmProvider(
  row: Provider,
  deps: ProviderDeps = {},
): LlmProvider {
  if (!row.enabled) {
    throw new ProviderSetupError("disabled", "the provider is disabled");
  }
  switch (row.kind) {
    case "mock":
      if (!deps.mock) {
        throw new ProviderSetupError(
          "missing_mock",
          "a mock provider needs a scripted mock",
        );
      }
      return deps.mock;
    case "openai-compatible":
      return openAiCompatible(row, deps);
    case "anthropic":
      return anthropic(row, deps);
    default:
      // Gemini gets a native adapter later (PLAN §4a); until then, say so.
      throw new ProviderSetupError(
        "unsupported_kind",
        `provider kind "${row.kind}" is not supported yet`,
      );
  }
}

function openAiCompatible(row: Provider, deps: ProviderDeps): LlmProvider {
  if (!row.baseUrl) {
    throw new ProviderSetupError(
      "missing_base_url",
      "an openai-compatible provider needs a baseUrl",
    );
  }
  const hasKey = deps.apiKey !== undefined && deps.apiKey !== "";
  switch (row.auth) {
    case "api_key":
      if (!hasKey) {
        throw new ProviderSetupError("missing_key", "the provider needs a key");
      }
      break;
    case "none":
      // A key handed to a keyless provider is a wiring bug; refusing it keeps the key from
      // going to a server the user never meant to give it to.
      if (hasKey) {
        throw new ProviderSetupError(
          "unexpected_key",
          "a provider with auth none must not be given a key",
        );
      }
      break;
    case "oauth":
      // Subscription sign-in is H-17, gated on S-02.
      throw new ProviderSetupError(
        "unsupported_auth",
        "subscription sign-in is not supported yet",
      );
  }
  try {
    return new OpenAiCompatibleProvider({
      ...deps.options,
      baseUrl: row.baseUrl,
      apiKey: hasKey ? deps.apiKey : undefined,
      fetch: deps.fetch,
    });
  } catch (e) {
    if (e instanceof ProviderConfigError) {
      throw new ProviderSetupError("invalid_config", e.message);
    }
    throw e;
  }
}

/** The native Anthropic Messages API adapter (H-24). */
function anthropic(row: Provider, deps: ProviderDeps): LlmProvider {
  // The native API has no keyless mode: even a proxy in front of it authenticates.
  if (row.auth !== "api_key") {
    throw new ProviderSetupError(
      "unsupported_auth",
      row.auth === "oauth"
        ? "subscription sign-in is not supported yet"
        : "an anthropic provider needs an API key",
    );
  }
  if (deps.apiKey === undefined || deps.apiKey === "") {
    throw new ProviderSetupError("missing_key", "the provider needs a key");
  }
  try {
    return new AnthropicProvider({
      ...deps.options,
      baseUrl: row.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL,
      apiKey: deps.apiKey,
      fetch: deps.fetch,
    });
  } catch (e) {
    if (e instanceof AnthropicConfigError) {
      throw new ProviderSetupError("invalid_config", e.message);
    }
    throw e;
  }
}
