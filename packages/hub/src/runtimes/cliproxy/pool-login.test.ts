import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeLogin } from "@bokybot/protocol";
import { accountDirs } from "../account-home.ts";
import type { CliProxyCredential } from "./management.ts";
import { poolPrefix } from "./pool.ts";
import { type PoolLoginOptions, poolLogin } from "./pool-login.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const credential = (over: Partial<CliProxyCredential> = {}) => ({
  name: "grok-grok@example.com.json",
  provider: "xai",
  email: "grok@example.com",
  disabled: false,
  status: "active",
  statusMessage: null,
  unavailable: false,
  authIndex: null,
  accountId: null,
  ...over,
});

/**
 * The proxy's management API as OB-69d uses it: a device sign-in that starts pending and
 * finishes, one credential already there, and a new one the proxy writes on success.
 */
function fakeProxy(options: {
  status?: ("wait" | "ok")[];
  newCredential?: CliProxyCredential | null;
  failStart?: boolean;
}) {
  const calls = {
    removed: [] as string[],
    prefixes: [] as { name: string; prefix: string }[],
    cancelled: [] as string[],
    submitted: [] as string[],
  };
  const statuses = [...(options.status ?? ["wait", "ok"])];
  let started = false;
  return {
    calls,
    startLogin: async () => {
      if (options.failStart) throw new Error("refused");
      started = true;
      return {
        flow: "device" as const,
        state: "0123456789abcdef",
        url: "https://accounts.x.ai/device",
        userCode: "ABCD-EFGH",
      };
    },
    loginStatus: async (): Promise<{ status: "wait" | "ok" }> => ({
      status:
        statuses.length > 1
          ? (statuses.shift() ?? "ok")
          : (statuses[0] ?? "ok"),
    }),
    submitRedirect: async (_state: string, url: string) => {
      calls.submitted.push(url);
    },
    cancelLogin: async (state: string) => {
      calls.cancelled.push(state);
    },
    credentials: async (): Promise<CliProxyCredential[]> => [
      credential({
        name: "grok-other@example.com.json",
        email: "other@example.com",
      }),
      ...(started && options.newCredential !== null
        ? [options.newCredential ?? credential()]
        : []),
    ],
    setPrefix: async (name: string, prefix: string) => {
      calls.prefixes.push({ name, prefix });
    },
    remove: async (name: string) => {
      calls.removed.push(name);
    },
  };
}

async function setup(over: Partial<PoolLoginOptions> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "ob69d-pool-login-"));
  dirs.push(dataDir);
  const events: { user: string; login: RuntimeLogin }[] = [];
  const refused: { runtimeId: string; accountId: string }[] = [];
  let invalidated = 0;
  const service = poolLogin({
    dataDir,
    management: () => null,
    publish: (user, login) => events.push({ user: String(user), login }),
    onRefused: async (runtimeId, accountId) => {
      refused.push({ runtimeId, accountId });
    },
    invalidate: () => {
      invalidated++;
    },
    logger: { info() {}, warn() {} },
    // Yields a macrotask, so a test's own timer can run between polls.
    sleep: () => new Promise((resolve) => setTimeout(resolve, 0)),
    pollMs: 1,
    timeoutMs: 60_000,
    now: () => 1_000,
    ...over,
  });
  return {
    dataDir,
    events,
    refused,
    invalidated: () => invalidated,
    service,
  };
}

