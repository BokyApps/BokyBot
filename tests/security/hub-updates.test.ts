/**
 * Security & abuse tests for 1-click Hub updates:
 * - Access control: member callers are refused with Forbidden on all hub.update.* methods
 *   and never receive `hub.update.changed` events.
 * - Session auth: `hub.update.apply` rejects sessionless calls on a claimed Hub with
 *   `ReauthRequired` and writes nothing to `request.json`; an active owner session (however
 *   long ago it signed in) succeeds without re-authenticating (2026-12-16).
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
  writeFileSync(join(deployDir, "Dockerfile"), "FROM scratch\n");
  git(repo, "add", "README.md", "deploy/Dockerfile");
  git(repo, "commit", "-m", "init");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-u", "origin", "main");

  const podmanLog = join(root, "podman.log");
  const systemctlLog = join(root, "systemctl.log");

  // Stub podman (unshare runs natively in tmp) and systemctl.
  const podmanStub = join(binDir, "podman");
  writeFileSync(
    podmanStub,
    `#!/bin/sh
if [ "$1" = "unshare" ]; then
  shift
  exec "$@"
fi
printf '%s\\n' "$*" >> "${podmanLog}"
if [ "$1" = "inspect" ]; then
  if [ -n "\${STUB_RUNNING_COMMIT:-}" ]; then
    echo "BOKY_COMMIT=\${STUB_RUNNING_COMMIT}"
  fi
  exit 0
fi
if [ "$1" = "pull" ]; then
  if [ -n "\${STUB_PULL_STDOUT:-}" ]; then
    printf '%b' "\${STUB_PULL_STDOUT}"
  fi
  if [ -n "\${STUB_PULL_STDERR:-}" ]; then
    printf '%s\\n' "\${STUB_PULL_STDERR}" >&2
  fi
  exit "\${STUB_PULL_EXIT:-0}"
fi
if [ "$1" = "build" ]; then
  if [ -n "\${STUB_BUILD_STDOUT:-}" ]; then
    printf '%b' "\${STUB_BUILD_STDOUT}"
  fi
  exit "\${STUB_BUILD_EXIT:-0}"
fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  img="$3"
  case "$*" in
    *"org.bokybot.preflight"*)
      if [ -n "\${STUB_PREFLIGHT_LABEL:-}" ]; then
        echo "\${STUB_PREFLIGHT_LABEL}"
      fi
      ;;
    *"--format {{.Id}}"*|*"'{{.Id}}'"*)
      echo "sha256:0000"
      ;;
    *)
      case "$img" in
        *:sha-*)
          if [ -n "\${STUB_PULLED_COMMIT:-}" ]; then
            echo "BOKY_COMMIT=\${STUB_PULLED_COMMIT}"
          fi
          ;;
        *)
          if [ -n "\${STUB_RUNNING_COMMIT:-}" ]; then
            echo "BOKY_COMMIT=\${STUB_RUNNING_COMMIT}"
          fi
          ;;
      esac
      ;;
  esac
  exit 0
fi
if [ "$1" = "run" ]; then
  case "$*" in
    *"--check-migrations"*)
      if [ -n "\${STUB_PREFLIGHT_STDERR:-}" ]; then
        printf '%s\\n' "\${STUB_PREFLIGHT_STDERR}" >&2
      fi
      exit "\${STUB_PREFLIGHT_EXIT:-0}"
      ;;
  esac
fi
exit 0
`,
  );
  chmodSync(podmanStub, 0o755);

  const systemctlStub = join(binDir, "systemctl");
  writeFileSync(
    systemctlStub,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${systemctlLog}"
exit 0
`,
  );
  chmodSync(systemctlStub, 0o755);

  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  const runAgent = (args: string[], extraEnv: Record<string, string> = {}) =>
    Bun.spawnSync(["/bin/bash", UPDATE_AGENT, ...args], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        XDG_RUNTIME_DIR: root,
        XDG_STATE_HOME: join(root, "state"),
        ...extraEnv,
      },
    });

  return {
    root,
    remote,
    repo,
    deployDir,
    dataDir,
    podmanLog,
    systemctlLog,
    runAgent,
  };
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

test("hub.update.apply rejects sessionless calls and succeeds on an active session without a recent sign-in", async () => {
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

  // Sessionless (bootstrap token) on a claimed Hub -> ReauthRequired.
  await expect(h.call(h.ownerId, "hub.update.apply", {})).rejects.toMatchObject(
    { code: ErrorCode.ReauthRequired },
  );
  expect(existsSync(join(h.dir, "updates", "request.json"))).toBe(false);

  // Past the old 10-minute window, the active session alone succeeds: creates
  // request.json, emits owner event, and audits.
  h.clock.t += REAUTH_MS + 1_000;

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

test("update-agent.sh builds latest origin/main in isolation without mutating dirty or diverged local checkouts", () => {
  const f = makeAgentFixture();
  const reqPath = join(f.dataDir, "updates", "request.json");
  mkdirSync(join(f.dataDir, "updates"), { recursive: true });

  // Advance origin/main from a separate clone so remote is ahead of the local checkout.
  const upstream = join(f.root, "upstream");
  git(f.root, "clone", f.remote, upstream);
  writeFileSync(join(upstream, "README.md"), "v2 from github\n");
  git(upstream, "add", "README.md");
  git(upstream, "commit", "-m", "upstream v2");
  git(upstream, "push", "origin", "main");
  const originSha = git(upstream, "rev-parse", "HEAD");

  // Make the local checkout both diverged (unpushed commit) and dirty (modified + untracked).
  writeFileSync(join(f.repo, "local.txt"), "unpushed local commit\n");
  git(f.repo, "add", "local.txt");
  git(f.repo, "commit", "-m", "local unpushed feature");
  const localHead = git(f.repo, "rev-parse", "HEAD");
  expect(localHead).not.toBe(originSha);
  writeFileSync(join(f.repo, "README.md"), "local uncommitted edit\n");
  writeFileSync(join(f.repo, "dirty.txt"), "local wip\n");

  // Trigger update: must build latest origin/main from isolated temp dir without touching f.repo.
  writeFileSync(reqPath, JSON.stringify({ id: "req-isolated-0001" }));
  const res = f.runAgent([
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
  expect(res.exitCode).toBe(0);

  expect(git(f.repo, "rev-parse", "HEAD")).toBe(localHead);
  expect(readFileSync(join(f.repo, "README.md"), "utf8")).toBe(
    "local uncommitted edit\n",
  );
  expect(readFileSync(join(f.repo, "dirty.txt"), "utf8")).toBe("local wip\n");

  const hostAfter = JSON.parse(
    readFileSync(join(f.dataDir, "updates", "host.json"), "utf8"),
  ) as {
    status: string;
    appliedVersion: string | null;
    appliedCommit: string | null;
    error: string | null;
  };
  expect(hostAfter.status).toBe("updated");
  expect(hostAfter.error).toBeNull();
  expect(hostAfter.appliedCommit).toBe(originSha);
  expect(hostAfter.appliedVersion).toBe(`dev-${originSha.slice(0, 7)}`);

  const podmanCalls = readFileSync(f.podmanLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  const buildCall = podmanCalls.find((line) => line.startsWith("build "));
  expect(buildCall).toBeDefined();
  expect(buildCall).toContain(`--build-arg BOKY_COMMIT=${originSha}`);
  expect(buildCall).not.toContain(` ${f.repo}`);

  // When running container already matches origin/main, short-circuit without building.
  writeFileSync(f.podmanLog, "");
  writeFileSync(reqPath, JSON.stringify({ id: "req-uptodate-0002" }));
  const upToDateRes = f.runAgent(
    [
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
    ],
    { STUB_RUNNING_COMMIT: originSha },
  );
  expect(upToDateRes.exitCode).toBe(0);
  const callsWhenCurrent = readFileSync(f.podmanLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  expect(callsWhenCurrent.some((line) => line.startsWith("build "))).toBe(
    false,
  );
  const hostCurrent = JSON.parse(
    readFileSync(join(f.dataDir, "updates", "host.json"), "utf8"),
  ) as {
    status: string;
    progressMessage: string | null;
    appliedCommit: string | null;
  };
  expect(hostCurrent.status).toBe("updated");
  expect(hostCurrent.progressMessage).toBe("Already up to date.");
  expect(hostCurrent.appliedCommit).toBe(originSha);
});

test("update-agent.sh aborts before tagging or restarting when migration pre-flight fails", () => {
  const f = makeAgentFixture();
  const reqPath = join(f.dataDir, "updates", "request.json");
  mkdirSync(join(f.dataDir, "updates"), { recursive: true });
  writeFileSync(reqPath, JSON.stringify({ id: "req-preflight-0001" }));

  const res = f.runAgent(
    [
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
    ],
    {
      STUB_PREFLIGHT_LABEL: "1",
      STUB_PREFLIGHT_EXIT: "78",
      STUB_PREFLIGHT_STDERR:
        "bokybot-hub: migration preflight failed: database schema is at version 121, but this build only knows versions up to 120.",
    },
  );
  expect(res.exitCode).toBe(0);

  const podmanCalls = readFileSync(f.podmanLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  expect(
    podmanCalls.some(
      (line) => line.startsWith("run ") && line.includes("--check-migrations"),
    ),
  ).toBe(true);
  // Must NOT re-tag :current or restart bokybot-hub!
  expect(podmanCalls.some((line) => line.startsWith("tag "))).toBe(false);
  expect(existsSync(f.systemctlLog)).toBe(false);

  const hostAfter = JSON.parse(
    readFileSync(join(f.dataDir, "updates", "host.json"), "utf8"),
  ) as { status: string; error: string | null };
  expect(hostAfter.status).toBe("failed");
  expect(hostAfter.error).toContain("Pre-flight migration check failed");
  expect(hostAfter.error).toContain("version 121");
});

test("update-agent.sh pulls verified prebuilt GHCR image and skips local build when commit & preflight match", () => {
  const f = makeAgentFixture();
  const originSha = git(f.repo, "rev-parse", "HEAD");
  const reqPath = join(f.dataDir, "updates", "request.json");
  mkdirSync(join(f.dataDir, "updates"), { recursive: true });
  writeFileSync(reqPath, JSON.stringify({ id: "req-prebuilt-0001" }));

  const res = f.runAgent(
    [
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
    ],
    {
      BOKY_PREBUILT_IMAGE_REPO: "ghcr.io/bokyapps/bokybot",
      STUB_PULLED_COMMIT: originSha,
      STUB_PREFLIGHT_LABEL: "1",
    },
  );
  expect(res.exitCode).toBe(0);

  const podmanCalls = readFileSync(f.podmanLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  expect(
    podmanCalls.some(
      (line) => line === `pull ghcr.io/bokyapps/bokybot:sha-${originSha}`,
    ),
  ).toBe(true);
  // Prebuilt pull succeeded and verified: no local container build ran.
  expect(podmanCalls.some((line) => line.startsWith("build "))).toBe(false);
  // Pre-flight migration check still ran before tagging & restart.
  expect(
    podmanCalls.some(
      (line) => line.startsWith("run ") && line.includes("--check-migrations"),
    ),
  ).toBe(true);

  const hostAfter = JSON.parse(
    readFileSync(join(f.dataDir, "updates", "host.json"), "utf8"),
  ) as {
    status: string;
    appliedCommit: string | null;
    progressMessage: string | null;
    error: string | null;
  };
  expect(hostAfter.status).toBe("updated");
  expect(hostAfter.error).toBeNull();
  expect(hostAfter.appliedCommit).toBe(originSha);
  expect(hostAfter.progressMessage).toContain(`main@${originSha.slice(0, 7)}`);
});

test("update-agent.sh rejects prebuilt image with mismatched BOKY_COMMIT and falls back to local build", () => {
  const f = makeAgentFixture();
  const originSha = git(f.repo, "rev-parse", "HEAD");
  const reqPath = join(f.dataDir, "updates", "request.json");
  mkdirSync(join(f.dataDir, "updates"), { recursive: true });
  writeFileSync(reqPath, JSON.stringify({ id: "req-mismatch-0001" }));

  const res = f.runAgent(
    [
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
    ],
    {
      BOKY_PREBUILT_IMAGE_REPO: "ghcr.io/bokyapps/bokybot",
      STUB_PULLED_COMMIT: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      STUB_PREFLIGHT_LABEL: "1",
    },
  );
  expect(res.exitCode).toBe(0);

  const podmanCalls = readFileSync(f.podmanLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  expect(
    podmanCalls.some(
      (line) => line === `pull ghcr.io/bokyapps/bokybot:sha-${originSha}`,
    ),
  ).toBe(true);
  // Mismatched prebuilt image was refused and fell back cleanly to local build.
  expect(podmanCalls.some((line) => line.startsWith("build "))).toBe(true);

  const hostAfter = JSON.parse(
    readFileSync(join(f.dataDir, "updates", "host.json"), "utf8"),
  ) as { status: string; appliedCommit: string | null; error: string | null };
  expect(hostAfter.status).toBe("updated");
  expect(hostAfter.error).toBeNull();
  expect(hostAfter.appliedCommit).toBe(originSha);
});

test("update-agent.sh logs prebuilt GHCR pull error reason and falls back to local build", () => {
  const f = makeAgentFixture();
  const originSha = git(f.repo, "rev-parse", "HEAD");
  const reqPath = join(f.dataDir, "updates", "request.json");
  mkdirSync(join(f.dataDir, "updates"), { recursive: true });
  writeFileSync(reqPath, JSON.stringify({ id: "req-unauth-0001" }));

  const res = f.runAgent(
    [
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
    ],
    {
      BOKY_PREBUILT_IMAGE_REPO: "ghcr.io/bokyapps/bokybot",
      STUB_PULL_EXIT: "1",
      STUB_PULL_STDERR:
        "Error: unable to retrieve auth token: invalid username/password: unauthorized",
    },
  );
  expect(res.exitCode).toBe(0);

  const stderr = res.stderr.toString("utf8");
  expect(stderr).toContain("unavailable");
  expect(stderr).toContain("unauthorized");
  expect(stderr).toContain("falling back to local build");

  const podmanCalls = readFileSync(f.podmanLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  expect(podmanCalls.some((line) => line.startsWith("build "))).toBe(true);

  const hostAfter = JSON.parse(
    readFileSync(join(f.dataDir, "updates", "host.json"), "utf8"),
  ) as { status: string; appliedCommit: string | null; error: string | null };
  expect(hostAfter.status).toBe("updated");
  expect(hostAfter.error).toBeNull();
  expect(hostAfter.appliedCommit).toBe(originSha);
});

test("update-agent.sh --watch self-reloads when updated on disk and skips invalid syntax", async () => {
  const f = makeAgentFixture();
  const scriptCopy = join(f.root, "update-agent-copy.sh");
  const reloadedMarker = join(f.root, "reloaded.txt");
  writeFileSync(scriptCopy, readFileSync(UPDATE_AGENT, "utf8"));
  chmodSync(scriptCopy, 0o755);

  const proc = Bun.spawn(
    [
      "/bin/bash",
      scriptCopy,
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
      "--watch",
    ],
    {
      cwd: f.root,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        PATH: `${join(f.root, "bin")}:${process.env.PATH ?? ""}`,
        XDG_RUNTIME_DIR: f.root,
        XDG_STATE_HOME: join(f.root, "state"),
        BOKY_WATCH_POLL_SECONDS: "0.1",
      },
    },
  );

  const hostPath = join(f.dataDir, "updates", "host.json");
  const waitFor = async (predicate: () => boolean, timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await Bun.sleep(50);
    }
    return false;
  };

  try {
    expect(await waitFor(() => existsSync(hostPath), 5000)).toBe(true);

    // Writing broken syntax must not crash or exec-replace the running watcher.
    writeFileSync(scriptCopy, "#!/usr/bin/env bash\nif true; then\n");
    await Bun.sleep(350);
    expect(proc.exitCode).toBeNull();

    // Replacing with a valid updated script triggers in-place exec reload with original args.
    writeFileSync(
      scriptCopy,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > ${JSON.stringify(reloadedMarker)}\nexit 0\n`,
    );
    chmodSync(scriptCopy, 0o755);

    expect(await waitFor(() => existsSync(reloadedMarker), 5000)).toBe(true);
    expect(await proc.exited).toBe(0);

    const reloadedArgs = readFileSync(reloadedMarker, "utf8").trim();
    expect(reloadedArgs).toContain("--mode podman-quadlet");
    expect(reloadedArgs).toContain("--watch");

    const stderr = await new Response(proc.stderr).text();
    expect(stderr).toContain("failed syntax check; deferring reload");
  } finally {
    try {
      proc.kill();
    } catch {
      // already exited
    }
  }
});

test("update-agent.sh emits granular monotonic progress and redacts secrets on pull and local build paths", () => {
  // 1) Prebuilt pull path streaming Podman blob progress + secret line
  const pullFix = makeAgentFixture();
  const pullSha = git(pullFix.repo, "rev-parse", "HEAD");
  mkdirSync(join(pullFix.dataDir, "updates"), { recursive: true });
  writeFileSync(
    join(pullFix.dataDir, "updates", "request.json"),
    JSON.stringify({ id: "req-prog-pull-01" }),
  );
  const pullRes = pullFix.runAgent(
    [
      "--mode",
      "podman-quadlet",
      "--repo-dir",
      pullFix.repo,
      "--deploy-dir",
      pullFix.deployDir,
      "--data-dir",
      pullFix.dataDir,
      "--port",
      "18080",
      "--once",
    ],
    {
      BOKY_PREBUILT_IMAGE_REPO: "ghcr.io/bokyapps/bokybot",
      STUB_PULLED_COMMIT: pullSha,
      STUB_PREFLIGHT_LABEL: "1",
      STUB_PULL_STDOUT:
        "Trying to pull ghcr.io/bokyapps/bokybot:sha-test\\n" +
        "Copying blob sha256:111111111111 10MiB / 40MiB\\n" +
        "Copying blob sha256:111111111111 done | \\n" +
        "Copying blob sha256:222222222222 done | \\n" +
        "Copying config sha256:333333333333 done | \\n" +
        "Writing manifest to image destination\\n",
    },
  );
  expect(pullRes.exitCode).toBe(0);
  const pullHost = JSON.parse(
    readFileSync(join(pullFix.dataDir, "updates", "host.json"), "utf8"),
  ) as {
    status: string;
    progressPercent: number | null;
    progressPhase: string | null;
    startedAt: number | null;
    recentLines: string[] | null;
  };
  expect(pullHost.status).toBe("updated");
  expect(pullHost.progressPercent).toBe(100);
  expect(pullHost.progressPhase).toBe("verify");
  expect(typeof pullHost.startedAt).toBe("number");
  expect(Array.isArray(pullHost.recentLines)).toBe(true);
  expect(pullHost.recentLines?.some((l) => l.includes("Copying blob"))).toBe(
    true,
  );

  // 2) Local build fallback path with STEP m/n + BokyBot phases + credential leak attempt
  const buildFix = makeAgentFixture();
  mkdirSync(join(buildFix.dataDir, "updates"), { recursive: true });
  writeFileSync(
    join(buildFix.dataDir, "updates", "request.json"),
    JSON.stringify({ id: "req-prog-build-01" }),
  );
  const buildRes = buildFix.runAgent(
    [
      "--mode",
      "podman-quadlet",
      "--repo-dir",
      buildFix.repo,
      "--deploy-dir",
      buildFix.deployDir,
      "--data-dir",
      buildFix.dataDir,
      "--port",
      "18080",
      "--once",
    ],
    {
      BOKY_PREBUILT_IMAGE: "0",
      STUB_BUILD_STDOUT:
        "STEP 01/10: FROM oven/bun:1.4.2-slim\\n" +
        "[boky-build] phase: deps\\n" +
        'STEP 08/10: RUN fetch https://bob:my-build-secret@example.com/pkg?token=tok12345 BOKY_TOKEN=secret_env_val password="quoted_pass" https://pat_only_val@github.com/a/b.git\\n' +
        "[boky-build] phase: nodes\\n" +
        "Built bokybot-node-linux-x64\\n" +
        "[boky-build] phase: bundle\\n" +
        "[boky-build] phase: runtime\\n" +
        "COMMIT localhost/bokybot-hub:latest\\n",
    },
  );
  expect(buildRes.exitCode).toBe(0);
  const buildHostRaw = readFileSync(
    join(buildFix.dataDir, "updates", "host.json"),
    "utf8",
  );
  expect(buildHostRaw).not.toContain("my-build-secret");
  expect(buildHostRaw).not.toContain("tok12345");
  expect(buildHostRaw).not.toContain("secret_env_val");
  expect(buildHostRaw).not.toContain("quoted_pass");
  expect(buildHostRaw).not.toContain("pat_only_val");
  const buildHost = JSON.parse(buildHostRaw) as {
    status: string;
    progressPercent: number | null;
    progressPhase: string | null;
    recentLines: string[] | null;
  };
  expect(buildHost.status).toBe("updated");
  expect(buildHost.progressPercent).toBe(100);
  expect(buildHost.progressPhase).toBe("verify");
  expect(buildHost.recentLines?.length ?? 0).toBeGreaterThan(2);
}, 15_000);

test("resolve_prebuilt_image_ref strips trailing .git and supports HTTPS/SSH GitHub remotes", () => {
  const agentScript = resolve(
    import.meta.dir,
    "..",
    "..",
    "deploy",
    "update-agent.sh",
  );
  const sha = "5d4b8d4132708ddd9b7518aa38944bc0656830fe";
  const cases: [string, string][] = [
    [
      "https://github.com/BokyApps/BokyBot.git",
      `ghcr.io/bokyapps/bokybot:sha-${sha}`,
    ],
    [
      "https://github.com/BokyApps/BokyBot/",
      `ghcr.io/bokyapps/bokybot:sha-${sha}`,
    ],
    [
      "https://github.com/BokyApps/BokyBot",
      `ghcr.io/bokyapps/bokybot:sha-${sha}`,
    ],
    [
      "git@github.com:BokyApps/BokyBot.git",
      `ghcr.io/bokyapps/bokybot:sha-${sha}`,
    ],
    [
      "ssh://git@github.com/BokyApps/BokyBot.git",
      `ghcr.io/bokyapps/bokybot:sha-${sha}`,
    ],
  ];
  const fnScript = `
    eval "$(sed -n '/^resolve_prebuilt_image_ref()/,/^}/p' '${agentScript}')"
    resolve_prebuilt_image_ref "$1" "$2"
  `;
  for (const [remoteUrl, expected] of cases) {
    const res = Bun.spawnSync(["bash", "-c", fnScript, "--", remoteUrl, sha], {
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout.toString().trim()).toBe(expected);
  }
});

test("update-agent keeps host.json heartbeat fresh during silent container commits without masking real hangs", () => {
  const fix = makeAgentFixture();
  const stubPodman = join(fix.root, "bin", "podman");
  const orig = readFileSync(stubPodman, "utf8");
  writeFileSync(
    stubPodman,
    orig.replace(
      'if [ "$1" = "build" ]; then\n',
      'if [ "$1" = "build" ]; then\n  echo "[boky-build] phase: bundle"\n  sleep 2.2\n  echo "COMMIT localhost/bokybot-hub:latest"\n',
    ),
    { mode: 0o755 },
  );
  mkdirSync(join(fix.dataDir, "updates"), { recursive: true });
  writeFileSync(
    join(fix.dataDir, "updates", "request.json"),
    JSON.stringify({ id: "req-heartbeat-01" }),
  );
  const res = fix.runAgent(
    [
      "--mode",
      "podman-quadlet",
      "--repo-dir",
      fix.repo,
      "--deploy-dir",
      fix.deployDir,
      "--data-dir",
      fix.dataDir,
      "--port",
      "18080",
      "--once",
    ],
    {
      BOKY_PREBUILT_IMAGE: "0",
      BOKY_HEARTBEAT_POLL_SECONDS: "1",
      BOKY_BUILD_SILENT_HANG_SECONDS: "10",
    },
  );
  expect(res.exitCode).toBe(0);
  const host = JSON.parse(
    readFileSync(join(fix.dataDir, "updates", "host.json"), "utf8"),
  ) as { status: string; progressPercent: number | null };
  expect(host.status).toBe("updated");
  expect(host.progressPercent).toBe(100);
}, 15_000);

test("update-agent resolves release version from deploy/get.sh for local branch builds", () => {
  const f = makeAgentFixture();
  // Add deploy/get.sh with a pinned 4-part release version to origin/main.
  const work = join(f.root, "work-ver");
  git(f.root, "clone", f.remote, work);
  mkdirSync(join(work, "deploy"), { recursive: true });
  writeFileSync(
    join(work, "deploy", "get.sh"),
    '#!/bin/sh\nVERSION="v0.9.0.0"\n',
  );
  git(work, "add", "deploy/get.sh");
  git(work, "commit", "-m", "chore(release): bump version to v0.9.0.0");
  git(work, "push", "origin", "main");
  const expectedSha = git(work, "rev-parse", "HEAD");

  mkdirSync(join(f.dataDir, "updates"), { recursive: true });
  writeFileSync(
    join(f.dataDir, "updates", "request.json"),
    JSON.stringify({ id: "req-ver-0001" }),
  );
  const res = f.runAgent(
    [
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
    ],
    { BOKY_PREBUILT_IMAGE: "0" },
  );
  expect(res.exitCode).toBe(0);

  const hostAfter = JSON.parse(
    readFileSync(join(f.dataDir, "updates", "host.json"), "utf8"),
  ) as {
    status: string;
    appliedVersion: string | null;
    appliedCommit: string | null;
  };
  expect(hostAfter.status).toBe("updated");
  expect(hostAfter.appliedVersion).toBe("v0.9.0.0");
  expect(hostAfter.appliedCommit).toBe(expectedSha);

  const podmanCalls = readFileSync(f.podmanLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  const buildCall = podmanCalls.find((line) => line.startsWith("build "));
  expect(buildCall).toContain("--build-arg BOKY_VERSION=v0.9.0.0");
  expect(buildCall).toContain(`--build-arg BOKY_COMMIT=${expectedSha}`);
});
