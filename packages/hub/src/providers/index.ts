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
import {
  ALL_AUDIO_MEDIA_TYPES,
  AUDIO_MEDIA_TYPES,
  type AudioInputCapability,
  type AudioLimits,
  audioDataUrl,
  audioInputFormat,
  base64Audio,
  checkAudio,
  checkRequestAudio,
  codexInputModalities,
  DEFAULT_AUDIO_LIMITS,
  DEFAULT_MAX_AUDIO,
  DEFAULT_MAX_NATIVE_AUDIO_BYTES,
  FULL_AUDIO_INPUT,
  NO_AUDIO_INPUT,
  OPENAI_CHAT_AUDIO_INPUT,
  OPENAI_CHAT_AUDIO_MEDIA_TYPES,
  openRouterInputModalities,
  resolveProviderAudioCapability,
  STDIO_AUDIO_INPUT,
  STDIO_MAX_NATIVE_AUDIO_BYTES,
  supportsAudioClip,
} from "./audio.ts";

export {
  AnthropicConfigError,
  type AnthropicOptions,
  AnthropicProvider,
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_ANTHROPIC_VERSION,
  DEFAULT_MAX_TOKENS,
} from "./anthropic.ts";
export type { SharedBrainUse } from "./brain-spend.ts";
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
  CHAT_CONTEXT_SOFT_CAP,
  CONSERVATIVE_UNKNOWN_CONTEXT_TOKENS,
  type ComputedTurnBudget,
  computeTurnBudget,
  DEFAULT_OUTPUT_TOKENS,
  DEFAULT_UNKNOWN_MODEL_LIMITS,
  estimateToolSchemaTokens,
  extractCatalogLimits,
  extractCatalogModelLimits,
  fitRequestMaxOutputTokens,
  isContextOverflowError,
  knownFamilyLimits,
  MAX_REQUEST_OUTPUT_TOKENS,
  MIN_OUTPUT_RESERVE_TOKENS,
  MIN_REQUEST_OUTPUT_TOKENS,
  type ModelTokenLimits,
  resolveModelLimits,
  TASK_CONTEXT_SOFT_CAP,
} from "./limits.ts";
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
  extractCatalogPricing,
  fallbackPricing,
  isNanoGptUrl,
  isOpenCodeGoUrl,
  isOpenCodeZenUrl,
  isSubscriptionApiProvider,
  type PricingProvider,
  publishesPricing,
} from "./pricing.ts";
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
  LlmAudio,
  LlmErrorCode,
  LlmEvent,
  LlmFinishReason,
  LlmImage,
  LlmMessage,
  LlmMessageReasoning,
  LlmProvider,
  LlmReasoningOrigin,
  LlmReasoningProtocol,
  LlmRequest,
  LlmThinkingBlock,
  LlmToolCall,
  LlmToolCallMalformed,
  LlmToolChoice,
  LlmToolDef,
} from "./types.ts";
export {
  fetchVercelCredits,
  parseVercelCredits,
  VERCEL_CREDITS_MAX_BYTES,
  VERCEL_CREDITS_TIMEOUT_MS,
  VERCEL_TOKEN_PASS_PLUS_MONTHLY_GRANT_USD,
  type VercelCreditsInfo,
  type VercelTokenPassWindow,
} from "./vercel-token-pass.ts";
export {
  DEFAULT_BRIDGE_MAX_CHARS,
  DEFAULT_BRIDGE_MAX_IMAGES,
  DEFAULT_BRIDGE_PROMPT,
  type DescribeInput,
  type DescribeResult,
  describeImages,
} from "./vision.ts";
export {
  NATIVE_WEB_SEARCH_RUNTIMES,
  type NativeWebSearchStatus,
  resolveBotNativeWebSearch,
  shouldUseHubWebSearch,
} from "./web-search.ts";
export {
  ALL_AUDIO_MEDIA_TYPES,
  AUDIO_MEDIA_TYPES,
  type AudioInputCapability,
  type AudioLimits,
  audioDataUrl,
  audioInputFormat,
  base64Audio,
  checkAudio,
  checkRequestAudio,
  codexInputModalities,
  DEFAULT_AUDIO_LIMITS,
  DEFAULT_MAX_AUDIO,
  DEFAULT_MAX_NATIVE_AUDIO_BYTES,
  FULL_AUDIO_INPUT,
  NO_AUDIO_INPUT,
  OPENAI_CHAT_AUDIO_INPUT,
  OPENAI_CHAT_AUDIO_MEDIA_TYPES,
  openRouterInputModalities,
  resolveProviderAudioCapability,
  STDIO_AUDIO_INPUT,
  STDIO_MAX_NATIVE_AUDIO_BYTES,
  supportsAudioClip,
};
