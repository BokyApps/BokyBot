import {
  type AttachmentMediaType,
  type Bot,
  type CapabilityOffer,
  type CapabilitySelection,
  type CapabilitySelections,
  CapabilitySlot,
  type Provider,
} from "@bokybot/protocol";
import type { FetchLike } from "../providers/types.ts";
import type { HubToolContext, HubToolResult } from "../tools/types.ts";

export interface CapabilityContext extends Omit<HubToolContext, "bot"> {
  bot?: Bot;
  attachment?: Blob;
  provider: Provider;
  selection: CapabilitySelection;
  /**
   * OB-69: the transport for this call when the credential comes from a source other than
   * a stored provider (a vault key). It sends the key only to its catalogue's host.
   */
  fetch?: FetchLike;
}

export interface CapabilityResult extends Omit<HubToolResult, "attachments"> {
  /** A provider-hosted result when storing the bytes is not possible. */
  url?: string;
  media?: { bytes: Uint8Array; mediaType: AttachmentMediaType; name?: string };
}

/** Adapters own provider I/O; the service owns selection, authorization and storage. */
export interface CapabilityAdapter {
  slot: CapabilitySlot;
  providerMatch(provider: Provider): boolean;
  models(provider: Provider): readonly string[] | Promise<readonly string[]>;
  run(
    input: Record<string, unknown>,
    ctx: CapabilityContext,
  ): Promise<CapabilityResult>;
}

export function createCapabilityRegistry(
  adapters: readonly CapabilityAdapter[],
) {
  const match = (slot: CapabilitySlot, provider: Provider) =>
    adapters.find((a) => a.slot === slot && a.providerMatch(provider));
  return {
    match,
    async list(providers: readonly Provider[]): Promise<CapabilityOffer[]> {
      const tasks: Promise<CapabilityOffer>[] = [];
      for (const provider of providers) {
        if (!provider.enabled) continue;
        for (const slot of CapabilitySlot.options) {
          const adapter = match(slot, provider);
          if (!adapter) continue;
          // One unavailable catalogue must not hide every other provider's slots.
          tasks.push(
            Promise.resolve()
              .then(() => adapter.models(provider))
              .catch(() => [] as string[])
              .then((models) => ({
                slot,
                ...(provider.modelFilter
                  ? { modelFilter: provider.modelFilter }
                  : {}),
                providerId: provider.id,
                providerName: provider.name,
                models: [...models].slice(0, 1024),
              })),
          );
        }
      }
      return Promise.all(tasks);
    },
  };
}

/** Missing overrides inherit; an explicit selection is never rerouted. */
export function effectiveCapability(
  slot: CapabilitySlot,
  hub: CapabilitySelections,
  bot?: Pick<Bot, "capabilities">,
): CapabilitySelection | undefined {
  return bot?.capabilities?.[slot] ?? hub[slot];
}
