/**
 * SV-11: the shared detection that turns a name and a key into an item's service and
 * environment name. The two storage paths (`resolveFields` and the chat card) both use
 * these functions, and `vault-items/service.test.ts` pins the stored result.
 */
import { describe, expect, test } from "bun:test";
import { VaultEnvName } from "@bokybot/protocol";
import { deriveEnvName, detectService } from "./detect.ts";

describe("SV-11: detecting a key's service", () => {
  test("a key's own prefix names the service, before the name is read", () => {
    expect(detectService("sk-ant-api03-abc", "My key")?.id).toBe("anthropic");
    expect(detectService("sk-or-v1-abc", "My key")?.id).toBe("openrouter");
    expect(detectService("tvly-abc", "My key")?.id).toBe("tavily");
    expect(detectService("gsk_abc", "My key")?.id).toBe("groq");
    expect(detectService("pplx-abc", "My key")?.id).toBe("perplexity");
    expect(detectService("hf_abc", "My key")?.id).toBe("huggingface");
    expect(detectService("ghp_abc", "My key")?.id).toBe("github");
    expect(detectService("github_pat_abc", "My key")?.id).toBe("github");
    expect(detectService("AIzaSyAbc", "My key")?.id).toBe("google-ai");
    expect(detectService("xai-abc", "My key")?.id).toBe("xai");
  });

  test("a prefix beats a name that says another service", () => {
    expect(detectService("sk-ant-abc", "my openai key")?.id).toBe("anthropic");
  });

  test("a whole word in the name names the service, case-insensitive", () => {
    expect(detectService("abc", "NanoGPT")?.id).toBe("nanogpt");
    expect(detectService("abc", "nano gpt key")?.id).toBe("nanogpt");
    expect(detectService("abc", "My Nano-GPT key")?.id).toBe("nanogpt");
    expect(detectService("abc", "GROK personal")?.id).toBe("xai");
    expect(detectService("abc", "My OpenRouter key")?.id).toBe("openrouter");
    expect(detectService("abc", "DeepSeek")?.id).toBe("deepseek");
    expect(detectService("abc", "my gemini thing")?.id).toBe("google-ai");
    expect(detectService("abc", "Hugging Face token")?.id).toBe("huggingface");
  });

  test("a word inside another word is not a match", () => {
    // "example" contains "exa" and "bravery" contains "brave": neither is a service named.
    expect(detectService("abc", "my example key")).toBeUndefined();
    expect(detectService("abc", "bravery")).toBeUndefined();
  });

  test("a bare sk- key is ambiguous, and no name keyword means unknown", () => {
    expect(detectService("sk-abc", "my key")).toBeUndefined();
    expect(detectService("sk-proj-abc", "my key")?.id).toBe("openai");
    expect(detectService("sk-abc", "my chatgpt key")?.id).toBe("openai");
  });

  test("a name naming two services names neither, so nothing is bound (SV-11 review)", () => {
    // A plausible name for an OpenAI-compatible provider: the catalogue's order must not
    // decide that its key may go to api.openai.com.
    expect(
      detectService("sk-abc", "NanoGPT (OpenAI compatible)"),
    ).toBeUndefined();
    expect(
      detectService("abc", "My OpenRouter and Anthropic key"),
    ).toBeUndefined();
    // A key prefix still settles it, because the value is the strongest signal.
    expect(detectService("sk-ant-abc", "NanoGPT (OpenAI compatible)")?.id).toBe(
      "anthropic",
    );
  });
});

describe("SV-11: deriving an env name", () => {
  test("spaces and punctuation become underscores", () => {
    expect(deriveEnvName("My API key")).toBe("MY_API_KEY");
    expect(deriveEnvName("nano-gpt (personal)!")).toBe("NANO_GPT_PERSONAL_KEY");
    expect(deriveEnvName("  **groq**  ")).toBe("GROQ_KEY");
  });

  test("a name that changes what a command runs becomes harmless", () => {
    expect(deriveEnvName("PATH")).toBe("PATH_KEY");
    expect(deriveEnvName("LD_PRELOAD")).toBe("LD_PRELOAD_KEY");
    expect(deriveEnvName("NODE_OPTIONS")).toBe("NODE_OPTIONS_KEY");
    expect(deriveEnvName("BASH_ENV")).toBe("BASH_ENV_KEY");
  });

  test("a leading BOKY_ is dropped, and the result is never under BOKY_", () => {
    expect(deriveEnvName("BOKY_SECRET")).toBe("SECRET_KEY");
    expect(deriveEnvName("BOKY_MY_KEY")).toBe("MY_KEY");
  });

  test("a credential suffix is kept, and a missing one is added", () => {
    expect(deriveEnvName("My TOKEN")).toBe("MY_TOKEN");
    expect(deriveEnvName("db password")).toBe("DB_PASSWORD");
    expect(deriveEnvName("github pat")).toBe("GITHUB_PAT");
    expect(deriveEnvName("eleven key")).toBe("ELEVEN_KEY");
  });

  test("a name beginning with a digit still starts with a letter", () => {
    expect(deriveEnvName("1password")).toBe("K_1PASSWORD_KEY");
  });

  test("a name already in use takes _2, then _3, before the suffix", () => {
    expect(deriveEnvName("My key", ["MY_KEY"])).toBe("MY_2_KEY");
    expect(deriveEnvName("My key", ["MY_KEY", "MY_2_KEY"])).toBe("MY_3_KEY");
  });

  test("the result fits 64 characters and keeps its credential suffix", () => {
    const long = "a".repeat(200);
    const derived = deriveEnvName(long);
    expect(derived.length).toBeLessThanOrEqual(64);
    expect(derived.endsWith("_KEY")).toBe(true);
    expect(VaultEnvName.safeParse(derived).success).toBe(true);

    const unique = deriveEnvName(long, [derived]);
    expect(unique.length).toBeLessThanOrEqual(64);
    expect(VaultEnvName.safeParse(unique).success).toBe(true);
    expect(unique).not.toBe(derived);
  });

  test("every derived name passes the rule that keeps a key out of PATH", () => {
    for (const name of [
      "My API key",
      "PATH",
      "LD_PRELOAD",
      "!!!",
      "BOKY_VAULT_KEY",
      "1password",
      "x".repeat(500),
    ]) {
      expect(VaultEnvName.safeParse(deriveEnvName(name)).success).toBe(true);
    }
  });
});
