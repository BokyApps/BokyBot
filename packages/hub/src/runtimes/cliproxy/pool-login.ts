/**
 * OB-69d: adding an account to the subscription pool, for a harness whose CLI has no
 * sign-in to move (Grok). The Hub asks CLIProxyAPI's management API for the provider's
 * OAuth URL (`oauth/auth-url?provider=xai`), shows the owner the link and the device code,
 * and polls `oauth/status`. Nothing secret leaves the Hub: the URL, the code and the
 * account's email are the only values that cross the wire.
 *
 * The proxy writes the credential itself, so the Hub never sees the token. On success the
 * credential gets this slot's model prefix (the pin) and a pool marker, which is what the
 * scan reads: the account's CLI home stays empty, so no OAuth token sits in it.
 *
 * Refusals are DF-48's: owner only (the handler), a 10-minute timeout, a refused account
 * deleted from the proxy and its Hub slot, and fixed sentences only, never far-end text.
 */
import {
  ErrorCode,
  type ManagedRuntimeId,
  RpcError,
  type RuntimeLogin,
  type UserId,
} from "@bokybot/protocol";
import type { Logger } from "../../log.ts";
import type {
  CliProxyCredential,
  CliProxyManagement,
  CliProxyProvider,
} from "./management.ts";
import {
  POOLABLE,
  type PoolableRuntime,
  pooledAccount,
  poolPrefix,
  recordPooledSignIn,
} from "./pool.ts";

const PROVIDER: Record<PoolableRuntime, CliProxyProvider> = {
  "claude-code": "claude",
  codex: "codex",
  grok: "xai",
};
const poolable = (id: ManagedRuntimeId): id is PoolableRuntime =>
  POOLABLE.some((r) => r === id);

const SENTENCE = {
  off: "The subscription proxy is off; turn it on in Settings and try again.",
} as const;

type Management = Pick<
  CliProxyManagement,
  | "startLogin"
  | "loginStatus"
  | "submitRedirect"
  | "cancelLogin"
  | "credentials"
  | "setPrefix"
  | "remove"
>;

