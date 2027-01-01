/**
 * SEC-26 abuse cases (TASKS.md rule 6: a 🛡 task ships abuse cases, not just happy paths).
 *
 * Two boundaries. The containers must not give a compromised Hub (or the proxy in front of
 * it) a way back up or out: a read-only root filesystem, no capabilities, no Docker socket,
 * and a publish on loopback only (T4.04, T8.05, INV-25). And an update must not install code
 * the project did not sign, or an older signed release than the one installed (T9.04,
 * INV-22): the attacker is whoever serves the release, or the registry behind it.
 *
 * The update cases run the real `deploy/install.sh` against stub `docker`, `curl`, `id`,
 * `sleep` and `systemctl` first on PATH, and assert what the installer *did* — which commands
 * ran, in which order, and what it wrote — rather than what its source says. The release
 * check itself runs for real: the stub `docker run` executes `deploy/verify-release.ts` with
 * the paths it was asked to mount, so a wrong mount fails here too.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportPublicKey, generateSigningKeyPair } from "@bokybot/protocol";
import { checkRelease, compareVersions } from "../../deploy/verify-release.ts";
import {
  type ReleaseManifest,
  type SignedRelease,
  signRelease,
  verifyRelease,
} from "../../scripts/release.ts";

const root = join(import.meta.dir, "..", "..");
const deploy = (f: string) => readFileSync(join(root, "deploy", f), "utf8");

/** A YAML mapping, or a loud failure naming what was expected. */
function mapping(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${what} should be a mapping`);
  }
  return value as Record<string, unknown>;
}

function services(file: string): Record<string, unknown> {
  const compose = Bun.YAML.parse(deploy(file)) as unknown;
  return mapping(mapping(compose, "compose").services, "services");
}

const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

describe("the Hub container cannot escalate or reach the host", () => {
  const hub = mapping(services("docker-compose.yml").hub, "services.hub");

  test("the root filesystem is read-only, with size-capped /tmp and scratch home writable", () => {
    // Without this a compromised Hub rewrites its own image or drops a payload on the
    // host-writable layer. State belongs on the /data volume. Both writable tmpfs mounts are
    // size-capped: an unbounded tmpfs is host RAM, so a runaway write would exhaust the host.
    expect(hub.read_only).toBe(true);
    const tmpfs = strings(hub.tmpfs);
    expect(tmpfs.some((t) => t.startsWith("/tmp:size="))).toBe(true);
    expect(tmpfs.some((t) => t.startsWith("/home/bun:size="))).toBe(true);
    for (const mount of tmpfs) {
      const options = mount.split(":")[1]?.split(",") ?? [];
      expect(options.filter((o) => o.startsWith("size="))).toHaveLength(1);
      expect(options.find((o) => o.startsWith("size="))).toMatch(
        /^size=\d+[mMgG]$/,
      );
    }
    // Mounting tmpfs hides the image directory ownership; the Bun user must
    // own its scratch home or startup falls back to the read-only app folder.
    const homeOptions =
      tmpfs
        .find((t) => t.startsWith("/home/bun:"))
        ?.split(":")[1]
        ?.split(",") ?? [];
    for (const option of ["uid=1000", "gid=1000", "mode=0700"])
      expect(homeOptions).toContain(option);
  });

  test("every capability is dropped and none is added back", () => {
    // A Hub binds a high port as an unprivileged user and needs none.
    expect(strings(hub.cap_drop)).toEqual(["ALL"]);
    expect(hub.cap_add).toBeUndefined();
  });

  test("the security options the image and compose set stay on", () => {
    expect(strings(hub.security_opt)).toContain("no-new-privileges:true");
    expect(hub.privileged).toBeUndefined();
  });

  test("no service anywhere is handed the Docker socket", () => {
    // A Hub that can talk to the Docker socket can own its host. Check every deploy file,
    // not only the Hub: an add-on is the next place someone would mount it.
    for (const file of [
      "docker-compose.yml",
      "compose.caddy.yml",
      "compose.cloudflare.yml",
      "compose.tailscale.yml",
    ]) {
      expect({ file, text: deploy(file).includes("docker.sock") }).toEqual({
        file,
        text: false,
      });
    }
  });
});

describe("the proxies and tunnels keep the same floor", () => {
  test("Caddy, the tunnel sidecars: no capabilities but binding, a read-only root, a capped /tmp", () => {
    // Caddy sees every token and cookie in the clear; it runs as root in its image, so
    // dropping capabilities is what takes root's powers away. Binding 80/443 is the only one
    // it gets back, and only Caddy gets one.
    for (const [file, name, add] of [
      ["compose.caddy.yml", "caddy", ["NET_BIND_SERVICE"]],
      ["compose.cloudflare.yml", "cloudflared", []],
      ["compose.tailscale.yml", "tailscale", []],
    ] as const) {
      const service = mapping(services(file)[name], name);
      expect({
        name,
        cap_drop: strings(service.cap_drop),
        cap_add: strings(service.cap_add),
        read_only: service.read_only,
        no_new_privileges: strings(service.security_opt).includes(
          "no-new-privileges:true",
        ),
      }).toEqual({
        name,
        cap_drop: ["ALL"],
        cap_add: [...add],
        read_only: true,
        no_new_privileges: true,
      });
      const tmpfs = strings(service.tmpfs);
      expect(tmpfs.some((t) => t.startsWith("/tmp:size="))).toBe(true);
      for (const mount of tmpfs) expect(mount).toMatch(/:size=\d+[mMgG]$/);
    }
  });

  test("only Caddy opens a host port, and only for the TLS it terminates itself", () => {
    // Tailscale and Cloudflare must not publish anything: the Hub is on the tailnet or the
    // tunnel, never on a host port (T1.08).
    expect(deploy("compose.caddy.yml")).toContain('"443:443"');
    expect(deploy("compose.tailscale.yml")).not.toContain("ports:");
    expect(deploy("compose.cloudflare.yml")).not.toContain("ports:");
  });
});

// ── Signed releases ───────────────────────────────────────────────────────────────

const DIGEST = `sha256:${"ab".repeat(32)}`;
const EVIL_DIGEST = `sha256:${"ee".repeat(32)}`;
const REPO = "ghcr.io/bokyapps/bokybot";

function manifest(
  version: string,
  over: Partial<ReleaseManifest> = {},
): ReleaseManifest {
  return {
    version,
    createdAt: 1_760_000_000_000,
    images: [{ ref: `${REPO}:${version}`, digest: DIGEST }],
    artifacts: [
      {
        target: "bun-linux-x64",
        filename: "bokybot-node-linux-x64.gz",
        sha256: "cd".repeat(32),
      },
    ],
    ...over,
  };
}

async function releaseKey() {
  const pair = await generateSigningKeyPair();
  return { pair, pub: await exportPublicKey(pair.publicKey) };
}

const projectKey = await releaseKey();
const otherKey = await releaseKey();
const signed = (m: ReleaseManifest, key = projectKey) =>
  signRelease(key.pair.privateKey, m, key.pub);

describe("the host's release check accepts exactly what D-12 signs", () => {
  test("a release D-12 signed verifies on the host and names its image by the signed digest", async () => {
    const release = await signed(manifest("v0.2.0"));
    expect((await verifyRelease(release, projectKey.pub)).ok).toBe(true);
    expect(await checkRelease(release, projectKey.pub)).toEqual({
      kind: "newer",
      version: "v0.2.0",
      // The tag is dropped: only the digest the manifest signs is ever pulled.
      image: `${REPO}@${DIGEST}`,
    });
  });

  test("every tampering D-12's verifier refuses, the host refuses too", async () => {
    const good = await signed(manifest("v0.2.0"));
    const other = await signed(manifest("v0.2.0"), otherKey);
    const older = await signed(manifest("v0.1.0"));
    const m = good.manifest;
    const cases: [string, unknown][] = [
      [
        "the image digest swapped for the attacker's",
        {
          ...good,
          manifest: { ...m, images: [{ ...m.images[0], digest: EVIL_DIGEST }] },
        },
      ],
      [
        "the version bumped",
        { ...good, manifest: { ...m, version: "v9.9.9" } },
      ],
      [
        "a binary's hash changed",
        {
          ...good,
          manifest: {
            ...m,
            artifacts: [{ ...m.artifacts[0], sha256: "ee".repeat(32) }],
          },
        },
      ],
      ["signed by another key", other],
      [
        "another key's signature under the pinned key id",
        { ...other, keyId: good.keyId },
      ],
      ["another release's signature", { ...good, signature: older.signature }],
      ["a malformed signature", { ...good, signature: "AAAA" }],
      ["another format", { ...good, format: "bokybot-release/0" }],
      ["no manifest", { ...good, manifest: undefined }],
      ["not an object", "SIGNED"],
    ];
    for (const [what, raw] of cases) {
      const theirs = await verifyRelease(raw, projectKey.pub);
      const ours = await checkRelease(raw, projectKey.pub);
      expect({ what, d12: theirs.ok, host: ours.kind }).toEqual({
        what,
        d12: false,
        host: "refused",
      });
    }
  });

  test("an unknown field D-12 ignores is ignored on the host too, so the two never disagree", async () => {
    const good = await signed(manifest("v0.2.0"));
    const extra = { ...good, manifest: { ...good.manifest, note: "x" } };
    expect((await verifyRelease(extra, projectKey.pub)).ok).toBe(true);
    expect((await checkRelease(extra, projectKey.pub)).kind).toBe("newer");
  });

  test("a validly signed release with no image, or two, is refused rather than guessed at", async () => {
    for (const images of [
      [],
      [
        { ref: `${REPO}:v0.2.0`, digest: DIGEST },
        { ref: "ghcr.io/someone/else:v0.2.0", digest: EVIL_DIGEST },
      ],
    ]) {
      const release = await signed(manifest("v0.2.0", { images }));
      expect(await checkRelease(release, projectKey.pub)).toEqual({
        kind: "refused",
        error: "the release must name exactly one Hub image",
      });
    }
  });

  test("an image name that docker would read as an option or a second reference is refused", async () => {
    for (const ref of [
      "--privileged",
      `${REPO}@${EVIL_DIGEST}`,
      "ghcr.io/BokyApps/x:v1",
      "noslash:v1",
    ]) {
      const release = await signed(
        manifest("v0.2.0", { images: [{ ref, digest: DIGEST }] }),
      );
      expect((await checkRelease(release, projectKey.pub)).kind).toBe(
        "refused",
      );
    }
  });

  test("a refusal names the rule, never a value from the file", async () => {
    const good = await signed(manifest("v0.2.0-attackertext"));
    const forged = {
      ...good,
      manifest: { ...good.manifest, version: "v0.2.1-attackertext" },
    };
    const verdict = await checkRelease(forged, projectKey.pub);
    expect(verdict.kind).toBe("refused");
    expect(JSON.stringify(verdict)).not.toContain("attackertext");
  });
});

describe("an older signed release cannot be replayed to downgrade the Hub", () => {
  test("older is refused, the same version is a no-op, newer goes ahead", async () => {
    const release = await signed(manifest("v0.2.0"));
    expect(await checkRelease(release, projectKey.pub, "v0.3.0")).toEqual({
      kind: "refused",
      error:
        "the release is older than the installed one: refusing a downgrade",
    });
    expect(await checkRelease(release, projectKey.pub, "v0.2.0")).toEqual({
      kind: "installed",
      version: "v0.2.0",
    });
    expect((await checkRelease(release, projectKey.pub, "v0.1.9")).kind).toBe(
      "newer",
    );
    // A final release is newer than its own pre-release, never older.
    expect(
      (await checkRelease(release, projectKey.pub, "v0.2.0-rc.1")).kind,
    ).toBe("newer");
  });

  test("an unreadable installed version fails closed instead of allowing anything", async () => {
    const release = await signed(manifest("v0.2.0"));
    expect((await checkRelease(release, projectKey.pub, "latest")).kind).toBe(
      "refused",
    );
  });

  test("versions order by SemVer, not by string", () => {
    const ordered = [
      "v0.9.0",
      "v0.10.0-alpha",
      "v0.10.0-alpha.2",
      "v0.10.0-alpha.10",
      "v0.10.0-beta",
      "v0.10.0",
      "v1.0.0",
    ];
    for (let i = 0; i + 1 < ordered.length; i++) {
      const a = ordered[i] as string;
      const b = ordered[i + 1] as string;
      expect({ a, b, order: compareVersions(a, b) }).toEqual({
        a,
        b,
        order: -1,
      });
      expect(compareVersions(b, a)).toBe(1);
    }
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("v1.2.3+build.7", "v1.2.3")).toBe(0);
  });

  test("4-part vx.y.z.a versions order cleanly and stay compatible with legacy 3-part tags", () => {
    const ordered = [
      "v0.8.2",
      "v0.8.2.1",
      "v0.9.0.0",
      "v0.9.0.1-rc.1",
      "v0.9.0.1",
      "v0.9.0.2",
      "v0.9.0.10",
      "v0.9.1.0",
      "v0.10.0.0",
      "v1.0.0.0",
    ];
    for (let i = 0; i + 1 < ordered.length; i++) {
      const a = ordered[i] as string;
      const b = ordered[i + 1] as string;
      expect({ a, b, order: compareVersions(a, b) }).toEqual({
        a,
        b,
        order: -1,
      });
      expect(compareVersions(b, a)).toBe(1);
    }
    expect(compareVersions("v0.8.2", "v0.8.2.0")).toBe(0);
    expect(compareVersions("v0.9.1", "0.9.1.0")).toBe(0);
    expect(compareVersions("v0.9.0.1+build.4", "v0.9.0.1")).toBe(0);
    expect(compareVersions("v0.9.0.1-rc.1+build.4", "v0.9.0.1-rc.1")).toBe(0);
    expect(compareVersions("v0.9.0.1.2", "v0.9.0.1")).toBeNull();
    expect(compareVersions("v0.9", "v0.9.0.0")).toBeNull();
  });
});

// ── The installer, run for real against stub tools ────────────────────────────────

const BUN = process.execPath;
const URL_BASE = "https://releases.test/stable";
const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/**
 * The stub `docker`. It keeps just enough state to be honest about what ran: which image the
 * compose tag points at, which one `up` started, what was pulled. `docker run` executes the
 * real verifier, mapping each mounted container path back to the host file it came from.
 */
const DOCKER_STUB = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const dir = process.env.STUB_DIR ?? "";
const args = process.argv.slice(2);
appendFileSync(dir + "/calls", "docker " + args.join(" ") + "\\n");
const read = (f) => { try { return readFileSync(dir + "/" + f, "utf8").trim(); } catch { return ""; } };
const write = (f, v) => writeFileSync(dir + "/" + f, v);
const HUB = "bokybot/hub:dev";
const out = (s) => process.stdout.write(s + "\\n");
const [cmd, sub] = args;
if (cmd === "compose") {
  if (sub === "config") out(HUB);
  if (sub === "up") write("running", read("hub-tag"));
  process.exit(0);
}
if (cmd === "image" && sub === "inspect") {
  const name = args[args.length - 1];
  if (name !== HUB) process.exit(0);
  const id = read("hub-tag");
  if (!id) process.exit(1);
  out(id);
  process.exit(0);
}
if (cmd === "pull") { write("pulled", args[1]); process.exit(0); }
if (cmd === "tag") { if (args[2] === HUB) write("hub-tag", args[1]); process.exit(0); }
if (cmd === "run") {
  const withValue = new Set(["--pull", "--network", "--cap-drop", "--security-opt", "--tmpfs", "-e", "-v", "--entrypoint", "--user"]);
  const mounts = [];
  let entrypoint = "";
  let i = 1;
  for (; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-")) break;
    if (withValue.has(a)) {
      const v = args[++i];
      if (a === "-v") { const [src, dst] = v.split(":"); mounts.push([dst, src]); }
      if (a === "--entrypoint") entrypoint = v;
    }
  }
  const image = args[i];
  if (entrypoint !== "bun" || image !== read("hub-tag")) process.exit(125);
  const mapped = args.slice(i + 1).map((a) => { const m = mounts.find(([dst]) => dst === a); return m ? m[1] : a; });
  const r = Bun.spawnSync([process.execPath, ...mapped], { stdout: "inherit", stderr: "inherit" });
  process.exit(r.exitCode ?? 1);
}
process.exit(0);
`;

/** The stub `curl`: the release URL maps to a fixture folder, the health check to the stub's state. */
const CURL_STUB = `
import { appendFileSync, copyFileSync, existsSync, readFileSync } from "node:fs";
const dir = process.env.STUB_DIR ?? "";
const args = process.argv.slice(2);
appendFileSync(dir + "/calls", "curl " + args.join(" ") + "\\n");
const read = (f) => { try { return readFileSync(dir + "/" + f, "utf8").trim(); } catch { return ""; } };
const url = args.find((a) => /^[a-z]+:\\/\\//.test(a)) ?? "";
if (url.endsWith("/healthz")) {
  const bad = read("bad-image");
  process.exit(bad && read("running") === bad ? 22 : 0);
}
const base = ${JSON.stringify(URL_BASE)} + "/";
if (!url.startsWith(base)) process.exit(7);
const src = (process.env.RELEASE_DIR ?? "") + "/" + url.slice(base.length);
const o = args.indexOf("-o");
if (!existsSync(src) || o === -1) process.exit(22);
copyFileSync(src, args[o + 1]);
process.exit(0);
`;

// SEC-26: id's fake root must also own the fixture. Keep its real permission bits,
// but model external ancestors as a trusted path regardless of the runner's TMPDIR.
const OWNERSHIP_STUB = `
import { dirname, resolve } from "node:path";
const fixture = dirname(process.env.STUB_DIR);
const [tool, ...args] = process.argv.slice(2);
const path = resolve(args.at(-1));
const inside = (p) => p === fixture || p.startsWith(fixture + "/");
if (tool === "find" && inside(resolve(args[0]))) {
  for (let i = 0; i + 1 < args.length; i++) {
    if (args[i] === "-user" && args[i + 1] === "0") {
      args[++i] = String(process.getuid());
    }
  }
}
const r = Bun.spawnSync(["/usr/bin/" + tool, ...args]);
let out = r.stdout.toString();
if (tool === "stat" && r.exitCode === 0 && args[0] === "-c" && args[1] === "%u %a") {
  if (inside(path)) {
    const [uid, mode] = out.trim().split(" ");
    if (uid === String(process.getuid())) out = "0 " + mode + "\\n";
  } else if (path === "/" || fixture.startsWith(path + "/")) {
    out = "0 755\\n";
  }
}
process.stdout.write(out);
process.stderr.write(r.stderr);
process.exit(r.exitCode);
`;

interface Run {
  code: number;
  out: string;
  err: string;
  calls: string[];
}

interface Host {
  dir: string;
  deploy: string;
  state: string;
  systemd: string;
  stub: string;
  release: string;
  run(args: string[]): Run;
  calls(): string[];
}

/**
 * A Hub host as D-10 leaves it: a checkout's deploy/ with settings, the Hub image built from
 * it (`sha256:old`), and optionally a pinned release key, an installed release on record and
 * a signed release on offer.
 */
async function host(
  opts: {
    pinned?: string | null;
    installed?: string;
    offer?: SignedRelease | string;
  } = {},
): Promise<Host> {
  const dir = mkdtempSync(join(tmpdir(), "boky-sec26-"));
  scratch.push(dir);
  const repo = join(dir, "repo");
  const dep = join(repo, "deploy");
  mkdirSync(repo, { mode: 0o755 });
  cpSync(join(root, "deploy"), dep, {
    recursive: true,
    filter: (src) => !/[\\/]\.env$/.test(src),
  });
  // The copy keeps the checkout's own permission bits, which follow whatever umask made the
  // checkout: a group-writable checkout (umask 002) would fail the installer's "root alone
  // can write it" rule for reasons that have nothing to do with the test. A real root-owned
  // checkout is `go-w`, so the fixture is made so too.
  for (const p of [
    dep,
    ...readdirSync(dep, { recursive: true }).map((e) => join(dep, String(e))),
  ]) {
    chmodSync(p, statSync(p).mode & 0o7755);
  }
  writeFileSync(
    join(dep, ".env"),
    "BOKY_NETWORK=local\nBOKY_TOKEN=x\nBOKY_ALLOWED_ORIGINS=http://localhost:8080\n",
    { mode: 0o600 },
  );
  const pinned = opts.pinned === undefined ? projectKey.pub : opts.pinned;
  if (pinned !== null) {
    writeFileSync(join(dep, "release-key.pub"), `${pinned}\n`, {
      mode: 0o644,
    });
  }
  const state = join(dir, "state");
  const systemd = join(dir, "systemd");
  const stub = join(dir, "stub");
  const bin = join(dir, "bin");
  const release = join(dir, "release");
  for (const d of [state, systemd, stub, bin, release]) mkdirSync(d);
  if (opts.installed !== undefined) {
    writeFileSync(join(state, "release-version"), `${opts.installed}\n`);
    writeFileSync(join(state, "release-url"), `${URL_BASE}\n`);
  }
  if (opts.offer !== undefined) {
    writeFileSync(
      join(release, "SIGNED-RELEASE.json"),
      typeof opts.offer === "string" ? opts.offer : JSON.stringify(opts.offer),
    );
  }
  writeFileSync(join(stub, "hub-tag"), "sha256:old");
  writeFileSync(join(stub, "calls"), "");
  writeFileSync(join(stub, "docker.ts"), DOCKER_STUB);
  writeFileSync(join(stub, "curl.ts"), CURL_STUB);
  writeFileSync(join(stub, "ownership.ts"), OWNERSHIP_STUB);
  const sh = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  sh("docker", `exec "${BUN}" "${stub}/docker.ts" "$@"`);
  sh("curl", `exec "${BUN}" "${stub}/curl.ts" "$@"`);
  sh("id", '[ "$*" = -u ] && { echo 0; exit 0; }; exec /usr/bin/id "$@"');
  for (const tool of ["stat", "find"]) {
    sh(tool, `exec "${BUN}" "${stub}/ownership.ts" ${tool} "$@"`);
  }
  sh("sleep", ":");
  sh("systemctl", `echo "systemctl $*" >>"${stub}/calls"`);
  const calls = () =>
    readFileSync(join(stub, "calls"), "utf8").split("\n").filter(Boolean);
  return {
    dir,
    deploy: dep,
    state,
    systemd,
    stub,
    release,
    calls,
    run(args) {
      const before = calls().length;
      const r = Bun.spawnSync(["sh", join(dep, "install.sh"), ...args], {
        cwd: dir,
        stdin: "ignore",
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: dir,
          BOKY_STATE_DIR: state,
          BOKY_SYSTEMD_DIR: systemd,
          STUB_DIR: stub,
          RELEASE_DIR: release,
        },
      });
      return {
        code: r.exitCode ?? -1,
        out: r.stdout.toString(),
        err: r.stderr.toString(),
        calls: calls().slice(before),
      };
    },
  };
}

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
};
/** Nothing from the release reached the image store or the running Hub. */
function untouched(r: Run, h: Host) {
  expect(r.calls.filter((c) => /^docker (pull|tag|load)\b/.test(c))).toEqual(
    [],
  );
  expect(r.calls.filter((c) => c.startsWith("docker compose up"))).toEqual([]);
  expect(read(join(h.stub, "hub-tag"))).toBe("sha256:old");
}
const at = (calls: string[], prefix: string) =>
  calls.findIndex((c) => c.startsWith(prefix));

