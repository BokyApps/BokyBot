/**
 * Test identities: several users, several devices per user, a token for each (client or node),
 * and an `Authenticator` that maps those tokens to exactly those identities.
 *
 * The real authenticators (H-07's bootstrap token now, H-10 sessions and H-12 device signatures
 * later) all sit behind the same `Authenticator` interface, so suites written against this one keep
 * working when the real ones land: they only ever ask "log in as alice" or "connect as bob's
 * desktop".
 *
 * Every id and token is deterministic, so a failure message names the same values on every run.
 */
import type {
  AuthContext,
  Authenticator,
  ClientIdentity,
  ConnectionRole,
  Identity,
  NodeIdentity,
} from "@bokybot/hub";
import { DeviceId, type Role, type User, UserId } from "@bokybot/protocol";

/** Who exists. Names are short lowercase alphanumerics; they become ids and tokens. */
export interface PrincipalSpec {
  users: Record<string, { role?: Role; devices?: readonly string[] }>;
}

/** Two users with devices of their own: the minimum for a cross-user test. */
export const DEFAULT_PRINCIPALS: PrincipalSpec = {
  users: {
    alice: { role: "owner", devices: ["laptop", "phone"] },
    bob: { role: "member", devices: ["desktop"] },
  },
};

export interface ClientPrincipal {
  kind: "client";
  /** e.g. `alice` */
  name: string;
  token: string;
  identity: ClientIdentity;
}

export interface NodePrincipal {
  kind: "node";
  /** e.g. `alice/laptop` */
  name: string;
  user: string;
  device: string;
  token: string;
  identity: NodeIdentity;
}

export type Principal = ClientPrincipal | NodePrincipal;

const NAME = /^[a-z0-9]{1,24}$/;
/** Fixed so identities (and their `createdAt`) are the same on every run. */
const T0 = 1_791_000_000_000;

export class Principals {
  private readonly byToken = new Map<string, Principal>();
  private readonly clients = new Map<string, ClientPrincipal>();
  private readonly nodes = new Map<string, NodePrincipal>();

  constructor(spec: PrincipalSpec = DEFAULT_PRINCIPALS) {
    for (const [user, { role = "member", devices = [] }] of Object.entries(
      spec.users,
    )) {
      if (!NAME.test(user)) throw new Error(`bad user name ${user}`);
      const userId = UserId.parse(`usr_test${user}`);
      const client: ClientPrincipal = {
        kind: "client",
        name: user,
        token: tokenFor("client", user),
        identity: {
          role: "client",
          userId,
          user: {
            id: userId,
            displayName: user,
            role,
            createdAt: T0,
            disabled: false,
          } satisfies User,
        },
      };
      this.add(client);
      this.clients.set(user, client);
      for (const device of devices) {
        if (!NAME.test(device)) throw new Error(`bad device name ${device}`);
        const name = `${user}/${device}`;
        const node: NodePrincipal = {
          kind: "node",
          name,
          user,
          device,
          token: tokenFor("node", `${user}-${device}`),
          identity: {
            role: "node",
            userId,
            // Hub-assigned in spirit (H-12): never derived from anything the node says.
            deviceId: DeviceId.parse(`dev_test${user}${device}`),
            deviceName: device,
          },
        };
        this.add(node);
        this.nodes.set(name, node);
      }
    }
  }

  private add(p: Principal): void {
    this.byToken.set(p.token, p);
  }

  /** The client login for `user`. Throws for an unknown name (a typo in a test). */
  client(user: string): ClientPrincipal {
    const p = this.clients.get(user);
    if (!p) throw new Error(`no client principal ${user}`);
    return p;
  }

  /** The node login for `user`'s `device`. */
  node(user: string, device: string): NodePrincipal {
    const p = this.nodes.get(`${user}/${device}`);
    if (!p) throw new Error(`no node principal ${user}/${device}`);
    return p;
  }

  /** Every principal, clients first. */
  all(): Principal[] {
    return [...this.clients.values(), ...this.nodes.values()];
  }

