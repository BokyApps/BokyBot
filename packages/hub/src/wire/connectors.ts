/**
 * RF-12: the Hub's connector wiring, extracted verbatim from `assemble.ts`: the owner's mail
 * and calendar (CN-04a), the Composio and remote-MCP connectors (CN-09, CN-01a/CN-01b), and
 * AgentMail (BE-01/BE-02), whose received-mail wake-up is bound to the agent loop by
 * `assembleHub` once that loop exists.
 */

import type { Accounts } from "../accounts/index.ts";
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
import { createGitService, type GitService } from "../git/index.ts";
import type { VaultItems } from "../vault-items/index.ts";
import type { WireContext } from "./common.ts";
import type { WireStorage } from "./storage.ts";

export interface WireConnectorsDeps extends WireContext {
  boot: WireStorage;
  vaultItems: VaultItems;
  accounts: Accounts;
}

export interface WireConnectors {
  connectors: ReturnType<typeof createConnectors>;
  connectorHubTools: ReturnType<typeof connectorTools>;
  composio: ReturnType<typeof createComposio>;
  remoteMcp: ReturnType<typeof createRemoteMcp>;
  purelymail: ReturnType<typeof createPurelymail>;
  agentMail: ReturnType<typeof createAgentMail>;
  gitRepos: GitService;
  /**
   * BE-01: a received mail wakes its bot through the same loop a chat uses; the listener
   * was built before the loop, so it gets the send function once that loop exists.
   */
  bindWake: (wake: WakeRun) => void;
  /**
   * External Bot Bridge: external apps (GrokBot, Hermes, scripts) talking to their owner's
   * bots. Its inbound sends go through the agent loop, bound by `assembleHub` once it exists.
   */
  bridge: BridgeService;
}

export function wireConnectors(deps: WireConnectorsDeps): WireConnectors {
  const { config, logger, now, vaultItems, accounts } = deps;
  const { storage, vault, stream, attachments } = deps.boot;
  // CN-04a: an email account (IMAP/SMTP, app password in the vault) and a read-only
  // calendar feed. The tools are Hub tools; a bot gets them from its Tools checklist, and
  // only the connecting user's own bots may use them (see `connectors/service.ts`).
  const calendarReader = createCalendarReader({ now });
  const dropSessions = () => {
    storage.runtimeSessions.dropAll();
  };
  const connectors = createConnectors({
    db: storage.db,
    items: vaultItems,
    logger,
    now,
    calendar: calendarReader,
    onChange: dropSessions,
  });
  const connectorHubTools = connectorTools({
    connectors,
    calendar: calendarReader,
    logger,
    attachments,
    now,
  });
  // CN-09: Composio, the optional "lots of apps" connector. Its tools are built per run
  // from the user's linked apps (below, `hubToolsFor`), so nothing here reaches a model
  // until the owner links an app and ticks its tools for a bot.
  const composio = createComposio({
    db: storage.db,
    items: vaultItems,
    logger,
    now,
    onChange: dropSessions,
  });
  // CN-01a/CN-01b: remote MCP servers the owner added by address (BokyDo first), by token
  // or by signing in. Tools are built per run like Composio's, so nothing reaches a model
  // until the server is connected, a tool is a read or the owner marked it read, and the bot
  // has ticked it. The OAuth tokens live sealed in the same vault; the callback needs the
  // session cookie, which the route below hands in.
  const remoteMcp = createRemoteMcp({
    db: storage.db,
    items: vaultItems,
    logger,
    now,
    vault,
    stream,
    publicOrigin: () => hubPublicOrigin(config),
    sessionUser: (token) => accounts.sessionUser(token),
    onChange: dropSessions,
  });
  const gitRepos = createGitService({
    storage,
    stream,
    items: vaultItems,
    dataDir: config.dataDir,
    logger,
    now,
    onChange: dropSessions,
  });
  // BE-01/BE-02: bot email through Purelymail and AgentMail. The listeners start from
  // `main.ts` once the Hub is serving; `send_email` is a Hub tool an owner ticks for
  // their own bot. `wake` is bound by `assembleHub` after the agent loop exists, because a
  // received mail starts a run.
  let wake: WakeRun | undefined;
  const sendWake: WakeRun = async (userId, params, origin) => {
    if (!wake) throw new Error("the agent loop is not ready");
    return wake(userId, params, origin);
  };
  const purelymail = createPurelymail({
    storage,
    stream,
    items: vaultItems,
    attachments,
    logger,
    now,
    send: sendWake,
  });
  const agentMail = createAgentMail({
    storage,
    stream,
    items: vaultItems,
    attachments,
    logger,
    now,
    purelymail,
    send: sendWake,
  });
  const bridge = createBridgeService({
    storage,
    stream,
    vault,
    logger,
    now,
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
    bindWake: (bound) => {
      wake = bound;
    },
  };
}
