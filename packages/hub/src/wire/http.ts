/** RF-12: client handler composition, DF-65 feature gate, T1.02 step-up, and HTTP routes. */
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
  requirePasswordChanged,
  requireRecentAuth,
  type StepUpState,
} from "../accounts/index.ts";
import { uiPreferencesHandler } from "../accounts/ui-preferences.ts";
import { attachmentRoutes } from "../attachments/routes.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { bridgeRoutes } from "../bridge/index.ts";
import { chatVoiceRoutes } from "../capabilities/chat-routes.ts";
import {
  effectiveAllowedOrigins,
  hubConfigHandler,
  hubPageOrigin,
} from "../config.ts";
import type { ClientConnection } from "../connection.ts";
import { desktopRoutes } from "../desktop/index.ts";
import { hubSettingsHandler, requireFeatures, turnedOff } from "../features.ts";
import { gatewayRoutes } from "../gateways/index.ts";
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
import {
  type LocalNodeBootstrapConfig,
  localNodeBootstrapRoutes,
} from "../pairing/local-bootstrap.ts";
import { brainShareHandler } from "../providers/brain-shares.ts";
import type { ProviderService } from "../providers/index.ts";
import { runtimeAccountHandler } from "../runtimes/accounts.ts";
import { runtimeHandler } from "../runtimes/handler.ts";
import { usageHandler } from "../runtimes/usage.ts";
import { sandboxHostHandler } from "../sandbox/host.ts";
import type {
  HubUpdatesService,
  NodeUpdatesService,
} from "../updates/index.ts";
import { resolveHubCommit, resolveHubVersion } from "../version.ts";
import { voiceRoutes } from "../voice/routes.ts";
import type { WireAgent } from "./agent.ts";
import type { WireCapabilities } from "./capabilities.ts";
import { clientBootstrapRoutes } from "./client-bootstrap.ts";
import { runtimeAuthModeOf, type WireContext } from "./common.ts";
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
  desktopHelp: WireNodes["desktopHelp"];
  screenPreview?: WireNodes["screenPreview"];
  hubNode: WireNodes["hubNode"];
  hubKey: WireNodes["hubKey"];
  pairing: WireNodes["pairing"];
  desktop: WireNodes["desktop"];
  sandboxHostDeps: WireNodes["sandboxHostDeps"];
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
  nodeUpdates: NodeUpdatesService;
}

export interface WireHandler {
  handler: ReturnType<typeof requireFeatures>;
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
    screenPreview,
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
  const authDeps = {
    recent: accounts.recentAuth,
    trusted: accounts.trustedSession,
    claimed: accounts.claimed,
  };
  const clientHandler = composeHandlers(
    sessions.handler,
    stream.handler,
    nodes.handler,
    browserHelp.handler,
    desktopHelp.handler,
    ...(screenPreview ? [screenPreview.handler] : []),
    folderHandler({
      devices: storage.devices,
      nodes: nodes.registry,
      sign: (input) => hubKey.sign(input),
      hub: { storage, dataDir: config.dataDir, deviceId: hubNode.deviceId },
      now,
    }),
    agent.agent.handler,
    providers.handler,
    brainShareHandler({
      storage,
      isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
      people: () => storage.users.list(BOOTSTRAP_USER_ID),
      runtimeAuthMode: runtimeAuthModeOf(config),
      now,
    }),
    runtimeHandler(
      runtimes.runtimeManager,
      storage,
      runtimes.harnesses.scan,
      now,
      runtimes.login,
      runtimes.harnesses.invalidate,
    ),
    usageHandler(runtimes.subscriptions, storage, now),
    runtimeAccountHandler({
      storage,
      dataDir: config.dataDir,
      scan: runtimes.harnesses.scan,
      invalidate: runtimes.harnesses.invalidate,
      login: runtimes.login,
      isolation: runtimes.isolation,
      now,
    }),
    runtimes.brains.handler,
    capabilities.capabilities.handler,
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
    }),
    capabilities.memory.handler,
    knowledgeHandler({
      wiki: capabilities.wiki,
    }),
    capabilities.wikiStaging.handler,
    mcpClientHandler(mcpPins, storage.devices, (deviceId) => {
      nodes.refreshMcp(deviceId);
      storage.runtimeSessions.dropAll();
    }),
    approvals.handler,
    agent.bots.handler,
    agent.proxy.handler,
    agent.routines.handler,
    agent.rooms.handler,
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
    connectors.gateways.handler,
    desktop.handler,
    xEmbeds.handler,
    sweeps.storedSweep.handler,
    hubStatus.handler,
    hubUpdates.handler,
    nodeUpdates.handler,
    hubSettingsHandler({
      storage,
      stepUp: (conn, strict = true) => assertRecentAuth(conn, authDeps, strict),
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
        if (key === "devices" && !value)
          for (const node of nodes.registry.list())
            if (node.deviceId !== hubNode.deviceId())
              nodes.registry.disconnect(node.deviceId);
      },
      now,
    }),
    hubConfigHandler({
      storage,
      resolveDiagnostics: deps.boot.configDiagnostics,
      formatDiagnostics: deps.boot.formatConfigDiagnostics,
      validateSettings: deps.boot.validateConfigSettings,
      stepUp: (conn) => assertRecentAuth(conn, authDeps),
      now,
    }),
    sandboxHostHandler({
      ...deps.sandboxHostDeps,
      storage,
    }),
  );
  const stepUpState: StepUpState = {
    devicePolicy: (userId, deviceId) =>
      storage.devices.get(userId, deviceId as DeviceId)?.policy ?? null,
    userApprovalMode: (userId) =>
      storage.users.get(userId)?.approvalMode ?? null,
    userDevicePolicies: (userId) =>
      storage.devices.list(userId).map((d) => d.policy),
    dailyBudget: (targetUserId) => {
      if (storage.users.get(targetUserId as UserId) === null) {
        return { exists: false, dailyTokens: null };
      }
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
      requireRecentAuth(clientHandler, { ...authDeps, state: stepUpState }),
      {
        on: feature,
        hubDevice: () => hubNode.deviceId(),
        ownsBot: (userId, botId) => storage.bots.get(userId, botId) !== null,
        logger,
      },
    ),
    { sessions, checkSession: accounts.checkSession },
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
    return (
      call as (conn: ClientConnection, p: Record<string, unknown>) => unknown
    )(hubToolConnection(user, session), params);
  };
  connectors.gateways.bindDispatch(dispatch);
  return { handler, dispatch };
}

