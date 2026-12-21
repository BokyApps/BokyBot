import type { Provider } from "@bokybot/protocol";
import {
  AnthropicConfigError,
  type AnthropicOptions,
  AnthropicProvider,
  DEFAULT_ANTHROPIC_BASE_URL,
} from "./anthropic.ts";
import {
  isOpenRouterProvider,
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
  apiKey?: string | undefined;
  mock?: LlmProvider | undefined;
  fetch?: FetchLike | undefined;
  options?:
    | (Omit<OpenAiCompatibleOptions, "baseUrl" | "apiKey" | "fetch"> &
        Omit<AnthropicOptions, "baseUrl" | "apiKey" | "fetch">)
    | undefined;
}

export function createLlmProvider(
  row: Provider,
  deps: ProviderDeps = {},
): LlmProvider {
  if (!row.enabled)
    throw new ProviderSetupError("disabled", "the provider is disabled");
  if (row.kind === "mock") {
    if (!deps.mock)
      throw new ProviderSetupError(
        "missing_mock",
        "a mock provider needs a scripted mock",
      );
    return deps.mock;
  }
  if (row.kind !== "openai-compatible" && row.kind !== "anthropic") {
    throw new ProviderSetupError(
      "unsupported_kind",
      `provider kind "${row.kind}" is not supported yet`,
    );
  }
  if (row.auth === "oauth") {
    throw new ProviderSetupError(
      "unsupported_auth",
      "subscription sign-in is not supported yet",
    );
  }
  const hasKey = deps.apiKey !== undefined && deps.apiKey !== "";
  try {
    if (row.kind === "anthropic") {
      if (row.auth !== "api_key")
        throw new ProviderSetupError(
          "unsupported_auth",
          "an anthropic provider needs an API key",
        );
      if (!hasKey)
        throw new ProviderSetupError("missing_key", "the provider needs a key");
      return new AnthropicProvider({
        ...deps.options,
        baseUrl: row.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL,
        apiKey: deps.apiKey as string,
        fetch: deps.fetch,
      });
    }
    if (!row.baseUrl)
      throw new ProviderSetupError(
        "missing_base_url",
        "an openai-compatible provider needs a baseUrl",
      );
    if (row.auth === "api_key" && !hasKey)
      throw new ProviderSetupError("missing_key", "the provider needs a key");
    if (row.auth === "none" && hasKey)
      throw new ProviderSetupError(
        "unexpected_key",
        "a provider with auth none must not be given a key",
      );
    return new OpenAiCompatibleProvider({
      isOpenRouter: isOpenRouterProvider(row, hasKey ? deps.apiKey : undefined),
      ...deps.options,
      baseUrl: row.baseUrl,
      apiKey: hasKey ? deps.apiKey : undefined,
      fetch: deps.fetch,
    });
  } catch (e) {
    if (e instanceof ProviderConfigError || e instanceof AnthropicConfigError)
      throw new ProviderSetupError("invalid_config", e.message);
    throw e;
  }
}
