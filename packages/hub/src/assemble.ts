/**
 * Hub assembly (I-01, RF-12): composes the `wire/` domain factories in strict dependency order
 * and tears them down in exact reverse order inside `close()`.
 */
import { join } from "node:path";
import type { Event, RunId, UserId } from "@bokybot/protocol";
import type { Accounts } from "./accounts/index.ts";
import { sweepStaleRunMedia } from "./agent/dispatch/tool-images.ts";
import type { ResolvedModel } from "./agent/index.ts";
import type { Judge } from "./approvals/judge.ts";
import { BOOTSTRAP_USER_ID } from "./auth.ts";
import { MCP_NAME } from "./bots/manage.ts";
import type { CapabilityAdapter } from "./capabilities/registry.ts";
import type { HubConfig } from "./config.ts";
import { desktopSockets } from "./desktop/index.ts";
import type { GatewayAdapterRegistry } from "./gateways/index.ts";
import { createHubStatus } from "./hub-status.ts";
import { createNodeCatalog } from "./install/catalog.ts";
import type { Logger } from "./log.ts";
import type { LocalNodeBootstrapConfig } from "./pairing/local-bootstrap.ts";
import type { ProviderService } from "./providers/index.ts";
import type { PushSender } from "./push/index.ts";
import type { RemovedRepoGrant } from "./storage/permission-grants.ts";
import type { SearchBackend } from "./tools/index.ts";
import { createHubUpdates, createNodeUpdates } from "./updates/index.ts";
import { resolveHubCommit, resolveHubVersion } from "./version.ts";
import { wireAgent } from "./wire/agent.ts";
import { wireCapabilities, wireProviders } from "./wire/capabilities.ts";
import { type ConfigStepUpCall, type ModelFor, wired } from "./wire/common.ts";
import { wireConnectors } from "./wire/connectors.ts";
import { wireHandler, wireRoutes } from "./wire/http.ts";
import { pairingWithFeatureGate, wireNodes } from "./wire/nodes.ts";
import { type WireRuntimes, wireRuntimes } from "./wire/runtimes.ts";
import {
  approvalModelUsable,
  wireAccounts,
  wireApprovals,
  wireAuthenticator,
  wireSecrets,
  wireSweeps,
} from "./wire/security.ts";
import { wireStorage } from "./wire/storage.ts";

export interface AssembleOptions {
  capabilityAdapters?: readonly CapabilityAdapter[];
  /** Optional override for the built-in free keyless web search backend (for offline tests). */
  freeWebSearchBackend?: SearchBackend;
  gatewayAdapters?: GatewayAdapterRegistry;
  logger: Logger;
  model?: ResolvedModel;
  judge?: Judge | null;
  approvalTtlMs?: number;
  skillsDir?: string;
  now?: () => number;
  pushSend?: PushSender;
  syncLogLevel?: boolean;
  toolTimeoutMs?: number;
  version?: string | undefined;
  commit?: string | undefined;
  /** Optional getter for the live bound port (handles ephemeral `BOKY_PORT=0`). */
  livePort?: () => number;
  /** Desktop Local Hub loopback-only one-time node bootstrap credentials (never persisted/logged). */
  localNodeBootstrap?: LocalNodeBootstrapConfig | undefined;
}

