/**
 * Regression tests for `deploy/cutover-podman.sh`:
 * - Rejects incompatible candidate images via read-only `--check-migrations` BEFORE
 *   tagging `:current` or restarting `bokybot-hub` (zero downtime).
 * - Automatically rolls back `:current` and restarts `bokybot-hub` when the new image
 *   fails health/stability checks after restart.
 * - Stamps `:last-good` and `$STATE_DIR/last-good-image` after a clean cutover.
 */
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const CUTOVER_SCRIPT = join(REPO_ROOT, "deploy", "cutover-podman.sh");
const UPDATE_AGENT_SCRIPT = join(REPO_ROOT, "deploy", "update-agent.sh");

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function makeCutoverFixture() {
  const root = mkdtempSync(join(tmpdir(), "boky-cutover-test-"));
  const binDir = join(root, "bin");
  const stateDir = join(root, "state");
  const dataDir = join(root, "data");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const podmanLog = join(root, "podman.log");
  const systemctlLog = join(root, "systemctl.log");
  const currentTagFile = join(root, "current-tag.txt");
  writeFileSync(currentTagFile, "sha256:oldgood0001\n");

  const podmanStub = join(binDir, "podman");
  writeFileSync(
    podmanStub,
    `#!/bin/sh
if [ "$1" = "unshare" ]; then
  shift
  exec "$@"
fi
printf '%s\\n' "$*" >> "${podmanLog}"
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  ref="$3"
  case "$*" in
    *"org.bokybot.preflight"*)
      printf '%s\\n' "\${STUB_PREFLIGHT_LABEL:-1}"
      exit 0
      ;;
    *"{{.Id}}"*)
      case "$ref" in
        *":current"*)
          cat "${currentTagFile}"
          exit 0
          ;;
        *"bad-missing"*)
          exit 1
          ;;
        *)
          echo "sha256:newcand0002"
          exit 0
          ;;
      esac
      ;;
  esac
fi
if [ "$1" = "tag" ]; then
  src="$2"
  dst="$3"
  case "$dst" in
    *":current")
      printf '%s\\n' "$src" > "${currentTagFile}"
      ;;
  esac
  exit 0
fi
if [ "$1" = "run" ]; then
  case "$*" in
    *"--check-migrations"*)
      if [ -n "\${STUB_PREFLIGHT_STDERR:-}" ]; then
        printf '%s\\n' "\${STUB_PREFLIGHT_STDERR}" >&2
      else
        echo '{"ok":true,"currentVersion":121,"targetVersion":121,"pending":[]}'
      fi
      exit "\${STUB_PREFLIGHT_EXIT:-0}"
      ;;
  esac
fi
if [ "$1" = "exec" ]; then
  cur=$(cat "${currentTagFile}" | tr -d '\\r\\n')
  if [ "$cur" = "sha256:newcand0002" ] && [ "\${STUB_NEW_HEALTHY:-1}" = "0" ]; then
    exit 1
  fi
  exit 0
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
if [ "$2" = "is-active" ]; then
  cur=$(cat "${currentTagFile}" | tr -d '\\r\\n')
  if [ "$cur" = "sha256:newcand0002" ] && [ "\${STUB_NEW_FAILED:-0}" = "1" ]; then
    echo "failed"
    exit 3
  fi
  echo "active"
  exit 0
fi
if [ "$2" = "show" ]; then
  echo "0"
  exit 0
fi
exit 0
`,
  );
  chmodSync(systemctlStub, 0o755);

  const journalctlStub = join(binDir, "journalctl");
  writeFileSync(journalctlStub, "#!/bin/sh\necho 'mock journal log'\n");
  chmodSync(journalctlStub, 0o755);

  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  const runCutover = (args: string[], extraEnv: Record<string, string> = {}) =>
    Bun.spawnSync(["/bin/bash", CUTOVER_SCRIPT, ...args], {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        XDG_RUNTIME_DIR: root,
        BOKY_CUTOVER_HEALTH_TIMEOUT: "4",
        BOKY_CUTOVER_HEALTH_POLL: "1",
        BOKY_CUTOVER_STABLE_WAIT: "0",
        BOKY_PREFLIGHT_LABEL_ONLY: "1",
        ...extraEnv,
      },
    });

  return {
    root,
    binDir,
    stateDir,
    dataDir,
    podmanLog,
    systemctlLog,
    currentTagFile,
    runCutover,
  };
}

