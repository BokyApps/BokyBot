/**
 * The provider-neutral streaming interface the agent loop (H-05) codes against.
 *
 * P-06 defined it beside the mock, in `@bokybot/protocol/testing`, so the Hub only names it
 * here: one place for the rest of the Hub to import from, and type-only, so no testing code
 * ships in the Hub. If it ever moves into `packages/protocol/src`, only this file changes.
 */
import type { mockLlm } from "@bokybot/protocol/testing";

export type LlmProvider = mockLlm.LlmProvider;
export type LlmRequest = mockLlm.LlmRequest;
export type LlmEvent = mockLlm.LlmEvent;
export type LlmMessage = mockLlm.LlmMessage;
export type LlmToolCall = mockLlm.LlmToolCall;
export type LlmToolCallMalformed = mockLlm.LlmToolCallMalformed;
export type LlmToolDef = mockLlm.LlmToolDef;
export type LlmToolChoice = mockLlm.LlmToolChoice;
export type LlmFinishReason = mockLlm.LlmFinishReason;
export type LlmImage = mockLlm.LlmImage;
export type LlmAudio = mockLlm.LlmAudio;
export type LlmErrorCode = mockLlm.LlmErrorCode;
export type LlmThinkingBlock = mockLlm.LlmThinkingBlock;
export type LlmReasoningProtocol = mockLlm.LlmReasoningProtocol;
export type LlmReasoningOrigin = mockLlm.LlmReasoningOrigin;
export type LlmMessageReasoning = mockLlm.LlmMessageReasoning;

/** The slice of `fetch` a provider uses. Injected so tests never touch the network. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
