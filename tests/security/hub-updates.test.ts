/**
 * Security & abuse tests for 1-click Hub updates:
 * - Access control: member callers are refused with Forbidden on all hub.update.* methods
 *   and never receive `hub.update.changed` events.
 * - Strict step-up auth (`OB-94`): `hub.update.apply` rejects stale/sessionless calls with
 *   `ReauthRequired`, writes nothing to `request.json`, and succeeds only after reauth.
 * - Fail-closed transport: non-HTTPS `BOKY_UPDATE_URL` refuses without making network requests.
 * - Host updater (`deploy/update-agent.sh`): rejects symlinked `request.json`, rejects shell
 *   metacharacter `id` values without command execution, refuses dirty working trees, and
 *   refuses non-fast-forward branches without overwriting unpushed commits.
 */
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createEventStream,
  createHubUpdates,
  createLogger,
  loadConfig,
  REAUTH_MS,
  STEP_UP_METHODS,
  STRICT_STEP_UP,
} from "@bokybot/hub";
import { ErrorCode, newId, type UserId } from "@bokybot/protocol";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const UPDATE_AGENT = join(REPO_ROOT, "deploy", "update-agent.sh");
const OWNER_PASS = "hub-updates-owner-secret-123!";
const TOKEN_CANARY = "hub-updates-token-0123456789abcdefgh";
const VAULT_CANARY = Buffer.alloc(32, 0x42).toString("base64");

