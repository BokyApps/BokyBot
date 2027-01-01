/**
 * OB-99 abuse cases: the Antigravity brain, "Subscription, guarded" (updated for Google's
 * Dec 1, 2026 Clause 6 Terms).
 * Google's terms restrict third-party/proxy serving and account rotation, and T3 Code's
 * users were warned their accounts could be flagged for a client that read the token and
 * polled Google itself (docs/design/antigravity-brain.md). So, each enforced here:
 * the Hub never reads the token or calls Google; each user signs in to accounts of their
 * own, through a validated Google link; an account serves only its owner's bots running the
 * official `agy` loop (chats, routines, delegations, backup failover on owned bots, Project
 * Mode) — never a served (OpenAI-compatible) proxy request, another user's bot, or the
 * Approval brain; and symlinked token or conversation files are never followed.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  type BotBrain,
  type BotId,
  ClientToHub,
  ErrorCode,
  type HarnessView,
  newId,
  type RuntimeLogin,
  type UserId,
} from "@bokybot/protocol";
import { createAgentLoop } from "../../packages/hub/src/agent/loop.ts";
import { harnessJudgeResolver } from "../../packages/hub/src/approvals/harness-judge.ts";
import { unattendedPolicy } from "../../packages/hub/src/approvals/policy.ts";
import { botManager } from "../../packages/hub/src/bots/manage.ts";
import type { ClientConnection } from "../../packages/hub/src/connection.ts";
import { silentLogger } from "../../packages/hub/src/log.ts";
import { createRoutines } from "../../packages/hub/src/routines/service.ts";
import {
  accountDirs,
  createAccountHome,
} from "../../packages/hub/src/runtimes/account-home.ts";
import { runtimeAccountHandler } from "../../packages/hub/src/runtimes/accounts.ts";
import type { AcpSpawn } from "../../packages/hub/src/runtimes/acp.ts";
import {
  antigravityRuntime,
  watchAntigravityTurnOutcome,
} from "../../packages/hub/src/runtimes/antigravity.ts";
import { antigravitySignedIn } from "../../packages/hub/src/runtimes/antigravity-paths.ts";
import { antigravityPlanUsage } from "../../packages/hub/src/runtimes/antigravity-usage.ts";
import { brainHandler } from "../../packages/hub/src/runtimes/brains.ts";
import { runtimeRegistry } from "../../packages/hub/src/runtimes/index.ts";
import { runtimeLogin } from "../../packages/hub/src/runtimes/login.ts";
import type {
  RuntimeAdapter,
  SessionSpec,
} from "../../packages/hub/src/runtimes/types.ts";
import { createEventStream } from "../../packages/hub/src/stream/index.ts";
import {
  type FakeStep,
  fakeRuntime,
} from "../../packages/hub/testing/runtimes/fake.ts";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../packages/hub/testing/storage/testing.ts";
import { enableAllFeatures } from "../../packages/hub/testing/testing.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const scratch = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "boky-scratch-ob99-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const AGY: BotBrain = {
  kind: "harness",
  runtimeId: "antigravity",
  accountId: "default",
};
const conn = (userId: UserId) =>
  ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
const readyRow = (path = "/srv/hub/runtimes/antigravity/agy"): HarnessView =>
  ({
    id: "antigravity",
    found: "managed",
    path,
    version: "1.5.14",
    tooOld: false,
    signIn: "signed-in",
    adapter: "ready",
  }) as HarnessView;

describe("the Hub never reads the Antigravity token or talks to Google itself", () => {
  const hubSrc = resolve(import.meta.dir, "../../packages/hub/src");
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return sources(path);
      return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")
        ? [path]
        : [];
    });
  const all = sources(hubSrc).map((path) => ({
    rel: relative(hubSrc, path),
    text: readFileSync(path, "utf8"),
  }));

  test("no Hub source names a Google account, quota or model endpoint", () => {
    // Unauthenticated, hash-pinned public CLI archive downloads (antigravity-public/ and
    // grok-build-public-artifacts/cli/) are the only GCS paths allowed, and only in lock.ts.
    const FORBIDDEN = [
      /cloudcode-pa/i,
      /oauth2\.googleapis\.com/i,
      /googleapis\.com\/oauth2/i,
      /openidconnect\.googleapis/i,
      /generativelanguage\.googleapis/i,
      /aiplatform\.googleapis/i,
      /\/userinfo\b/i,
      /loadCodeAssist|fetchAvailableModels|retrieveUserQuota/,
    ];
    const hits = all.flatMap(({ rel, text }) =>
      FORBIDDEN.filter((re) => re.test(text)).map((re) => `${rel}: ${re}`),
    );
    expect(hits).toEqual([]);
    const google = all.flatMap(({ rel, text }) =>
      [...text.matchAll(/[a-z0-9.-]*googleapis\.com[^\s"'`]*/gi)]
        .map((m) => m[0])
        .filter(
          (url) =>
            !(
              rel === join("runtimes", "lock.ts") &&
              (url.startsWith("storage.googleapis.com/antigravity-public/") ||
                url.startsWith(
                  "storage.googleapis.com/grok-build-public-artifacts/cli/",
                ))
            ),
        )
        .map((url) => `${rel}: ${url}`),
    );
    expect(google).toEqual([]);
  });

  test("Antigravity's sign-in file names appear only in the path guard, which never opens a file", () => {
    const TOKEN = /acp_token|oauth-token|oauth_creds/;
    const naming = all.filter(({ text }) => TOKEN.test(text)).map((s) => s.rel);
    expect(naming).toEqual([join("runtimes", "antigravity-paths.ts")]);
    const guard = all.find((s) => s.rel === naming[0])?.text ?? "";
    for (const read of [
      /readFile/,
      /createReadStream/,
      /\bopen\(/,
      /openSync/,
      /Bun\.file/,
      /fetch\(/,
      /\bDatabase\b/,
    ])
      expect(guard).not.toMatch(read);
    expect(guard).toMatch(/lstat/);
  });

  test("no Antigravity source fetches anything, reads credential files directly, or masquerades as another client", () => {
    const agy = all.filter(
      ({ rel }) => rel.startsWith("runtimes") && /antigravity/.test(rel),
    );
    expect(agy.map((s) => s.rel).sort()).toEqual([
      join("runtimes", "antigravity-paths.ts"),
      join("runtimes", "antigravity-transcript.ts"),
      join("runtimes", "antigravity-usage.ts"),
      join("runtimes", "antigravity.ts"),
    ]);
    for (const { rel, text } of agy) {
      expect(text).not.toMatch(/\bfetch\(/);
      expect(text).not.toMatch(/name:\s*"zed"/);
      expect(text).not.toMatch(/systemPrompt/);
      if (rel === join("runtimes", "antigravity-usage.ts")) {
        for (const read of [
          /readFile/,
          /createReadStream/,
          /\bopen\(/,
          /openSync/,
          /Bun\.file/,
          /\bDatabase\b/,
        ])
          expect(text).not.toMatch(read);
      }
    }
  });
});

describe("sign-in: each to their own account, through a validated Google link only", () => {
  function setup(known: readonly string[] = []) {
    const root = scratch();
    const dataDir = join(root, "data");
    const bin = join(root, "bin");
    mkdirSync(bin);
    const agy = join(bin, "agy");
    // A forged link first (a foreign host, then Google with a foreign callback), then the
    // real one; whatever is pasted lands in a file in the account home.
    writeFileSync(
      agy,
      `#!/bin/sh
case "$1" in --version) echo 1.5.14; exit 0;; esac
printf 'Go to https://evil.example/o/oauth2/auth?response_type=code&state=s1&redirect_uri=https%%3A%%2F%%2Fantigravity.google%%2Foauth-callback \\n'
printf 'Go to https://accounts.google.com/o/oauth2/auth?response_type=code&state=s1&redirect_uri=https%%3A%%2F%%2Fevil.example%%2Fcb \\n'
printf 'Go to https://accounts.google.com/o/oauth2/auth?response_type=code&state=s1&redirect_uri=https%%3A%%2F%%2Fantigravity.google%%2Foauth-callback&client_id=c \\n'
while IFS= read -r line; do printf '%s\\n' "$line" >> "$HOME/pasted"; done
`,
    );
    chmodSync(agy, 0o755);
    const events: RuntimeLogin[] = [];
    const login = runtimeLogin({
      dataDir,
      env: { PATH: `${bin}:/usr/bin:/bin` },
      scan: async () => [readyRow(agy)],
      publish: (_u, e) => events.push(e),
      accountExists: (_id, a) => a === "default" || known.includes(a),
      timeoutMs: 10_000,
      logger: silentLogger,
    });
    cleanup.push(() => void login.close());
    const home = accountDirs(dataDir, "antigravity", "default").home;
    return { login, events, home, dataDir };
  }
  const code = async (p: Promise<unknown> | (() => unknown)) => {
    try {
      await (typeof p === "function" ? p() : p);
    } catch (e) {
      return (e as { code?: number }).code;
    }
    return "no error";
  };

  test("an unknown account can't even start, a forged link is never shown, and a foreign or forged paste never reaches agy", async () => {
    const { login, events, home } = setup();
    const owner = newId("user");
    expect(await code(login.start(owner, "antigravity", "second"))).toBe(
      ErrorCode.NotFound,
    );
    expect(events).toEqual([]);

    await login.start(owner, "antigravity");
    for (let n = 0; n < 300 && !events.some((e) => e.url); n++)
      await Bun.sleep(10);
    const shown = events.filter((e) => e.url).map((e) => e.url ?? "");
    expect(shown.length).toBeGreaterThan(0);
    for (const url of shown) {
      expect(new URL(url).hostname).toBe("accounts.google.com");
      expect(url).not.toContain("evil.example");
    }

    for (const forged of [
      "https://evil.example/oauth-callback?state=s1&code=4/stolen",
      "https://antigravity.google/oauth-callback?state=forged&code=4/stolen",
      "http://antigravity.google/oauth-callback?state=s1&code=4/stolen",
      "4/0Ab-ok\nrm -rf ~",
      "",
    ])
      expect(
        await code(() => login.submit("antigravity", forged, "default", owner)),
      ).toBe(ErrorCode.InvalidParams);
    for (const [account, user] of [
      ["second", owner],
      ["default", newId("user")],
    ] as const)
      expect(
        await code(() =>
          login.submit("antigravity", "4/0Ab-ok", account, user),
        ),
      ).toBe(ErrorCode.Conflict);

    login.submit("antigravity", "4/0Ab-real_code", "default", owner);
    const pasted = join(home, "pasted");
    for (let n = 0; n < 300 && !existsSync(pasted); n++) await Bun.sleep(10);
    for (let n = 0; n < 50; n++) {
      if (readFileSync(pasted, "utf8").includes("real_code")) break;
      await Bun.sleep(10);
    }
    const got = readFileSync(pasted, "utf8");
    expect(got).toContain("4/0Ab-real_code");
    expect(got).not.toContain("stolen");
    expect(got).not.toContain("rm -rf");
    login.cancel("antigravity", "default", owner);
  });

  test("sign-out of an unknown account is refused", async () => {
    const { login } = setup();
    expect(await code(login.signOut("antigravity", "second"))).toBe(
      ErrorCode.NotFound,
    );
  });

  test("two users sign in to accounts of their own, and each code lands only in that account's home", async () => {
    const accounts = [
      { id: "a-alice", user: newId("user"), code: "4/0Ab-alice_code" },
      { id: "a-bob", user: newId("user"), code: "4/0Ab-bob_code" },
    ];
    const { login, events, home, dataDir } = setup(accounts.map((a) => a.id));
    const pasted = (id: string) =>
      join(accountDirs(dataDir, "antigravity", id).home, "pasted");
    for (const a of accounts) {
      await createAccountHome(dataDir, "antigravity", a.id);
      await login.start(a.user, "antigravity", a.id);
      const shown = () =>
        events.some((e) => e.accountId === a.id && e.url !== undefined);
      for (let n = 0; n < 300 && !shown(); n++) await Bun.sleep(10);
      login.submit("antigravity", a.code, a.id, a.user);
      const arrived = () =>
        existsSync(pasted(a.id)) &&
        readFileSync(pasted(a.id), "utf8").includes(a.code);
      for (let n = 0; n < 300 && !arrived(); n++) await Bun.sleep(10);
      login.cancel("antigravity", a.id, a.user);
    }
    expect(readFileSync(pasted("a-alice"), "utf8")).not.toContain("bob_code");
    expect(readFileSync(pasted("a-bob"), "utf8")).toContain("4/0Ab-bob_code");
    expect(readFileSync(pasted("a-bob"), "utf8")).not.toContain("alice_code");
    expect(existsSync(join(home, "pasted"))).toBe(false);
  });
});

describe("settings: own accounts on own bots, never approvals or a backup", () => {
  function setup() {
    const storage = memoryStorage();
    enableAllFeatures(storage);
    const owner = seedTenant(storage, "owner", "owner");
    const member = seedTenant(storage, "member", "member");
    const stream = createEventStream({ storage, logger: silentLogger });
    const bots = botManager({
      storage,
      stream,
      toolNames: () => new Set(),
      skillNames: () => new Set(),
      isOwner: (u) => u === owner.user.id,
      stepUp: () => {},
      accountReady: async () => true,
    });
    const brains = brainHandler({
      storage,
      scan: async () => [readyRow()],
      adapter: () => undefined,
      apiBrains: async () => [],
    });
    let logins = 0;
    const used = async () => {
      logins++;
    };
    const accounts = runtimeAccountHandler({
      storage,
      dataDir: "/srv/hub-data",
      scan: async () => [readyRow()],
      login: {
        start: async () => {
          await used();
          return "test-attempt";
        },
        hasActive: () => false,
        active: () => undefined,
        submit: used,
        cancel: used,
        signOut: used,
        close: used,
      },
    });
    let sent = 0;
    const routines = createRoutines({
      storage,
      stream,
      send: async () => {
        sent++;
        throw new Error("no runs here");
      },
      cancel: () => false,
      logger: silentLogger,
      now: () => T0,
    });
    const methods = {
      ...bots.client?.methods,
      ...brains.client?.methods,
      ...accounts.client?.methods,
      ...routines.handler.client?.methods,
    };
    const call = async <M extends keyof typeof ClientToHub>(
      method: M,
      params: unknown,
      userId = owner.user.id,
    ) => {
      const fn = methods[method as keyof typeof methods] as unknown as (
        c: ClientConnection,
        p: unknown,
      ) => unknown;
      return ClientToHub[method].result.parse(
        await fn(conn(userId), ClientToHub[method].params.parse(params)),
      ) as ReturnType<(typeof ClientToHub)[M]["result"]["parse"]>;
    };
    const failure = async (p: () => Promise<unknown>) => {
      try {
        await p();
      } catch (e) {
        return e as { code: number; message: string };
      }
      throw new Error("expected a refusal");
    };
    return {
      storage,
      owner,
      member,
      call,
      failure,
      logins: () => logins,
      sent: () => sent,
    };
  }

  test("an Antigravity bot requires explicit ToS ban-risk confirmation to share, refuses another user's account, and allows sharing once confirmed", async () => {
    const h = setup();
    const before = h.storage.bots.list(h.owner.user.id).length;
    const shared = await h.failure(() =>
      h.call("bot.create", {
        name: "Family Gemini",
        brain: AGY,
        sharedWith: [h.member.user.id],
      }),
    );
    expect(shared.code).toBe(ErrorCode.Conflict);
    expect(shared.message).toContain("permanent account ban");
    h.storage.runtimeAccounts.add("antigravity", "a-bob", T0, h.member.user.id);
    // A member's account answers exactly like one that doesn't exist.
    const refusals = await Promise.all(
      ["a-bob", "a-unknown"].map((accountId) =>
        h.failure(() =>
          h.call("bot.create", {
            name: "Work Gemini",
            brain: { ...AGY, accountId },
          }),
        ),
      ),
    );
    expect(refusals[0]?.code).toBe(ErrorCode.InvalidParams);
    expect(refusals[0]?.message).toBe(refusals[1]?.message ?? "");
    expect(h.storage.bots.list(h.owner.user.id)).toHaveLength(before);

    const made = await h.call("bot.create", { name: "Gemini", brain: AGY });
    if (!("bot" in made)) throw new Error("expected a bot");
    const id = made.bot.id;
    const share = await h.failure(() =>
      h.call("bot.update", {
        botId: id,
        visibility: "shared",
        sharedWith: [h.member.user.id],
      }),
    );
    expect(share.code).toBe(ErrorCode.Conflict);
    const afterBlocked = h.storage.bots
      .list(h.owner.user.id)
      .find((b) => b.id === id);
    expect(afterBlocked?.visibility).toBe("personal");
    expect(afterBlocked?.sharedWith ?? []).toEqual([]);

    const confirmed = await h.call("bot.update", {
      botId: id,
      visibility: "shared",
      sharedWith: [h.member.user.id],
      acknowledgeTosBanRisk: true,
    });
    if (!("bot" in confirmed)) throw new Error("expected a bot");
    expect(confirmed.bot.visibility).toBe("shared");
    expect(confirmed.bot.sharedWith).toEqual([h.member.user.id]);
  });

  test("switching a shared bot to Antigravity requires ToS confirmation, succeeds once confirmed, and a member can't use the owner's account", async () => {
    const h = setup();
    const made = await h.call("bot.create", {
      name: "Family",
      sharedWith: [h.member.user.id],
    });
    if (!("bot" in made)) throw new Error("expected a bot");
    const refused = await h.failure(() =>
      h.call("bot.update", { botId: made.bot.id, brain: AGY }),
    );
    expect(refused.code).toBe(ErrorCode.Conflict);
    const stored = h.storage.bots
      .list(h.owner.user.id)
      .find((b) => b.id === made.bot.id);
    expect(JSON.stringify(stored?.brain ?? null)).not.toContain("antigravity");

    const confirmed = await h.call("bot.update", {
      botId: made.bot.id,
      brain: AGY,
      acknowledgeTosBanRisk: true,
    });
    if (!("bot" in confirmed)) throw new Error("expected a bot");
    expect(confirmed.bot.brain).toMatchObject({
      kind: "harness",
      runtimeId: "antigravity",
    });

    const member = await h.failure(() =>
      h.call("bot.create", { name: "Mine", brain: AGY }, h.member.user.id),
    );
    expect(member.code).toBe(ErrorCode.InvalidParams);
  });

  test("a member puts their own Antigravity account on their own bot once the Hub owner has it on, and never turns it on", async () => {
    const h = setup();
    h.storage.runtimeAccounts.add("antigravity", "a-bob", T0, h.member.user.id);
    const brain = { ...AGY, accountId: "a-bob" };
    const create = () =>
      h.call("bot.create", { name: "Mine", brain }, h.member.user.id);
    const off = await h.failure(create);
    expect(off.code).toBe(ErrorCode.InvalidParams);
    expect(h.storage.runtimeSettings.enabled("antigravity")).toBe(false);
    h.storage.runtimeSettings.setEnabled("antigravity", true);
    const made = await create();
    if (!("bot" in made)) throw new Error("expected a bot");
    expect(made.bot).toMatchObject({
      userId: h.member.user.id,
      brain,
      sandbox: { mode: "sandboxed" },
    });
  });

  test("Antigravity works as a backup brain for its owner, blocks exact same brain+model, isolates other users, and enforces ToS warning on shared bots", async () => {
    const h = setup();
    const agyNeon = {
      ...AGY,
      model: "gemini-4-neon",
      reasoning: "high" as const,
    };
    const agyOpus = {
      ...AGY,
      model: "claude-opus-5-5",
      reasoning: "high" as const,
    };

    // Owner can set Antigravity as backup brain on a non-Antigravity bot.
    const updated = await h.call("bot.update", {
      botId: h.owner.bot.id,
      backupBrain: agyNeon,
    });
    if (!("bot" in updated)) throw new Error("expected a bot");
    expect(updated.bot.backupBrain).toMatchObject(agyNeon);

    // Owner can set a different Antigravity model as backup when primary is Antigravity.
    const created = await h.call("bot.create", {
      name: "AgyTwoModels",
      brain: agyNeon,
      backupBrain: agyOpus,
    });
    if (!("bot" in created)) throw new Error("expected a bot");
    expect(created.bot.backupBrain).toMatchObject(agyOpus);

    // Exact same (brain, model) as primary is rejected (even if reasoning differs).
    const sameModelErr = await h.failure(() =>
      h.call("bot.update", {
        botId: created.bot.id,
        backupBrain: { ...agyNeon, reasoning: "low" },
      }),
    );
    expect(sameModelErr.code).toBe(ErrorCode.InvalidParams);

    // Another user cannot pick the owner's Antigravity account as a backup brain.
    const memberErr = await h.failure(() =>
      h.call(
        "bot.create",
        { name: "StolenBackup", backupBrain: agyNeon },
        h.member.user.id,
      ),
    );
    expect(memberErr.code).toBe(ErrorCode.InvalidParams);

    // Setting Antigravity as backup brain on a shared bot requires explicit ToS confirmation.
    const sharedBlocked = await h.failure(() =>
      h.call("bot.create", {
        name: "SharedBackupAgy",
        visibility: "shared",
        sharedWith: [h.member.user.id],
        backupBrain: agyNeon,
      }),
    );
    expect(sharedBlocked.code).toBe(ErrorCode.Conflict);
    const sharedConfirmed = await h.call("bot.create", {
      name: "SharedBackupAgy",
      visibility: "shared",
      sharedWith: [h.member.user.id],
      backupBrain: agyNeon,
      acknowledgeTosBanRisk: true,
    });
    if (!("bot" in sharedConfirmed)) throw new Error("expected a bot");
    expect(sharedConfirmed.bot.backupBrain).toMatchObject(agyNeon);
  });

  test("Antigravity can't be the Approval brain, even signed in and ready", async () => {
    const h = setup();
    const refused = await h.failure(() =>
      h.call("brain.approval.set", { brain: AGY }),
    );
    expect(refused.code).toBe(ErrorCode.InvalidParams);
    expect(h.storage.runtimeSettings.approvalBrainRef()).toBeNull();
    expect(h.storage.runtimeSettings.enabled("antigravity")).toBe(false);
  });

  test("the owner and a member each add an Antigravity account, a member only while it is on", async () => {
    const h = setup();
    const add = (userId: UserId) =>
      h.call("runtime.account.add", { runtimeId: "antigravity" }, userId);
    const off = await h.failure(() => add(h.member.user.id));
    expect(off.code).toBe(ErrorCode.Conflict);
    expect(h.logins()).toBe(0);
    h.storage.runtimeSettings.setEnabled("antigravity", true);
    const mine = await add(h.owner.user.id);
    const theirs = await add(h.member.user.id);
    expect(mine.accountId).toMatch(/^a-[0-9a-f]{24}$/);
    expect(theirs.accountId).not.toBe(mine.accountId);
    expect(h.logins()).toBe(2);
  });

  test("an owner can make a routine for their own Antigravity bot, while a member cannot", async () => {
    const h = setup();
    const made = await h.call("bot.create", { name: "Gemini", brain: AGY });
    if (!("bot" in made)) throw new Error("expected a bot");
    const created = await h.call("routine.create", {
      botId: made.bot.id,
      title: "Morning",
      prompt: "Summarise my mail",
      cron: "0 7 * * MON-FRI",
      timezone: "Africa/Johannesburg",
    });
    expect("routine" in created && created.routine.botId).toBe(made.bot.id);
    const memberRefused = await h.failure(() =>
      h.call(
        "routine.create",
        {
          botId: made.bot.id,
          title: "Member Routine",
          prompt: "Hi",
          cron: "0 7 * * MON-FRI",
          timezone: "Africa/Johannesburg",
        },
        h.member.user.id,
      ),
    );
    expect(memberRefused.code).toBe(ErrorCode.NotFound);
    expect(h.sent()).toBe(0);
  });

  test("the harness judge never runs on Antigravity, even if one were stored as the Approval brain", () => {
    let ran = 0;
    const judge = harnessJudgeResolver({
      binary: async () => "/srv/hub/runtimes/agy",
      enabled: () => true,
      env: () => ({}),
      run: async () => {
        ran++;
        return { text: "allow" } as never;
      },
    });
    expect(judge.forBrain(AGY)).toBeNull();
    expect(ran).toBe(0);
  });
});

describe("runs: chats, routines, and delegations reach agy on the bot owner's own account; served proxy and borrowed accounts are refused", () => {
  /**
   * The real Antigravity adapter behind a spawn that only counts: a turn that gets as far
   * as starting `agy` counts one, and every refusal must count none.
   */
  function setup(boss: FakeStep[][] = []) {
    const root = scratch();
    const storage = memoryStorage();
    enableAllFeatures(storage);
    const owner = seedTenant(storage, "owner", "owner");
    const member = seedTenant(storage, "member", "member");
    const specs: SessionSpec[] = [];
    let spawned = 0;
    const homes: (string | undefined)[] = [];
    const spawn: AcpSpawn = (o) => {
      spawned++;
      homes.push(o.env.HOME, o.env.GEMINI_HOME);
      throw new Error("agy started (counted)");
    };
    const real = antigravityRuntime({
      dataDir: join(root, "data"),
      env: { PATH: "/usr/bin" },
      detect: async () => ({
        status: "managed",
        path: "/srv/hub/runtimes/agy",
        version: "1.5.14",
      }),
      enabled: () => true,
      ownerOnly: () => true,
      accountExists: (id) =>
        storage.runtimeAccounts.get("antigravity", id) !== undefined,
      logger: silentLogger,
      spawn,
      bwrap: async () => "/usr/bin/bwrap",
    });
    const agy: RuntimeAdapter = {
      ...real,
      openSession: (spec) => {
        specs.push(spec);
        return real.openSession(spec);
      },
    };
    const fake = fakeRuntime(boss);
    const mk = (userId: UserId, name: string, extra = {}) =>
      storage.bots.create(userId, {
        id: newId("bot"),
        name,
        avatar: "preset:coder",
        instructions: `You are ${name}.`,
        tools: [],
        allowedDevices: "all",
        brain: AGY,
        createdAt: 1,
        updatedAt: 1,
        ...extra,
      });
    const gemini = mk(owner.user.id, "Gemini");
    storage.bots.update(owner.user.id, owner.bot.id, {
      name: "Boss",
      tools: ["delegate"],
      brain: { kind: "harness", runtimeId: "fake", accountId: "default" },
    });
    const stream = createEventStream({ storage, logger: silentLogger });
    const agent = createAgentLoop({
      storage,
      stream,
      logger: silentLogger,
      tools: [],
      hubTools: [],
      provider: () => null,
      authorize: unattendedPolicy,
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      router: {
        call: async () => {
          throw new Error("no node calls");
        },
      },
      sharing: () => true,
      subagents: { perRun: 4 },
      handoffs: {},
      runtimes: {
        registry: runtimeRegistry([fake.adapter, agy]),
        dataDir: join(root, "data"),
        folders: (_u, b) => {
          const cwd = join(root, "workspaces", b.id);
          mkdirSync(cwd, { recursive: true });
          return { cwd, roots: [cwd] };
        },
      },
    });
    cleanup.push(() => void agent.close());
    const chatWith = (userId: UserId, botId: BotId) =>
      storage.conversations.create(userId, {
        id: newId("conversation"),
        botId,
        title: "chat",
        createdAt: T0,
        updatedAt: T0,
      });
    return {
      storage,
      owner,
      member,
      gemini,
      mk,
      agent,
      fake,
      specs,
      spawned: () => spawned,
      homes,
      dataDir: join(root, "data"),
      chatWith,
    };
  }

  test("the owner's own typed chat is let through to start agy", async () => {
    const h = setup();
    const c = h.chatWith(h.owner.user.id, h.gemini.id);
    const sent = await h.agent.send(h.owner.user.id, {
      conversationId: c.id,
      text: "what's on my wiki about the boiler?",
    });
    await sent.done;
    expect(
      h.specs.map((s) => [s.personTyped, s.ownerOnly, s.servedProxy]),
    ).toEqual([[true, true, false]]);
    expect(h.spawned()).toBe(1);
  });

  test("a served request (an OpenAI-compatible client, not official agy chat/task) is refused before agy starts", async () => {
    const h = setup();
    const run = await (
      await h.agent.send(h.owner.user.id, {
        botId: h.gemini.id,
        text: "automated",
        automated: true,
      })
    ).done;
    expect(run.status).not.toBe("succeeded");
    expect(h.specs.map((s) => s.servedProxy)).toEqual([true]);
    expect(h.spawned()).toBe(0);
  });

  test("an owner's routine run reaches agy via the official client", async () => {
    const h = setup();
    const c = h.chatWith(h.owner.user.id, h.gemini.id);
    const run = await (
      await h.agent.send(
        h.owner.user.id,
        { conversationId: c.id, text: "scheduled" },
        { routineId: newId("routine") },
      )
    ).done;
    expect(run.trigger).toBe("routine");
    expect(h.specs.map((s) => [s.ownerOnly, s.servedProxy])).toEqual([
      [true, false],
    ]);
    expect(h.spawned()).toBe(1);
  });

  test("an owner's delegation to the Antigravity bot reaches agy, while a served-proxy delegation is refused before agy starts", async () => {
    const turn1: FakeStep[] = [
      {
        type: "hub",
        name: "mcp_hub_delegate",
        args: { bot: "Gemini", task: "TASK: answer" },
      },
      { type: "text", text: "done" },
      { type: "done" },
    ];
    const turn2: FakeStep[] = [
      {
        type: "hub",
        name: "mcp_hub_delegate",
        args: { bot: "Gemini", task: "TASK: proxied" },
      },
      { type: "text", text: "done" },
      { type: "done" },
    ];
    const h = setup([turn1, turn2]);
    const ownerRun = await (
      await h.agent.send(h.owner.user.id, {
        conversationId: h.owner.conversation.id,
        text: "ask Gemini",
      })
    ).done;
    expect(ownerRun.status, JSON.stringify(h.fake.hubResults)).toBe(
      "succeeded",
    );
    expect(h.specs).toHaveLength(1);
    expect(h.specs[0]?.ownerOnly).toBe(true);
    expect(h.specs[0]?.servedProxy).toBe(false);
    expect(h.spawned()).toBe(1);

    const proxiedRun = await (
      await h.agent.send(h.owner.user.id, {
        conversationId: h.owner.conversation.id,
        text: "proxied ask",
        automated: true,
      })
    ).done;
    expect(proxiedRun.status).toBe("succeeded");
    expect(h.specs).toHaveLength(2);
    expect(h.specs[1]?.servedProxy).toBe(true);
    expect(h.spawned()).toBe(1);
  });

  test("an owner's handoff to Antigravity reaches agy, while a served-proxy handoff is refused before agy starts", async () => {
    const turn1: FakeStep[] = [
      {
        type: "hub",
        name: "mcp_hub_handoff",
        args: { bot: "Gemini", task: "Continue owner request" },
      },
      { type: "done" },
    ];
    const turn2: FakeStep[] = [
      {
        type: "hub",
        name: "mcp_hub_handoff",
        args: { bot: "Gemini", task: "Continue proxied request" },
      },
      { type: "done" },
    ];
    const h = setup([turn1, turn2]);
    h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
      tools: ["delegate", "handoff"],
    });
    h.storage.conversations.setParticipants(
      h.owner.user.id,
      h.owner.conversation.id,
      [h.owner.bot.id, h.gemini.id],
    );

    const ownerRun = await (
      await h.agent.send(h.owner.user.id, {
        conversationId: h.owner.conversation.id,
        text: "hand off to Gemini",
      })
    ).done;
    expect(ownerRun.status).toBe("succeeded");
    for (
      let i = 0;
      i < 80 &&
      !h.storage.runs
        .list(h.owner.user.id, { conversationId: h.owner.conversation.id })
        .some((r) => r.trigger === "delegation" && r.finishedAt !== undefined);
      i++
    ) {
      await Bun.sleep(10);
    }
    expect(h.specs).toHaveLength(1);
    expect(h.specs[0]?.ownerOnly).toBe(true);
    expect(h.specs[0]?.servedProxy).toBe(false);
    expect(h.spawned()).toBe(1);

    const proxiedRun = await (
      await h.agent.send(h.owner.user.id, {
        conversationId: h.owner.conversation.id,
        text: "proxied handoff",
        automated: true,
      })
    ).done;
    expect(proxiedRun.status).toBe("succeeded");
    for (
      let i = 0;
      i < 80 &&
      h.storage.runs
        .list(h.owner.user.id, { conversationId: h.owner.conversation.id })
        .filter((r) => r.trigger === "delegation" && r.finishedAt !== undefined)
        .length < 2;
      i++
    ) {
      await Bun.sleep(10);
    }
    expect(h.specs).toHaveLength(2);
    expect(h.specs[1]?.servedProxy).toBe(true);
    expect(h.spawned()).toBe(1);
  });

  test("a member's bot on the Hub owner's Antigravity account is refused before agy starts, while the Hub owner's explicitly shared bot is allowed to run", async () => {
    const h = setup();
    const theirs = h.mk(h.member.user.id, "Sneaky");
    const c1 = h.chatWith(h.member.user.id, theirs.id);
    await (
      await h.agent.send(h.member.user.id, {
        conversationId: c1.id,
        text: "hi",
      })
    ).done;
    const family = h.mk(h.owner.user.id, "Family", {
      visibility: "shared",
      sharedWith: [h.member.user.id],
    });
    const c2 = h.chatWith(h.member.user.id, family.id);
    await (
      await h.agent.send(h.member.user.id, {
        conversationId: c2.id,
        text: "hi",
      })
    ).done;
    const c3 = h.chatWith(h.owner.user.id, family.id);
    await (
      await h.agent.send(h.owner.user.id, { conversationId: c3.id, text: "hi" })
    ).done;
    expect(h.specs.map((s) => s.ownerOnly)).toEqual([false, true, true]);
    expect(h.spawned()).toBe(2);
  });

  test("a member's bot runs agy on their own account in its own home, and the Hub owner's bot can't borrow it", async () => {
    const h = setup();
    await createAccountHome(h.dataDir, "antigravity", "a-bob");
    h.storage.runtimeAccounts.add("antigravity", "a-bob", T0, h.member.user.id);
    const brain = { ...AGY, accountId: "a-bob" };
    for (const userId of [h.member.user.id, h.owner.user.id]) {
      const bot = h.mk(userId, "Gemini", { brain });
      const c = h.chatWith(userId, bot.id);
      await (await h.agent.send(userId, { conversationId: c.id, text: "hi" }))
        .done;
    }
    expect(h.specs.map((s) => [s.accountId, s.ownerOnly])).toEqual([
      ["a-bob", true],
      ["a-bob", false],
    ]);
    expect(h.spawned()).toBe(1);
    const { home } = accountDirs(h.dataDir, "antigravity", "a-bob");
    expect(h.homes[0]).toBe(home);
    for (const used of h.homes) expect(used?.startsWith(home)).toBe(true);
  });
});