test("cutover-podman.sh rejects migration collision in pre-flight with zero restarts", () => {
  const f = makeCutoverFixture();
  const res = f.runCutover(
    [
      "--image",
      "localhost/bokybot-hub:colliding",
      "--data-dir",
      f.dataDir,
      "--state-dir",
      f.stateDir,
    ],
    {
      STUB_PREFLIGHT_EXIT: "78",
      STUB_PREFLIGHT_STDERR:
        'bokybot-hub: migration preflight failed: migration 121 collision: database applied "conversation_context_handoff", but this build has "provider_free_models"',
    },
  );
  expect(res.exitCode).toBe(1);
  expect(res.stderr.toString("utf8")).toContain("pre-flight FAILED");
  expect(res.stderr.toString("utf8")).toContain("migration 121 collision");
  expect(readFileSync(f.currentTagFile, "utf8").trim()).toBe(
    "sha256:oldgood0001",
  );
  expect(existsSync(f.systemctlLog)).toBe(false);
  expect(
    readFileSync(join(f.stateDir, "last-cutover.status"), "utf8"),
  ).toContain("status=preflight_failed");
});

test("cutover-podman.sh rolls back automatically when new container enters failed state", () => {
  const f = makeCutoverFixture();
  const res = f.runCutover(
    [
      "--image",
      "localhost/bokybot-hub:badboot",
      "--data-dir",
      f.dataDir,
      "--state-dir",
      f.stateDir,
      "--rollback-tag",
      "rollback-pre-badboot",
    ],
    {
      STUB_NEW_FAILED: "1",
      STUB_NEW_HEALTHY: "0",
    },
  );
  expect(res.exitCode).toBe(1);
  // `:current` must have been restored to the previous good image ID!
  expect(readFileSync(f.currentTagFile, "utf8").trim()).toBe(
    "sha256:oldgood0001",
  );
  const sysCalls = readFileSync(f.systemctlLog, "utf8").trim().split("\n");
  expect(sysCalls.filter((l) => l.includes("restart bokybot-hub")).length).toBe(
    2,
  );
  expect(
    readFileSync(join(f.stateDir, "last-cutover.status"), "utf8"),
  ).toContain("status=rolled_back");
});

test("cutover-podman.sh cuts over cleanly and stamps last-good on healthy boot", () => {
  const f = makeCutoverFixture();
  const res = f.runCutover([
    "--image",
    "localhost/bokybot-hub:goodnew",
    "--data-dir",
    f.dataDir,
    "--state-dir",
    f.stateDir,
    "--rollback-tag",
    "rollback-pre-goodnew",
  ]);
  expect(res.exitCode).toBe(0);
  expect(readFileSync(f.currentTagFile, "utf8").trim()).toBe(
    "sha256:newcand0002",
  );
  expect(readFileSync(join(f.stateDir, "last-good-image"), "utf8").trim()).toBe(
    "sha256:newcand0002",
  );
  const podmanCalls = readFileSync(f.podmanLog, "utf8").trim().split("\n");
  expect(
    podmanCalls.some((l) =>
      l.includes(
        "tag sha256:oldgood0001 localhost/bokybot-hub:rollback-pre-goodnew",
      ),
    ),
  ).toBe(true);
  expect(
    podmanCalls.some((l) =>
      l.includes("tag sha256:newcand0002 localhost/bokybot-hub:last-good"),
    ),
  ).toBe(true);
  expect(
    readFileSync(join(f.stateDir, "last-cutover.status"), "utf8"),
  ).toContain("status=ok");
});

