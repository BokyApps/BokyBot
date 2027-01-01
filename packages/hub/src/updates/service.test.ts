import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ErrorCode,
  exportPublicKey,
  generateSigningKeyPair,
} from "@bokybot/protocol";
import {
  type ReleaseManifest,
  signRelease,
} from "../../../../scripts/release.ts";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import { createEventStream } from "../stream/index.ts";
import {
  createHubUpdates,
  type HubUpdatesOptions,
  sanitizeHttpsUrl,
  sanitizeUpdateText,
} from "./service.ts";
import { compareVersions, isValidSemVer } from "./verify.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function setup(
  opts: {
    env?: Record<string, string | undefined>;
    fetch?: HubUpdatesOptions["fetch"];
    releaseUrl?: string;
    releaseKey?: string;
    currentVersion?: string | null;
    currentCommit?: string | null;
    fallbackVersion?: string | null;
    checkIntervalMs?: number;
    initialDelayMs?: number;
    hostPollIntervalMs?: number;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "boky-updates-"));
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner").user.id;
  const member = seedTenant(storage, "member", "member").user.id;
  const events: { userId: string; type: string; data: unknown }[] = [];
  let nowMs = 1_791_000_000_000;
  const stream = createEventStream({
    storage,
    logger: captureLogs().logger,
    onEvents: (userId, es) => {
      for (const e of es) {
        events.push({ userId, type: e.type, data: e.data });
      }
    },
  });

  const svc = createHubUpdates({
    dataDir: dir,
    storage,
    stream,
    logger: captureLogs().logger,
    ownerId: owner,
    now: () => nowMs,
    ...opts,
  });

  cleanups.push(() => {
    svc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    updatesDir: join(dir, "updates"),
    storage,
    owner,
    member,
    events,
    svc,
    advance: (ms: number) => {
      nowMs += ms;
    },
    setHostJson: (obj: unknown) => {
      mkdirSync(join(dir, "updates"), { recursive: true });
      writeFileSync(
        join(dir, "updates", "host.json"),
        JSON.stringify(obj),
        "utf8",
      );
    },
  };
}

function sampleManifest(version: string): ReleaseManifest {
  return {
    version,
    createdAt: 1_791_000_000_000,
    images: [
      {
        ref: `ghcr.io/bokyapps/bokybot:${version}`,
        digest: `sha256:${"ab".repeat(32)}`,
      },
    ],
    artifacts: [
      {
        target: "bun-linux-x64",
        filename: `bokybot-${version}-linux-x64`,
        sha256: "cd".repeat(32),
      },
    ],
  };
}

