import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Bot, ClientToHub, newId, type UserId } from "@bokybot/protocol";
import type { z } from "zod";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { createLogger } from "../log.ts";
import { createQuarantine } from "../quarantine/index.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubToolContext as HubRunCtx } from "../tools/types.ts";
import { openVault } from "../vault/index.ts";
import { createVaultItems } from "../vault-items/index.ts";
import { type GitApi, GitApiError } from "./api.ts";
import { createGitService } from "./service.ts";
import { GitPermissionError } from "./workspace.ts";

type GitMethod =
  | "git.account.list"
  | "git.account.add"
  | "git.account.update"
  | "git.account.remove"
  | "git.account.test"
  | "git.repos"
  | "git.bot.sync"
  | "git.workspace.diff";

function mockGitApi(): {
  api: GitApi;
  calls: string[];
  setWhoamiFail: (msg?: string) => void;
} {
  const calls: string[] = [];
  let failWhoami: string | undefined;
  const api: GitApi = {
    async whoami(account, token) {
      calls.push(`whoami:${account.provider}:${account.baseUrl}:${token}`);
      if (failWhoami) {
        throw new GitApiError(`${failWhoami} (${token})`, 401);
      }
      return {
        username: account.provider === "forgejo" ? "forge-admin" : "alice",
        email:
          account.provider === "forgejo"
            ? "it@example.com"
            : "alice@example.com",
      };
    },
    async listRepos(account, _token, opts) {
      calls.push(`listRepos:${account.id}:${opts?.query ?? ""}`);
      return {
        repos: [
          {
            accountId: account.id,
            provider: account.provider,
            owner: "acme",
            name: "web-app",
            fullName: "acme/web-app",
            defaultBranch: "main",
            private: true,
            htmlUrl: `${account.baseUrl}/acme/web-app`,
            cloneUrl: `${account.baseUrl}/acme/web-app.git`,
          },
        ],
        hasMore: false,
      };
    },
    async getRepo(account, _token, owner, name) {
      return {
        accountId: account.id,
        provider: account.provider,
        owner,
        name,
        fullName: `${owner}/${name}`,
        defaultBranch: "main",
        private: true,
        htmlUrl: `${account.baseUrl}/${owner}/${name}`,
        cloneUrl: `${account.baseUrl}/${owner}/${name}.git`,
      };
    },
    async readPath(_account, _token, owner, name, filePath) {
      calls.push(`readPath:${owner}/${name}:${filePath}`);
      if (!filePath) {
        return {
          kind: "dir",
          path: "/",
          entries: [
            { name: "README.md", path: "README.md", type: "file", size: 12 },
          ],
        };
      }
      return {
        kind: "file",
        path: filePath,
        content: "server=10.0.0.1\n",
        size: 16,
      };
    },
    async listIssues(_account, _token, owner, name) {
      calls.push(`listIssues:${owner}/${name}`);
      return [
        {
          number: 4,
          title: "Switch firmware",
          state: "open",
          author: "admin",
          labels: ["infra"],
          url: "https://git.example.com/acme/web-app/issues/4",
        },
      ];
    },
    async getIssue(_account, _token, _owner, _name, number) {
      return {
        number,
        title: "Switch firmware",
        state: "open",
        author: "admin",
        labels: [],
        url: `https://git.example.com/acme/web-app/issues/${number}`,
        body: "Upgrade core switch.",
        comments: [{ author: "bot", body: "Scheduled." }],
      };
    },
    async createIssue(_account, _token, owner, name, input) {
      calls.push(`createIssue:${owner}/${name}:${input.title}`);
      return {
        number: 11,
        title: input.title,
        url: `https://git.example.com/${owner}/${name}/issues/11`,
      };
    },
    async listPrs() {
      return [
        {
          number: 7,
          title: "Fix DHCP VLAN",
          state: "open",
          head: "fix/vlan",
          base: "main",
          draft: false,
          labels: [],
          url: "https://git.example.com/acme/web-app/pulls/7",
        },
      ];
    },
    async getPr(_account, _token, _owner, _name, number) {
      return {
        number,
        title: "Fix DHCP VLAN",
        state: "open",
        head: "fix/vlan",
        base: "main",
        draft: false,
        labels: [],
        url: `https://git.example.com/acme/web-app/pulls/${number}`,
        body: "Updated VLAN 20.",
        files: [
          {
            filename: "dhcp.conf",
            status: "modified",
            additions: 2,
            deletions: 1,
          },
        ],
        comments: [],
      };
    },
    async createPr(_account, _token, owner, name, input) {
      calls.push(`createPr:${owner}/${name}:${input.head}->${input.base}`);
      return {
        number: 12,
        title: input.title,
        url: `https://git.example.com/${owner}/${name}/pulls/12`,
        head: input.head,
        base: input.base,
      };
    },
    async comment(_account, _token, owner, name, number, body) {
      calls.push(`comment:${owner}/${name}#${number}:${body}`);
      return {
        id: 99,
        url: `https://git.example.com/${owner}/${name}/issues/${number}#comment-99`,
      };
    },
    async mergePr(_account, _token, owner, name, number, method) {
      calls.push(`mergePr:${owner}/${name}#${number}:${method}`);
      return { merged: true, sha: "abc999", message: "Merged cleanly" };
    },
  };
  return {
    api,
    calls,
    setWhoamiFail: (msg) => {
      failWhoami = msg;
    },
  };
}

