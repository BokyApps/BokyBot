/**
 * The provider layer (H-04, H-24, H-43, H-44): the `LlmProvider` interface the agent loop
 * codes against, one OpenAI-compatible adapter for every server that speaks
 * `/chat/completions`, one native Anthropic adapter for the Messages API, image attachments
 * for both, a vision bridge over any vision-capable provider, one credential pool over
 * several providers, and a factory from a stored `Provider` row (the P-06 mock plugs in
 * through it too).
 *
 *   const llm = createLlmProvider(row, { apiKey: vault.get(userId, row.secretRef) });
 *   for await (const event of llm.stream({ model, messages, tools, signal })) …
 */
export {
  AnthropicConfigError,
  type AnthropicOptions,
  AnthropicProvider,
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_ANTHROPIC_VERSION,
  DEFAULT_MAX_TOKENS,
} from "./anthropic.ts";
export {
  createLlmProvider,
  type ProviderDeps,
  type ProviderSetupCode,
  ProviderSetupError,
} from "./factory.ts";
export {
  classifyAddress,
  classifyHost,
  type HostClass,
  type Lookup,
} from "./hosts.ts";
export {
  base64Image,
  checkImages,
  checkRequestImages,
  DEFAULT_IMAGE_LIMITS,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_IMAGES,
  IMAGE_MEDIA_TYPES,
  type ImageLimits,
} from "./images.ts";
export {
  createProviderService,
  isFreeModel,
  MAX_FALLBACK_MODELS,
  type ProviderService,
  type ProviderServiceOptions,
  type ResolvedProviderModel,
} from "./manage.ts";
export {
  type DeviceAuthorization,
  type DevicePoll,
  type OAuthClient,
  OAuthError,
  type OAuthFailure,
  type OAuthTokens,
  pollDeviceToken,
  refreshTokens,
  startDeviceAuthorization,
} from "./oauth.ts";
export {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_PROVIDER_LIMITS,
  type OpenAiCompatibleOptions,
  OpenAiCompatibleProvider,
  ProviderConfigError,
  type ProviderLimits,
  rateLimitedCode,
  statusCode,
} from "./openai-compatible.ts";
export {
  createPool,
  PoolingProvider,
  type PoolMember,
  type PoolOptions,
} from "./pool.ts";
export {
  type ResponsesOptions,
  ResponsesProvider,
  TokenUnavailableError,
} from "./responses.ts";
export {
  type Availability,
  codexHeaders,
  createSubscriptions,
  DEFAULT_SUBSCRIPTIONS,
  PRESETS,
  REFRESH_EARLY_MS,
  type SignInPoll,
  type SignInStarted,
  SUBSCRIPTIONS,
  type SubscriptionConfig,
  SubscriptionError,
  type SubscriptionPreset,
  type Subscriptions,
  subscriptionOf,
  TOKEN_KIND,
} from "./subscription.ts";
export type {
  FetchLike,
  LlmErrorCode,
  LlmEvent,
  LlmFinishReason,
  LlmImage,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmToolCall,
  LlmToolDef,
} from "./types.ts";
export {
  DEFAULT_BRIDGE_MAX_CHARS,
  DEFAULT_BRIDGE_MAX_IMAGES,
  DEFAULT_BRIDGE_PROMPT,
  type DescribeInput,
  type DescribeResult,
  describeImages,
} from "./vision.ts";
