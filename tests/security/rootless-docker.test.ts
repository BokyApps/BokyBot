/**
 * D-14 abuse cases (TASKS.md rule 6: a 🛡 task ships abuse cases in `tests/security/`).
 *
 * Project Mode's sandbox (N-11) needs Docker on the machine it runs on, by default the Hub's own
 * host. A node in the `docker` group, or able to open the Hub's Docker socket, is root there, and
 * root reads `/data`, the vault key and `deploy/.env` (INV-25, T8.05). D-14's opt-in gives the
 * node's user a rootless daemon of its own, and only once that user can't reach the Hub.
 *
 * SEC-26's style: the real `deploy/install.sh --rootless-docker` runs against stub `docker`,
 * `curl`, `getent`, `sudo` and Docker's rootless setuptool, and the tests assert what it did. The
 * permission checks are not stubbed: the stub `sudo` drops to the real `nobody` user with
 * `setpriv`, so "the node user can't read X" is the kernel's answer on real files. That needs
 * root and `setpriv`; without them the cases skip. A real rootless daemon is not started here
 * (this host has no `dockerd-rootless-setuptool.sh`): the D-14 card lists that as left.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const NOBODY = 65534;
const canDrop =
  typeof process.getuid === "function" &&
  process.getuid() === 0 &&
  Bun.which("setpriv") !== null;
const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  err: string;
  calls: string[];
}

/**
 * A Hub host after D-10: a root-owned checkout with private settings, the Hub's Docker socket
 * and data under a root-only Docker root, and `nobody` as the user who ran sudo, with its node
 * service installed.
 */
function hubHost() {
  const base = mkdtempSync(join(tmpdir(), "boky-d14-"));
  scratch.push(base);
  chmodSync(base, 0o755);
  const repo = join(base, "repo");
  const deploy = join(repo, "deploy");
  mkdirSync(repo, { mode: 0o755 });
  cpSync(join(ROOT, "deploy"), deploy, {
    recursive: true,
    filter: (src) => !/[\\/]\.env$/.test(src),
  });
  writeFileSync(
    join(deploy, ".env"),
    "BOKY_NETWORK=local\nBOKY_TOKEN=secret\nBOKY_ALLOWED_ORIGINS=http://localhost:8080\n",
  );
  chmodSync(join(deploy, ".env"), 0o600);

  // The Hub's side: a socket only root and the docker group may open, and a Docker root that
  // only root may enter, holding the data volume and the vault key.
  const sock = join(base, "docker.sock");
  writeFileSync(sock, "");
  chmodSync(sock, 0o660);
  const dockerRoot = join(base, "docker-root");
  const data = join(dockerRoot, "volumes", "deploy_hub-data", "_data");
  mkdirSync(data, { recursive: true });
  chmodSync(dockerRoot, 0o710);
  writeFileSync(join(data, "vault.key"), "key");

  // The node user's home, with node.sh's unit already there.
  const home = join(base, "home");
  const units = join(home, ".config", "systemd", "user");
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, "bokybot-node.service"), "[Service]\n");
  for (const d of [
    home,
    join(home, ".config"),
    join(home, ".config", "systemd"),
    units,
  ]) {
    chownSync(d, NOBODY, NOBODY);
  }
  chownSync(join(units, "bokybot-node.service"), NOBODY, NOBODY);
  chmodSync(home, 0o700);

  writeFileSync(join(base, "subuid"), "nobody:100000:65536\n");
  writeFileSync(join(base, "subgid"), "nobody:100000:65536\n");
  const calls = join(base, "calls");
  writeFileSync(calls, "");
  chmodSync(calls, 0o666);

  const bin = join(base, "bin");
  mkdirSync(bin, { mode: 0o755 });
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const log = (name: string) => `echo "${name} $*" >>"${calls}"`;
  stub(
    "docker",
    `${log("docker")}
case "$1 $2" in
  "compose ps") echo hubcid ;;
  "context inspect") echo "unix://${sock}" ;;
  "inspect --format") echo "${data}" ;;
esac
exit 0`,
  );
  stub("curl", `${log("curl")}\nexit 0`);
  stub("hostname", "echo testhost");
  stub("sleep", ":");
  stub("loginctl", ":");
  stub(
    "getent",
    `[ "$*" = "passwd nobody" ] && { echo "nobody:x:${NOBODY}:${NOBODY}::${home}:/bin/sh"; exit 0; }
exec /usr/bin/getent "$@"`,
  );
  stub(
    "id",
    `[ "$*" = "-nG nobody" ] && [ -e "${base}/in-docker" ] && { echo "nogroup docker"; exit 0; }
exec /usr/bin/id "$@"`,
  );
  // sudo -u <user> ...: the real drop to an unprivileged user, so access checks are the kernel's.
  stub(
    "sudo",
    `${log("sudo")}
[ "$1" = -u ] || exit 1
shift 2
exec setpriv --reuid=${NOBODY} --regid=${NOBODY} --clear-groups "$@"`,
  );
  stub(
    "dockerd-rootless-setuptool.sh",
    `echo "setuptool $* uid=$(/usr/bin/id -u) xdg=$XDG_RUNTIME_DIR" >>"${calls}"`,
  );
  stub("newuidmap", ":");
  stub("newgidmap", ":");
  stub(
    "systemctl",
    `echo "systemctl $* uid=$(/usr/bin/id -u) xdg=$XDG_RUNTIME_DIR bus=$DBUS_SESSION_BUS_ADDRESS" >>"${calls}"
case "$*" in *restart*) [ ! -e "${base}/restart-fails" ] ;; esac`,
  );
  for (const name of ["usermod", "gpasswd", "adduser"]) stub(name, log(name));

  const dropIn = join(
    units,
    "bokybot-node.service.d",
    "10-rootless-docker.conf",
  );
  const readCalls = () =>
    readFileSync(calls, "utf8").split("\n").filter(Boolean);
  return {
    base,
    repo,
    deploy,
    sock,
    dockerRoot,
    bin,
    dropIn,
    run(
      args: string[],
      script = join(deploy, "install.sh"),
      as: string[] = [],
    ): Run {
      const before = readCalls().length;
      const r = Bun.spawnSync([...as, "sh", script, ...args], {
        cwd: base,
        stdin: "ignore",
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: base,
          SUDO_USER: "nobody",
          BOKY_STATE_DIR: join(base, "state"),
          BOKY_SUBUID_FILE: join(base, "subuid"),
          BOKY_SUBGID_FILE: join(base, "subgid"),
        },
      });
      return {
        code: r.exitCode ?? -1,
        out: r.stdout.toString(),
        err: r.stderr.toString(),
        calls: readCalls().slice(before),
      };
    },
  };
}

