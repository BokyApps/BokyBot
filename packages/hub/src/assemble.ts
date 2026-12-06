/**
 * The Hub, put together (I-01): storage, vault, event stream, nodes, providers, audit, skills,
 * memory and the agent loop behind one connection handler. `main.ts` runs this; the M1
 * end-to-end test runs it too, with a scripted model in place of the stored providers.
 *
 * M1 is one user holding the bootstrap token (R11): that user's row and default bot are
 * created on first start, and nodes enroll their own device row on first connect. H-10 and
 * H-12 replace both.
 *
 * RF-12: the subsystem wiring lives in `wire/`, one typed factory per domain, called below
 * in the exact order the flat assembly built things. The one startup rollback is preserved
 * verbatim in `wireStorage`: a Hub that can't open its vault closes its database and refuses
 * to start. The late bindings the flat closures held over later `const`s (accounts, the
 * managed runtimes, the agent loop, projects' quiet-hours hold, the config tools' step-up
 * rule) are assigned here at the step that builds them, and only ever read after assembly.
 */

import type { Accounts } from "./accounts/index.ts";
import type { ResolvedModel } from "./agent/index.ts";
import type { Judge } from "./approvals/judge.ts";
import { BOOTSTRAP_USER_ID } from "./auth.ts";
import type { CapabilityAdapter } from "./capabilities/registry.ts";
import type { HubConfig } from "./config.ts";
import { desktopSockets } from "./desktop/index.ts";
import { createHubStatus } from "./hub-status.ts";
import type { Logger } from "./log.ts";
import type { HostSample } from "./projects/admission.ts";
import type { ProjectService } from "./projects/index.ts";
import type { ProviderService } from "./providers/index.ts";
import type { PushSender } from "./push/index.ts";
import { createHubUpdates } from "./updates/index.ts";
import { type WireAgent, wireAgent } from "./wire/agent.ts";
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
  logger: Logger;
  /** Every bot runs on this instead of its stored provider: the scripted model in tests. */
  model?: ResolvedModel;
  /**
   * Smart's approval model (H-13). Default: the run user's own model. `null`: none, so every
   * ask goes to a person (a scripted test model can't also play the judge).
   */
  judge?: Judge | null;
  /** How long an approval waits for a person. Default `APPROVAL_TTL_MS`. */
  approvalTtlMs?: number;
  /** Defaults to `<dataDir>/skills`. */
  skillsDir?: string;
  now?: () => number;
  /**
   * Test hook (I-03's e2e): replaces the Web Push sender, so a test can observe the
   * wake-ups the real push service decides on. The sender's own rules (SEC-28) are its
   * own suite's ground; this must not change what a production Hub builds.
   */
  pushSend?: PushSender;
  /**
   * RF-14: when true (production `main.ts`), updates `logger` to the DB-resolved `logLevel`
   * immediately after storage opens and merges `hub_config_settings`.
   */
  syncLogLevel?: boolean;
  /**
   * Test hook (I-05's e2e): the host sample H-88's worker admission reads. Default: this
   * machine's own, which would make a test's card runs depend on the host's swap.
   */
  hostProbe?: () => HostSample;
  /**
   * Test hook (RD-05's fix round, PR #524): the router's ordinary call deadline
   * (`defaultTimeoutMs`, default 60 s). A hand-over call carries its own longer deadline,
   * so a test can shrink this one to prove the hand-off outlives it.
   */
  toolTimeoutMs?: number;
}