export interface PoolLoginOptions {
  dataDir: string;
  /** The current management client, or null when the proxy is off or restarting. */
  management(): Management | null;
  /** The owner who started it; the sign-in event goes to that user only. */
  publish(userId: UserId, login: RuntimeLogin): void;
  /** A refused login's slot is deleted, exactly as DF-48's CLI relay removes it. */
  onRefused?(runtimeId: PoolableRuntime, accountId: string): Promise<void>;
  /** Called once a pooled sign-in succeeds (not refused), before publishing signed-in. */
  onSignedIn?(runtimeId: PoolableRuntime, accountId: string): Promise<void>;
  denyAccounts?: readonly string[];
  /** OB-58: the scan's cached rows are stale once a login lands. */
  invalidate?(): void;
  logger: Pick<Logger, "info" | "warn">;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Running {
  userId: UserId;
  runtimeId: PoolableRuntime;
  accountId: string;
  state: string;
  startedAt: number;
  before: Set<string>;
  done: boolean;
}

export function poolLogin(options: PoolLoginOptions) {
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const pollMs = options.pollMs ?? 2_000;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let current: Running | null = null;

  const publish = (r: Running, view: Omit<RuntimeLogin, "runtimeId">) =>
    options.publish(r.userId, {
      runtimeId: r.runtimeId,
      ...(r.accountId !== "default" ? { accountId: r.accountId } : {}),
      ...view,
    });
  const end = (r: Running) => {
    r.done = true;
    if (current === r) current = null;
  };
  const refused = (email: string | null) =>
    !!email &&
    !!options.denyAccounts?.some(
      (d) => d.toLowerCase() === email.toLowerCase(),
    );

  /**
   * The credential the proxy just wrote: a name that was not there before, else the only
   * credential of the provider (a re-sign-in can replace a file under the same name).
   */
  const findNew = (
    before: Set<string>,
    listed: readonly CliProxyCredential[],
    provider: CliProxyProvider,
  ): CliProxyCredential | null => {
    const mine = listed.filter((c) => c.provider === provider);
    const added = mine.filter((c) => !before.has(c.name));
    if (added.length > 0) return added.at(-1) ?? null;
    return mine.length === 1 ? (mine[0] ?? null) : null;
  };

  const finish = async (r: Running, management: Management) => {
    const listed = await management.credentials().catch(() => null);
    if (!listed) return publish(r, { state: "failed" });
    const credential = findNew(r.before, listed, PROVIDER[r.runtimeId]);
    if (!credential) return publish(r, { state: "failed" });
    const email = credential.email?.toLowerCase() ?? null;
    if (refused(email)) {
      await management.remove(credential.name).catch(() => {});
      await options
        .onRefused?.(r.runtimeId, r.accountId)
        .catch(() => undefined);
      options.invalidate?.();
      options.logger.info("pool sign-in refused", {
        runtimeId: r.runtimeId,
        accountId: r.accountId,
      });
      return publish(r, { state: "refused" });
    }
    // The pin: only a model named `<prefix>/<model>` reaches this credential.
    const prefix = poolPrefix(r.runtimeId, r.accountId);
    try {
      await management.setPrefix(credential.name, prefix);
    } catch {
      // Without a prefix the account still serves the pool; only the pin is lost.
      options.logger.warn("pool sign-in could not pin the account", {
        runtimeId: r.runtimeId,
        accountId: r.accountId,
      });
    }
    // A slot signed in again to a different account must not leave the old one serving.
    const previous = await pooledAccount(
      options.dataDir,
      r.runtimeId,
      r.accountId,
    );
    if (previous && previous.credential !== credential.name)
      await management.remove(previous.credential).catch(() => {});
    await recordPooledSignIn({
      dataDir: options.dataDir,
      runtimeId: r.runtimeId,
      accountId: r.accountId,
      credential: credential.name,
      email,
      now,
    });
    options.invalidate?.();
    await options.onSignedIn?.(r.runtimeId, r.accountId).catch(() => {});
    // Nothing about the token: the proxy holds it, this only names the account.
    publish(r, {
      state: "signed-in",
      ...(email ? { account: email } : {}),
    });
    options.logger.info("pool sign-in finished", {
      runtimeId: r.runtimeId,
      accountId: r.accountId,
    });
  };

  async function poll(r: Running) {
    let management = options.management();
    for (;;) {
      if (r.done) return;
      if (now() - r.startedAt > timeoutMs) {
        await management?.cancelLogin(r.state).catch(() => {});
        end(r);
        publish(r, { state: "timed-out" });
        return;
      }
      await sleep(pollMs);
      if (r.done) return;
      // The proxy restarts with a new management key; each poll takes the live client.
      management = options.management();
      if (!management) {
        end(r);
        publish(r, { state: "failed" });
        return;
      }
      const status = await management.loginStatus(r.state).catch(() => null);
      if (r.done) return;
      if (!status || status.status === "error") {
        end(r);
        publish(r, { state: "failed" });
        return;
      }
      if (status.status === "wait") continue;
      await finish(r, management).catch(() => publish(r, { state: "failed" }));
      end(r);
      return;
    }
  }

  async function start(
    userId: UserId,
    runtimeId: ManagedRuntimeId,
    accountId = "default",
  ) {
    if (current)
      throw new RpcError(ErrorCode.Conflict, "a sign-in is already running");
    if (!poolable(runtimeId))
      throw new RpcError(
        ErrorCode.Conflict,
        "this brain has no pool sign-in: add it with its own CLI",
      );
    const management = options.management();
    if (!management) throw new RpcError(ErrorCode.Conflict, SENTENCE.off);
    const before = new Set(
      (await management.credentials().catch(() => [])).map((c) => c.name),
    );
    const login = await management.startLogin(PROVIDER[runtimeId]);
    const r: Running = {
      userId,
      runtimeId,
      accountId,
      state: login.state,
      startedAt: now(),
      before,
      done: false,
    };
    // Claimed before the poll's first await, so two starts can't both run.
    current = r;
    publish(r, {
      state: "waiting",
      url: login.url,
      ...(login.flow === "device" ? { deviceCode: login.userCode } : {}),
      // A redirect page still needs its address pasted back; the device flows do not.
      ...(login.flow === "redirect" ? { paste: true } : {}),
    });
    void poll(r);
  }

  function cancel(runtimeId: ManagedRuntimeId, accountId = "default") {
    const r = current;
    if (!r || r.runtimeId !== runtimeId || r.accountId !== accountId) return;
    end(r);
    void options
      .management()
      ?.cancelLogin(r.state)
      .catch(() => {});
    publish(r, { state: "cancelled" });
  }

  /**
   * The address the browser landed on after a redirect sign-in, pasted back by the owner.
   * Only the address is sent to the proxy, which validates it against the session's state.
   */
  async function submit(
    runtimeId: ManagedRuntimeId,
    redirectUrl: string,
    accountId = "default",
  ) {
    const r = current;
    if (!r || r.runtimeId !== runtimeId || r.accountId !== accountId || r.done)
      throw new RpcError(ErrorCode.Conflict, "no sign-in is running");
    const management = options.management();
    if (!management) throw new RpcError(ErrorCode.Conflict, SENTENCE.off);
    await management.submitRedirect(r.state, redirectUrl);
  }

  return {
    start,
    submit,
    cancel,
    close: () => {
      const r = current;
      if (!r) return;
      end(r);
      void options
        .management()
        ?.cancelLogin(r.state)
        .catch(() => {});
    },
    /** The slot's marker file, for tests: the folder's path, never its contents. */
    running: () => current !== null,
  };
}

export type PoolLogin = ReturnType<typeof poolLogin>;
