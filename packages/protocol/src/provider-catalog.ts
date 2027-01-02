/**
 * The providers the "Add provider" screen offers (H-46, Sarel's list of 2026-10-10), so adding
 * one is: pick it, paste a key (or sign in), done. The Hub and the UI read the same list.
 *
 * Nothing here is trusted by the Hub: a preset only fills in what the user would otherwise type
 * into `provider.add`, which checks the address and the key as it always does (H-16). Addresses
 * were checked against each provider's docs on 2026-10-10; providers move them, so `Custom`
 * stays for anything that changed or isn't listed.
 */

import type { SubscriptionName } from "./domain.ts";

export type ProviderPresetAuth =
  /** Paste an API key. */
  | "api_key"
  /** No key: a server on your own network (Ollama). */
  | "none"
  /** Sign in with a subscription (H-17); no key. */
  | "subscription";

export interface ProviderPreset {
  /** Stable id, for the UI's icons and tests. */
  id: string;
  label: string;
  /** One line for the picker. */
  description: string;
  auth: ProviderPresetAuth;
  /** For `api_key` and `none`: what `provider.add` gets as `kind`. */
  kind?: "openai-compatible" | "anthropic";
  /** For `api_key` and `none`: the API root. Absent for `anthropic` (its default) and `custom`. */
  baseUrl?: string;
  /** The user may change the address (a local server, a custom one). */
  baseUrlEditable?: boolean;
  /** The address is on the user's own network: `provider.add` needs `allowPrivateHost`. */
  privateHost?: boolean;
  /** For `subscription`: which sign-in (`provider.signIn`). */
  subscription?: SubscriptionName;
  /** Where to get a key, or how to set it up. */
  keyUrl?: string;
  /** Something the user should know before adding it. */
  note?: string;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "grok",
    label: "Grok (SuperGrok / X Premium)",
    description: "Sign in with your Grok subscription.",
    auth: "subscription",
    subscription: "xai",
    note: "Some SuperGrok plans are refused after signing in; an xAI API key works then.",
  },
  {
    id: "xai",
    label: "xAI API",
    description: "Grok models with an xAI API key.",
    auth: "api_key",
    kind: "openai-compatible",
    baseUrl: "https://api.x.ai/v1",
    keyUrl: "https://console.x.ai",
  },
  {
    id: "chatgpt",
    label: "ChatGPT (Plus / Pro)",
    description: "Sign in with your ChatGPT subscription.",
    auth: "subscription",
    subscription: "openai",
  },
  {
    id: "opencode-go",
    label: "OpenCode Go",
    description: "OpenCode's low-cost subscription for open models.",
    auth: "api_key",
    kind: "openai-compatible",
    baseUrl: "https://opencode.ai/zen/go/v1",
    keyUrl: "https://opencode.ai/auth",
  },
  {
    id: "opencode-zen",
    label: "OpenCode Zen",
    description: "OpenCode's pay-as-you-go model gateway.",
    auth: "api_key",
    kind: "openai-compatible",
    baseUrl: "https://opencode.ai/zen/v1",
    keyUrl: "https://opencode.ai/auth",
    note: "GPT and Claude models there use other APIs; the rest work.",
  },
  {
    id: "commandcode",
    label: "Command Code",
    description: "Command Code's provider API.",
    auth: "api_key",
    kind: "openai-compatible",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    keyUrl: "https://commandcode.ai",
    note: "Claude models there use another API; the rest work.",
  },
  {
    id: "nanogpt",
    label: "NanoGPT",
    description: "Many models, pay per use.",
    auth: "api_key",
    kind: "openai-compatible",
    baseUrl: "https://nano-gpt.com/api/v1",
    keyUrl: "https://nano-gpt.com/api",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    description: "Hundreds of models behind one key.",
    auth: "api_key",
    kind: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    keyUrl: "https://openrouter.ai/keys",
  },
  {
    id: "vercel-ai-gateway",
    label: "Vercel AI Gateway",
    description:
      "Unified API gateway for hundreds of models, or your Vercel Token Pass subscription.",
    auth: "api_key",
    kind: "openai-compatible",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    keyUrl: "https://vercel.com/dashboard/ai-gateway",
  },
  {
    id: "ollama-local",
    label: "Ollama (on your network)",
    description: "Models running on one of your own machines.",
    auth: "none",
    kind: "openai-compatible",
    // The Hub runs in Docker: this name is the machine running it (deploy/docker-compose.yml).
    baseUrl: "http://host.docker.internal:11434/v1",
    baseUrlEditable: true,
    privateHost: true,
    note: "Ollama must listen beyond localhost (OLLAMA_HOST=0.0.0.0). On another machine, use its address.",
  },
  {
    // Voice dictation: a private, keyless speech-to-text server (Speaches, whisper.cpp's
    // server, or a Parakeet build) that speaks OpenAI's /v1/audio/transcriptions.
    id: "speaches-local",
    label: "Local Whisper / Speaches (Private)",
    description:
      "Private speech-to-text for mic dictation and fallback transcription on non-audio brains.",
    auth: "none",
    kind: "openai-compatible",
    baseUrl: "http://127.0.0.1:8000/v1",
    baseUrlEditable: true,
    privateHost: true,
    keyUrl: "https://speaches.ai",
    note: "Download a model first (e.g. Systran/faster-whisper-small.en or parakeet-tdt-0.6b-v3), then pick it for Speech to text in Capabilities. Idle models unload after a few minutes, so the first dictation after a pause is slower. From a Hub in Docker, use host.docker.internal instead of 127.0.0.1.",
  },
  {
    id: "ollama-cloud",
    label: "Ollama Cloud",
    description: "Ollama's hosted models.",
    auth: "api_key",
    kind: "openai-compatible",
    baseUrl: "https://ollama.com/v1",
    keyUrl: "https://ollama.com/settings/keys",
  },
  {
    id: "anthropic",
    label: "Anthropic API",
    description: "Claude models with an Anthropic API key.",
    auth: "api_key",
    kind: "anthropic",
    keyUrl: "https://console.anthropic.com/settings/keys",
  },
  {
    id: "google",
    label: "Google Gemini API",
    description: "Gemini models with a Google AI Studio key.",
    auth: "api_key",
    kind: "openai-compatible",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyUrl: "https://aistudio.google.com/app/apikey",
  },
  {
    id: "custom",
    label: "Custom",
    description: "Any OpenAI-compatible API.",
    auth: "api_key",
    kind: "openai-compatible",
    baseUrlEditable: true,
  },
];
