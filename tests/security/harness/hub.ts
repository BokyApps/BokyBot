/**
 * The Hub under test: a real, in-process Hub on an ephemeral loopback port, with
 *
 * - a test authenticator mapping tokens to chosen identities (`Principals`: several users,
 *   several devices each, client and node roles), or any `Authenticator` you pass;
 * - your `ConnectionHandler`, wrapped in a `HandlerSpy` that records what got past the
 *   connection layer;
 * - its logger captured by a `LogAuditProbe` (the "audited" half, until H-14).
 *
 * Everything a test starts is registered with its `Harness`, and `harness.cleanup()` (wire it to
 * `afterEach`) closes every peer and fake node and stops every Hub, so nothing leaks between tests.
 *
 *     const harness = createHarness();
 *     afterEach(() => harness.cleanup());
 *
 *     const hut = await harness.startHub();
 *     const alice = await hut.loginClient("alice");
 *     const raw = await hut.open("node");
 */
import type {
  Authenticator,
  ConnectionHandler,
  ConnectionRole,
  HubServer,
} from "@bokybot/hub";
import {
  type ConfigOverrides,
  startTestHub,
  TEST_DEVICE,
} from "@bokybot/hub/testing";
import type { DeviceInfo } from "@bokybot/protocol";
import { LogAuditProbe, type LogAuditProbeOptions } from "./audit.ts";
import { DEFAULT_WAIT_MS, RawPeer, type Response } from "./peer.ts";
import {
  createTestAuthenticator,
  type NodePrincipal,
  type Principal,
  type PrincipalSpec,
  Principals,
  type TestAuthenticator,
  type TestAuthenticatorOptions,
} from "./principals.ts";
import { type HandlerSpy, spyHandler } from "./spy.ts";

export interface HubUnderTestOptions {
  /** Who exists. Default: `DEFAULT_PRINCIPALS` (alice with two devices, bob with one). */
  principals?: PrincipalSpec | Principals;
  /** How the test authenticator behaves (bearer, nonce-bound, or deliberately broken). */
  auth?: TestAuthenticatorOptions;
  /** Replaces the test authenticator entirely (e.g. the real H-07 one). */
  authenticator?: Authenticator;
  /** The handler under test. The spy wraps it. Default: none, as the Hub ships today. */
  handler?: ConnectionHandler;
  /** Hub config overrides (`ws.maxInvalidFrames`, `ws.authTimeoutMs`...). */
  config?: ConfigOverrides;
  audit?: LogAuditProbeOptions;
}

export interface Login {
  peer: RawPeer;
  hello: Response;
  /** The `*.auth` response: a result if the Hub accepted the credential. */
  auth: Response;
  nonce: string;
}

export interface HubUnderTest {
  readonly server: HubServer;
  readonly port: number;
  readonly principals: Principals;
  /** The test authenticator's record of every credential offered (empty if you passed your own). */
  readonly attempts: TestAuthenticator["attempts"];
  readonly spy: HandlerSpy;
  readonly audit: LogAuditProbe;
  /** `ws://127.0.0.1:<port>/ws/<role>` */
  url(role: ConnectionRole): string;
  /** A raw socket on an endpoint, before any handshake. */
  open(role: ConnectionRole, label?: string): Promise<RawPeer>;
  /**
   * Hello on `endpoint`, then `endpoint`'s auth method with `token`, whatever role the token is
   * for. Never throws on refusal: read `login.auth`. The device in a node hello defaults to one
   * named after the token's principal.
   */
  present(
    endpoint: ConnectionRole,
    token: string,
    options?: { device?: DeviceInfo; label?: string },
  ): Promise<Login>;
  /** Logs in as `user`'s client. Throws if the Hub refuses (the setup step of a test, not the attack). */
  loginClient(user: string): Promise<Login>;
  /** Logs in as `user`'s `device` node. Throws if refused. */
  loginNode(
    user: string,
    device: string,
    options?: { device?: DeviceInfo },
  ): Promise<Login>;
  stop(): Promise<void>;
}

/** What a node principal reports about itself in `node.hello` by default. */
export function deviceInfoFor(p: NodePrincipal): DeviceInfo {
  return { ...TEST_DEVICE, hostname: `${p.user}-${p.device}` };
}

export interface Harness {
  startHub(options?: HubUnderTestOptions): Promise<HubUnderTest>;
  /** Registers something to close at cleanup (a fake node, a timer...). */
  defer(fn: () => unknown): void;
  /** Closes every peer, stops every Hub, runs every deferred cleanup. Never throws. */
  cleanup(): Promise<void>;
}

export function createHarness(): Harness {
  let cleanups: (() => unknown)[] = [];
  const peers = new Set<RawPeer>();

  const track = (peer: RawPeer) => {
    peers.add(peer);
    return peer;
  };

  return {
    defer(fn) {
      cleanups.push(fn);
    },

    async startHub(options = {}) {
      const principals =
        options.principals instanceof Principals
          ? options.principals
          : new Principals(options.principals);
      const testAuth = createTestAuthenticator(principals, options.auth);
      const spy = spyHandler(options.handler);
      const audit = new LogAuditProbe(options.audit);
      const server = await startTestHub(options.config, {
        authenticator: options.authenticator ?? testAuth,
        handler: spy.handler,
        logger: audit.logger,
      });
      cleanups.push(() => server.stop());

      const url = (role: ConnectionRole) =>
        `ws://127.0.0.1:${server.port}/ws/${role}`;
      const open = async (role: ConnectionRole, label?: string) =>
        track(await RawPeer.open(url(role), { label: label ?? role }));

      const present: HubUnderTest["present"] = async (
        endpoint,
        token,
        opts = {},
      ) => {
        const owner = principals.lookup(token);
        const peer = await open(
          endpoint,
          opts.label ?? `${owner?.name ?? "stranger"}@${endpoint}`,
        );
        const device =
          opts.device ??
          (owner?.kind === "node" ? deviceInfoFor(owner) : TEST_DEVICE);
        const hello =
          endpoint === "client"
            ? await peer.clientHello()
            : await peer.nodeHello(device);
        const nonce = RawPeer.nonceOf(hello);
        const auth = await peer.auth(endpoint, token);
        return { peer, hello, auth, nonce };
      };

      const mustLogin = async (p: Principal, device?: DeviceInfo) => {
        const login = await present(
          p.kind,
          p.token,
          device ? { device, label: p.name } : { label: p.name },
        );
        if (login.auth.kind !== "result") {
          throw new Error(
            `setup: ${p.name} could not log in: ${JSON.stringify(login.auth.error)}`,
          );
        }
        return login;
      };

      return {
        server,
        port: server.port,
        principals,
        attempts: testAuth.attempts,
        spy,
        audit,
        url,
        open,
        present,
        loginClient: (user) => mustLogin(principals.client(user)),
        loginNode: (user, device, opts = {}) =>
          mustLogin(principals.node(user, device), opts.device),
        stop: () => server.stop(),
      };
    },

    async cleanup() {
      const pending = [...peers];
      peers.clear();
      for (const peer of pending) peer.close();
      const jobs = cleanups.reverse();
      cleanups = [];
      for (const job of jobs) {
        try {
          await job();
        } catch {
          // Cleanup must not mask the test's own failure.
        }
      }
      // Stopping the Hub closes every socket; wait (bounded) so no close event lands in the next test.
      await Promise.allSettled(
        pending.map((p) => (p.closeInfo ? null : p.closed(DEFAULT_WAIT_MS))),
      );
    },
  };
}