describe("the installer's update path, run end to end", () => {
  test("a newer signed release is checked on the installed Hub image's Bun, pulled by digest, and started without building", async () => {
    const h = await host({ offer: await signed(manifest("v0.2.0")) });
    const r = h.run(["--update", "--release-url", URL_BASE]);
    expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });

    // The check: in the image already here, with no network and nothing writable.
    const check = r.calls.find((c) => c.startsWith("docker run")) ?? "";
    for (const part of [
      "--pull never",
      "--network none",
      "--read-only",
      "--cap-drop ALL",
      "--entrypoint bun sha256:old",
    ]) {
      expect(check).toContain(part);
    }
    // Then, in order: pull exactly the signed digest, tag it, restart without building.
    const pull = at(r.calls, `docker pull ${REPO}@${DIGEST}`);
    const tag = at(r.calls, `docker tag ${REPO}@${DIGEST} bokybot/hub:dev`);
    const up = at(r.calls, "docker compose up -d --no-build --pull never");
    expect(at(r.calls, "docker run")).toBeLessThan(pull);
    expect(pull).toBeLessThan(tag);
    expect(tag).toBeLessThan(up);
    expect(r.calls.filter((c) => /--build\b|docker load/.test(c))).toEqual([]);
    expect(read(join(h.stub, "running"))).toBe(`${REPO}@${DIGEST}`);
    // Recorded only after it answered: the floor for the next downgrade check.
    expect(read(join(h.state, "release-version"))).toBe("v0.2.0");
    expect(read(join(h.state, "release-url"))).toBe(URL_BASE);
  });

  test("a release whose image digest was swapped after signing never reaches docker pull, tag or a restart", async () => {
    const good = await signed(manifest("v0.2.0"));
    const m = good.manifest;
    const h = await host({
      offer: {
        ...good,
        manifest: {
          ...m,
          images: [{ ref: `${REPO}:v0.2.0`, digest: EVIL_DIGEST }],
        },
      },
    });
    const r = h.run(["--update", "--release-url", URL_BASE]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("the signature does not verify");
    expect(r.err).toContain("refusing to update");
    expect(r.err).not.toContain("ee".repeat(32));
    untouched(r, h);
    expect(existsSync(join(h.state, "release-version"))).toBe(false);
  });

  test("a release signed by another key is refused the same way", async () => {
    const h = await host({
      offer: await signed(manifest("v0.2.0"), otherKey),
    });
    const r = h.run(["--update", "--release-url", URL_BASE]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("not signed by the pinned key");
    untouched(r, h);
  });

  test("a download that is not a signed release at all is refused", async () => {
    const h = await host({ offer: "<html>captive portal</html>" });
    const r = h.run(["--update", "--release-url", URL_BASE]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("refusing to update");
    untouched(r, h);
  });

  test("with no key pinned it refuses before downloading anything, and doesn't crash", async () => {
    const h = await host({
      pinned: null,
      offer: await signed(manifest("v0.2.0")),
    });
    const r = h.run(["--update", "--release-url", URL_BASE]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("no release key is pinned");
    expect(r.calls.filter((c) => c.includes("releases.test"))).toEqual([]);
    expect(r.calls.filter((c) => c.startsWith("docker run"))).toEqual([]);
    untouched(r, h);
  });

  test("an older signed release is refused as a downgrade and the record stays", async () => {
    const h = await host({
      installed: "v0.3.0",
      offer: await signed(manifest("v0.2.0")),
    });
    const r = h.run(["--update"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("refusing a downgrade");
    untouched(r, h);
    expect(read(join(h.state, "release-version"))).toBe("v0.3.0");
  });

  test("the installed release offered again changes nothing", async () => {
    const h = await host({
      installed: "v0.2.0",
      offer: await signed(manifest("v0.2.0")),
    });
    const r = h.run(["--update"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("already on the newest signed release");
    untouched(r, h);
  });

  test("a plain http release URL is refused without a request", async () => {
    const h = await host({ offer: await signed(manifest("v0.2.0")) });
    const r = h.run(["--update", "--release-url", "http://releases.test/x"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("must start with https://");
    expect(r.calls.filter((c) => c.startsWith("curl"))).toEqual([]);
    untouched(r, h);
  });

  test(
    "a release that never becomes healthy is rolled back to the previous image",
    async () => {
      const h = await host({ offer: await signed(manifest("v0.2.0")) });
      writeFileSync(join(h.stub, "bad-image"), `${REPO}@${DIGEST}`);
      const r = h.run(["--update", "--release-url", URL_BASE]);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("back on the previous image");
      const tags = r.calls.filter((c) => c.startsWith("docker tag"));
      expect(tags.at(-1)).toBe("docker tag sha256:old bokybot/hub:dev");
      expect(read(join(h.stub, "running"))).toBe("sha256:old");
      // A failed update is not installed: the next run tries it again.
      expect(existsSync(join(h.state, "release-version"))).toBe(false);
    },
    { timeout: 30_000 },
  );

  test("once a signed release is installed, a plain re-run updates from releases and never rebuilds the checkout", async () => {
    const h = await host({
      installed: "v0.1.0",
      offer: await signed(manifest("v0.2.0")),
    });
    const r = h.run([]);
    expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
    expect(at(r.calls, `docker pull ${REPO}@${DIGEST}`)).toBeGreaterThan(-1);
    expect(r.calls.filter((c) => c.includes("--build"))).toEqual([]);
    expect(read(join(h.state, "release-version"))).toBe("v0.2.0");
  });

  test("--from-checkout rebuilds this checkout only when asked, and keeps the downgrade floor", async () => {
    const h = await host({
      installed: "v0.3.0",
      offer: await signed(manifest("v0.2.0")),
    });
    const r = h.run(["--from-checkout"]);
    expect(r.code).toBe(0);
    expect(r.calls).toContain("docker compose up -d --build");
    expect(r.calls.filter((c) => c.startsWith("docker pull"))).toEqual([]);
    expect(read(join(h.state, "release-version"))).toBe("v0.3.0");
  });
});

describe("automatic updates", () => {
  test("turning them on installs a daily timer that runs the same verified path", async () => {
    const h = await host({ offer: await signed(manifest("v0.2.0")) });
    const on = h.run(["--auto-update", "on", "--release-url", URL_BASE]);
    expect({ code: on.code, err: on.err }).toEqual({ code: 0, err: "" });
    const service = read(join(h.systemd, "bokybot-update.service")) ?? "";
    const timer = read(join(h.systemd, "bokybot-update.timer")) ?? "";
    expect(service).toContain(
      `ExecStart=/bin/sh ${h.deploy}/install.sh --unattended`,
    );
    expect(timer).toContain("OnCalendar=daily");
    expect(on.calls).toContain("systemctl enable --now bokybot-update.timer");
    expect(read(join(h.state, "release-url"))).toBe(URL_BASE);

    // What the timer runs: the unattended update, verified like any other.
    const tick = h.run(["--unattended"]);
    expect({ code: tick.code, err: tick.err }).toEqual({ code: 0, err: "" });
    expect(at(tick.calls, `docker pull ${REPO}@${DIGEST}`)).toBeGreaterThan(-1);
    expect(read(join(h.state, "release-version"))).toBe("v0.2.0");

    const off = h.run(["--auto-update", "off"]);
    expect(off.code).toBe(0);
    expect(existsSync(join(h.systemd, "bokybot-update.timer"))).toBe(false);
    expect(existsSync(join(h.systemd, "bokybot-update.service"))).toBe(false);
  }, 15_000);

  test("while anyone but root can change the checkout, the timer is not installed and its run refuses", async () => {
    // Root runs whatever deploy/ holds, unattended: a user who can edit it (a node acting as
    // that user, T8.05) would get root at the next tick.
    const h = await host({ offer: await signed(manifest("v0.2.0")) });
    chmodSync(join(h.deploy, "install.sh"), 0o666);
    const on = h.run(["--auto-update", "on", "--release-url", URL_BASE]);
    expect(on.code).not.toBe(0);
    expect(on.err).toContain(`root must own ${join(h.deploy, "install.sh")} `);
    expect(readdirSync(h.systemd)).toEqual([]);
    expect(on.calls.filter((c) => c.startsWith("systemctl"))).toEqual([]);

    writeFileSync(join(h.state, "release-url"), `${URL_BASE}\n`);
    const tick = h.run(["--unattended"]);
    expect(tick.code).not.toBe(0);
    expect(tick.err).toContain(
      `root must own ${join(h.deploy, "install.sh")} `,
    );
    expect(tick.calls.filter((c) => c.includes("releases.test"))).toEqual([]);
    untouched(tick, h);

    // A directory on the way that others can write lets them swap deploy/ for their own.
    chmodSync(join(h.deploy, "install.sh"), 0o644);
    chmodSync(join(h.dir, "repo"), 0o777);
    const swap = h.run(["--auto-update", "on", "--release-url", URL_BASE]);
    expect(swap.code).not.toBe(0);
    expect(swap.err).toContain(`root must own ${h.dir}/repo `);
    expect(readdirSync(h.systemd)).toEqual([]);
  });
});

describe("the installer can be read before it runs", () => {
  test("--inspect changes nothing and says it is no check on the script itself", () => {
    // In a copy of deploy/, so a developer's own deploy/.env can neither hide a write nor
    // fail the test.
    const dir = mkdtempSync(join(tmpdir(), "boky-sec26-inspect-"));
    scratch.push(dir);
    const copy = join(dir, "deploy");
    cpSync(join(root, "deploy"), copy, {
      recursive: true,
      filter: (src) => !/[\\/]\.env$/.test(src),
    });
    const list = () =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .map((e) => `${e.parentPath}/${e.name}:${e.isFile() ? "f" : "d"}`)
        .sort();
    const before = list();
    const r = Bun.spawnSync(["sh", join(copy, "install.sh"), "--inspect"], {
      cwd: dir,
      stdin: "ignore",
    });
    const out = r.stdout.toString();
    expect(r.exitCode).toBe(0);
    expect(list()).toEqual(before);
    expect(out).toContain("inspect only");
    expect(out).toContain(`less ${copy}/install.sh`);
    expect(out).toContain("get.docker.com");
    // The Dockerfile's actual base images, not just a pointer to the file.
    expect(out).toContain("oven/bun:");
    expect(out).toContain("SIGNED-RELEASE.json");
  });
});
