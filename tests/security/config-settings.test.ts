/**
 * RF-14 security abuse cases: two-layer Hub configuration (`resolveConfig()` +
 * `hub_config_settings` + `hub.config.get` / `hub.config.set`).
 *
 * Verifies:
 * - Only an active owner may read config diagnostics/provenance or mutate runtime settings.
 * - Mutating runtime settings requires recent step-up auth (`INV-08`, T1.02).
 * - Every successful mutation writes an append-only `audit_log` row (`INV-20`) without
 *   ever recording or returning secret values.
 * - Bootstrap / security-boundary keys (`BOKY_TOKEN`, `BOKY_VAULT_KEY`, `BOKY_ALLOWED_ORIGINS`,
 *   `BOKY_TRUSTED_PROXY_HOPS`, `BOKY_HOST`, `BOKY_DATA_DIR`, API keys, etc.) fail closed via
 *   wire RPC, direct handler invocation, SQLite CHECK constraints, and boot-time resolution.
 * - Secrets are strictly redacted in `hub.config.get`, `hub.config.set`, and `audit_log`.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  ConfigError,
  createLogger,
  loadConfig,
  REAUTH_MS,
  REDACTED_VALUE,
  SESSION_IDLE_MS,
  STEP_UP_METHODS,
  startHub,
} from "@bokybot/hub";
import { TestSocket } from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  type HubConfigDiagnostics,
  newId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const OWNER_PASS = "rf14-owner-password-very-strong-123!";
const TOKEN_CANARY = "rf14-sec-bootstrap-token-canary-0123456789";
const VAULT_CANARY = Buffer.alloc(32, 0x5a).toString("base64");
const HINDSIGHT_KEY_CANARY = "rf14-sec-hindsight-key-canary-99887766";
const WEB_SEARCH_KEY_CANARY = "rf14-sec-web-search-key-canary-55443322";
const EXTRA_SECRET_CANARY = "rf14-sec-extra-secret-canary-11223344";

interface TestEnv {
  dir: string;
  clock: { t: number };
  assembled: Awaited<ReturnType<typeof assembleHub>>;
  ownerId: UserId;
  memberId: UserId;
  ownerSession: string;
  ownerDigest: string;
  memberDigest: string;
  call: (
    userId: UserId,
    method: "hub.config.get" | "hub.config.set",
    params: unknown,
    session?: string,
  ) => Promise<HubConfigDiagnostics>;
  callRaw: (
    userId: UserId,
    method: "hub.config.get" | "hub.config.set",
    rawParams: unknown,
    session?: string,
  ) => Promise<unknown>;
  refusal: (p: Promise<unknown>) => Promise<{ code: number; message: string }>;
}

async function setupClaimedHub(
  extraEnv: Record<string, string> = {},
): Promise<TestEnv> {
  const dir = mkdtempSync(join(tmpdir(), "rf14-sec-"));
  const clock = { t: Date.parse("2026-11-22T10:00:00Z") };
  const logger = createLogger({ level: "silent" });
  const config = loadConfig({
    BOKY_DATA_DIR: dir,
    BOKY_PORT: "0",
    BOKY_LOG_LEVEL: "silent",
    BOKY_TOKEN: TOKEN_CANARY,
    BOKY_VAULT_KEY: VAULT_CANARY,
    BOKY_MEMORY_PROVIDER: "hindsight",
    BOKY_HINDSIGHT_URL: "https://hindsight.example.com",
    BOKY_HINDSIGHT_API_KEY: HINDSIGHT_KEY_CANARY,
    BOKY_WEB_SEARCH: "brave",
    BOKY_WEB_SEARCH_API_KEY: WEB_SEARCH_KEY_CANARY,
    BOKY_SECRET_CANARY_ITEM: EXTRA_SECRET_CANARY,
    ...extraEnv,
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

  // Claim the Hub as owner so sessions + step-up rules apply as in production.
  const claimed = await assembled.accounts.setupAdmin({
    loginName: "owner",
    password: OWNER_PASS,
    ip: "127.0.0.1",
    userAgent: "rf14-test",
  });
  if (!claimed.ok) throw new Error(`setupAdmin failed: ${claimed.code}`);
  const ownerSession = claimed.token;
  const ownerDigest = assembled.accounts.digestOf(ownerSession);

  // Create a non-owner member with an active recent session.
  const memberId = newId("user") as UserId;
  assembled.storage.users.create({
    id: memberId,
    displayName: "Member",
    role: "member",
    createdAt: clock.t,
  });
  const memberToken = assembled.accounts.startSession(memberId, "rf14-test");
  const memberDigest = assembled.accounts.digestOf(memberToken);

  const callRaw = async (
    userId: UserId,
    method: "hub.config.get" | "hub.config.set",
    rawParams: unknown,
    session?: string,
  ): Promise<unknown> => {
    const methods = assembled.handler.client?.methods as
      | Record<string, (c: unknown, p: unknown) => unknown>
      | undefined;
    const fn = methods?.[method];
    if (!fn) throw new Error(`missing method ${method}`);
    const conn = {
      identity: {
        role: "client",
        userId,
        ...(session !== undefined ? { session } : {}),
      },
    };
    return await fn(conn, rawParams);
  };

  const call = async (
    userId: UserId,
    method: "hub.config.get" | "hub.config.set",
    params: unknown,
    session?: string,
  ): Promise<HubConfigDiagnostics> => {
    const parsed = ClientToHub[method].params.parse(params);
    return (await callRaw(
      userId,
      method,
      parsed,
      session,
    )) as HubConfigDiagnostics;
  };

  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof RpcError) return { code: e.code, message: e.message };
      throw e;
    }
    throw new Error("expected RpcError refusal");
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
    callRaw,
    refusal,
  };
}

test("non-owner member cannot read diagnostics/provenance or mutate runtime config settings", async () => {
  const h = await setupClaimedHub();

  const readRefusal = await h.refusal(
    h.call(h.memberId, "hub.config.get", {}, h.memberDigest),
  );
  expect(readRefusal.code).toBe(ErrorCode.Forbidden);

  const writeRefusal = await h.refusal(
    h.call(
      h.memberId,
      "hub.config.set",
      { key: "projectMaxWorkers", value: 4 },
      h.memberDigest,
    ),
  );
  expect(writeRefusal.code).toBe(ErrorCode.Forbidden);

  // Nothing was written to DB or audit_log.
  expect(h.assembled.storage.hubConfigSettings.list()).toEqual([]);
  expect(
    h.assembled.storage.audit.list(h.memberId, { kind: "hub.config.set" }),
  ).toEqual([]);
});

test("INV-08: an owner's active session mutates runtime config without a recent sign-in; a dead or missing session cannot; diagnostics redact all secrets", async () => {
  expect(STEP_UP_METHODS).toContain("hub.config.set");
  const h = await setupClaimedHub();

  // Past the old 10-minute window: the session is old but still active.
  h.clock.t += REAUTH_MS + 1_000;

  // Read-only diagnostics still works for the owner and NEVER leaks any secret.
  const diag = await h.call(h.ownerId, "hub.config.get", {}, h.ownerDigest);
  const serialized = JSON.stringify(diag);
  for (const canary of [
    TOKEN_CANARY,
    VAULT_CANARY,
    HINDSIGHT_KEY_CANARY,
    WEB_SEARCH_KEY_CANARY,
    EXTRA_SECRET_CANARY,
  ]) {
    expect(serialized).not.toContain(canary);
  }
  const byKey = new Map(diag.entries.map((e) => [e.key, e]));
  expect(byKey.get("token")?.value).toBe(REDACTED_VALUE);
  expect(byKey.get("vaultKey")?.value).toBe(REDACTED_VALUE);
  expect(byKey.get("hindsightApiKey")?.value).toBe(REDACTED_VALUE);
  expect(byKey.get("webSearchApiKey")?.value).toBe(REDACTED_VALUE);

  // A claimed Hub refuses a sessionless (bootstrap token) call on hub.config.set.
  const noSessionRefusal = await h.refusal(
    h.call(h.ownerId, "hub.config.set", {
      key: "projectMaxWorkers",
      value: 5,
    }),
  );
  expect(noSessionRefusal.code).toBe(ErrorCode.ReauthRequired);
  expect(h.assembled.storage.hubConfigSettings.list()).toEqual([]);

  // An active session is enough: no recent sign-in needed (2026-12-16).
  await h.call(
    h.ownerId,
    "hub.config.set",
    { key: "projectMaxWorkers", value: 5 },
    h.ownerDigest,
  );
  expect(h.assembled.storage.hubConfigSettings.list()).not.toEqual([]);

  // An ended session (idle past its limit) is refused and changes nothing.
  const before = h.assembled.storage.hubConfigSettings.list();
  h.clock.t += SESSION_IDLE_MS + 1_000;
  const deadRefusal = await h.refusal(
    h.call(
      h.ownerId,
      "hub.config.set",
      { key: "projectMaxWorkers", value: 7 },
      h.ownerDigest,
    ),
  );
  expect(deadRefusal.code).toBe(ErrorCode.ReauthRequired);
  expect(h.assembled.storage.hubConfigSettings.list()).toEqual(before);
});

test("INV-08 + INV-20: owner with valid step-up can mutate and reset allowed runtime settings, writes audit log, and persists across restart", async () => {
  const h = await setupClaimedHub();

  // Advance past initial sign-in window, then re-authenticate (step-up).
  h.clock.t += REAUTH_MS + 1_000;
  const reauth = await h.assembled.accounts.reauth({
    token: h.ownerSession,
    password: OWNER_PASS,
    ip: "127.0.0.1",
  });
  expect(reauth.ok).toBe(true);

  const updated = await h.call(
    h.ownerId,
    "hub.config.set",
    { key: "projectMaxWorkers", value: 6 },
    h.ownerDigest,
  );
  // Active boot value stays 4 until restart; pending value 6 is flagged with restartRequired.
  expect(updated.restartRequired).toBe(true);
  const workersEntry = updated.entries.find(
    (e) => e.key === "projectMaxWorkers",
  );
  expect(workersEntry).toMatchObject({
    key: "projectMaxWorkers",
    layer: "runtime",
    source: "default",
    value: 4,
    restartRequired: true,
    pendingSource: "settings",
    pendingValue: 6,
  });

  // Security settings (e.g. memoryWriteApproval) are NOT misrepresented as active before restart.
  const updatedApproval = await h.call(
    h.ownerId,
    "hub.config.set",
    { key: "memoryWriteApproval", value: true },
    h.ownerDigest,
  );
  const approvalEntry = updatedApproval.entries.find(
    (e) => e.key === "memoryWriteApproval",
  );
  expect(approvalEntry).toMatchObject({
    key: "memoryWriteApproval",
    layer: "runtime",
    source: "default",
    value: false,
    restartRequired: true,
    pendingSource: "settings",
    pendingValue: true,
  });
  const readBack = await h.call(h.ownerId, "hub.config.get", {}, h.ownerDigest);
  expect(readBack.restartRequired).toBe(true);
  expect(
    readBack.entries.find((e) => e.key === "memoryWriteApproval"),
  ).toMatchObject({
    source: "default",
    value: false,
    restartRequired: true,
    pendingSource: "settings",
    pendingValue: true,
  });

  // Also set fileMaxBytes and confirm diagnostics never leaks any secret.
  const updated2 = await h.call(
    h.ownerId,
    "hub.config.set",
    { key: "fileMaxBytes", value: 2_000_000 },
    h.ownerDigest,
  );
  expect(JSON.stringify(updated2)).not.toContain(TOKEN_CANARY);
  expect(JSON.stringify(updated2)).not.toContain(VAULT_CANARY);

  // INV-20: append-only audit_log entries exist for all mutations and contain no secrets.
  const audits = h.assembled.storage.audit.list(h.ownerId, {
    kind: "hub.config.set",
  });
  expect(audits.length).toBe(3);
  const auditJson = JSON.stringify(audits);
  for (const canary of [
    TOKEN_CANARY,
    VAULT_CANARY,
    HINDSIGHT_KEY_CANARY,
    WEB_SEARCH_KEY_CANARY,
    EXTRA_SECRET_CANARY,
  ]) {
    expect(auditJson).not.toContain(canary);
  }
  expect(audits.map((a) => a.detail)).toContainEqual({
    key: "projectMaxWorkers",
    action: "set",
    value: 6,
    effectiveSource: "default",
    pendingSource: "settings",
    restartRequired: true,
  });
  expect(audits.every((a) => a.status === "finished")).toBe(true);

  // Resetting a key via value: null deletes the DB override, clears its restartRequired, and audits.
  const resetDiag = await h.call(
    h.ownerId,
    "hub.config.set",
    { key: "fileMaxBytes", value: null },
    h.ownerDigest,
  );
  const fileEntry = resetDiag.entries.find((e) => e.key === "fileMaxBytes");
  expect(fileEntry).toMatchObject({
    source: "default",
    restartRequired: false,
  });
  expect(fileEntry?.pendingValue).toBeUndefined();
  expect(h.assembled.storage.hubConfigSettings.get("fileMaxBytes")).toBeNull();
  expect(
    h.assembled.storage.audit.list(h.ownerId, { kind: "hub.config.set" })
      .length,
  ).toBe(4);

  // Credential-bearing URLs in runtime settings fail closed without leaking the canary.
  const urlCanary = "rf14-url-secret-canary-445566";
  const badUrlRefusal = await h.refusal(
    h.call(
      h.ownerId,
      "hub.config.set",
      {
        key: "pushSubject",
        value: `https://user:${urlCanary}@example.com/?token=${urlCanary}`,
      },
      h.ownerDigest,
    ),
  );
  expect(badUrlRefusal.code).toBe(ErrorCode.InvalidParams);
  expect(badUrlRefusal.message).not.toContain(urlCanary);
  expect(
    JSON.stringify(
      h.assembled.storage.audit.list(h.ownerId, { kind: "hub.config.set" }),
    ),
  ).not.toContain(urlCanary);

  // Close and restart Hub against the same dataDir: projectMaxWorkers=6 and memoryWriteApproval=true
  // become active on boot, with restartRequired=false.
  await h.assembled.close();
  const restarted = await assembleHub(
    loadConfig({
      BOKY_DATA_DIR: h.dir,
      BOKY_PORT: "0",
      BOKY_LOG_LEVEL: "silent",
      BOKY_TOKEN: TOKEN_CANARY,
      BOKY_VAULT_KEY: VAULT_CANARY,
    }),
    { logger: createLogger({ level: "silent" }), judge: null },
  );
  cleanups.push(() => restarted.close());
  expect(restarted.config.projectMaxWorkers).toBe(6);
  expect(restarted.config.memoryWriteApproval).toBe(true);
  const restartedMethods = restarted.handler.client?.methods as Record<
    string,
    (c: unknown, p: unknown) => unknown
  >;
  const afterRestartDiag = (await restartedMethods["hub.config.get"]?.(
    {
      identity: {
        role: "client",
        userId: h.ownerId,
        session: h.ownerDigest,
      },
    },
    {},
  )) as HubConfigDiagnostics;
  expect(afterRestartDiag.restartRequired).toBe(false);
  expect(
    afterRestartDiag.entries.find((e) => e.key === "projectMaxWorkers"),
  ).toMatchObject({
    source: "settings",
    value: 6,
    restartRequired: false,
  });
  expect(
    afterRestartDiag.entries.find((e) => e.key === "memoryWriteApproval"),
  ).toMatchObject({
    source: "settings",
    value: true,
    restartRequired: false,
  });
});

test("bootstrap / security-boundary keys fail closed via wire RPC, handler, SQLite CHECK, and boot-time merge", async () => {
  const h = await setupClaimedHub();
  const hub = await startHub(h.assembled.config, {
    logger: createLogger({ level: "silent" }),
    handler: h.assembled.handler,
    authenticator: h.assembled.authenticator,
    routes: h.assembled.routes,
    pairing: h.assembled.pairing,
  });
  cleanups.push(() => hub.stop());

  // Connect over real WebSocket as the claimed owner with a fresh session cookie.
  const wsClientUrl = `${hub.url.replace("http://", "ws://")}/ws/client`;
  const socket = await TestSocket.connect(wsClientUrl, {
    origin: hub.url,
    headers: { Cookie: `boky_session=${h.ownerSession}` },
  });
  cleanups.push(() => socket.close());
  const hello = await socket.call(ClientToHub, "client.hello", {
    protocolVersion: 0,
    client: { name: "rf14-sec", version: "0" },
  });
  expect("result" in hello).toBe(true);
  const auth = await socket.call(ClientToHub, "client.auth", {
    method: "session",
  });
  expect("result" in auth).toBe(true);

  const forbiddenBootstrapKeys = [
    "token",
    "BOKY_TOKEN",
    "vaultKey",
    "BOKY_VAULT_KEY",
    "vaultKeyPrevious",
    "allowedOrigins",
    "BOKY_ALLOWED_ORIGINS",
    "trustedProxyHops",
    "BOKY_TRUSTED_PROXY_HOPS",
    "host",
    "BOKY_HOST",
    "port",
    "dataDir",
    "BOKY_DATA_DIR",
    "tlsTerminatedUpstream",
    "recoverOwner",
    "httpRequestAllow",
    "mnemosyneBin",
    "hindsightUrl",
    "BOKY_HINDSIGHT_URL",
    "hindsightApiKey",
    "webSearch",
    "BOKY_WEB_SEARCH",
    "webSearchApiKey",
    "BOKY_SECRET_INJECTED",
  ];

  // 1a. Wire JSON-RPC rejects bootstrap keys with InvalidParams (schema gate).
  //     (Stay under ws.maxInvalidFrames=3 so the connection isn't closed for policy violation.)
  let rpcId = 100;
  for (const badKey of ["token", "hindsightUrl"]) {
    const id = rpcId++;
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "hub.config.set",
        params: { key: badKey, value: "tampered" },
      }),
    );
    const frame = await socket.expectResponse(id);
    expect(frame.kind).toBe("error");
    if (frame.kind === "error") {
      expect(frame.error.code).toBe(ErrorCode.InvalidParams);
    }
  }

  // 1b. Protocol schema rejects every single bootstrap / secret key.
  for (const badKey of forbiddenBootstrapKeys) {
    expect(
      ClientToHub["hub.config.set"].params.safeParse({
        key: badKey,
        value: "tampered",
      }).success,
    ).toBe(false);
  }

  // 2. Direct handler invocation (bypassing protocol codec) ALSO rejects every bootstrap key.
  for (const badKey of forbiddenBootstrapKeys) {
    const res = await h.refusal(
      h.callRaw(
        h.ownerId,
        "hub.config.set",
        { key: badKey, value: "tampered" },
        h.ownerDigest,
      ),
    );
    expect(res.code).toBe(ErrorCode.InvalidParams);
  }

  // 3. Direct SQLite INSERT of any bootstrap key fails closed via CHECK constraint.
  for (const badKey of forbiddenBootstrapKeys) {
    expect(() =>
      h.assembled.storage.db
        .query(
          "INSERT INTO hub_config_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)",
        )
        .run(badKey, '"tampered"', h.clock.t, h.ownerId),
    ).toThrow();
  }

  // 4. Even if someone tampers a valid runtime key in SQLite with an out-of-range value,
  //    boot-time `resolveConfigWithDbSettings` fails closed and refuses to start.
  const tamperDir = mkdtempSync(join(tmpdir(), "rf14-tamper-"));
  cleanups.push(() => rmSync(tamperDir, { recursive: true, force: true }));
  const tamperCfg = loadConfig({
    BOKY_DATA_DIR: tamperDir,
    BOKY_PORT: "0",
    BOKY_LOG_LEVEL: "silent",
    BOKY_TOKEN: TOKEN_CANARY,
  });
  const initHub = await assembleHub(tamperCfg, {
    logger: createLogger({ level: "silent" }),
    judge: null,
  });
  initHub.storage.db
    .query(
      "INSERT INTO hub_config_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)",
    )
    .run("projectMaxWorkers", "999", 1, BOOTSTRAP_USER_ID);
  await initHub.close();

  await expect(
    assembleHub(tamperCfg, {
      logger: createLogger({ level: "silent" }),
      judge: null,
    }),
  ).rejects.toThrow(ConfigError);
});
