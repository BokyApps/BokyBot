/**
 * RF-12: the Hub's front door, extracted verbatim from `assemble.ts`: the composed client
 * handler every peer connection dispatches through, the DF-65 feature wrapper and the
 * T1.02 recent-auth wrapper around it, the OB-52 dispatch the settings tools borrow, and
 * the HTTP routes (`wireRoutes`).
 */

import {
  type DeviceId,
  ErrorCode,
  PROTOCOL_VERSION,
  RpcError,
  type User,
  type UserId,
} from "@bokybot/protocol";
import {
  AppCodes,
  accountRoutes,
  appLoginRoutes,
  assertRecentAuth,
  createPasskeys,
  requireActiveSession,
  requireRecentAuth,
  type StepUpState,
} from "../accounts/index.ts";
import { uiPreferencesHandler } from "../accounts/ui-preferences.ts";
import { attachmentRoutes } from "../attachments/routes.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { bridgeRoutes } from "../bridge/index.ts";
import { chatVoiceRoutes } from "../capabilities/chat-routes.ts";
import { hubConfigHandler, hubPageOrigin } from "../config.ts";
import type { ClientConnection } from "../connection.ts";
import { desktopRoutes } from "../desktop/index.ts";
import { hubSettingsHandler, requireFeatures, turnedOff } from "../features.ts";
import { composeHandlers } from "../handler.ts";
import type { HubApp } from "../http.ts";
import type { createHubStatus } from "../hub-status.ts";
import { androidRoutes, isAndroidInstallPath } from "../install/android.ts";
import type { NodeCatalog } from "../install/catalog.ts";
import { installRoutes } from "../install/routes.ts";
import {
  deviceFactsClientHandler,
  memoryClientHandler,
} from "../memory/index.ts";
import { knowledgeHandler } from "../memory/knowledge.ts";
import { folderHandler, mcpClientHandler } from "../nodes/index.ts";
import type { ProviderService } from "../providers/index.ts";
import { runtimeAccountHandler } from "../runtimes/accounts.ts";
import { runtimeHandler } from "../runtimes/handler.ts";
import { usageHandler } from "../runtimes/usage.ts";
import type {
  HubUpdatesService,
  NodeUpdatesService,
} from "../updates/index.ts";
import { voiceRoutes } from "../voice/routes.ts";
import type { WireAgent } from "./agent.ts";
import type { WireCapabilities } from "./capabilities.ts";
import { clientBootstrapRoutes } from "./client-bootstrap.ts";
import type { WireContext } from "./common.ts";
import type { WireConnectors } from "./connectors.ts";
import type { WireNodes } from "./nodes.ts";
import type { WireRuntimes } from "./runtimes.ts";
import type {
  WireAccounts,
  WireApprovals,
  WireSecrets,
  WireSweeps,
} from "./security.ts";
import type { WireStorage } from "./storage.ts";
import { widgetChatRoutes } from "./widget-chat.ts";

/**
 * OB-52: the connection the Hub's config tools dispatch through. They run inside the Hub
 * with the run's authenticated user (INV-03), not a wire peer, so the fields a real socket
 * would carry are inert here: no notifications, no requests back, and a synthetic hello.
 *
 * `session` is only ever the digest of the person whose click approved a step-up call
 * (T1.02): the handler's own `assertRecentAuth` then sees that recent session. Without it
 * there is none, so a handler that calls `stepUp` itself fails closed — and the proof is
 * consumed once, by the call it was recorded for (approvals/service.ts).
 */
function hubToolConnection(user: User, session?: string): ClientConnection {
  return {
    id: -1,
    identity: {
      role: "client",
      userId: user.id,
      user,
      ...(session !== undefined ? { session } : {}),
    },
    hello: {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: "bokybot-hub-tool", version: "0" },
    },
    remoteAddress: "127.0.0.1",
    closed: false,
    sessionId: undefined,
    notify: () => false,
    request: async () => {
      throw new RpcError(ErrorCode.MethodNotFound, "not available");
    },
    sendEncoded: () => false,
    backpressured: () => false,
    drained: async () => undefined,
    whenReady: async () => true,
    close: () => undefined,
  };
}

export interface WireHandlerDeps extends WireContext {
  boot: WireStorage;
  sessions: WireAccounts["sessions"];
  accounts: WireAccounts["accounts"];
  nodes: WireNodes["nodes"];
  browserHelp: WireNodes["browserHelp"];
  /** RD-05: the desktop hand-off broker's client and node methods. */
  desktopHelp: WireNodes["desktopHelp"];
  hubNode: WireNodes["hubNode"];
  hubKey: WireNodes["hubKey"];
  pairing: WireNodes["pairing"];
  desktop: WireNodes["desktop"];
  agent: WireAgent;
  providers: ProviderService;
  runtimes: WireRuntimes;
  capabilities: WireCapabilities;
  approvals: WireApprovals["approvals"];
  quarantine: WireApprovals["quarantine"];
  secrets: WireSecrets;
  connectors: WireConnectors;
  sweeps: WireSweeps;
  hubStatus: ReturnType<typeof createHubStatus>;
  hubUpdates: HubUpdatesService;
  /** NU-01: Hub → node binary updates (Settings → Devices and Boss). */
  nodeUpdates: NodeUpdatesService;
}