export async function assembleHub(config: HubConfig, options: AssembleOptions) {
  const { logger } = options;
  if (options.localNodeBootstrap) {
    logger.addSecret(options.localNodeBootstrap.secret);
  }
  const now = options.now ?? Date.now;
  let accounts: Accounts | undefined;
  let providers: ProviderService | undefined;
  let runtimes: WireRuntimes | undefined;
  let agentLoop: ReturnType<typeof wireAgent>["agent"] | undefined;
  let projects: ReturnType<typeof wireAgent>["projects"] | undefined;
  let botsManager: ReturnType<typeof wireAgent>["bots"] | undefined;
  let toolNamesForRef: ReturnType<typeof wireAgent>["toolNamesFor"] | undefined;
  let gitReposRef: ReturnType<typeof wireConnectors>["gitRepos"] | undefined;
  const bootRemovedRepoGrants: RemovedRepoGrant[] = [];
  let configStepUpCall: ConfigStepUpCall | undefined;
  let invalidateHarnesses: (() => void) | undefined;
  let invalidateSubscriptions: (() => void) | undefined;
  let bridgeEvents:
    | ((userId: UserId, events: readonly Event[]) => void)
    | undefined;
  let bridgeRevokeUser: ((userId: UserId) => void) | undefined;
  let gatewayEvents:
    | ((userId: UserId, events: readonly Event[]) => void)
    | undefined;
  let gatewayRevokeUser: ((userId: UserId) => void) | undefined;
  let clearRunSudo: ((userId: UserId, runId: RunId) => void) | undefined;

  const accountsLater = () => wired(accounts, "the accounts service");
  const providersLater = () => wired(providers, "the provider service");
  const runtimesLater = () => wired(runtimes, "the managed runtimes");
  const modelFor: ModelFor = (bot, userId) =>
    options.model ?? providersLater().resolveModel(userId, bot);

  const boot = await wireStorage({
    config,
    logger,
    now,
    ...(options.skillsDir !== undefined
      ? { skillsDir: options.skillsDir }
      : {}),
    ...(options.syncLogLevel ? { syncLogLevel: true } : {}),
    ...(options.pushSend !== undefined ? { pushSend: options.pushSend } : {}),
    beforePush: (userId, events) => {
      for (const e of events) projects?.onInteractiveEvent(userId, e);
    },
    observe: (userId, events) => {
      bridgeEvents?.(userId, events);
      gatewayEvents?.(userId, events);
      for (const e of events) {
        if (e.type === "run.finished") clearRunSudo?.(userId, e.data.run.id);
      }
    },
  });
  let boundPort = boot.config.port;
  const livePort = () => options.livePort?.() ?? boundPort;
  const ctx = { config: boot.config, logger, now };

  const sec = wireApprovals({
    ...ctx,
    boot,
    modelFor,
    resolveBrainApi: (userId, ref, botId) =>
      approvalModelUsable(boot.storage, userId, ref)
        ? providersLater().resolveRef(userId, ref, botId, undefined, userId)
        : null,
    resolveApprovalApi: (ref, requester) =>
      approvalModelUsable(boot.storage, BOOTSTRAP_USER_ID, ref)
        ? providersLater().resolveRef(
            BOOTSTRAP_USER_ID,
            ref,
            undefined,
            undefined,
            requester,
          )
        : null,
    accounts: accountsLater,
    runtimes: runtimesLater,
    stepUpCall: (userId, call) => configStepUpCall?.(userId, call) ?? false,
    grantPermission: (emit, userId, botId, grant) =>
      botsManager?.grantPermission(emit, userId, botId, grant) ?? null,
    isToolValid: (userId, tool) =>
      toolNamesForRef
        ? toolNamesForRef(userId).has(tool) ||
          (MCP_NAME.test(tool) && !tool.startsWith("mcp_hub_"))
        : false,
    hasGitAccount: (userId, accountId) =>
      gitReposRef?.getAccount(userId, accountId) !== null &&
      gitReposRef !== undefined,
    getTask: (userId, taskId) => projects?.repo.get(userId, taskId) ?? null,
    taskForConversation: (userId, conversationId) =>
      projects?.getByConversation(userId, conversationId) ?? null,
    onRemovedRepoGrants: (removed) => {
      if (gitReposRef) gitReposRef.cleanupRemovedRepoGrants(removed);
      else bootRemovedRepoGrants.push(...removed);
    },
    ...(options.judge !== undefined ? { judge: options.judge } : {}),
    ...(options.approvalTtlMs !== undefined
      ? { approvalTtlMs: options.approvalTtlMs }
      : {}),
  });

  const nodeW = await wireNodes({
    ...ctx,
    boot,
    approvals: sec.approvals,
    accounts: accountsLater,
    livePort,
    ...(options.toolTimeoutMs !== undefined
      ? { toolTimeoutMs: options.toolTimeoutMs }
      : {}),
  });

  const accountsW = wireAccounts({
    ...ctx,
    boot,
    nodes: nodeW.nodes,
    cancelAllFor: (userId) =>
      wired(agentLoop, "the agent loop").cancelAllFor(userId),
    revokeExternalFor: (userId) => {
      bridgeRevokeUser?.(userId);
      gatewayRevokeUser?.(userId);
    },
  });
  accounts = accountsW.accounts;
  const sweeps = wireSweeps({ ...ctx, boot, quarantine: sec.quarantine });

  const prov = await wireProviders({
    ...ctx,
    boot,
    onHarnessChange: () => {
      invalidateHarnesses?.();
      invalidateSubscriptions?.();
    },
  });
  providers = prov.providers;
  const secretsW = wireSecrets({
    ...ctx,
    boot,
    quarantine: sec.quarantine,
    approvals: sec.approvals,
    nodes: nodeW.nodes,
    terminalSessions: nodeW.terminalSessions,
    providers: prov.providers,
  });
  clearRunSudo = (userId, runId) => secretsW.secrets.clearRun(userId, runId);

  const connW = wireConnectors({
    ...ctx,
    boot,
    vaultItems: secretsW.vaultItems,
    accounts: accountsW.accounts,
    approvals: sec.approvals,
    ...(options.gatewayAdapters !== undefined
      ? { gatewayAdapters: options.gatewayAdapters }
      : {}),
  });
  gitReposRef = connW.gitRepos;
  if (bootRemovedRepoGrants.length > 0) {
    connW.gitRepos.cleanupRemovedRepoGrants(bootRemovedRepoGrants.splice(0));
  }

  const caps = await wireCapabilities({
    ...ctx,
    boot,
    ...(options.capabilityAdapters !== undefined
      ? { capabilityAdapters: options.capabilityAdapters }
      : {}),
    ...(options.freeWebSearchBackend !== undefined
      ? { freeWebSearchBackend: options.freeWebSearchBackend }
      : {}),
    modelFor,
    quarantine: sec.quarantine,
    approvals: sec.approvals,
    vaultItems: secretsW.vaultItems,
    providers: prov.providers,
    runtimes: runtimesLater,
  });

  const rt = wireRuntimes({
    ...ctx,
    boot,
    providers: prov.providers,
    onSignedIn: (id, accountId) =>
      caps.capabilities.autoWireForBrain(id, accountId),
    onApprovalBrainChange: () => sec.approvals.clearJudgeCache(),
  });
  runtimes = rt;
  invalidateHarnesses = rt.harnesses.invalidate;
  invalidateSubscriptions = rt.subscriptions.invalidate;

  await sweepStaleRunMedia(boot.config.dataDir, logger);
  const agentW = wireAgent({
    ...ctx,
    boot,
    options,
    accounts: accountsW.accounts,
    modelFor,
    approvals: sec.approvals,
    progressJudge: sec.progressJudge,
    harnessJudge: sec.harnessJudge,
    nodes: nodeW.nodes,
    hubNode: nodeW.hubNode,
    hubKey: nodeW.hubKey,
    browserHelp: nodeW.browserHelp,
    desktopHelp: nodeW.desktopHelp,
    desktop: nodeW.desktop,
    resolveSandboxHost: nodeW.resolveSandboxHost,
    publicOrigin: nodeW.publicOrigin,
    screenPreview: nodeW.screenPreview,
    terminalSessions: nodeW.terminalSessions,
    capabilities: caps,
    providers: prov.providers,
    quarantine: sec.quarantine,
    secrets: secretsW,
    connectors: connW,
    runtimes: rt,
    registerConfigStepUpCall: (call) => {
      configStepUpCall = call;
    },
  });
  agentLoop = agentW.agent;
  projects = agentW.projects;
  botsManager = agentW.bots;
  toolNamesForRef = agentW.toolNamesFor;
  connW.bindWake((userId, params, origin) =>
    agentW.agent.send(userId, params, origin),
  );
  connW.bridge.bindAgent(agentW.agent);
  bridgeEvents = connW.bridge.onEvents;
  bridgeRevokeUser = connW.bridge.revokeUser;
  connW.gateways.bindAgent(agentW.agent);
  connW.gateways.bindCapabilities(caps.capabilities);
  connW.gateways.bindAudioRouting(agentW.audioRouting);
  gatewayEvents = connW.gateways.onEvents;
  gatewayRevokeUser = connW.gateways.revokeUser;

  const hubStatus = createHubStatus({
    heartbeats: boot.storage.heartbeats,
    now,
  });
  hubStatus.start();
  const hubUpdates = createHubUpdates({
    dataDir: boot.config.dataDir,
    storage: boot.storage,
    stream: boot.stream,
    logger,
    now,
  });
  const hubVersion =
    options.version ?? resolveHubVersion(process.env.BOKY_VERSION) ?? undefined;
  const hubCommit =
    options.commit ??
    resolveHubCommit(process.env.BOKY_COMMIT, process.env.BOKY_VERSION) ??
    undefined;
  const rawChannel = process.env.BOKY_UPDATE_CHANNEL?.trim();
  const nodeCatalog = createNodeCatalog({
    nodeDir: boot.config.nodeDir,
    cacheDir:
      boot.config.dataDir && boot.config.dataDir !== ":memory:"
        ? join(boot.config.dataDir, "node-cache")
        : undefined,
    version: hubVersion,
    commit: hubCommit,
    ...(rawChannel === "branch" || rawChannel === "release"
      ? { channel: rawChannel }
      : {}),
    githubRepo: process.env.BOKY_NODE_RELEASE_REPO,
    githubTag: process.env.BOKY_NODE_RELEASE_TAG,
    ...(process.env.BOKY_NODE_GITHUB_RELEASES === "0"
      ? { enableGithub: false }
      : {}),
  });
  const nodeUpdates = createNodeUpdates({
    devices: boot.storage.devices,
    pendingUpdates: boot.storage.devicePendingUpdates,
    registry: nodeW.nodes.registry,
    catalog: nodeCatalog,
    hubDeviceId: nodeW.hubNode.deviceId,
    sign: (input) => nodeW.hubKey.sign(input),
    events: boot.stream,
    audit: boot.storage.audit,
    dataDir: boot.config.dataDir,
    logger,
    now,
  });

  const http = wireHandler({
    ...ctx,
    boot,
    sessions: accountsW.sessions,
    accounts: accountsW.accounts,
    nodes: nodeW.nodes,
    browserHelp: nodeW.browserHelp,
    desktopHelp: nodeW.desktopHelp,
    screenPreview: nodeW.screenPreview,
    hubNode: nodeW.hubNode,
    hubKey: nodeW.hubKey,
    pairing: nodeW.pairing,
    desktop: nodeW.desktop,
    sandboxHostDeps: nodeW.sandboxHostDeps,
    agent: agentW,
    providers: prov.providers,
    runtimes: rt,
    capabilities: caps,
    hubStatus,
    hubUpdates,
    nodeUpdates,
    approvals: sec.approvals,
    quarantine: sec.quarantine,
    secrets: secretsW,
    connectors: connW,
    sweeps,
  });
  agentW.bindDispatch(http.dispatch);

  const routes = wireRoutes({
    ...ctx,
    boot,
    accounts: accountsW.accounts,
    capabilities: caps.capabilities,
    providers: prov.providers,
    desktop: nodeW.desktop,
    hubKey: nodeW.hubKey,
    pairing: nodeW.pairing,
    localNodeBootstrap: options.localNodeBootstrap,
    remoteMcp: connW.remoteMcp,
    bridge: connW.bridge,
    gateways: connW.gateways,
    proxy: agentW.proxy,
    agent: agentW.agent,
    projects: agentW.projects,
    audioRouting: agentW.audioRouting,
    version: hubVersion,
    commit: hubCommit,
    catalog: nodeCatalog,
    livePort,
  });
  const authenticator = wireAuthenticator({
    ...ctx,
    boot,
    accounts: accountsW.accounts,
    hubKey: nodeW.hubKey,
  });

  return {
    config: boot.config,
    runtimeManager: rt.runtimeManager,
    subscriptions: rt.subscriptions,
    setBoundPort(port: number) {
      boundPort = port;
    },
    warmBrains: async () => {
      await Promise.allSettled([
        rt.runtimeManager.list(),
        rt.harnesses.scan(),
        rt.brains.list(BOOTSTRAP_USER_ID),
      ]);
    },
    handler: http.handler,
    authenticator,
    pairing: pairingWithFeatureGate(
      nodeW.pairing,
      nodeW.hubKey.keyId,
      boot.feature,
    ),
    hubKey: nodeW.hubKey,
    routes,
    accounts: accountsW.accounts,
    storage: boot.storage,
    agent: agentW.agent,
    nodes: nodeW.nodes,
    desktopService: nodeW.desktop,
    desktopSockets: desktopSockets(nodeW.desktop),
    approvals: sec.approvals,
    capabilities: caps.capabilities,
    capabilityTools: caps.capabilityTools,
    toolNames: agentW.toolNames,
    configTools: agentW.configTools,
    routines: agentW.routines,
    proactive: agentW.proactive,
    projects: agentW.projects,
    push: boot.push,
    hubUpdates,
    nodeUpdates,
    hubNode: nodeW.hubNode,
    purelymail: connW.purelymail,
    agentMail: connW.agentMail,
    gateways: connW.gateways,
    async close() {
      nodeW.hubNode.stop();
      connW.purelymail.close();
      connW.agentMail.close();
      connW.bridge.close();
      await connW.gateways.close();
      clearInterval(accountsW.sweep);
      clearInterval(sweeps.quarantineSweep);
      clearInterval(sweeps.uploadSweep);
      clearInterval(sweeps.topicSweep);
      clearInterval(sweeps.telemetrySweep);
      clearInterval(secretsW.vaultSweep);
      if (prov.refreshTimer) clearInterval(prov.refreshTimer);
      hubUpdates.close();
      nodeUpdates.close();
      hubStatus.close();
      agentW.projects.stop();
      const routinesClosed = agentW.routines.close();
      const proactiveClosed = agentW.proactive.close();
      nodeW.nodes.close();
      nodeW.browserHelp?.close();
      nodeW.desktopHelp?.close();
      nodeW.desktop.close();
      sweeps.storedSweep.close();
      await agentW.rooms.close();
      await agentW.agent.close();
      sec.approvals.close();
      secretsW.secrets.close();
      rt.login.close();
      await rt.runtimeManager.close();
      await routinesClosed;
      await proactiveClosed;
      await boot.push.close();
      await caps.learner.close();
      caps.curator.close();
      boot.storage.close();
    },
  };
}

export type AssembledHub = Awaited<ReturnType<typeof assembleHub>>;