export async function assembleHub(config: HubConfig, options: AssembleOptions) {
  const { logger } = options;
  const now = options.now ?? Date.now;
  // RF-12: the late bindings, in the shape the flat assembly's closures had. Each getter
  // throws rather than silently no-op if it is ever read before its wire step runs.
  let accounts: Accounts | undefined;
  let providers: ProviderService | undefined;
  let runtimes: WireRuntimes | undefined;
  let agentLoop: WireAgent["agent"] | undefined;
  let projectUpdates: ProjectService["updates"] | undefined;
  let configStepUpCall: ConfigStepUpCall | undefined;
  let invalidateHarnesses: (() => void) | undefined;
  let clearRunSudo:
    | ((
        userId: import("@bokybot/protocol").UserId,
        runId: import("@bokybot/protocol").RunId,
      ) => void)
    | undefined;
  const accountsLater = () => wired(accounts, "the accounts service");
  const providersLater = () => wired(providers, "the provider service");
  const runtimesLater = () => wired(runtimes, "the managed runtimes");
  const modelFor: ModelFor = (bot, userId) =>
    options.model ?? providersLater().resolveModel(userId, bot);

  const bootCtx = { config, logger, now };
  // 1. Boot: storage and the vault (with the one rollback: a failed vault open closes the
  //    database), the owner's row, Web Push, skills, the event stream, the byte stores.
  //    RF-14: after storage opens and migrates, Layer 2 DB runtime settings merge with
  //    strict `env > settings > default` precedence into `boot.config`.
  const boot = await wireStorage({
    ...bootCtx,
    ...(options.skillsDir !== undefined
      ? { skillsDir: options.skillsDir }
      : {}),
    ...(options.syncLogLevel ? { syncLogLevel: true } : {}),
    ...(options.pushSend !== undefined ? { pushSend: options.pushSend } : {}),
    // H-84/H-82: a card run's wake-ups wait out its project's quiet hours, and project
    // summaries observe committed facts. Projects wire at step 9.
    heldPush: (event) => projectUpdates?.holdsPush(event) ?? false,
    observe: (userId, events) => {
      projectUpdates?.observe(userId, events);
      for (const e of events) {
        if (e.type === "run.finished") {
          clearRunSudo?.(userId, e.data.run.id);
        }
      }
    },
  });
  const ctx = { config: boot.config, logger, now };

  // 2. Security: the quarantine holds (H-64) and the composite approvals (H-13), with
  //    every always-ask rule and the OB-52 step-up gates preserved verbatim.
  const sec = wireApprovals({
    ...ctx,
    boot,
    modelFor,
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
    ...(options.judge !== undefined ? { judge: options.judge } : {}),
    ...(options.approvalTtlMs !== undefined
      ? { approvalTtlMs: options.approvalTtlMs }
      : {}),
  });

  // 3. Devices: the Hub's signing key, the Hub-as-node (DF-16), the live node service
  //    (RD-01), the desktop broker (RD-02) and pairing (RA-02).
  const nodeW = await wireNodes({
    ...ctx,
    boot,
    approvals: sec.approvals,
    accounts: accountsLater,
    // Test hook (PR #524 round 1): an ordinary call's deadline, for the hand-off
    // regression that must see a live one outlive it.
    ...(options.toolTimeoutMs !== undefined
      ? { toolTimeoutMs: options.toolTimeoutMs }
      : {}),
  });

  // 4. Accounts and sessions (R11/H-11), then the boot sweeps (H-64, OB-47, OB-61, H-65).
  const accountsW = wireAccounts({
    ...ctx,
    boot,
    nodes: nodeW.nodes,
    cancelAllFor: (userId) =>
      wired(agentLoop, "the agent loop").cancelAllFor(userId),
  });
  accounts = accountsW.accounts;
  const sweeps = wireSweeps({ ...ctx, boot, quarantine: sec.quarantine });

  // 5. Providers (H-16, with OB-58's harness hook), then the secret services and the
  //    Secret Vault's items (H-61, H-62, SV-02…SV-08).
  const prov = await wireProviders({
    ...ctx,
    boot,
    onHarnessChange: () => invalidateHarnesses?.(),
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

  // 6. Connectors: mail and calendar (CN-04a), Composio (CN-09), remote MCP (CN-01),
  //    AgentMail (BE-01).
  const connW = wireConnectors({
    ...ctx,
    boot,
    vaultItems: secretsW.vaultItems,
    accounts: accountsW.accounts,
  });

  // 7. Capabilities: memory and the wiki (M-04/M-05, OB-59/OB-64), skills (K-03), the
  //    signed registry (H-52), Boss's recipes (OB-78) and the capability service (OB-69).
  const caps = await wireCapabilities({
    ...ctx,
    boot,
    ...(options.capabilityAdapters !== undefined
      ? { capabilityAdapters: options.capabilityAdapters }
      : {}),
    modelFor,
    quarantine: sec.quarantine,
    approvals: sec.approvals,
    vaultItems: secretsW.vaultItems,
    providers: prov.providers,
    runtimes: runtimesLater,
  });

  // 8. Managed runtimes: the manager, the subscription pool (OB-25/OB-26), the harness
  //    scanner (OB-58), the logins, the five adapters and the brains over them.
  const rt = wireRuntimes({
    ...ctx,
    boot,
    providers: prov.providers,
    onSignedIn: (id, accountId) =>
      caps.capabilities.autoWireForBrain(id, accountId),
  });
  runtimes = rt;
  invalidateHarnesses = rt.harnesses.invalidate;

  // 9. The agent: routines (H-30), projects and their tick (H-60…H-89), the settings
  //    tools and the tool catalogue (OB-52/H-20), the loop itself, the LLM proxy (DA-05)
  //    and the bot manager.
  const agentW = wireAgent({
    ...ctx,
    boot,
    options,
    accounts: accountsW.accounts,
    modelFor,
    approvals: sec.approvals,
    progressJudge: sec.progressJudge,
    nodes: nodeW.nodes,
    hubNode: nodeW.hubNode,
    hubKey: nodeW.hubKey,
    browserHelp: nodeW.browserHelp,
    desktopHelp: nodeW.desktopHelp,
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
  projectUpdates = agentW.projects.updates;
  // BE-01: a received mail wakes its bot through the same loop a chat uses; the listener
  // was built before the loop, so it gets the send function now.
  connW.bindWake((userId, params, origin) =>
    agentW.agent.send(userId, params, origin),
  );
  if (boot.feature("projects")) agentW.projectTicks.start();

  // 10. The Hub's own liveness (H-85). The first beat of a boot records the downtime gap,
  //     and the boot then adopts interrupted runs and catches every project up once.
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
  if (boot.feature("projects")) void agentW.projectTicks.recover();

  // 11. The composed client handler, the DF-65 feature wrapper and the T1.02 recent-auth
  //     wrapper around it, then the OB-52 dispatch the settings tools borrow.
  const http = wireHandler({
    ...ctx,
    boot,
    sessions: accountsW.sessions,
    accounts: accountsW.accounts,
    nodes: nodeW.nodes,
    browserHelp: nodeW.browserHelp,
    desktopHelp: nodeW.desktopHelp,
    hubNode: nodeW.hubNode,
    hubKey: nodeW.hubKey,
    pairing: nodeW.pairing,
    desktop: nodeW.desktop,
    agent: agentW,
    providers: prov.providers,
    runtimes: rt,
    capabilities: caps,
    devTeams: prov.devTeams,
    hubStatus,
    hubUpdates,
    approvals: sec.approvals,
    quarantine: sec.quarantine,
    secrets: secretsW,
    connectors: connW,
    sweeps,
  });
  agentW.bindDispatch(http.dispatch);

  // 12. The HTTP routes and the composite authenticator.
  const routes = wireRoutes({
    ...ctx,
    boot,
    accounts: accountsW.accounts,
    capabilities: caps.capabilities,
    providers: prov.providers,
    desktop: nodeW.desktop,
    remoteMcp: connW.remoteMcp,
    proxy: agentW.proxy,
    agent: agentW.agent,
  });
  const authenticator = wireAuthenticator({
    ...ctx,
    boot,
    accounts: accountsW.accounts,
    hubKey: nodeW.hubKey,
  });

  return {
    /** RF-14: effective HubConfig after merging Layer 2 DB runtime settings. */
    config: boot.config,
    runtimeManager: rt.runtimeManager,
    cliProxy: rt.cliProxy,
    /** OB-28: the sidebar's subscription usage (main.ts reads it once at start). */
    subscriptions: rt.subscriptions,
    /**
     * OB-26: once the proxy is up, the accounts already signed in move into the pool
     * (`main.ts` calls it after start); before it serves anything, refused logins leave
     * it and stray Hub-made credentials are deleted (works with the proxy off, too).
     */
    reconcilePool: rt.reconcilePool,
    poolAccounts: rt.poolAccounts,
    /** M5: warm runtime verification, harness scan, and brain model caches after startup without blocking boot. */
    warmBrains: async () => {
      await Promise.allSettled([
        rt.runtimeManager.list(),
        rt.harnesses.scan(),
        rt.brains.list(BOOTSTRAP_USER_ID),
      ]);
    },
    handler: http.handler,

    authenticator,
    // DF-65: a new device can't join while devices are off.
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
    /** RD-02: the desktop broker (Devices methods, routes and tunnel state). */
    desktopService: nodeW.desktop,
    /** RD-02: what `startHub` wires the `/desktop/…` viewer sockets to. */
    desktopSockets: desktopSockets(nodeW.desktop),
    // The composite policy+approvals service, so tests (H-63's forced-ask wiring) can ask
    // it a call's verdict without a full run.
    approvals: sec.approvals,
    /** Every tool a run can be offered (SEC-21 checks none of them manages the Hub). */
    toolNames: agentW.toolNames,
    /** OB-52: the owner's settings tools, for the loop and the assembled-Hub tests. */
    configTools: agentW.configTools,
    routines: agentW.routines,
    projects: agentW.projects,
    push: boot.push,
    janitor: agentW.janitor,
    hubUpdates,
    hubNode: nodeW.hubNode,
    // BE-01: the mail listener; `main.ts` starts it once the Hub is serving.
    agentMail: connW.agentMail,
    // Shutdown, in the one order the flat assembly had: the node and the mail listener
    // first, every timer next, the tick and the heartbeat before the database, and the
    // database last. Nothing started later than the database closes before it.
    async close() {
      nodeW.hubNode.stop();
      connW.agentMail.close();
      clearInterval(accountsW.sweep);
      clearInterval(sweeps.quarantineSweep);
      clearInterval(sweeps.uploadSweep);
      clearInterval(sweeps.topicSweep);
      clearInterval(secretsW.vaultSweep);
      if (prov.refreshTimer) clearInterval(prov.refreshTimer);
      // H-78/H-85: the tick and the heartbeat stop before the database closes.
      agentW.projectTicks.close();
      hubUpdates.close();
      hubStatus.close();
      const routinesClosed = agentW.routines.close();
      await agentW.janitor.close();
      nodeW.nodes.close();
      nodeW.browserHelp?.close();
      nodeW.desktopHelp?.close();
      nodeW.desktop.close();
      sec.approvals.close();
      secretsW.secrets.close();
      sweeps.storedSweep.close();
      await agentW.agent.close();
      rt.login.close();
      await rt.runtimeManager.close();
      await rt.cliProxy?.stop();
      await routinesClosed;
      await boot.push.close();
      await caps.learner.close();
      caps.curator.close();
      boot.storage.close();
    },
  };
}

export type AssembledHub = Awaited<ReturnType<typeof assembleHub>>;
