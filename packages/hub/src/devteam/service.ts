/**
 * The owner's Project Mode dev team (H-69).
 *
 *   const devTeams = createDevTeamService({ storage, isOwner });
 *   devTeams.handler               // `devTeam.get` / `devTeam.set`, composed in `assemble.ts`
 *   devTeams.get(ownerId);         // `{ team: null }` until one is saved
 *   devTeams.set(ownerId, team);   // validated, persisted, replaces the earlier team
 *
 * Project Mode is owner-only in V1 (Sarel 2026-10-13): both answer `Forbidden` to a member
 * before any lookup, so a member learns nothing about the team. Identity is the session's
 * (INV-03); no parameter names a user. The shape (3 or 4 worker tiers plus an orchestrator)
 * is P-11's `DevTeam`, which the dispatcher has already enforced; this adds H-69's rules:
 * every model is one the owner may use (H-16, SEC-60), and the worker tiers use at least two
 * distinct models so a card can be reviewed by a different one (H-75).
 */
import {
  type ClientToHub,
  DevTeam,
  DevTier,
  ErrorCode,
  hasControlChars,
  type ModelRef,
  noSpoofing,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import { checkModel } from "../providers/manage.ts";
import type { Storage } from "../storage/index.ts";

export interface DevTeamServiceOptions {
  storage: Pick<Storage, "devTeams" | "providers">;
  isOwner: (userId: UserId) => boolean;
  now?: () => number;
}

const invalid = (message: string) =>
  new RpcError(ErrorCode.InvalidParams, message);

/**
 * H-69's rules for a team, shared by `devTeam.set` and `project.setTeam` (P-12): every model
 * is one `userId` may use (H-16, SEC-60), and the worker tiers use at least two distinct
 * models so a card can be reviewed by a different one (H-75). Returns the parsed team.
 *
 * The dispatcher parses the params before a handler runs, so the wire path is already
 * shape-checked; a direct caller (a test, or code wired up later) is not, so this re-checks
 * and answers InvalidParams rather than read a malformed team field by field.
 */
export function checkTeam(
  storage: Pick<Storage, "providers">,
  userId: UserId,
  team: DevTeam,
): DevTeam {
  /**
   * `checkModel` refuses with NotFound (a provider the owner can't reach) or InvalidParams (a
   * model it didn't list); P-11 answers both with InvalidParams, naming the field and never
   * the model. Only those two are remapped, so an unexpected failure (e.g. a storage
   * `InternalError`) propagates as it is instead of reading as "not a model you can use".
   */
  const checkUsable = (field: string, ref: ModelRef): void => {
    try {
      checkModel(storage, userId, ref);
    } catch (e) {
      if (
        e instanceof RpcError &&
        (e.code === ErrorCode.InvalidParams || e.code === ErrorCode.NotFound)
      ) {
        throw invalid(`${field}: not a model you can use`);
      }
      throw e;
    }
  };

  /**
   * A model name is one plain printable line (P-12's rule): a name with a control, bidi
   * or invisible character never reaches a provider request or a prompt. `project.setTeam`
   * refuses it where the frame is parsed; `devTeam.set` has no such schema, so the rule
   * is applied here, for both paths and for every name in the team (H-83's fallbacks
   * included). The name itself is never echoed: it may be anything.
   */
  const checkPlainName = (field: string, ref: ModelRef): void => {
    if (hasControlChars(ref.model) || !noSpoofing(ref.model)) {
      throw invalid(
        `${field}: the model name has a control, bidi or invisible character`,
      );
    }
  };

  const checked = DevTeam.safeParse(team);
  if (!checked.success) throw invalid("team: not a valid dev team");
  const valid = checked.data;
  const workers = DevTier.options.flatMap((tier) => {
    const ref = valid.tiers[tier];
    return ref ? [{ tier, ref }] : [];
  });
  for (const { tier, ref } of workers) {
    checkPlainName(`tiers.${tier}`, ref);
    checkUsable(`tiers.${tier}`, ref);
  }
  checkPlainName("orchestrator", valid.orchestrator);
  checkUsable("orchestrator", valid.orchestrator);
  // H-83: every fallback list entry is a model the owner can use, under its tier's name
  // — an unknown id is refused at save, so no run ever discovers it mid-card.
  const fallbacks = valid.fallbacks;
  if (fallbacks) {
    for (const tier of DevTier.options) {
      for (const ref of fallbacks[tier] ?? []) {
        checkPlainName(`fallbacks.${tier}`, ref);
        checkUsable(`fallbacks.${tier}`, ref);
      }
    }
  }
  // Keyed on the model name, not the provider: the same model reached through two
  // providers would still review its own work, which H-75 forbids.
  if (new Set(workers.map(({ ref }) => ref.model)).size < 2) {
    throw invalid(
      "tiers: the worker tiers need at least two distinct models, so a card can be reviewed by a different one",
    );
  }
  return valid;
}

export function createDevTeamService(options: DevTeamServiceOptions) {
  const { storage, isOwner } = options;
  const now = options.now ?? Date.now;

  const ownerOnly = (userId: UserId): void => {
    if (!isOwner(userId)) {
      throw new RpcError(
        ErrorCode.Forbidden,
        "only the Hub owner manages the dev team",
      );
    }
  };

  const get = (userId: UserId): { team: DevTeam | null } => {
    ownerOnly(userId);
    return { team: storage.devTeams.get(userId) };
  };

  const set = (userId: UserId, team: DevTeam): { team: DevTeam } => {
    ownerOnly(userId);
    const valid = checkTeam(storage, userId, team);
    return { team: storage.devTeams.set(userId, valid, now()) };
  };

  const methods: PeerHandler<typeof ClientToHub, ClientConnection>["methods"] =
    {
      "devTeam.get": (conn) => get(conn.identity.userId),
      "devTeam.set": (conn, params) => set(conn.identity.userId, params.team),
    };

  return { handler: { client: { methods } }, get, set };
}

export type DevTeamService = ReturnType<typeof createDevTeamService>;