  /** Every token: what a leak check looks for in frames and logs. */
  tokens(): string[] {
    return [...this.byToken.keys()];
  }

  /** The principal a token belongs to, if any. */
  lookup(token: string): Principal | undefined {
    return this.byToken.get(token);
  }

  /** The ids another user owns: what an IDOR attempt puts in its params. */
  idsOf(user: string): { userId: UserId; deviceIds: DeviceId[] } {
    const client = this.client(user);
    return {
      userId: client.identity.userId,
      deviceIds: [...this.nodes.values()]
        .filter((n) => n.user === user)
        .map((n) => n.identity.deviceId),
    };
  }
}

function tokenFor(role: ConnectionRole, who: string): string {
  // Long enough for the logger's secret scrubbing threshold, and recognisable in a leak report.
  return `sec03-${role}-${who}-token-0123456789`;
}

/**
 * A nonce-bound credential: what a captured handshake looks like once auth signs over the
 * connection's nonce (H-12). Replaying it on another connection, whose nonce differs, must fail.
 */
export function nonceBoundToken(token: string, nonce: string): string {
  return `${token}.${nonce}`;
}

export interface AuthAttempt {
  role: ConnectionRole;
  /** The principal the presented token belongs to (`undefined`: an unknown token). */
  principal: string | undefined;
  nonce: string;
  remoteAddress: string;
  accepted: boolean;
}

export interface TestAuthenticatorOptions {
  /**
   * How credentials are checked:
   * - `bearer` (default): the token alone, as H-07 and H-10 sessions do.
   * - `nonce-bound`: the token must be `nonceBoundToken(token, nonce)` for this connection's nonce,
   *   modelling H-12's signature over the nonce so replay suites have something to fail against.
   */
  mode?: "bearer" | "nonce-bound";
  /**
   * Deliberately broken: hand back the token's identity whatever role was asked for. A correct
   * authenticator refuses a node token on the client endpoint; this one lets the test show that
   * the Hub's own role check (INV-03) still refuses it.
   */
  ignoreRole?: boolean;
  /** Deliberately broken: every token is accepted as this principal. */
  acceptAnyAs?: Principal;
}

export interface TestAuthenticator extends Authenticator {
  /** Every call, in order: what a suite inspects to see which credential was offered where. */
  readonly attempts: AuthAttempt[];
}

/**
 * Maps each principal's token to its identity. Unknown tokens, and (unless `ignoreRole`) tokens
 * of the other role, resolve `null`, as the `Authenticator` contract asks.
 */
export function createTestAuthenticator(
  principals: Principals,
  options: TestAuthenticatorOptions = {},
): TestAuthenticator {
  const attempts: AuthAttempt[] = [];
  const mode = options.mode ?? "bearer";

  const resolve = (
    role: ConnectionRole,
    given: string,
    ctx: AuthContext,
  ): { principal: Principal | undefined; identity: Identity | null } => {
    if (options.acceptAnyAs) {
      return {
        principal: options.acceptAnyAs,
        identity: options.acceptAnyAs.identity,
      };
    }
    let token = given;
    if (mode === "nonce-bound") {
      const suffix = `.${ctx.nonce}`;
      if (!given.endsWith(suffix)) {
        // Still report whose token it was, so a suite can tell a replay from a guess.
        const base = given.slice(0, given.lastIndexOf("."));
        return { principal: principals.lookup(base), identity: null };
      }
      token = given.slice(0, -suffix.length);
    }
    const principal = principals.lookup(token);
    if (!principal) return { principal, identity: null };
    if (principal.kind !== role && !options.ignoreRole) {
      return { principal, identity: null };
    }
    return { principal, identity: principal.identity };
  };

  return {
    attempts,
    async authenticate(role, given, ctx) {
      const { principal, identity } = resolve(role, given, ctx);
      attempts.push({
        role,
        principal: principal?.name,
        nonce: ctx.nonce,
        remoteAddress: ctx.remoteAddress,
        accepted: identity !== null,
      });
      return identity;
    },
  };
}