test("update-agent.sh --watch holds only its daemon lock while idle so cutover-podman.sh never deadlocks", async () => {
  const f = makeCutoverFixture();
  const agentEnv = {
    ...process.env,
    HOME: f.root,
    PATH: `${f.binDir}:${process.env.PATH ?? ""}`,
    XDG_RUNTIME_DIR: f.root,
  };

  const daemon = Bun.spawn(
    [
      "/bin/bash",
      UPDATE_AGENT_SCRIPT,
      "--mode",
      "podman-quadlet",
      "--data-dir",
      f.dataDir,
      "--port",
      "18080",
      "--watch",
    ],
    {
      cwd: f.root,
      env: agentEnv,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  cleanups.push(() => {
    try {
      daemon.kill("SIGTERM");
    } catch {
      // already exited
    }
  });

  // Wait for the daemon to finish startup and write updates/host.json.
  const hostJson = join(f.dataDir, "updates", "host.json");
  const deadline = Date.now() + 5000;
  while (!existsSync(hostJson) && Date.now() < deadline) {
    await Bun.sleep(50);
  }
  expect(existsSync(hostJson)).toBe(true);

  const daemonLock = join(
    f.root,
    "bokybot-update-agent-daemon-podman-quadlet.lock",
  );
  const deployLock = join(f.root, "bokybot-update-agent-podman-quadlet.lock");

  // 1. Singleton daemon lock IS held: a second --watch exits cleanly without taking over.
  const secondWatch = Bun.spawnSync(
    [
      "/bin/bash",
      UPDATE_AGENT_SCRIPT,
      "--mode",
      "podman-quadlet",
      "--data-dir",
      f.dataDir,
      "--port",
      "18080",
      "--watch",
    ],
    { cwd: f.root, env: agentEnv },
  );
  expect(secondWatch.exitCode).toBe(0);
  expect(secondWatch.stdout.toString("utf8")).toContain(
    "another watch daemon is already active",
  );
  const daemonLockProbe = Bun.spawnSync(["flock", "-n", daemonLock, "true"]);
  expect(daemonLockProbe.exitCode).not.toBe(0);

  // 2. Active deploy lock is NOT held while idle: flock -n and cutover-podman.sh both succeed!
  const deployLockProbe = Bun.spawnSync(["flock", "-n", deployLock, "true"]);
  expect(deployLockProbe.exitCode).toBe(0);

  const cutoverRes = f.runCutover([
    "--image",
    "localhost/bokybot-hub:goodnew",
    "--data-dir",
    f.dataDir,
    "--state-dir",
    f.stateDir,
  ]);
  expect(cutoverRes.exitCode).toBe(0);
  expect(
    readFileSync(join(f.stateDir, "last-cutover.status"), "utf8"),
  ).toContain("status=ok");

  // 3. When deploy lock IS externally held, --once exits gracefully without popping request.json.
  const reqPath = join(f.dataDir, "updates", "request.json");
  writeFileSync(reqPath, JSON.stringify({ id: "req-lock-busy-0001" }));
  const holder = Bun.spawn(["flock", deployLock, "sleep", "30"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanups.push(() => {
    try {
      holder.kill("SIGTERM");
    } catch {
      // already exited
    }
  });
  const lockDeadline = Date.now() + 3000;
  while (Date.now() < lockDeadline) {
    if (Bun.spawnSync(["flock", "-n", deployLock, "true"]).exitCode !== 0) {
      break;
    }
    await Bun.sleep(25);
  }
  const busyOnce = Bun.spawnSync(
    [
      "/bin/bash",
      UPDATE_AGENT_SCRIPT,
      "--mode",
      "podman-quadlet",
      "--data-dir",
      f.dataDir,
      "--port",
      "18080",
      "--once",
    ],
    { cwd: f.root, env: agentEnv },
  );
  expect(busyOnce.exitCode).toBe(0);
  expect(busyOnce.stdout.toString("utf8")).toContain("already active");
  expect(existsSync(reqPath)).toBe(true);

  holder.kill("SIGTERM");
  await holder.exited;
  daemon.kill("SIGTERM");
  await daemon.exited;
});

test("update-agent.sh throttles podman builds with best-effort ionice (-c2 -n7) instead of idle (-c3)", () => {
  const script = readFileSync(UPDATE_AGENT_SCRIPT, "utf8");
  expect(script).toContain("ionice -c2 -n7");
  expect(script).not.toContain("ionice -c3");
  expect(script).toContain("nice -n 19");
  expect(script).toContain("IOWriteBandwidthMax=");
});
