/**
 * SV-11: a key is a name and a key, and the Hub works out the rest.
 *
 * Both paths that store an API key (`vault.add`'s `resolveFields` and a chat card through
 * `createVaultAdd`) call {@link detectService} and {@link deriveEnvName}, so the same name
 * and key become the same item whichever way it was added.
 *
 * - **Service by prefix first**, because a key's own prefix is the strongest signal
 *   (`sk-ant-`, `tvly-`, `AIza`). A bare `sk-` is ambiguous: OpenAI, Anthropic, OpenRouter
 *   and DeepSeek all begin with it, so it is deliberately no service's prefix and an
 *   unknown `sk-…` key stays `custom`.
 * - **Then a whole word (or phrase) in the name**, case-insensitive and punctuation-blind:
 *   "My Exa key" matches Exa, "My example key" does not. A name that names more than one
 *   service ("NanoGPT (OpenAI compatible)") names none: catalogue order is not permission
 *   to send a key to the first match (SV-11 review), so the key stays unknown until a
 *   person approves a site.
 * - **The env name is derived, never typed.** The existing `VaultEnvName` rule still
 *   validates the result, so it can't become `PATH` or `LD_PRELOAD`; the person never sees
 *   or types it.
 */
import {
  VAULT_SERVICES,
  VaultEnvName,
  type VaultService,
} from "@bokybot/protocol";

/** The longest `VaultEnvName`; the derived name must fit it before it is checked. */
const MAX_ENV_NAME = 64;

/** A name already ending in one of these keeps it; anything else takes `_KEY`. */
const CREDENTIAL_SUFFIX = /_(KEY|TOKEN|SECRET|PASSWORD|PAT)$/;

/** "Nano-GPT key!" and "nano gpt key" are the same words, padded so a match is whole. */
function wordBoundaryText(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return ` ${words} `;
}

/**
 * The service a key belongs to, from its prefix or the item's name, or `undefined` when
 * neither says. `custom` is never returned: it is the absence of a service.
 */
export function detectService(
  key: string,
  name: string,
): VaultService | undefined {
  // Longest first, so `sk-ant-` wins over any shorter prefix a later service adds. Two
  // services owning the same longest prefix is no answer at all.
  const prefixes = VAULT_SERVICES.flatMap((service) =>
    (service.keyPrefixes ?? []).map((prefix) => ({ service, prefix })),
  ).sort((a, b) => b.prefix.length - a.prefix.length);
  const byPrefix = prefixes.find((entry) => key.startsWith(entry.prefix));
  if (byPrefix !== undefined) {
    const owners = new Set(
      prefixes
        .filter(
          (entry) =>
            entry.prefix.length === byPrefix.prefix.length &&
            key.startsWith(entry.prefix),
        )
        .map((entry) => entry.service.id),
    );
    return owners.size === 1 ? byPrefix.service : undefined;
  }

  const words = wordBoundaryText(name);
  const matched = new Set<VaultService>();
  for (const service of VAULT_SERVICES) {
    for (const keyword of service.keywords ?? []) {
      const needle = wordBoundaryText(keyword);
      if (needle.trim() !== "" && words.includes(needle)) {
        matched.add(service);
        break;
      }
    }
  }
  // "NanoGPT (OpenAI compatible)" names two services, and the key may belong to either:
  // the Hub binds nothing and a person's first-use approval settles it (SV-11 review).
  return matched.size === 1 ? matched.values().next().value : undefined;
}

/** The derived name cut to `MAX_ENV_NAME`, with the credential suffix kept intact. */
function fitEnvName(
  stem: string,
  suffix: string,
  number: number | undefined,
): string {
  const tail = number === undefined ? suffix : `_${number}${suffix}`;
  const room = Math.max(0, MAX_ENV_NAME - tail.length);
  return `${stem.slice(0, room).replace(/_+$/, "")}${tail}`;
}

/**
 * An env name made from an item's name (SV-11): upper-cased, non-alphanumerics to `_`,
 * repeats collapsed, a leading `BOKY_` dropped, a leading letter forced, and a
 * credential suffix kept or appended. Uniqueness is the caller's: pass the names already
 * in use and a `_2`, `_3`, … is inserted before the suffix.
 *
 * The result is checked against `VaultEnvName`, so the one rule that keeps a key out of
 * `PATH`, `LD_PRELOAD` and `NODE_OPTIONS` is still applied to the name the Hub made.
 */
export function deriveEnvName(
  name: string,
  taken: readonly string[] = [],
): string {
  let base = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (base.startsWith("BOKY_")) base = base.slice("BOKY_".length);
  // An all-punctuation name has no letters at all; and a name that begins with a digit
  // still needs to start with a letter to be a valid env name.
  if (base === "") base = "API";
  if (!/^[A-Z]/.test(base)) base = `K_${base}`;

  const matched = base.match(CREDENTIAL_SUFFIX);
  const stem = matched ? base.slice(0, -matched[0].length) : base;
  const suffix = matched ? matched[0] : "_KEY";

  const used = new Set(taken);
  let candidate = fitEnvName(stem, suffix, undefined);
  for (let n = 2; used.has(candidate) && n < 1000; n++) {
    candidate = fitEnvName(stem, suffix, n);
  }
  // The derivation above is meant to satisfy the rule; if a name ever slips past it (an
  // all-underscore stem, say), fail closed to a name the schema accepts rather than
  // storing an env name a command may not use.
  return VaultEnvName.safeParse(candidate).success ? candidate : "API_KEY";
}
