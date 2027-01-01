/** RF-12: mail/calendar, Composio, remote MCP, git repos, AgentMail, and External Bot Bridge wiring. */
import type { Accounts } from "../accounts/index.ts";
import type { Approvals } from "../approvals/service.ts";
import { type BridgeService, createBridgeService } from "../bridge/index.ts";
import { hubPublicOrigin } from "../config.ts";
import {
  connectorTools,
  createAgentMail,
  createCalendarReader,
  createComposio,
  createConnectors,
  createPurelymail,
  createRemoteMcp,
  type WakeRun,
} from "../connectors/index.ts";
import { createDefaultGatewayAdapterRegistry } from "../gateways/adapters/registry.ts";
import {
  createGatewayManager,
  type GatewayAdapterRegistry,
  type GatewayManager,
} from "../gateways/index.ts";
import { renderQrSvg } from "../gateways/qr.ts";
import { createGitService, type GitService } from "../git/index.ts";
import type { VaultItems } from "../vault-items/index.ts";
import { runtimeAuthModeOf, type WireContext } from "./common.ts";
import type { WireStorage } from "./storage.ts";

export interface WireConnectorsDeps extends WireContext {
  boot: WireStorage;
  vaultItems: VaultItems;
  accounts: Accounts;
  approvals?: Pick<Approvals, "requestElicitation">;
  gatewayAdapters?: GatewayAdapterRegistry;
}

export interface WireConnectors {
  connectors: ReturnType<typeof createConnectors>;
  connectorHubTools: ReturnType<typeof connectorTools>;
  composio: ReturnType<typeof createComposio>;
  remoteMcp: ReturnType<typeof createRemoteMcp>;
  purelymail: ReturnType<typeof createPurelymail>;
  agentMail: ReturnType<typeof createAgentMail>;
  gitRepos: GitService;
  bindWake: (wake: WakeRun) => void;
  bridge: BridgeService;
  gateways: GatewayManager;
}

export function wireConnectors(deps: WireConnectorsDeps): WireConnectors {
  const { config, logger, now, vaultItems, accounts } = deps;
  const { storage, vault, stream, attachments } = deps.boot;
  const calendar = createCalendarReader({ now });
  const onChange = () => storage.runtimeSessions.dropAll();
  const base = { db: storage.db, items: vaultItems, logger, now, onChange };
  const connectors = createConnectors({ ...base, calendar });
  const connectorHubTools = connectorTools({
    connectors,
    calendar,
    logger,
    attachments,
    now,
  });
  const composio = createComposio(base);
  const remoteMcp = createRemoteMcp({
    ...base,
    vault,
    stream,
    ...(deps.approvals !== undefined ? { approvals: deps.approvals } : {}),
    publicOrigin: () => hubPublicOrigin(config),
    sessionUser: (token) => accounts.sessionUser(token),
  });
  const gitRepos = createGitService({
    storage,
    stream,
    items: vaultItems,
    dataDir: config.dataDir,
    logger,
    now,
    onChange,
  });
  let wake: WakeRun | undefined;
  const send: WakeRun = async (userId, params, origin) => {
    if (!wake) throw new Error("the agent loop is not ready");
    return wake(userId, params, origin);
  };
  const mailDeps = {
    storage,
    stream,
    items: vaultItems,
    attachments,
    logger,
    now,
    send,
  };
  const purelymail = createPurelymail(mailDeps);
  const agentMail = createAgentMail({ ...mailDeps, purelymail });
  const bridge = createBridgeService({ storage, stream, vault, logger, now });
  const gateways = createGatewayManager({
    storage,
    stream,
    vault,
    attachments,
    logger,
    now,
    runtimeAuthMode: runtimeAuthModeOf(config),
    adapters: deps.gatewayAdapters ?? createDefaultGatewayAdapterRegistry(),
    renderQrSvg,
  });
  return {
    connectors,
    connectorHubTools,
    composio,
    remoteMcp,
    purelymail,
    agentMail,
    gitRepos,
    bridge,
    gateways,
    bindWake: (bound) => {
      wake = bound;
    },
  };
}