describe("HubUpdatesService", () => {
  test("sanitizes control, newline, and bidi spoofing characters consistently across repeated checks", () => {
    expect(sanitizeUpdateText("Fix \u202Eevil\r\n\tnotes\u200B!!", 200)).toBe(
      "Fix evil notes!!",
    );
    expect(sanitizeUpdateText("\u200B\r\n  ", 200)).toBeNull();

    // Call sanitizeHttpsUrl multiple times consecutively to verify no /g lastIndex bug.
    const url = "https://github.com/BokyApps/BokyBot/releases/tag/v0.2.0";
    expect(sanitizeHttpsUrl(url)).toBe(url);
    expect(sanitizeHttpsUrl(url)).toBe(url);
    expect(sanitizeHttpsUrl("http://example.com/release")).toBeNull();
    expect(sanitizeHttpsUrl("https://user:pass@example.com/x")).toBeNull();
    expect(sanitizeHttpsUrl("https://example.com/\u202Ebad")).toBeNull();
    expect(sanitizeHttpsUrl(url)).toBe(url);
  });

  test("treats GitHub Releases 404 gracefully as idle without error", async () => {
    const f = setup({
      currentVersion: "0.1.0",
      env: { BOKY_UPDATE_CHANNEL: "release" },
      fetch: async () => new Response("Not Found", { status: 404 }),
    });
    const res = await f.svc.check();
    expect(res.state).toBe("idle");
    expect(res.error).toBeNull();
    expect(res.checkedAt).not.toBeNull();
  });

  test("detects newer SemVer in public GitHub Releases and ignores same/older", async () => {
    let tag = "v0.2.0";
    const f = setup({
      currentVersion: "0.1.0",
      env: { BOKY_UPDATE_CHANNEL: "release" },
      fetch: async () =>
        new Response(
          JSON.stringify({
            tag_name: tag,
            body: "Added 1-click updates\r\n\u202ESecurity fixes",
            html_url: "https://github.com/BokyApps/BokyBot/releases/tag/v0.2.0",
            published_at: "2026-12-05T12:00:00Z",
          }),
          { status: 200 },
        ),
    });

    const newer = await f.svc.check();
    expect(newer.state).toBe("available");
    expect(newer.latestVersion).toBe("v0.2.0");
    expect(newer.releaseNotes).toBe("Added 1-click updates Security fixes");
    expect(newer.releaseUrl).toBe(
      "https://github.com/BokyApps/BokyBot/releases/tag/v0.2.0",
    );

    tag = "v0.1.0";
    const same = await f.svc.check();
    expect(same.state).toBe("idle");

    tag = "v0.0.9";
    const older = await f.svc.check();
    expect(older.state).toBe("idle");
  });

  test("supports 4-part vx.y.z.a releases and backward-compatible 3-part comparisons", async () => {
    expect(isValidSemVer("v0.9.0.1")).toBe(true);
    expect(isValidSemVer("0.9.0.1")).toBe(true);
    expect(isValidSemVer("v0.8.2")).toBe(true);
    expect(isValidSemVer("v0.9.0.1.2")).toBe(false);
    expect(compareVersions("v0.8.2", "v0.8.2.0")).toBe(0);
    expect(compareVersions("v0.8.2", "v0.8.2.1")).toBe(-1);
    expect(compareVersions("v0.9.0.1", "v0.9.0.2")).toBe(-1);
    expect(compareVersions("v0.9.0.2", "v0.9.1.0")).toBe(-1);
    expect(compareVersions("v0.9.0.10", "v0.9.0.2")).toBe(1);

    let tag = "v0.8.2.0";
    const f = setup({
      currentVersion: "v0.8.2",
      env: { BOKY_UPDATE_CHANNEL: "release" },
      fetch: async () =>
        new Response(
          JSON.stringify({
            tag_name: tag,
            body: "Four-part release",
            html_url: `https://github.com/BokyApps/BokyBot/releases/tag/${tag}`,
            published_at: "2027-01-01T00:00:00Z",
          }),
          { status: 200 },
        ),
    });

    const sameAsThreePart = await f.svc.check();
    expect(sameAsThreePart.state).toBe("idle");

    tag = "v0.8.2.1";
    const tinyNewer = await f.svc.check();
    expect(tinyNewer.state).toBe("available");
    expect(tinyNewer.latestVersion).toBe("v0.8.2.1");

    const f4 = setup({
      currentVersion: "v0.9.0.1",
      env: { BOKY_UPDATE_CHANNEL: "release" },
      fetch: async () =>
        new Response(
          JSON.stringify({
            tag_name: tag,
            body: "Four-part update",
            html_url: `https://github.com/BokyApps/BokyBot/releases/tag/${tag}`,
            published_at: "2027-01-01T00:00:00Z",
          }),
          { status: 200 },
        ),
    });

    tag = "v0.9.0.2";
    expect((await f4.svc.check()).state).toBe("available");

    tag = "v0.9.1.0";
    expect((await f4.svc.check()).state).toBe("available");

    tag = "v0.9.0.1";
    expect((await f4.svc.check()).state).toBe("idle");

    tag = "v0.9.0";
    expect((await f4.svc.check()).state).toBe("idle");
  });

  test("compares git commit SHAs in branch mode and single-flights concurrent checks", async () => {
    let fetchCalls = 0;
    let remoteSha = "abcdef1234567890abcdef1234567890abcdef12";
    const f = setup({
      currentVersion: "dev-1111111",
      currentCommit: "1111111",
      env: {
        BOKY_UPDATE_CHANNEL: "branch",
        BOKY_UPDATE_BRANCH: "main",
      },
      fetch: async () => {
        fetchCalls += 1;
        await Bun.sleep(15);
        return new Response(
          JSON.stringify({
            sha: remoteSha,
            html_url: "https://github.com/BokyApps/BokyBot/commit/abcdef1",
            commit: {
              message: "feat: in-app updater\n\ndetails",
              committer: { date: "2026-12-05T14:00:00Z" },
            },
          }),
          { status: 200 },
        );
      },
    });

    const [a, b] = await Promise.all([f.svc.check(), f.svc.check()]);
    expect(fetchCalls).toBe(1);
    expect(a.state).toBe("available");
    expect(b.state).toBe("available");
    expect(a.latestVersion).toBe("main@abcdef1");
    expect(a.releaseNotes).toBe("feat: in-app updater");

    remoteSha = "1111111234567890abcdef1234567890abcdef12";
    const matching = await f.svc.check();
    expect(matching.state).toBe("idle");
  });

  test("runs periodic background scan on schedule", async () => {
    let calls = 0;
    const f = setup({
      currentVersion: "0.1.0",
      env: { BOKY_UPDATE_CHANNEL: "release" },
      initialDelayMs: 5,
      checkIntervalMs: 25,
      fetch: async () => {
        calls += 1;
        return new Response(
          JSON.stringify({
            tag_name: "v0.2.0",
            body: "Scheduled update",
            html_url: "https://github.com/BokyApps/BokyBot/releases/tag/v0.2.0",
          }),
          { status: 200 },
        );
      },
    });
    f.svc.start();
    await Bun.sleep(75);
    expect(calls).toBeGreaterThanOrEqual(2);
    const st = await f.svc.status();
    expect(st.state).toBe("available");
  });

  test("verifies Ed25519 signed releases and rejects tampered or downgraded manifests", async () => {
    const pair = await generateSigningKeyPair();
    const pub = await exportPublicKey(pair.publicKey);
    const otherPair = await generateSigningKeyPair();
    const otherPub = await exportPublicKey(otherPair.publicKey);

    let payload: unknown = await signRelease(
      pair.privateKey,
      sampleManifest("v0.2.0"),
      pub,
    );
    const f = setup({
      currentVersion: "0.1.0",
      releaseUrl: "https://releases.bokybot.test/hub",
      releaseKey: pub,
      env: { BOKY_UPDATE_CHANNEL: "release" },
      fetch: async () => new Response(JSON.stringify(payload), { status: 200 }),
    });

    const ok = await f.svc.check();
    expect(ok.state).toBe("available");
    expect(ok.latestVersion).toBe("v0.2.0");

    // Tamper digest -> refused
    const signed = payload as Awaited<ReturnType<typeof signRelease>>;
    payload = {
      ...signed,
      manifest: {
        ...signed.manifest,
        images: [
          {
            ref: signed.manifest.images[0]?.ref ?? "ghcr.io/bokyapps/bokybot",
            digest: `sha256:${"ff".repeat(32)}`,
          },
        ],
      },
    };
    const tampered = await f.svc.check();
    expect(tampered.state).toBe("failed");
    expect(tampered.error).toContain("signature");

    // Signed by wrong key -> refused
    payload = await signRelease(
      otherPair.privateKey,
      sampleManifest("v0.3.0"),
      otherPub,
    );
    const wrongKey = await f.svc.check();
    expect(wrongKey.state).toBe("failed");

    // Downgrade (v0.0.9 < 0.1.0) -> refused
    payload = await signRelease(pair.privateKey, sampleManifest("v0.0.9"), pub);
    const downgrade = await f.svc.check();
    expect(downgrade.state).toBe("failed");
    expect(downgrade.error).toContain("downgrade");
  });

  test("ignores symlinked host.json files fail-closed", async () => {
    const f = setup({ currentVersion: "0.1.0" });
    mkdirSync(f.updatesDir, { recursive: true });
    const target = join(f.dir, "real.json");
    writeFileSync(
      target,
      JSON.stringify({
        mode: "docker-compose",
        canApply: true,
        updaterReady: true,
        status: "idle",
      }),
    );
    symlinkSync(target, join(f.updatesDir, "host.json"));

    const st = await f.svc.status();
    expect(st.canApply).toBe(false);
    expect(st.mode).toBe("unsupported");
  });

  test("apply writes request.json, polls host.json progress, emits owner events, and audits", async () => {
    const f = setup({
      currentVersion: "0.1.0",
      hostPollIntervalMs: 15,
      env: { BOKY_UPDATE_CHANNEL: "release" },
      fetch: async () =>
        new Response(
          JSON.stringify({
            tag_name: "v0.2.0",
            body: "Update",
            html_url: "https://github.com/BokyApps/BokyBot/releases/tag/v0.2.0",
          }),
          { status: 200 },
        ),
    });
    f.setHostJson({
      mode: "docker-compose",
      channel: "release",
      canApply: true,
      updaterReady: true,
      updatedAt: 1_791_000_000_000,
      status: "idle",
    });

    await f.svc.check();
    const started = await f.svc.apply(f.owner, "v0.2.0");
    expect(started.state).toBe("applying");
    expect(started.requestId).toBeTruthy();

    const req = JSON.parse(
      readFileSync(join(f.updatesDir, "request.json"), "utf8"),
    ) as { id: string; targetVersion: string };
    expect(req.id).toBe(started.requestId ?? "");
    expect(req.targetVersion).toBe("v0.2.0");

    // Simulate host updater transitioning through restarting -> updated
    f.advance(1000);
    f.setHostJson({
      mode: "docker-compose",
      channel: "release",
      canApply: true,
      updaterReady: true,
      updatedAt: 1_791_000_001_000,
      status: "restarting",
      requestId: req.id,
      progressMessage: "Restarting BokyBot...",
    });
    await Bun.sleep(35);
    expect((await f.svc.status()).state).toBe("restarting");

    f.advance(2000);
    f.setHostJson({
      mode: "docker-compose",
      channel: "release",
      canApply: true,
      updaterReady: true,
      updatedAt: 1_791_000_003_000,
      status: "updated",
      requestId: req.id,
      appliedVersion: "v0.2.0",
    });
    await Bun.sleep(35);
    expect((await f.svc.status()).state).toBe("updated");

    // All emitted events go ONLY to the owner.
    const updateEvents = f.events.filter(
      (e) => e.type === "hub.update.changed",
    );
    expect(updateEvents.length).toBeGreaterThanOrEqual(2);
    expect(updateEvents.every((e) => e.userId === f.owner)).toBe(true);

    // Audit entry recorded for apply
    const audits = f.storage.audit.list(f.owner, { kind: "hub.update.apply" });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.status).toBe("finished");
  });

  test("dismiss persists to dismissed.json across restarts", async () => {
    const f = setup({
      currentVersion: "0.1.0",
      env: { BOKY_UPDATE_CHANNEL: "release" },
      fetch: async () =>
        new Response(
          JSON.stringify({
            tag_name: "v0.2.0",
            body: "New version",
            html_url: "https://github.com/BokyApps/BokyBot/releases/tag/v0.2.0",
          }),
          { status: 200 },
        ),
    });
    await f.svc.check();
    const after = await f.svc.dismiss();
    expect(after.state).toBe("available");
    expect(after.dismissedVersion).toBe("v0.2.0");

    // Recreate service against same dataDir and verify dismissal persists.
    const svc2 = createHubUpdates({
      dataDir: f.dir,
      storage: f.storage,
      stream: createEventStream({
        storage: f.storage,
        logger: captureLogs().logger,
      }),
      logger: captureLogs().logger,
      ownerId: f.owner,
    });
    const reloaded = await svc2.status();
    svc2.close();
    expect(reloaded.dismissedVersion).toBe("v0.2.0");
  });

  test("refuses apply when host updater is unavailable and blocks member callers", async () => {
    const f = setup({ currentVersion: "0.1.0" });
    const memberConn = {
      identity: { role: "client" as const, userId: f.member },
    } as never;
    const callMethod = f.svc.handler.client?.methods;
    expect(callMethod).toBeDefined();

    await expect(
      callMethod?.["hub.update.status"]?.(memberConn, {}),
    ).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
    await expect(
      callMethod?.["hub.update.check"]?.(memberConn, {}),
    ).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
    await expect(
      callMethod?.["hub.update.apply"]?.(memberConn, {}),
    ).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
    await expect(
      callMethod?.["hub.update.dismiss"]?.(memberConn, {}),
    ).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });

    await expect(f.svc.apply(f.owner)).rejects.toMatchObject({
      code: ErrorCode.Conflict,
    });
  });

  test("check() clears a recent host.json failure without re-latching it in syncLocalState()", async () => {
    const remoteSha = "2222222abcdef1234567890abcdef12345678901";
    const f = setup({
      currentVersion: "dev-1111111",
      currentCommit: "1111111",
      env: {
        BOKY_UPDATE_CHANNEL: "branch",
        BOKY_UPDATE_BRANCH: "main",
      },
      fetch: async () =>
        new Response(
          JSON.stringify({
            sha: remoteSha,
            html_url: `https://github.com/BokyApps/BokyBot/commit/${remoteSha}`,
            commit: {
              message: "fix: updater",
              committer: { date: "2026-12-08T05:00:00Z" },
            },
          }),
          { status: 200 },
        ),
    });
    f.setHostJson({
      mode: "podman-quadlet",
      channel: "branch",
      canApply: true,
      updaterReady: true,
      updatedAt: 1_791_000_000_000,
      status: "failed",
      requestId: "req-failed-1",
      error: "Working tree has local changes; refusing automatic update.",
    });

    const initial = await f.svc.status();
    expect(initial.state).toBe("failed");
    expect(initial.error).toContain("local changes");

    const checked = await f.svc.check();
    expect(checked.state).toBe("available");
    expect(checked.error).toBeNull();
    expect(checked.latestCommit).toBe(remoteSha.slice(0, 12));

    // Subsequent status() call must not re-latch the cleared host.json failure.
    const followUp = await f.svc.status();
    expect(followUp.state).toBe("available");
    expect(followUp.error).toBeNull();
  });

  test("updated state expires to idle after TTL and clears on check() so newer updates show as available", async () => {
    let remoteSha = "2222222abcdef1234567890abcdef12345678901";
    const f = setup({
      currentVersion: "dev-1111111",
      currentCommit: "1111111",
      hostPollIntervalMs: 15,
      env: {
        BOKY_UPDATE_CHANNEL: "branch",
        BOKY_UPDATE_BRANCH: "main",
      },
      fetch: async () =>
        new Response(
          JSON.stringify({
            sha: remoteSha,
            html_url: `https://github.com/BokyApps/BokyBot/commit/${remoteSha}`,
            commit: {
              message: "feat: next release",
              committer: { date: "2026-12-08T05:00:00Z" },
            },
          }),
          { status: 200 },
        ),
    });
    f.setHostJson({
      mode: "podman-quadlet",
      channel: "branch",
      canApply: true,
      updaterReady: true,
      updatedAt: 1_791_000_000_000,
      status: "idle",
    });

    await f.svc.check();
    const started = await f.svc.apply(f.owner);
    f.advance(1_000);
    f.setHostJson({
      mode: "podman-quadlet",
      channel: "branch",
      canApply: true,
      updaterReady: true,
      updatedAt: 1_791_000_001_000,
      status: "updated",
      requestId: started.requestId,
      appliedVersion: "dev-2222222",
      appliedCommit: remoteSha,
    });
    await Bun.sleep(35);
    expect((await f.svc.status()).state).toBe("updated");

    // Explicit check when remote moved ahead clears the completed banner -> available.
    remoteSha = "3333333abcdef1234567890abcdef12345678901";
    const checked = await f.svc.check();
    expect(checked.state).toBe("available");
    expect(checked.latestCommit).toBe(remoteSha.slice(0, 12));
    expect((await f.svc.status()).state).toBe("available");

    // Apply again, finish with matching current version -> updated banner expires to idle after 60s TTL.
    remoteSha = "1111111abcdef1234567890abcdef12345678901";
    await f.svc.check();
    const second = await f.svc.apply(f.owner);
    f.advance(1_000);
    f.setHostJson({
      mode: "podman-quadlet",
      channel: "branch",
      canApply: true,
      updaterReady: true,
      updatedAt: 1_791_000_002_000,
      status: "updated",
      requestId: second.requestId,
      appliedVersion: "dev-1111111",
      appliedCommit: "1111111",
    });
    await Bun.sleep(35);
    expect((await f.svc.status()).state).toBe("updated");

    f.advance(61_000);
    const expired = await f.svc.status();
    expect(expired.state).toBe("idle");
    expect(expired.requestId).toBeNull();
  });

  test("emits monotonic granular progress, detects stalled heartbeats, and degrades gracefully for legacy host.json", async () => {
    const f = setup({
      currentVersion: "dev-1111111",
      currentCommit: "1111111",
      hostPollIntervalMs: 15,
      env: { BOKY_UPDATE_CHANNEL: "branch", BOKY_UPDATE_BRANCH: "main" },
    });
    const baseTs = 1_791_000_000_000;
    f.setHostJson({
      mode: "podman-quadlet",
      channel: "branch",
      canApply: true,
      updaterReady: true,
      updatedAt: baseTs,
      status: "idle",
    });

    const applied = await f.svc.apply(f.owner);
    expect(applied.progress?.percent).toBe(1);
    expect(applied.progress?.phase).toBe("check");

    // Structured granular host progress with secret-bearing log line
    f.advance(10_000);
    f.setHostJson({
      mode: "podman-quadlet",
      channel: "branch",
      canApply: true,
      updaterReady: true,
      updatedAt: baseTs + 10_000,
      status: "applying",
      requestId: applied.requestId,
      progressMessage: "Pulling image · layer 3/6 (52%)",
      progressPercent: 48,
      progressPhase: "transfer",
      progressDetail: "Pulling image · layer 3/6 (52%)",
      startedAt: baseTs,
      recentLines: [
        "Copying blob sha256:111111 done",
        "GET https://user:topsecret@ghcr.io/v2/boky?token=secret123",
      ],
    });
    await Bun.sleep(35);

    const mid = await f.svc.status();
    expect(mid.progress?.percent).toBe(48);
    expect(mid.progress?.phase).toBe("transfer");
    expect(mid.progress?.detail).toBe("Pulling image · layer 3/6 (52%)");
    expect(mid.progress?.stalled).toBeUndefined();
    expect(mid.progress?.etaSeconds).toBeGreaterThan(0);
    expect(mid.progress?.recentLines?.join("\n")).not.toContain("topsecret");
    expect(mid.progress?.recentLines?.join("\n")).not.toContain("secret123");

    // Out-of-order lower percent in host.json must NEVER move backwards
    f.advance(2_000);
    f.setHostJson({
      mode: "podman-quadlet",
      channel: "branch",
      canApply: true,
      updaterReady: true,
      updatedAt: baseTs + 12_000,
      status: "applying",
      requestId: applied.requestId,
      progressPercent: 31,
      progressPhase: "transfer",
      progressDetail: "Pulling image · layer 2/6",
      startedAt: baseTs,
    });
    const clamped = await f.svc.status();
    expect(clamped.progress?.percent).toBe(48);

    // Advancing clock past stall threshold (90s) without a new heartbeat flags stalled
    f.advance(95_000);
    const stalled = await f.svc.status();
    expect(stalled.progress?.stalled).toBe(true);
    expect(stalled.progress?.etaSeconds).toBeUndefined();

    // Fresh heartbeat clears stalled and advances smoothly
    f.setHostJson({
      mode: "podman-quadlet",
      channel: "branch",
      canApply: true,
      updaterReady: true,
      updatedAt: baseTs + 107_000,
      status: "restarting",
      requestId: applied.requestId,
      progressMessage: "Restarting BokyBot...",
      // Legacy payload: omit progressPercent & progressPhase to verify graceful fallback
    });
    const legacyFallback = await f.svc.status();
    expect(legacyFallback.progress?.stalled).toBeUndefined();
    expect(legacyFallback.progress?.phase).toBe("restart");
    expect(legacyFallback.progress?.percent).toBe(88);
  });

  test("suppresses passive in-app reminders for a-only release bumps while still allowing manual check & apply", async () => {
    let remoteTag = "v0.9.0.1";
    const makeReleaseFetch = (): HubUpdatesOptions["fetch"] => async () =>
      new Response(
        JSON.stringify({
          tag_name: remoteTag,
          body: "Tiny copy fix",
          html_url: `https://github.com/BokyApps/BokyBot/releases/tag/${remoteTag}`,
          published_at: "2027-01-01T00:00:00Z",
        }),
        { status: 200 },
      );

    // 4-part a-only bump: 0.9.0.0 -> 0.9.0.1
    const fA = setup({
      currentVersion: "v0.9.0.0",
      fetch: makeReleaseFetch(),
    });
    fA.setHostJson({
      mode: "docker-compose",
      channel: "release",
      canApply: true,
      updaterReady: true,
    });
    const aStatus = await fA.svc.check();
    expect(aStatus.state).toBe("available");
    expect(aStatus.latestVersion).toBe("v0.9.0.1");
    expect(aStatus.bumpLevel).toBe("a");
    expect(aStatus.notifyInApp).toBe(false);

    // Manual apply STILL works for the a-only update
    const applied = await fA.svc.apply(fA.owner);
    expect(applied.state).toBe("applying");
    const req = JSON.parse(
      readFileSync(join(fA.updatesDir, "request.json"), "utf8"),
    ) as { targetVersion: string };
    expect(req.targetVersion).toBe("v0.9.0.1");

    // Legacy 3-part to 4-part a-only bump: 0.8.2 -> 0.8.2.1
    remoteTag = "v0.8.2.1";
    const fLegacyA = setup({
      currentVersion: "v0.8.2",
      fetch: makeReleaseFetch(),
    });
    const legacyAStatus = await fLegacyA.svc.check();
    expect(legacyAStatus.state).toBe("available");
    expect(legacyAStatus.bumpLevel).toBe("a");
    expect(legacyAStatus.notifyInApp).toBe(false);

    // z-level bump: 0.9.0.1 -> 0.9.1.0 notifies normally
    remoteTag = "v0.9.1.0";
    const fZ = setup({
      currentVersion: "v0.9.0.1",
      fetch: makeReleaseFetch(),
    });
    const zStatus = await fZ.svc.check();
    expect(zStatus.state).toBe("available");
    expect(zStatus.bumpLevel).toBe("z");
    expect(zStatus.notifyInApp).toBe(true);

    // y-level bump: 0.9.0.0 -> 0.10.0.0 notifies normally
    remoteTag = "v0.10.0.0";
    const fY = setup({
      currentVersion: "v0.9.0.0",
      fetch: makeReleaseFetch(),
    });
    const yStatus = await fY.svc.check();
    expect(yStatus.state).toBe("available");
    expect(yStatus.bumpLevel).toBe("y");
    expect(yStatus.notifyInApp).toBe(true);

    // Signed release URL: a-only suppresses reminder, z-bump notifies normally
    const kp = await generateSigningKeyPair();
    const pub = await exportPublicKey(kp.publicKey);
    const signedA = await signRelease(
      kp.privateKey,
      sampleManifest("0.9.0.2"),
      pub,
    );
    const fSignedA = setup({
      currentVersion: "0.9.0.1",
      releaseUrl: "https://releases.bokybot.example/stable",
      releaseKey: pub,
      fetch: async () => new Response(JSON.stringify(signedA), { status: 200 }),
    });
    const signedAStatus = await fSignedA.svc.check();
    expect(signedAStatus.state).toBe("available");
    expect(signedAStatus.bumpLevel).toBe("a");
    expect(signedAStatus.notifyInApp).toBe(false);

    const signedZ = await signRelease(
      kp.privateKey,
      sampleManifest("0.9.1.0"),
      pub,
    );
    const fSignedZ = setup({
      currentVersion: "0.9.0.1",
      releaseUrl: "https://releases.bokybot.example/stable",
      releaseKey: pub,
      fetch: async () => new Response(JSON.stringify(signedZ), { status: 200 }),
    });
    const signedZStatus = await fSignedZ.svc.check();
    expect(signedZStatus.state).toBe("available");
    expect(signedZStatus.bumpLevel).toBe("z");
    expect(signedZStatus.notifyInApp).toBe(true);

    // Branch channel commit tracking keeps notifyInApp = true with bumpLevel = null
    const fBranch = setup({
      currentVersion: "dev-1111111",
      currentCommit: "1111111",
      env: { BOKY_UPDATE_CHANNEL: "branch", BOKY_UPDATE_BRANCH: "main" },
      fetch: async () =>
        new Response(
          JSON.stringify({
            sha: "abcdef1234567890abcdef1234567890abcdef12",
            html_url: "https://github.com/BokyApps/BokyBot/commit/abcdef1",
            commit: {
              message: "feat: branch commit",
              committer: { date: "2027-01-01T00:00:00Z" },
            },
          }),
          { status: 200 },
        ),
    });
    const branchStatus = await fBranch.svc.check();
    expect(branchStatus.state).toBe("available");
    expect(branchStatus.bumpLevel).toBeNull();
    expect(branchStatus.notifyInApp).toBe(true);
  });

  test("resolves dev-<sha> to baked app version while preserving commit tracking on branch channel", async () => {
    const f = setup({
      env: {
        BOKY_VERSION: "dev-f294382",
        BOKY_COMMIT: "f294382d92b7624e324be5f906deec16730b9a12",
        BOKY_UPDATE_CHANNEL: "branch",
        BOKY_UPDATE_BRANCH: "main",
      },
      fallbackVersion: "v0.9.0.0",
      fetch: async () =>
        new Response(
          JSON.stringify({
            sha: "f294382d92b7624e324be5f906deec16730b9a12",
            html_url: "https://github.com/BokyApps/BokyBot/commit/f294382",
            commit: {
              message: "chore(release): bump version to v0.9.0.0",
              committer: { date: "2027-01-01T12:52:20Z" },
            },
          }),
          { status: 200 },
        ),
    });

    const st = await f.svc.check();
    expect(st.currentVersion).toBe("v0.9.0.0");
    expect(st.currentCommit).toBe("f294382d92b7624e324be5f906deec16730b9a12");
    expect(st.state).toBe("idle");

    // When a newer commit lands on main sharing the same v0.9.0.0 version, an update
    // is still detected and a host.json from a different commit does not falsely clear it.
    const fAhead = setup({
      env: {
        BOKY_VERSION: "v0.9.0.0",
        BOKY_COMMIT: "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        BOKY_UPDATE_CHANNEL: "branch",
        BOKY_UPDATE_BRANCH: "main",
      },
      fetch: async () =>
        new Response(
          JSON.stringify({
            sha: "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            html_url: "https://github.com/BokyApps/BokyBot/commit/2222222",
            commit: {
              message: "fix: post-release commit on main",
              committer: { date: "2027-01-01T13:30:00Z" },
            },
          }),
          { status: 200 },
        ),
    });
    fAhead.setHostJson({
      mode: "podman-quadlet",
      channel: "branch",
      branch: "main",
      canApply: true,
      updaterReady: true,
      status: "updated",
      appliedVersion: "v0.9.0.0",
      appliedCommit: "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      updatedAt: 1_791_000_000_000,
    });
    const stAhead = await fAhead.svc.check();
    expect(stAhead.currentVersion).toBe("v0.9.0.0");
    expect(stAhead.state).toBe("available");
  });
});