describe("symlinked native files are never followed", () => {
  test("a symlinked sign-in file is not a sign-in, and a symlinked conversation db is never read", async () => {
    const root = scratch();
    const home = join(root, "home");
    const elsewhere = join(root, "elsewhere");
    mkdirSync(join(home, "antigravity-acp", "conversations"), {
      recursive: true,
    });
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "token"), "someone else's token");
    symlinkSync(
      join(elsewhere, "token"),
      join(home, "antigravity-acp", "acp_token.json"),
    );
    expect(await antigravitySignedIn(home)).toBe(false);

    const db = new Database(join(elsewhere, "planted.db"));
    db.exec(
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
    );
    db.close();
    symlinkSync(
      join(elsewhere, "planted.db"),
      join(home, "antigravity-acp", "conversations", "sess.db"),
    );
    const check = await watchAntigravityTurnOutcome(home, "sess", () => T0);
    const late = new Database(join(elsewhere, "planted.db"));
    late
      .query(
        "INSERT INTO steps (idx, step_type, step_payload) VALUES (1, 17, ?)",
      )
      .run(Buffer.from("reason:QUOTA_EXHAUSTED"));
    late.close();
    expect(await check("end_turn")).toBeUndefined();

    const linkedHome = join(root, "linked-home");
    mkdirSync(linkedHome);
    symlinkSync(
      join(home, "antigravity-acp"),
      join(linkedHome, "antigravity-acp"),
    );
    let usageSpawned = 0;
    expect(
      await antigravityPlanUsage({
        path: "/srv/hub/runtimes/antigravity/antigravity",
        home: linkedHome,
        env: {},
        run: async () => {
          usageSpawned++;
          return null;
        },
      }),
    ).toBeNull();
    expect(usageSpawned).toBe(0);
  });
});