const tempDirs: string[] = [];

function setupService() {
  const dataDir = mkdtempSync(join(tmpdir(), "boky-git-svc-"));
  tempDirs.push(dataDir);
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const logger = createLogger({ level: "silent" });
  const events: unknown[] = [];
  const stream = createEventStream({
    storage,
    logger,
    now: () => T0,
    onEvents: (_userId, batch) => events.push(...batch),
  });
  const vault = openVault({
    db: storage.db,
    dataDir,
    key: {
      secretFile: join(dataDir, "vault.key"),
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now: () => T0,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now: () => T0,
  });
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now: () => T0,
  });
  const apiMock = mockGitApi();
  const syncCalls: string[] = [];
  const pushCalls: string[] = [];
  const svc = createGitService({
    storage,
    stream,
    items,
    dataDir,
    logger,
    api: apiMock.api,
    syncClone: async (opts) => {
      syncCalls.push(`${opts.cloneUrl}:${opts.username ?? ""}`);
      mkdirSync(join(opts.targetDir, ".git"), { recursive: true });
      writeFileSync(join(opts.targetDir, "README.md"), "cloned\n");
      return {
        localPath: opts.targetDir,
        branch: opts.defaultBranch ?? "main",
        headSha: "112233445566",
        defaultBranch: opts.defaultBranch ?? "main",
        status: "cloned",
      };
    },
    pushClone: async (opts) => {
      if (opts.permission === "read") {
        throw new GitPermissionError("Read-only access: push denied.");
      }
      const targetBranch = opts.branch ?? opts.defaultBranch ?? "main";
      if (
        opts.permission === "branch_pr" &&
        targetBranch === (opts.defaultBranch ?? "main")
      ) {
        throw new GitPermissionError(
          "Branches & PRs: default branch push denied.",
        );
      }
      pushCalls.push(`${opts.cloneUrl}:${targetBranch}`);
      return {
        branch: targetBranch,
        headSha: "778899aabbcc",
        output: `pushed ${targetBranch}`,
      };
    },
    now: () => T0,
  });

  const rpc = (userId: UserId) => {
    const conn = {
      identity: { role: "client", userId },
    } as unknown as ClientConnection;
    return async <M extends GitMethod>(
      method: M,
      params: z.input<(typeof ClientToHub)[M]["params"]>,
    ): Promise<z.infer<(typeof ClientToHub)[M]["result"]>> => {
      const fn = svc.handler.client?.methods?.[method] as unknown as (
        c: ClientConnection,
        p: unknown,
      ) => unknown;
      const result = await fn(conn, ClientToHub[method].params.parse(params));
      return ClientToHub[method].result.parse(result) as z.infer<
        (typeof ClientToHub)[M]["result"]
      >;
    };
  };

  const tool = (name: string) => {
    const found = svc.tools.find((t) => t.def.spec.name === name);
    if (!found) throw new Error(`missing tool ${name}`);
    return found;
  };

  const runCtx = (bot: Bot, userId: UserId = bot.userId): HubRunCtx => ({
    userId,
    bot,
    tainted: false,
    signal: new AbortController().signal,
    callId: newId("toolCall"),
  });

  return {
    dataDir,
    storage,
    alice,
    bob,
    items,
    svc,
    events,
    apiMock,
    syncCalls,
    pushCalls,
    a: rpc(alice.user.id),
    b: rpc(bob.user.id),
    tool,
    runCtx,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("git/service", () => {
  test("add/list/update/test/repos/remove account lifecycle, vault secrecy, and bot cleanup", async () => {
    const h = setupService();
    const token1 = "fjt_secret_token_one_123";
    const token2 = "fjt_secret_token_two_456";

    const { account } = await h.a("git.account.add", {
      provider: "forgejo",
      label: "Acme Forgejo",
      baseUrl: "https://git.example.com",
      token: token1,
    });
    expect(account.username).toBe("forge-admin");
    expect(account.status).toBe("connected");
    expect(JSON.stringify(account)).not.toContain(token1);

    // Other user cannot see Alice's Git accounts
    expect((await h.b("git.account.list", {})).accounts).toEqual([]);
    expect((await h.a("git.account.list", {})).accounts).toHaveLength(1);

    // Vault holds token (and scrubbed test failure removes token)
    h.apiMock.setWhoamiFail("bad token");
    const failedTest = await h.a("git.account.test", { id: account.id });
    expect(failedTest.account.status).toBe("error");
    expect(failedTest.account.lastError).not.toContain(token1);
    expect(failedTest.account.lastError).toContain("[secret]");

    // Rotate token
    h.apiMock.setWhoamiFail(undefined);
    const updated = await h.a("git.account.update", {
      id: account.id,
      label: "Acme Primary",
      token: token2,
      email: "infra@example.com",
    });
    expect(updated.account.label).toBe("Acme Primary");
    expect(updated.account.email).toBe("infra@example.com");
    expect(updated.account.status).toBe("connected");

    // Browse repos
    const reposRes = await h.a("git.repos", { accountId: account.id });
    expect(reposRes.repos[0]?.fullName).toBe("acme/web-app");

    // Attach repo to Alice's bot and verify clone + cascade remove
    const grant = {
      accountId: account.id,
      provider: "forgejo" as const,
      baseUrl: "https://git.example.com",
      owner: "acme",
      name: "web-app",
      defaultBranch: "main",
      permission: "branch_pr" as const,
    };
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, { repos: [grant] });

    const syncRes = await h.a("git.bot.sync", { botId: h.alice.bot.id });
    expect(syncRes.results).toHaveLength(1);
    expect(syncRes.results[0]?.ok).toBe(true);
    const localPath = syncRes.results[0]?.localPath ?? "";
    expect(existsSync(join(localPath, "README.md"))).toBe(true);

    // Removing account removes vault secret, clears bot grant, emits bot.changed, deletes clone dir
    const rmRes = await h.a("git.account.remove", { id: account.id });
    expect(rmRes.removed).toBe(true);
    expect(existsSync(localPath)).toBe(false);
    const refreshedBot = h.storage.bots.get(h.alice.user.id, h.alice.bot.id);
    expect(refreshedBot?.repos ?? []).toEqual([]);
    expect(
      h.items.list(h.alice.user.id).filter((i) => i.name.startsWith("Git:")),
    ).toEqual([]);
  });

  test("tools enforce 3 permission tiers, owner isolation, and promptContext", async () => {
    const h = setupService();
    const { account } = await h.a("git.account.add", {
      provider: "forgejo",
      label: "Acme",
      baseUrl: "https://git.example.com",
      token: "fjt_tools_token_999",
    });

    const mkGrant = (
      permission: "read" | "branch_pr" | "write",
      name: string,
    ) => ({
      accountId: account.id,
      provider: "forgejo" as const,
      baseUrl: "https://git.example.com",
      owner: "acme",
      name,
      defaultBranch: "main",
      permission,
    });

    const mustBot = (b: Bot | null): Bot => {
      if (!b) throw new Error("expected bot");
      return b;
    };
    const readBot = mustBot(
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        repos: [mkGrant("read", "ReadOnlyRepo")],
      }),
    );

    // Visibility gating by permission tier
    expect(h.tool("repo_list").offeredTo?.(h.alice.user.id, readBot)).toBe(
      true,
    );
    expect(h.tool("repo_read").offeredTo?.(h.alice.user.id, readBot)).toBe(
      true,
    );
    expect(h.tool("repo_push").offeredTo?.(h.alice.user.id, readBot)).toBe(
      false,
    );
    expect(h.tool("repo_merge_pr").offeredTo?.(h.alice.user.id, readBot)).toBe(
      false,
    );
    // Shared-bot isolation: another user never sees Alice's git tools or prompt context
    expect(h.tool("repo_list").offeredTo?.(h.bob.user.id, readBot)).toBe(false);
    expect(h.svc.promptContext(h.bob.user.id, readBot)).toBe("");
    expect(h.svc.promptContext(h.alice.user.id, readBot)).toContain(
      "acme/ReadOnlyRepo",
    );

    // Even direct execution refuses push & create_pr on read-only repo, and blocks shared users
    const deniedShared = await h
      .tool("repo_read")
      .run({ path: "config.yml" }, h.runCtx(readBot, h.bob.user.id));
    expect(deniedShared.status).toBe("error");
    expect(deniedShared.error?.code).toBe("forbidden");

    const deniedCreateIssue = await h
      .tool("repo_create_issue")
      .run({ title: "Nope" }, h.runCtx(readBot));
    expect(deniedCreateIssue.error?.code).toBe("forbidden");

    // Mixed read + branch_pr bot checks per-repo permission!
    const devBot = mustBot(
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        repos: [
          mkGrant("read", "LockedRepo"),
          mkGrant("branch_pr", "InfraRepo"),
        ],
      }),
    );
    expect(h.tool("repo_push").offeredTo?.(h.alice.user.id, devBot)).toBe(true);
    expect(h.tool("repo_merge_pr").offeredTo?.(h.alice.user.id, devBot)).toBe(
      false,
    );

    const lockedIssue = await h
      .tool("repo_create_issue")
      .run({ repo: "LockedRepo", title: "Blocked" }, h.runCtx(devBot));
    expect(lockedIssue.error?.code).toBe("forbidden");

    const pushMainBlocked = await h
      .tool("repo_push")
      .run({ repo: "InfraRepo", branch: "main" }, h.runCtx(devBot));
    expect(pushMainBlocked.error?.code).toBe("forbidden");

    const pushFeatureOk = await h
      .tool("repo_push")
      .run({ repo: "InfraRepo", branch: "feat/vlan" }, h.runCtx(devBot));
    expect(pushFeatureOk.status).toBe("ok");

    const mergeDenied = await h
      .tool("repo_merge_pr")
      .run({ repo: "InfraRepo", number: 7 }, h.runCtx(devBot));
    expect(mergeDenied.error?.code).toBe("forbidden");

    // Full write unlocks merge_pr + default branch push
    const writeBot = mustBot(
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        repos: [mkGrant("write", "InfraRepo")],
      }),
    );
    expect(h.tool("repo_merge_pr").offeredTo?.(h.alice.user.id, writeBot)).toBe(
      true,
    );
    const mergeOk = await h
      .tool("repo_merge_pr")
      .run(
        { repo: "InfraRepo", number: 7, method: "squash" },
        h.runCtx(writeBot),
      );
    expect(mergeOk.status).toBe("ok");
    expect(mergeOk.output).toContain("merged");

    const listed = await h.tool("repo_list").run({}, h.runCtx(writeBot));
    expect(listed.output).toContain("acme/InfraRepo");

    const synced = await h.tool("repo_sync").run({}, h.runCtx(writeBot));
    expect(synced.status).toBe("ok");
    expect(synced.output).toContain("cloned");

    const issues = await h.tool("repo_issues").run({}, h.runCtx(writeBot));
    expect(issues.output).toContain("Switch firmware");

    const prs = await h.tool("repo_prs").run({ number: 7 }, h.runCtx(writeBot));
    expect(prs.output).toContain("Fix DHCP VLAN");

    const createdPr = await h
      .tool("repo_create_pr")
      .run({ title: "Add VLAN", head: "feat/vlan" }, h.runCtx(writeBot));
    expect(createdPr.output).toContain("PR #12");

    const commented = await h
      .tool("repo_comment")
      .run({ number: 12, body: "LGTM" }, h.runCtx(writeBot));
    expect(commented.output).toContain("Commented on #12");
  });

  test("saves and rotates accounts without Hub verification, transitions to connected on test, and skips auto-sync", async () => {
    const h = setupService();
    const token1 = "fjt_unverified_node_secret_1";
    const token2 = "fjt_unverified_node_secret_2";

    // Even when Hub-side api.whoami would fail/time out, verify: false skips whoami and succeeds.
    h.apiMock.setWhoamiFail("connect ETIMEDOUT");
    const { account } = await h.a("git.account.add", {
      provider: "forgejo",
      label: "Node Forgejo",
      baseUrl: "https://git.example.com",
      token: token1,
      username: "alice",
      email: "alice@example.com",
      verify: false,
    });
    expect(account.status).toBe("unverified");
    expect(account.username).toBe("alice");
    expect(account.email).toBe("alice@example.com");
    expect(account.lastUsedAt).toBeUndefined();
    expect(h.apiMock.calls.some((c) => c.startsWith("whoami:"))).toBe(false);
    expect(JSON.stringify(account)).not.toContain(token1);

    // Token is sealed in Vault under the owner
    const vaultItems = h.items
      .list(h.alice.user.id)
      .filter((i) => i.name === "Git: Node Forgejo");
    expect(vaultItems).toHaveLength(1);

    // Rotate token with verify: false while keeping/updating username and never calling whoami
    const rotated = await h.a("git.account.update", {
      id: account.id,
      token: token2,
      username: "bob",
      verify: false,
    });
    expect(rotated.account.status).toBe("unverified");
    expect(rotated.account.username).toBe("bob");
    expect(h.apiMock.calls.some((c) => c.startsWith("whoami:"))).toBe(false);
    expect(JSON.stringify(rotated.account)).not.toContain(token2);

    // Attaching a repo notes the unverified state in promptContext and skips prepareBotRepos auto-sync
    const botWithUnverified = h.storage.bots.update(
      h.alice.user.id,
      h.alice.bot.id,
      {
        repos: [
          {
            accountId: account.id,
            provider: "forgejo",
            baseUrl: "https://git.example.com",
            owner: "acme",
            name: "web-app",
            defaultBranch: "main",
            permission: "branch_pr",
          },
        ],
      },
    );
    if (!botWithUnverified) throw new Error("expected bot");
    expect(h.svc.promptContext(h.alice.user.id, botWithUnverified)).toContain(
      "saved without Hub verification",
    );
    await h.svc.prepareBotRepos(h.alice.user.id, botWithUnverified);
    expect(h.syncCalls).toEqual([]);

    // Explicit git.bot.sync still attempts sync on demand using stored username
    const manualSync = await h.a("git.bot.sync", { botId: h.alice.bot.id });
    expect(manualSync.results).toHaveLength(1);
    expect(manualSync.results[0]?.ok).toBe(true);
    expect(h.syncCalls).toEqual([
      "https://git.example.com/acme/web-app.git:bob",
    ]);

    // Testing later transitions unverified -> connected when Hub can reach the server
    h.apiMock.setWhoamiFail(undefined);
    const tested = await h.a("git.account.test", { id: account.id });
    expect(tested.account.status).toBe("connected");
    expect(tested.account.username).toBe("forge-admin");
    expect(h.apiMock.calls.some((c) => c.startsWith("whoami:"))).toBe(true);
  });

  test("git.workspace.diff returns read-only unified diffs for the owner's bot workspace and denies other users", async () => {
    const h = setupService();
    const wsRepoDir = join(
      h.dataDir,
      "bots",
      h.alice.bot.id,
      "workspace",
      "project-alpha",
    );
    mkdirSync(wsRepoDir, { recursive: true });
    Bun.spawnSync(["git", "init", "-b", "main"], { cwd: wsRepoDir });
    Bun.spawnSync(["git", "config", "user.name", "Alice"], { cwd: wsRepoDir });
    Bun.spawnSync(["git", "config", "user.email", "alice@example.com"], {
      cwd: wsRepoDir,
    });
    writeFileSync(join(wsRepoDir, "app.ts"), "export const v = 1;\n");
    Bun.spawnSync(["git", "add", "app.ts"], { cwd: wsRepoDir });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: wsRepoDir });
    writeFileSync(
      join(wsRepoDir, "app.ts"),
      "export const v = 2;\nexport const power = true;\n",
    );

    const diffRes = await h.a("git.workspace.diff", { botId: h.alice.bot.id });
    expect(diffRes.entries).toHaveLength(1);
    expect(diffRes.entries[0]?.label).toBe("project-alpha");
    expect(diffRes.entries[0]?.branch).toBe("main");
    expect(diffRes.entries[0]?.dirty).toBe(true);
    expect(diffRes.entries[0]?.diff).toContain("+export const power = true;");

    // Non-owner Bob cannot read Alice's bot workspace diff
    await expect(
      h.b("git.workspace.diff", { botId: h.alice.bot.id }),
    ).rejects.toThrow(/no bot by that id/);
  });
});