const INSTALL = ["--network", "local", "--yes", "--rootless-docker"];
type Host = ReturnType<typeof hubHost>;

/** Refused before Docker's tool ran: no daemon, no drop-in, no group change. */
function notSetUp(r: Run, h: Host) {
  expect(r.code).not.toBe(0);
  expect(r.calls.filter((c) => c.startsWith("setuptool"))).toEqual([]);
  expect(existsSync(h.dropIn)).toBe(false);
  expect(r.calls.filter((c) => /^(usermod|gpasswd|adduser)\b/.test(c))).toEqual(
    [],
  );
}

describe("D-14: the node gets its own rootless daemon, never the docker group", () => {
  test.skipIf(!canDrop)(
    "on an isolated host the node user's own daemon is set up and its service points at its own socket",
    () => {
      const h = hubHost();
      const r = h.run(INSTALL);
      expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
      // The isolation check ran as the node's user, before Docker's tool did.
      const check = r.calls.findIndex((c) =>
        c.startsWith("sudo -u nobody sh -c"),
      );
      const setup = r.calls.findIndex((c) => c.startsWith("setuptool install"));
      expect(check).toBeGreaterThan(-1);
      expect(check).toBeLessThan(setup);
      // Docker's tool and systemctl ran as that user, with its own manager's runtime dir.
      expect(r.calls[setup]).toBe(
        `setuptool install uid=${NOBODY} xdg=/run/user/${NOBODY}`,
      );
      expect(r.calls).toContain(
        `systemctl --user restart bokybot-node.service uid=${NOBODY} xdg=/run/user/${NOBODY} bus=unix:path=/run/user/${NOBODY}/bus`,
      );
      expect(readFileSync(h.dropIn, "utf8")).toContain(
        `Environment="DOCKER_HOST=unix:///run/user/${NOBODY}/docker.sock"`,
      );
      expect(r.out).toContain(`unix:///run/user/${NOBODY}/docker.sock`);
      expect(
        r.calls.filter((c) => /^(usermod|gpasswd|adduser)\b/.test(c)),
      ).toEqual([]);
    },
  );

  test.skipIf(!canDrop)(
    "a node user in the docker group is refused: that group is root on this machine",
    () => {
      const h = hubHost();
      writeFileSync(join(h.base, "in-docker"), "");
      const r = h.run(INSTALL);
      notSetUp(r, h);
      expect(r.err).toContain("nobody is in the docker group");
    },
  );

  test.skipIf(!canDrop)(
    "a node user who can open the Hub's Docker socket is refused",
    () => {
      const h = hubHost();
      chmodSync(h.sock, 0o666);
      const r = h.run(INSTALL);
      notSetUp(r, h);
      expect(r.err).toContain(
        `nobody can reach the Hub Docker socket ${h.sock}`,
      );
    },
  );

  test.skipIf(!canDrop)(
    "a node user who can read the Hub's data volume, where the vault key lives, is refused",
    () => {
      const h = hubHost();
      chmodSync(h.dockerRoot, 0o755);
      const r = h.run(INSTALL);
      notSetUp(r, h);
      expect(r.err).toContain("nobody can reach the Hub data and vault key");
    },
  );

  test.skipIf(!canDrop)(
    "a node user who can read deploy/.env is refused, and the token is never printed",
    () => {
      // The installer already re-applies mode 600, so the way in is owning the file.
      const h = hubHost();
      chownSync(join(h.deploy, ".env"), NOBODY, NOBODY);
      const r = h.run(INSTALL);
      notSetUp(r, h);
      expect(r.err).toContain("nobody can reach the Hub settings");
      expect(r.out + r.err).not.toContain("secret");
    },
  );

  test.skipIf(!canDrop)(
    "a node user who can change the compose directory, or swap a directory above it, is refused",
    () => {
      const owned = hubHost();
      chownSync(join(owned.deploy, "docker-compose.yml"), NOBODY, NOBODY);
      const a = owned.run(INSTALL);
      notSetUp(a, owned);
      expect(a.err).toContain(
        `the compose directory: it can write ${owned.deploy}/docker-compose.yml`,
      );

      const parent = hubHost();
      chmodSync(parent.repo, 0o777);
      const b = parent.run(INSTALL);
      notSetUp(b, parent);
      expect(b.err).toContain(
        `the compose directory: it can write ${parent.repo}`,
      );
    },
  );

  test.skipIf(!canDrop)(
    "a host without newuidmap or a subuid range is named in our words before Docker's tool runs",
    () => {
      const noRange = hubHost();
      writeFileSync(join(noRange.base, "subuid"), "someone:100000:65536\n");
      const a = noRange.run(INSTALL);
      notSetUp(a, noRange);
      expect(a.err).toContain("needs a range for nobody");

      // Only provable where the host itself has no newuidmap to fall back on.
      if (!existsSync("/usr/bin/newuidmap") && !existsSync("/bin/newuidmap")) {
        const noMap = hubHost();
        rmSync(join(noMap.bin, "newuidmap"));
        const b = noMap.run(INSTALL);
        notSetUp(b, noMap);
        expect(b.err).toContain("needs newuidmap and newgidmap");
      }
    },
  );

  test.skipIf(!canDrop)(
    "a node service that fails to restart on its new socket fails the install",
    () => {
      const h = hubHost();
      writeFileSync(join(h.base, "restart-fails"), "");
      const r = h.run(INSTALL);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("rootless Docker didn't finish for nobody");
    },
  );
});