export interface WireHandler {
  handler: ReturnType<typeof requireFeatures>;
  /**
   * OB-52: what the settings tools' dispatch is bound to — the registered client handler,
   * with the run's user and no session: every Settings check runs, and a method that calls
   * step-up itself still refuses.
   */
  dispatch: (
    userId: UserId,
    method: string,
    params: Record<string, unknown>,
    session?: string,
  ) => Promise<unknown>;
}

export function wireHandler(deps: WireHandlerDeps): WireHandler {
  const { config, logger, now, sessions, accounts } = deps;
  const { feature, storage, stream, facts, mcpPins, xEmbeds, audit, push } =
    deps.boot;
  const {
    nodes,
    browserHelp,
    desktopHelp,
    hubNode,
    hubKey,
    pairing,
    desktop,
    agent,
    providers,
    runtimes,
    capabilities,
    approvals,
    quarantine,
    secrets,
    connectors,
    sweeps,
    hubStatus,
    hubUpdates,
    nodeUpdates,
  } = deps;
  const clientHandler = composeHandlers(
    sessions.handler,
    stream.handler,
    nodes.handler,
    browserHelp.handler,
    desktopHelp.handler,
    folderHandler({
      devices: storage.devices,
      nodes: nodes.registry,
      sign: (input) => hubKey.sign(input),
      hub: {
        storage,
        dataDir: config.dataDir,
        deviceId: hubNode.deviceId,
      },
      now,
    }),
    agent.agent.handler,
    providers.handler,
    runtimeHandler(
      runtimes.runtimeManager,
      storage,
      runtimes.harnesses.scan,
      now,
      runtimes.login,
      runtimes.harnesses.invalidate,
    ),
    usageHandler(runtimes.subscriptions, storage),
    runtimeAccountHandler({
      storage,
      dataDir: config.dataDir,
      scan: runtimes.harnesses.scan,
      invalidate: runtimes.harnesses.invalidate,
      login: runtimes.login,
      now,
    }),
    runtimes.brains.handler,
    capabilities.capabilities.handler,
    // OB-78c: the recipe list, get, delete and approve for the Capabilities screen.
    capabilities.bossRecipes.handler,
    audit.handler,
    pairing.handler,
    capabilities.learner.handler,
    capabilities.curator.handler,
    capabilities.registry.handler,
    deviceFactsClientHandler(facts),
    memoryClientHandler({
      memory: capabilities.memory,
      bots: storage.bots,
      ...(capabilities.extraction
        ? { extraction: capabilities.extraction }
        : {}),
    }),
    capabilities.memory.handler,
    // OB-30: the Memory screen's wiki and long-term memory.
    knowledgeHandler({
      wiki: capabilities.wiki,
      recall: capabilities.memoryProvider,
      // OB-60: a memory's bot chip and filter are named from the bots this user can see.
      bots: (userId) =>
        storage.bots
          .listVisible(userId)
          .map((b) => ({ id: b.id as string, name: b.name })),
    }),
    // OB-64: the Wiki screen's waiting list and its approve/discard, scoped to the caller.
    capabilities.wikiStaging.handler,
    mcpClientHandler(mcpPins, storage.devices, (deviceId) => {
      nodes.refreshMcp(deviceId);
      storage.runtimeSessions.dropAll();
    }),
    approvals.handler,
    agent.bots.handler,
    agent.proxy.handler,
    agent.routines.handler,
    agent.proactive.handler,
    agent.projects.handler,
    push.handler,
    uiPreferencesHandler({
      storage,
      onChanged: (userId, preferences) => {
        stream.commit((emit) =>
          emit(userId, {
            type: "user.preferences.changed",
            data: { preferences },
          }),
        );
      },
    }),
    secrets.secrets.handler,
    quarantine.handler,
    secrets.vaultItems.handler,
    connectors.connectors.handler,
    connectors.purelymail.handler,
    connectors.agentMail.handler,
    connectors.composio.handler,
    connectors.remoteMcp.handler,
    connectors.gitRepos.handler,
    connectors.bridge.handler,
    desktop.handler,
    xEmbeds.handler,
    sweeps.storedSweep.handler,
    hubStatus.handler,
    hubUpdates.handler,
    nodeUpdates.handler,
    hubSettingsHandler({
      storage,
      stepUp: (conn, strict = true) =>
        assertRecentAuth(
          conn,
          {
            recent: accounts.recentAuth,
            trusted: accounts.trustedSession,
            claimed: accounts.claimed,
          },
          strict,
        ),
      onChange: (key, value) => {
        stream.commit((emit) => {
          for (const user of storage.users.list(BOOTSTRAP_USER_ID))
            if (!user.disabled)
              emit(user.id, {
                type: "hub.settings.changed",
                data: { settings: storage.hubSettings.all() },
              });
        });
        if (key === "routines") {
          if (value) agent.routines.start();
          else agent.routines.stop();
        }
        // Paired devices stay paired; their live connections end until devices are on.
        if (key === "devices" && !value)
          for (const node of nodes.registry.list())
            if (node.deviceId !== hubNode.deviceId())
              nodes.registry.disconnect(node.deviceId);
      },
      now,
    }),
    // RF-14: owner-only config diagnostics (`hub.config.get`) and step-up-gated Layer 2
    // runtime policy mutations (`hub.config.set`).
    hubConfigHandler({
      storage,
      resolveDiagnostics: deps.boot.configDiagnostics,
      formatDiagnostics: deps.boot.formatConfigDiagnostics,
      validateSettings: deps.boot.validateConfigSettings,
      // An active signed-in session is enough (recent-sign-in wall removed 2026-12-16).
      stepUp: (conn) =>
        assertRecentAuth(conn, {
          recent: accounts.recentAuth,
          trusted: accounts.trustedSession,
          claimed: accounts.claimed,
        }),
      now,
    }),
  );
  // DF-65: a switched-off area is refused before step-up or its own handler runs, and
  // OB-52's config tools go through this same wrapper: with routines or sharing off, the
  // corresponding change is refused exactly as Settings would refuse it.
  const stepUpState: StepUpState = {
    devicePolicy: (userId, deviceId) =>
      storage.devices.get(userId, deviceId as DeviceId)?.policy ?? null,
    userApprovalMode: (userId) =>
      storage.users.get(userId)?.approvalMode ?? null,
    userDevicePolicies: (userId) =>
      storage.devices.list(userId).map((d) => d.policy),
    dailyBudget: (targetUserId) => {
      const exists = storage.users.get(targetUserId as UserId) !== null;
      if (!exists) return { exists: false, dailyTokens: null };
      const row = storage.db
        .query<{ daily_tokens: number }, [string]>(
          "SELECT daily_tokens FROM llm_budgets WHERE user_id = ?",
        )
        .get(targetUserId);
      return { exists: true, dailyTokens: row?.daily_tokens ?? null };
    },
    folderRoots: () => storage.folderRoots.get(),
    curatorConfig: () => capabilities.curator.getConfig(),
  };
  const handler = requireActiveSession(
    requireFeatures(
      requireRecentAuth(clientHandler, {
        recent: accounts.recentAuth,
        trusted: accounts.trustedSession,
        claimed: accounts.claimed,
        state: stepUpState,
      }),
      {
        on: feature,
        hubDevice: () => hubNode.deviceId(),
        ownsBot: (userId, botId) => storage.bots.get(userId, botId) !== null,
        logger,
      },
    ),
    {
      sessions,
      checkSession: accounts.checkSession,
    },
  );
  const methods = handler.client?.methods as
    | Record<string, unknown>
    | undefined;
  const dispatch = async (
    userId: UserId,
    method: string,
    params: Record<string, unknown>,
    session?: string,
  ) => {
    const user = storage.users.get(userId);
    if (!user) throw new RpcError(ErrorCode.NotFound, "not found");
    const call = methods?.[method];
    if (typeof call !== "function") {
      throw new RpcError(ErrorCode.MethodNotFound, "not implemented");
    }
    const connected = call as (
      conn: ClientConnection,
      p: Record<string, unknown>,
    ) => unknown;
    return connected(hubToolConnection(user, session), params);
  };
  return { handler, dispatch };
}