/** Waits for an observable outcome of a fire-and-forget poll, bounded. */
async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("OB-69d: adding a Grok account through the subscription proxy", () => {
  test("the owner gets the link and code, then the account is pooled, pinned and named", async () => {
    const proxy = fakeProxy({});
    const h = await setup({ management: () => proxy });
    await h.service.start(
      "user-owner" as never,
      "grok",
      "a-0123456789abcdef01234567",
    );
    // The poll is fire-and-forget: wait for its outcome rather than a fixed delay, which
    // a loaded machine can outlast (the full suite flaked on 10 ms).
    await until(
      () =>
        h.events.at(-1)?.login.state === "signed-in" &&
        proxy.calls.prefixes.length > 0,
    );
    expect(h.events.map((e) => e.login.state)).toEqual([
      "waiting",
      "signed-in",
    ]);
    expect(h.events[0]?.login).toMatchObject({
      runtimeId: "grok",
      accountId: "a-0123456789abcdef01234567",
      url: "https://accounts.x.ai/device",
      deviceCode: "ABCD-EFGH",
    });
    expect(h.events[1]?.login.account).toBe("grok@example.com");
    expect(proxy.calls.prefixes).toEqual([
      {
        name: "grok-grok@example.com.json",
        prefix: poolPrefix("grok", "a-0123456789abcdef01234567"),
      },
    ]);
    expect(h.invalidated()).toBeGreaterThan(0);
    const { home } = accountDirs(
      h.dataDir,
      "grok",
      "a-0123456789abcdef01234567",
    );
    const marker = JSON.parse(
      await readFile(join(home, ".boky-pool.json"), "utf8"),
    );
    expect(marker).toMatchObject({
      credential: "grok-grok@example.com.json",
      email: "grok@example.com",
      state: "pooled",
      prefix: poolPrefix("grok", "a-0123456789abcdef01234567"),
    });
    // No token or key reaches an event: the proxy holds the credential.
    const wire = JSON.stringify(h.events);
    for (const secret of ["xai-access", "refresh", "Bearer", "access_key"])
      expect(wire).not.toContain(secret);
  });

  test("a refused account is deleted from the proxy and its Hub slot, and the owner sees a plain sentence", async () => {
    const proxy = fakeProxy({});
    const h = await setup({
      management: () => proxy,
      denyAccounts: ["grok@example.com"],
    });
    await h.service.start(
      "user-owner" as never,
      "grok",
      "a-0123456789abcdef01234567",
    );
    await until(() => h.events.at(-1)?.login.state === "refused");
    expect(h.events.at(-1)?.login.state).toBe("refused");
    expect(proxy.calls.removed).toEqual(["grok-grok@example.com.json"]);
    expect(h.refused).toEqual([
      { runtimeId: "grok", accountId: "a-0123456789abcdef01234567" },
    ]);
  });

  test("cancel and the 10-minute timeout stop the poll and cancel the proxy's session", async () => {
    const proxy = fakeProxy({ status: ["wait"] });
    let clock = 0;
    const h = await setup({
      management: () => proxy,
      now: () => clock,
    });
    await h.service.start("user-owner" as never, "grok", "default");
    h.service.cancel("grok", "default");
    await until(() => h.events.at(-1)?.login.state === "cancelled");
    expect(h.events.at(-1)?.login.state).toBe("cancelled");
    expect(proxy.calls.cancelled).toEqual(["0123456789abcdef"]);

    const slow = fakeProxy({ status: ["wait"] });
    const timed = await setup({ management: () => slow, now: () => clock });
    await timed.service.start("user-owner" as never, "grok", "default");
    clock = 10 * 60_000 + 1;
    await until(() => timed.events.at(-1)?.login.state === "timed-out");
    expect(timed.events.at(-1)?.login.state).toBe("timed-out");
    expect(slow.calls.cancelled).toEqual(["0123456789abcdef"]);
  });

  test("a redirect sign-in's pasted address goes to the proxy; a missing proxy fails instead of throwing", async () => {
    const redirect = fakeProxy({ status: ["wait"] });
    const h = await setup({ management: () => redirect });
    (redirect.startLogin as unknown) = async () => ({
      flow: "redirect" as const,
      state: "0123456789abcdef",
      url: "https://accounts.x.ai/authorize",
    });
    await h.service.start("user-owner" as never, "grok", "default");
    await h.service.submit(
      "grok",
      "http://127.0.0.1:3000/callback?code=x&state=0123456789abcdef",
      "default",
    );
    expect(redirect.calls.submitted).toHaveLength(1);

    const gone = fakeProxy({ status: ["wait"] });
    let live: ReturnType<typeof fakeProxy> | null = gone;
    const lost = await setup({
      management: () => live,
      now: () => 0,
    });
    await lost.service.start("user-owner" as never, "grok", "default");
    live = null;
    await until(() => lost.events.at(-1)?.login.state === "failed");
    expect(lost.events.at(-1)?.login.state).toBe("failed");
  });

  test("there is no pool sign-in for a runtime the Hub does not pool", async () => {
    const proxy = fakeProxy({});
    const h = await setup({ management: () => proxy });
    await expect(
      h.service.start("user-owner" as never, "opencode", "default"),
    ).rejects.toThrow("no pool sign-in");
  });
});