export interface WireRoutesDeps extends WireContext {
  boot: WireStorage;
  accounts: WireAccounts["accounts"];
  capabilities: WireCapabilities["capabilities"];
  providers: ProviderService;
  desktop: WireNodes["desktop"];
  hubKey: WireNodes["hubKey"];
  pairing: WireNodes["pairing"];
  localNodeBootstrap?: LocalNodeBootstrapConfig | undefined;
  remoteMcp: WireConnectors["remoteMcp"];
  bridge: WireConnectors["bridge"];
  gateways: WireConnectors["gateways"];
  proxy: WireAgent["proxy"];
  agent: WireAgent["agent"];
  projects: WireAgent["projects"];
  audioRouting?: WireAgent["audioRouting"] | undefined;
  version?: string | undefined;
  commit?: string | undefined;
  catalog?: NodeCatalog | undefined;
  /** Returns the live bound port (handles ephemeral `BOKY_PORT=0`). */
  livePort?: () => number;
}

export function wireRoutes(deps: WireRoutesDeps): (app: HubApp) => void {
  const { config, logger, now, accounts, capabilities } = deps;
  const { feature, storage, attachments } = deps.boot;
  const livePort = deps.livePort ?? (() => config.port);
  const allowedOrigins = () => [...effectiveAllowedOrigins(config, livePort())];
  const sessionUser = (token: string | undefined) =>
    token ? accounts.sessionUser(token) : null;
  return (app: HubApp) => {
    requirePasswordChanged(accounts)(app);
    const appCodes = new AppCodes(now);
    accountRoutes({
      accounts,
      appCodes,
      now,
      passkeys: createPasskeys({ db: storage.db, now }),
      logger,
      secureCookies: config.tlsTerminatedUpstream,
      trustedProxyHops: config.trustedProxyHops ?? 0,
    })(app);
    appLoginRoutes({ accounts, logger, codes: appCodes })(app);
    if (deps.localNodeBootstrap) {
      localNodeBootstrapRoutes({
        bootstrap: deps.localNodeBootstrap,
        ownerId: BOOTSTRAP_USER_ID,
        hubKey: deps.hubKey,
        hubName: "BokyBot Hub",
        claimed: () => accounts.claimed(),
        feature,
        issueDevice: deps.pairing.issueDevice,
        logger,
      })(app);
    }
    app.get("/oauth/callback", (c) => deps.remoteMcp.callback(c.req.raw));
    app.post("/oauth/callback", (c) => deps.remoteMcp.callback(c.req.raw));
    app.get("/oauth/callback.js", () => deps.remoteMcp.callbackScript());
    chatVoiceRoutes({
      sessionUser,
      storage,
      capabilities,
      attachments,
      logger,
      ...(deps.audioRouting
        ? { resolveAudioCapability: deps.audioRouting.resolveCapability }
        : {}),
      taskForConversation: (userId, conversationId) =>
        deps.projects.getByConversation(userId, conversationId),
    })(app);
    clientBootstrapRoutes({ sessionUser, storage, projects: deps.projects })(
      app,
    );
    widgetChatRoutes({
      sessionUser,
      storage,
      agent: deps.agent,
      origins: allowedOrigins,
      logger,
    })(app);
    voiceRoutes({
      accounts,
      providers: {
        resolveVoice: (userId) => deps.providers.resolveVoice(userId),
      },
      logger,
    })(app);
    deps.proxy.routes(app);
    bridgeRoutes({ bridge: deps.bridge, logger })(app);
    gatewayRoutes({ gateways: deps.gateways, sessionUser, logger })(app);
    desktopRoutes({
      desktop: deps.desktop,
      sessionUser: (token) => accounts.sessionUser(token),
      origins: allowedOrigins,
      logger,
    })(app);
    attachmentRoutes({
      attachments,
      sessionUser,
      logger,
      origins: allowedOrigins(),
      maxBytes: config.uploadMaxBytes,
    })(app);
    app.use("/install/*", async (c, next) => {
      if (isAndroidInstallPath(c.req.path)) return next();
      if (!feature("devices")) {
        return c.json({ error: turnedOff("devices").message }, 403);
      }
      await next();
    });
    androidRoutes({ androidDir: config.androidDir })(app);
    installRoutes({
      nodeDir: config.nodeDir,
      origins: () => [
        ...(config.allowedOrigins ?? []),
        hubPageOrigin(config, livePort()),
      ],
      version:
        deps.version ??
        resolveHubVersion(process.env.BOKY_VERSION) ??
        undefined,
      commit:
        deps.commit ??
        resolveHubCommit(process.env.BOKY_COMMIT, process.env.BOKY_VERSION) ??
        undefined,
      ...(deps.catalog ? { catalog: deps.catalog } : {}),
    })(app);
  };
}