export interface WireRoutesDeps extends WireContext {
  boot: WireStorage;
  accounts: WireAccounts["accounts"];
  capabilities: WireCapabilities["capabilities"];
  providers: ProviderService;
  desktop: WireNodes["desktop"];
  remoteMcp: WireConnectors["remoteMcp"];
  /** External Bot Bridge: the `/api/bridge/v1` API, authenticated by app token. */
  bridge: WireConnectors["bridge"];
  proxy: WireAgent["proxy"];
  /** AA-09: the widget chat endpoints send through the agent loop's own `send`. */
  agent: WireAgent["agent"];
  projects: WireAgent["projects"];
  version?: string | undefined;
  commit?: string | undefined;
  /** NU-01: the binary catalog shared with remote node updates. */
  catalog?: NodeCatalog | undefined;
}

/** The HTTP routes `startHub` registers on the app: sign-in, uploads, installer, desktop. */
export function wireRoutes(deps: WireRoutesDeps): (app: HubApp) => void {
  const { config, logger, now, accounts, capabilities } = deps;
  const { feature, storage, attachments } = deps.boot;
  return (app: HubApp) => {
    const appCodes = new AppCodes(now);
    accountRoutes({
      accounts,
      appCodes,
      now,
      passkeys: createPasskeys({ db: storage.db, now }),
      logger,
      // Behind TLS (proxy, tunnel, private network) the cookie must be Secure; on plain
      // loopback HTTP a Secure cookie would never come back.
      secureCookies: config.tlsTerminatedUpstream,
      trustedProxyHops: config.trustedProxyHops ?? 0,
    })(app);
    // U-21: the mobile app signs in through this Hub's own login page and exchanges
    // the one-time code it gets there for a session token.
    appLoginRoutes({ accounts, logger, codes: appCodes })(app);
    // CN-01b: where the browser comes back after an MCP server's consent page. It reads
    // the session cookie itself, consumes the single-use state, and answers a small page.
    app.get("/oauth/callback", (c) => deps.remoteMcp.callback(c.req.raw));
    chatVoiceRoutes({
      sessionUser: (token) => (token ? accounts.sessionUser(token) : null),
      storage,
      capabilities,
      attachments,
      logger,
    })(app);
    // Streamlined lean bootstrap for native/mobile clients (gzipped, no historical traces).
    clientBootstrapRoutes({
      sessionUser: (token) => (token ? accounts.sessionUser(token) : null),
      storage,
      projects: deps.projects,
    })(app);
    // AA-09: the home-screen widget's chat. The session cookie is the credential and the
    // POST carries this Hub's own Origin plus the widget header, so nothing a hostile page
    // can forge reaches the send.
    widgetChatRoutes({
      sessionUser: (token) => (token ? accounts.sessionUser(token) : null),
      storage,
      agent: deps.agent,
      origins: () =>
        [
          ...(config.allowedOrigins ?? []),
          hubPageOrigin(config, config.port),
        ].filter((origin): origin is string => origin !== undefined),
      logger,
    })(app);
    // U-21: a voice note from the app, transcribed with the user's own provider.
    voiceRoutes({
      accounts,
      providers: {
        resolveVoice: (userId) => deps.providers.resolveVoice(userId),
      },
      logger,
    })(app);
    // H-18: the OpenAI-compatible endpoint for programs on devices.
    deps.proxy.routes(app);
    // External Bot Bridge: external apps message their owner's bots (REST, SSE, MCP).
    bridgeRoutes({ bridge: deps.bridge, logger })(app);
    // RD-02: the cookie mint and the box's own HTTP + WebSocket tunnel.
    desktopRoutes({
      desktop: deps.desktop,
      sessionUser: (token) => accounts.sessionUser(token),
      origins: () => [
        ...(config.allowedOrigins ?? []),
        ...[hubPageOrigin(config, config.port)].filter(
          (origin): origin is string => origin !== undefined,
        ),
      ],
      logger,
    })(app);
    // U-23: fetch one stored image by id, for the session that owns it.
    attachmentRoutes({
      attachments,
      sessionUser: (token) => (token ? accounts.sessionUser(token) : null),
      logger,
      // OB-47: an upload is a browser POST, so its Origin must be this Hub's page or one
      // the operator allowed; a missing one is refused.
      origins: [
        ...(config.allowedOrigins ?? []),
        ...[hubPageOrigin(config, config.port)].filter(
          (origin): origin is string => origin !== undefined,
        ),
      ],
      maxBytes: config.uploadMaxBytes,
    })(app);
    // DF-65: no node installer while devices are off; the Hub's own node needs none.
    // AA-07a: the Android app is a client, not a node, so it stays downloadable with
    // Devices off, like the web UI itself.
    app.use("/install/*", async (c, next) => {
      if (isAndroidInstallPath(c.req.path)) return next();
      if (!feature("devices"))
        return c.json({ error: turnedOff("devices").message }, 403);
      await next();
    });
    // AA-07a: the phone app's builds, before the node installer's own 404 fallback.
    androidRoutes({ androidDir: config.androidDir })(app);
    // D-11: the node installer, so any device that reaches the Hub can install from it.
    installRoutes({
      nodeDir: config.nodeDir,
      origins: () => [
        ...(config.allowedOrigins ?? []),
        hubPageOrigin(config, config.port),
      ],
      version: deps.version ?? process.env.BOKY_VERSION,
      commit: deps.commit ?? process.env.BOKY_COMMIT,
      ...(deps.catalog ? { catalog: deps.catalog } : {}),
    })(app);
  };
}
