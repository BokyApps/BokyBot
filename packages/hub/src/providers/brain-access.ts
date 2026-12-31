/**
 * Who may think with a stored provider: its owner, or someone its owner shares it with.
 *
 * This is the only place a grant turns into another user's provider row, so every path that
 * lists models, checks a bot's brain or opens an adapter asks here. The row it returns still
 * names the owner's vault ref: keep it on the Hub.
 */
import {
  type BrainShare,
  classifyProviderTosRisk,
  enabledModels,
  type Provider,
  type ProviderId,
  type UserId,
} from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";

export type BrainAccessStorage = Pick<Storage, "providers"> &
  Partial<Pick<Storage, "brainShares">>;

export interface BrainAccess {
  provider: Provider;
  /** The models this person may use: turned on by the owner, and in the grant's subset. */
  models: string[];
  /** The grant that opens it; absent on the person's own provider. */
  share?: BrainShare;
}

/** Access that came from someone else's grant. */
export type ReceivedBrain = BrainAccess & { share: BrainShare };

export const apiBrainId = (providerId: ProviderId): string =>
  `api:${providerId}`;

/** The provider behind an `api:` brain id, or undefined for a harness brain. */
export const apiProviderIdOf = (brainId: string): ProviderId | undefined =>
  brainId.startsWith("api:") ? (brainId.slice(4) as ProviderId) : undefined;

export function brainAccess(
  storage: BrainAccessStorage,
  userId: UserId,
  providerId: ProviderId,
): BrainAccess | null {
  const own = storage.providers.getUsable(userId, providerId);
  if (own) {
    return {
      provider: own,
      models: enabledModels(own.models, own.modelFilter),
    };
  }
  const share = storage.brainShares?.grantFor(userId, apiBrainId(providerId));
  if (!share) return null;
  const provider = storage.providers.getUsable(share.ownerUserId, providerId);
  if (!provider) return null;
  // A subscription is only ever lent with the owner's recorded ban-risk confirmation.
  if (classifyProviderTosRisk(provider) && share.tosRiskAckAt === undefined) {
    return null;
  }
  const turnedOn = enabledModels(provider.models, provider.modelFilter);
  const allowed = share.allowedModels;
  return {
    provider,
    models: allowed ? turnedOn.filter((m) => allowed.includes(m)) : turnedOn,
    share,
  };
}

/** True when `userId` reaches this provider only because someone shares it with them. */
export function isSharedWithUser(
  storage: BrainAccessStorage,
  userId: UserId,
  providerId: ProviderId,
): boolean {
  return brainAccess(storage, userId, providerId)?.share !== undefined;
}
