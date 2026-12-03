/**
 * OB-78a: offers for recipes, and the rule that decides which key a recipe may run with.
 *
 * A recipe is offered once per vault API key whose service it belongs to (or, for a
 * `custom` recipe, whose hosts the key already carries). An offer whose recipe names a
 * host the key is not tied to is shown with `needsApproval` and `available: false`: the
 * UI (OB-78d) asks a person to approve that one host, and a run before then refuses
 * without sending anything.
 */
import {
  type CapabilityOffer,
  LIMITS,
  type Recipe,
  type VaultItem,
  vaultService,
} from "@bokybot/protocol";
import { cleanUntrusted } from "../../agent/untrusted.ts";
import {
  type RecipeEntry,
  recipeNeedsApprovalSentence,
  recipeOfferModels,
  untiedRecipeHosts,
} from "./engine.ts";

export type { RecipeEntry };

/** Whether a recipe belongs to a key's service and may be shown under it. */
export function recipeFitsItem(
  recipe: Recipe,
  item: Pick<VaultItem, "service" | "hosts">,
): boolean {
  if (!item.service) return false;
  // A `custom` key has no catalogue hosts: the recipe may be shown only when the key
  // already names every host it would call (so "matching hosts" means all of them).
  if (recipe.service === "custom")
    return untiedRecipeHosts(recipe, item.hosts ?? []).length === 0;
  return recipe.service === item.service;
}

/** What a run calls the source: `NanoGPT · NanoGPT images`. */
export function recipeLabel(item: VaultItem, recipe: Recipe): string {
  const service = vaultService(item.service ?? "")?.name ?? "Vault";
  return cleanUntrusted(`${service} · ${recipe.name}`).slice(0, LIMITS.name);
}

/**
 * OB-78d: the select's text inside the key's own group, so it is just the recipe's name
 * (`NanoGPT images`); the group heading already says whose key it runs with.
 */
export function recipeOfferLabel(recipe: Recipe): string {
  return cleanUntrusted(recipe.name).slice(0, LIMITS.name);
}

/** The recipe offers for a set of vault items, grouped under each key by the source. */
export function recipeOffers(
  entries: readonly RecipeEntry[],
  items: readonly VaultItem[],
): CapabilityOffer[] {
  const offers: CapabilityOffer[] = [];
  for (const item of items) {
    if (item.type !== "api_key" || item.status !== "active" || !item.service)
      continue;
    for (const entry of entries) {
      const recipe = entry.recipe;
      if (!recipeFitsItem(recipe, item)) continue;
      const untied = untiedRecipeHosts(recipe, item.hosts ?? []);
      const label = recipeOfferLabel(recipe);
      // OB-78c: a recipe real use found broken stays visible so a person knows what
      // stopped and can ask Boss to fix it, but it is never run (the resolver refuses).
      const broken = entry.status === "broken";
      const note = broken
        ? "Stopped working — ask Boss to fix it."
        : untied.length > 0
          ? recipeNeedsApprovalSentence(untied)
          : item.bots === "all"
            ? undefined
            : "Only the bots allowed on this key can use it.";
      offers.push({
        slot: recipe.slot,
        source: {
          kind: "recipe",
          recipeId: entry.id,
          vaultItemId: item.id,
        },
        label,
        providerName: label,
        models: recipeOfferModels(recipe),
        ...(broken
          ? { available: false }
          : untied.length > 0
            ? { available: false, needsApproval: true }
            : {}),
        ...(note === undefined ? {} : { note }),
      });
    }
  }
  return offers;
}