describe("D-14: a repair run of the helper on its own", () => {
  test.skipIf(!canDrop)(
    "run by the node user from a shell without XDG_RUNTIME_DIR, systemctl --user still reaches its manager",
    () => {
      // sudo strips XDG_RUNTIME_DIR and the bus address; the helper must set them itself.
      const h = hubHost();
      const r = h.run([], join(h.deploy, "rootless-docker.sh"), [
        "setpriv",
        `--reuid=${NOBODY}`,
        `--regid=${NOBODY}`,
        "--clear-groups",
      ]);
      expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
      expect(r.calls).toContain(
        `systemctl --user daemon-reload uid=${NOBODY} xdg=/run/user/${NOBODY} bus=unix:path=/run/user/${NOBODY}/bus`,
      );
      expect(readFileSync(h.dropIn, "utf8")).toContain(
        `DOCKER_HOST=unix:///run/user/${NOBODY}/docker.sock`,
      );
    },
  );
});

describe("D-14: the opt-in is refused where it can't apply", () => {
  test.skipIf(!canDrop)(
    "--rootless-docker with --no-node is refused before anything changes",
    () => {
      const h = hubHost();
      const r = h.run([...INSTALL, "--no-node"]);
      expect(r.code).toBe(2);
      expect(r.err).toContain(
        "--rootless-docker needs this machine as a device",
      );
      expect(r.calls).toEqual([]);
    },
  );

  test.skipIf(!canDrop)(
    "the helper refuses to run as root, so the daemon is never root's",
    () => {
      const h = hubHost();
      const r = h.run([], join(h.deploy, "rootless-docker.sh"));
      expect(r.code).toBe(1);
      expect(r.err).toContain("not as root");
      expect(r.calls).toEqual([]);
    },
  );
});
