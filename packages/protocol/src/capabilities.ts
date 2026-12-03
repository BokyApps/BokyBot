import { z } from "zod";
import { hasControlChars, LIMITS } from "./common.ts";
import { AttachmentId, ProviderId } from "./ids.ts";
import { ModelFilter } from "./model-filter.ts";
import { SecretHandle } from "./secret-primitives.ts";

export const CapabilitySlot = z.enum([
  "stt",
  "tts",
  "image",
  "video",
  "x_search",
  "web_search",
]);
export type CapabilitySlot = z.infer<typeof CapabilitySlot>;
const label = z
  .string()
  .min(1)
  .max(LIMITS.name)
  .refine((s) => !hasControlChars(s));

/**
 * OB-69: what a capability selection names. A provider is an API row; a brain is one
 * harness login (`BrainView.id`, `harness:<runtime>:<accountId>`); a vault item is an API
 * key the Secret Vault holds. The Hub fills in the endpoint, header and model behind the
 * scenes, so none of them is ever part of this value.
 */
export const CapabilitySource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("provider"), providerId: ProviderId }),
  z.object({
    kind: z.literal("brain"),
    /** `harness:<RuntimeId>:<BrainAccountId>`. */
    brainId: z.string().min(1).max(160),
  }),
  z.object({ kind: z.literal("vault"), itemId: SecretHandle }),
  /**
   * OB-78a: a recipe (`bokybot.recipe/1`) run with one vault API key. The recipe is a fixed
   * document in the Hub's own catalogue; the key stays in the vault and is read only for
   * the call, and only when every host the recipe names is tied to that key.
   */
  z.object({
    kind: z.literal("recipe"),
    /** The Hub's recipe id (`nanogpt-images`, or `rcp_…` for one Boss saved). */
    recipeId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, "a recipe id"),
    /** The vault API key the recipe runs with. */
    vaultItemId: SecretHandle,
  }),
]);
export type CapabilitySource = z.infer<typeof CapabilitySource>;

/**
 * OB-69d: a Hub account id (`BrainAccountId`) or `"pool"`. Kept local because
 * `domain.ts` imports this module; the shape is the same one `BrainAccountId` checks.
 */
const AccountId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "account id");

/** A source as a stable string: a select's `value`, and the UI's option key. */
export function capabilitySourceKey(source: CapabilitySource): string {
  switch (source.kind) {
    case "provider":
      return `provider:${source.providerId}`;
    case "brain":
      return `brain:${source.brainId}`;
    case "vault":
      return `vault:${source.itemId}`;
    case "recipe":
      return `recipe:${source.recipeId}:${source.vaultItemId}`;
  }
}

/** A selection's source, including a pre-OB-69 selection that names only a provider. */
export function capabilitySelectionSource(
  selection: Pick<CapabilitySelection, "source" | "providerId">,
): CapabilitySource | undefined {
  if (selection.source) return selection.source;
  return selection.providerId
    ? { kind: "provider", providerId: selection.providerId }
    : undefined;
}

export const CapabilitySelection = z
  .object({
    /**
     * OB-69: the source. Kept optional so a pre-OB-69 `{providerId, model}` keeps parsing;
     * the refinement below requires one of the two.
     */
    source: CapabilitySource.optional(),
    /** The provider source's id, kept for old clients. */
    providerId: ProviderId.optional(),
    model: label,
    /**
     * OB-69d: which pooled account serves a brain source. A `BrainAccountId` pins one of
     * the runtime's pooled accounts; `"pool"` (or absent) lets the pool choose. It is
     * never a credential, a proxy file name or an email, and it only applies to a brain.
     */
    accountId: AccountId.optional(),
    // Options are labels such as voice/language, never credentials or arbitrary JSON.
    options: z
      .record(label, label)
      .refine((o) => Object.keys(o).length <= 16)
      .optional(),
  })
  .superRefine((selection, ctx) => {
    if (!selection.source && !selection.providerId) {
      ctx.addIssue({
        code: "custom",
        path: ["source"],
        message: "a capability selection needs a source",
      });
      return;
    }
    if (
      selection.source?.kind === "provider" &&
      selection.providerId !== undefined &&
      selection.providerId !== selection.source.providerId
    )
      ctx.addIssue({
        code: "custom",
        path: ["providerId"],
        message: "providerId disagrees with the source",
      });
    // OB-69d: only a brain goes through the subscription pool, so only a brain takes a pin.
    if (selection.accountId !== undefined && selection.source?.kind !== "brain")
      ctx.addIssue({
        code: "custom",
        path: ["accountId"],
        message: "only a brain source names a pooled account",
      });
  });
export type CapabilitySelection = z.infer<typeof CapabilitySelection>;
export const CapabilitySelections = z.object({
  stt: CapabilitySelection.optional(),
  tts: CapabilitySelection.optional(),
  image: CapabilitySelection.optional(),
  video: CapabilitySelection.optional(),
  x_search: CapabilitySelection.optional(),
  web_search: CapabilitySelection.optional(),
});
export type CapabilitySelections = z.infer<typeof CapabilitySelections>;

export const CapabilityOffer = z.object({
  modelFilter: ModelFilter.optional(),
  slot: CapabilitySlot,
  /** The provider source's id. Absent for a brain or vault offer. */
  providerId: ProviderId.optional(),
  /** Kept for old clients; the same text as `label`. */
  providerName: label.optional(),
  models: z.array(label).max(1024),
  /** OB-69: the source a selection names. Absent on a pre-OB-69 offer reader. */
  source: CapabilitySource.optional(),
  /** OB-69: the select's text ("Codex · ChatGPT sub", "OpenAI key 'Work'"). */
  label: label.optional(),
  /** OB-69: a limit in plain words, never a credential or an endpoint. */
  note: label.optional(),
  /** OB-69: false only for a source shown but not able to serve now. */
  available: z.boolean().optional(),
  /**
   * OB-78a: a recipe names a host this key is not tied to yet. It is shown so a person can
   * ask Boss to approve it (OB-78c/d); running it refuses and sends nothing.
   */
  needsApproval: z.boolean().optional(),
});
export type CapabilityOffer = z.infer<typeof CapabilityOffer>;

/**
 * OB-78d: one active vault API key, so the Capabilities screen can group its offers under
 * the key's name and offer "Set up <service> for <capability>…" when no recipe serves that
 * slot yet. Never a value, an endpoint or a header.
 */
export const CapabilityVaultKey = z
  .object({
    itemId: SecretHandle,
    /** The select's group heading: `NanoGPT key "Work"`. */
    label,
    /** The name a sentence uses: `NanoGPT`, or a custom key's own name. */
    serviceName: label,
    /** The vault catalogue id, when the key names a known service (`custom` included). */
    service: z
      .string()
      .regex(/^[a-z0-9-]{1,32}$/)
      .optional(),
  })
  .strict();
export type CapabilityVaultKey = z.infer<typeof CapabilityVaultKey>;

/** OB-69: what would enable a slot that has no offer, in a person's words. */
export const CapabilityHint = z.object({
  slot: CapabilitySlot,
  hint: label,
});
export type CapabilityHint = z.infer<typeof CapabilityHint>;

export const CapabilityInput = z
  .object({
    text: z.string().min(1).max(16000).optional(),
    attachmentId: AttachmentId.optional(),
  })
  .refine(
    (i) => i.text !== undefined || i.attachmentId !== undefined,
    "text or an attachment is required",
  );