async function setupClaimedHub() {
  const dir = mkdtempSync(join(tmpdir(), "boky-updates-sec-"));
  const clock = { t: Date.parse("2026-12-05T12:00:00Z") };
  const logger = createLogger({ level: "silent" });
  const config = loadConfig({
    BOKY_DATA_DIR: dir,
    BOKY_PORT: "0",
    BOKY_LOG_LEVEL: "silent",
    BOKY_TOKEN: TOKEN_CANARY,
    BOKY_VAULT_KEY: VAULT_CANARY,
  });

  const assembled = await assembleHub(config, {
    logger,
    judge: null,
    now: () => clock.t,
  });
  cleanups.push(async () => {
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const claimed = await assembled.accounts.setupAdmin({
    loginName: "owner",
    password: OWNER_PASS,
    ip: "127.0.0.1",
    userAgent: "hub-updates-sec",
  });
  if (!claimed.ok) throw new Error(`setupAdmin failed: ${claimed.code}`);
  const ownerSession = claimed.token;
  const ownerDigest = assembled.accounts.digestOf(ownerSession);

  const memberId = newId("user") as UserId;
  assembled.storage.users.create({
    id: memberId,
    displayName: "Member",
    role: "member",
    createdAt: clock.t,
  });
  const memberToken = assembled.accounts.startSession(
    memberId,
    "hub-updates-sec",
  );
  const memberDigest = assembled.accounts.digestOf(memberToken);

  const call = async (
    userId: UserId,
    method:
      | "hub.update.status"
      | "hub.update.check"
      | "hub.update.apply"
      | "hub.update.dismiss",
    params: unknown,
    session?: string,
  ) => {
    const fn = (
      assembled.handler.client?.methods as
        | Record<string, (c: unknown, p: unknown) => Promise<unknown>>
        | undefined
    )?.[method];
    if (!fn) throw new Error(`missing method ${method}`);
    return await fn(
      {
        identity: {
          role: "client",
          userId,
          ...(session !== undefined ? { session } : {}),
        },
      },
      params,
    );
  };

  return {
    dir,
    clock,
    assembled,
    ownerId: BOOTSTRAP_USER_ID,
    memberId,
    ownerSession,
    ownerDigest,
    memberDigest,
    call,
  };
}

function git(cwd: string, ...args: string[]): string {
  const out = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (!out.success) {
    throw new Error(
      `git ${args.join(" ")} failed: ${out.stderr.toString("utf8")}`,
    );
  }
  return out.stdout.toString("utf8").trim();
}

function makeAgentFixture() {
  const root = mkdtempSync(join(tmpdir(), "boky-agent-sec-"));
  const remote = join(root, "remote.git");
  const repo = join(root, "repo");
  const deployDir = join(repo, "deploy");
  const dataDir = join(root, "data");
  const binDir = join(root, "bin");
  mkdirSync(remote, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  // Bare origin + initial commit on main.
  git(remote, "init", "--bare", "-b", "main");
  git(repo, "init", "-b", "main");
  mkdirSync(deployDir, { recursive: true });
  writeFileSync(join(repo, "README.md"), "v1\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-m", "init");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-u", "origin", "main");

  // Stub podman (unshare runs natively in tmp) and systemctl (fail if unexpectedly called).
  const podmanStub = join(binDir, "podman");
  writeFileSync(
    podmanStub,
    `#!/bin/sh
if [ "$1" = "unshare" ]; then
  shift
  exec "$@"
fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  echo "sha256:0000"
  exit 0
fi
exit 0
`,
  );
  chmodSync(podmanStub, 0o755);

  const systemctlStub = join(binDir, "systemctl");
  writeFileSync(systemctlStub, "#!/bin/sh\nexit 0\n");
  chmodSync(systemctlStub, 0o755);

  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  const runAgent = (args: string[]) =>
    Bun.spawnSync(["/bin/bash", UPDATE_AGENT, ...args], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        XDG_RUNTIME_DIR: root,
      },
    });

  return { root, remote, repo, deployDir, dataDir, runAgent };
}

test("access control: member callers are refused with Forbidden on all hub.update.* methods", async () => {
  const h = await setupClaimedHub();
  for (const method of [
    "hub.update.status",
    "hub.update.check",
    "hub.update.apply",
    "hub.update.dismiss",
  ] as const) {
    await expect(
      h.call(h.memberId, method, {}, h.memberDigest),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  }
  expect(
    h.assembled.storage.events.list(h.memberId, { after: 0, limit: 100 }),
  ).toEqual([]);
});

test("OB-94 strict step-up: hub.update.apply rejects stale/sessionless calls and succeeds after reauth", async () => {
  expect(STEP_UP_METHODS).toContain("hub.update.apply");
  expect(STRICT_STEP_UP).toContain("hub.update.apply");

  const h = await setupClaimedHub();
  mkdirSync(join(h.dir, "updates"), { recursive: true });
  writeFileSync(
    join(h.dir, "updates", "host.json"),
    JSON.stringify({
      mode: "docker-compose",
      channel: "release",
      canApply: true,
      updaterReady: true,
      updatedAt: h.clock.t,
      status: "idle",
    }),
  );

  // Advance clock beyond step-up window -> must refuse with ReauthRequired.
  h.clock.t += REAUTH_MS + 1_000;
  await expect(
    h.call(h.ownerId, "hub.update.apply", {}, h.ownerDigest),
  ).rejects.toMatchObject({ code: ErrorCode.ReauthRequired });
  expect(existsSync(join(h.dir, "updates", "request.json"))).toBe(false);

  // Sessionless (bootstrap token) on a claimed Hub -> ReauthRequired.
  await expect(h.call(h.ownerId, "hub.update.apply", {})).rejects.toMatchObject(
    { code: ErrorCode.ReauthRequired },
  );
  expect(existsSync(join(h.dir, "updates", "request.json"))).toBe(false);

  // Re-authenticate -> succeeds, creates request.json, emits owner event, and audits.
  const reauth = await h.assembled.accounts.reauth({
    token: h.ownerSession,
    password: OWNER_PASS,
    ip: "127.0.0.1",
  });
  expect(reauth.ok).toBe(true);

  const res = (await h.call(
    h.ownerId,
    "hub.update.apply",
    {},
    h.ownerDigest,
  )) as { state: string; requestId: string | null };
  expect(res.state).toBe("applying");
  expect(res.requestId).toBeTruthy();
  expect(existsSync(join(h.dir, "updates", "request.json"))).toBe(true);

  const memberEvents = h.assembled.storage.events.list(h.memberId, {
    after: 0,
    limit: 100,
  });
  expect(memberEvents).toEqual([]);
  const ownerEvents = h.assembled.storage.events.list(h.ownerId, {
    after: 0,
    limit: 100,
  });
  expect(ownerEvents.some((e) => e.type === "hub.update.changed")).toBe(true);
});

test("fail-closed transport: non-https BOKY_UPDATE_URL refuses without network call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boky-upd-https-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let fetched = 0;
  const h = await setupClaimedHub();
  const svc = createHubUpdates({
    dataDir: dir,
    storage: h.assembled.storage,
    stream: createEventStream({
      storage: h.assembled.storage,
      logger: createLogger({ level: "silent" }),
    }),
    releaseUrl: "http://insecure.example.com/releases",
    env: { BOKY_UPDATE_CHANNEL: "release" },
    fetch: async () => {
      fetched += 1;
      return new Response("", { status: 200 });
    },
  });
  cleanups.push(() => svc.close());

  const res = await svc.check();
  expect(fetched).toBe(0);
  expect(res.state).toBe("failed");
  expect(res.error).toContain("https://");
});

test("update-agent.sh rejects symlinked request.json and shell-metacharacter ids safely", () => {
  const f = makeAgentFixture();
  const headBefore = git(f.repo, "rev-parse", "HEAD");
  const initRes = f.runAgent([
    "--mode",
    "podman-quadlet",
    "--repo-dir",
    f.repo,
    "--deploy-dir",
    f.deployDir,
    "--data-dir",
    f.dataDir,
    "--port",
    "18080",
    "--init",
  ]);
  expect(initRes.exitCode).toBe(0);

  const reqPath = join(f.dataDir, "updates", "request.json");

  // Case 1: Symlinked request.json is deleted without running git/build.
  const secretFile = join(f.root, "target.txt");
  writeFileSync(secretFile, "secret");
  symlinkSync(secretFile, reqPath);
  const symRes = f.runAgent([
    "--mode",
    "podman-quadlet",
    "--repo-dir",
    f.repo,
    "--deploy-dir",
    f.deployDir,
    "--data-dir",
    f.dataDir,
    "--port",
    "18080",
    "--once",
  ]);
  expect(symRes.exitCode).toBe(0);
  expect(() => lstatSync(reqPath)).toThrow();
  const hostAfterSym = JSON.parse(
    readFileSync(join(f.dataDir, "updates", "host.json"), "utf8"),
  ) as { status: string };
  expect(hostAfterSym.status).toBe("failed");

  // Case 2: Shell metacharacters inside id do not execute and request is purged.
  const pwnPath = join(f.root, "pwned");
  writeFileSync(
    reqPath,
    JSON.stringify({ id: `$(touch ${pwnPath})`, targetVersion: "; id" }),
  );
  const injRes = f.runAgent([
    "--mode",
    "podman-quadlet",
    "--repo-dir",
    f.repo,
    "--deploy-dir",
    f.deployDir,
    "--data-dir",
    f.dataDir,
    "--port",
    "18080",
    "--once",
  ]);
  expect(injRes.exitCode).toBe(0);
  expect(existsSync(pwnPath)).toBe(false);
  expect(existsSync(reqPath)).toBe(false);
  expect(git(f.repo, "rev-parse", "HEAD")).toBe(headBefore);
});

test("update-agent.sh refuses dirty trees and unpushed local branches without altering HEAD", () => {
  const f = makeAgentFixture();
  const reqPath = join(f.dataDir, "updates", "request.json");

  // Make working tree dirty -> must refuse cleanly.
  mkdirSync(join(f.dataDir, "updates"), { recursive: true });
  writeFileSync(join(f.repo, "dirty.txt"), "local wip\n");
  writeFileSync(reqPath, JSON.stringify({ id: "req-dirty-0001" }));
  const dirtyRes = f.runAgent([
    "--mode",
    "podman-quadlet",
    "--repo-dir",
    f.repo,
    "--deploy-dir",
    f.deployDir,
    "--data-dir",
    f.dataDir,
    "--port",
    "18080",
    "--once",
  ]);
  expect(dirtyRes.exitCode).toBe(0);
  const hostDirty = JSON.parse(
    readFileSync(join(f.dataDir, "updates", "host.json"), "utf8"),
  ) as { status: string; error: string | null };
  expect(hostDirty.status).toBe("failed");
  expect(hostDirty.error).toContain("local changes");
  rmSync(join(f.repo, "dirty.txt"));

  // Create unpushed commit on local checkout -> fast-forward guard refuses without data loss.
  writeFileSync(join(f.repo, "README.md"), "unpushed local commit\n");
  git(f.repo, "add", "README.md");
  git(f.repo, "commit", "-m", "local unpushed feature");
  const unpushedHead = git(f.repo, "rev-parse", "HEAD");

  writeFileSync(reqPath, JSON.stringify({ id: "req-ff-guard-0001" }));
  const ffRes = f.runAgent([
    "--mode",
    "podman-quadlet",
    "--repo-dir",
    f.repo,
    "--deploy-dir",
    f.deployDir,
    "--data-dir",
    f.dataDir,
    "--port",
    "18080",
    "--once",
  ]);
  expect(ffRes.exitCode).toBe(0);
  expect(git(f.repo, "rev-parse", "HEAD")).toBe(unpushedHead);
  const hostFf = JSON.parse(
    readFileSync(join(f.dataDir, "updates", "host.json"), "utf8"),
  ) as { status: string; error: string | null };
  expect(hostFf.status).toBe("failed");
  expect(hostFf.error).toContain("unpushed");
});
