/*
 * React bindings for the Hub client (U-02), built on `useSyncExternalStore`.
 * Import them from `@bokybot/client/react`; the main entry (`@bokybot/client`) doesn't
 * touch React, so non-React users never load it. React 19 is an optional peer dependency.
 *
 *   const client = new HubClient({ url, token });
 *   <HubProvider client={client}><App /></HubProvider>
 *
 *   const messages = useMessages(conversationId);   // final answers and user messages
 *   const run = useActiveRun(conversationId);       // drives the thought bubble
 *   const trace = useTrace(run?.id);
 *
 * What the hooks return is untrusted text from the Hub (message text, tool output, device
 * names): render it as text or sanitized markdown, never as HTML.
 *
 * Every hook returns the same reference until its data changes, so a component re-renders
 * only when its own slice did. Empty results are shared frozen arrays.
 */
import type {
  Approval,
  BrowserHelp,
  Card,
  CardNote,
  Conversation,
  DesktopDeviceView,
  DesktopHelp,
  Device,
  Message,
  Project,
  ProjectProposal,
  Run,
  SecretQuarantine,
  SecretRequest,
  TraceStep,
  VaultItem,
} from "@bokybot/protocol";
import {
  createContext,
  createElement,
  type ReactElement,
  type ReactNode,
  useContext,
  useEffect,
  useSyncExternalStore,
} from "react";
import type { ConnectionInfo, ConnectionState, HubClient } from "./client.ts";
import {
  type HubState,
  NO_APPROVALS,
  NO_BROWSER_HELPS,
  NO_CARD_NOTES,
  NO_CARDS,
  NO_DESKTOP_HELPS,
  NO_MESSAGES,
  NO_PROJECT_PROPOSALS,
  NO_QUARANTINES,
  NO_SCREEN_SESSIONS,
  NO_SECRET_REQUESTS,
  NO_STEPS,
  type ScreenSessionGrant,
  selectActiveRun,
  selectConversation,
  selectConversationApprovals,
  selectConversationProjectProposals,
  selectConversationQuarantines,
  selectConversationScreenSessions,
  selectConversationSecretRequests,
  selectConversations,
  selectDesktop,
  selectDevices,
  selectMessages,
  selectPendingApprovals,
  selectProject,
  selectProjectCards,
  selectProjectNotes,
  selectProjects,
  selectQuarantines,
  selectRun,
  selectRunApprovals,
  selectTrace,
  selectVaultItems,
  selectWaitingApprovals,
  selectWaitingBrowserHelps,
  selectWaitingDesktopHelps,
} from "./store.ts";

const HubContext = createContext<HubClient | null>(null);

export interface HubProviderProps {
  client: HubClient;
  /**
   * Connect when mounted and close when unmounted (default). Pass `false` to manage the
   * client's lifecycle yourself.
   */
  autoConnect?: boolean;
  children?: ReactNode;
}

/** Makes a `HubClient` available to the hooks below. */
export function HubProvider({
  client,
  autoConnect = true,
  children,
}: HubProviderProps): ReactElement {
  useEffect(() => {
    if (!autoConnect) return;
    // A failure is visible through `useConnection()`; there is nothing to throw into render.
    client.connect().catch(() => {});
    return () => {
      void client.close();
    };
  }, [client, autoConnect]);
  return createElement(HubContext.Provider, { value: client }, children);
}

/** The client from the nearest `HubProvider`: for `chatSend`, `runCancel`, `approvalRespond`, `logout`... */
export function useHubClient(): HubClient {
  const client = useContext(HubContext);
  if (!client)
    throw new Error("useHubClient must be used inside <HubProvider>");
  return client;
}

/**
 * Selects from the local state. `selector` must return the same reference while the data
 * is unchanged (the selectors exported from `@bokybot/client` do); a selector that builds a
 * new array or object on every call re-renders forever.
 */
export function useHubSelector<T>(selector: (state: HubState) => T): T {
  const { store } = useHubClient();
  const get = () => selector(store.getState());
  return useSyncExternalStore(store.subscribe, get, get);
}

/** The connection snapshot: state, user, last error, when the next retry is. */
export function useConnection(): ConnectionInfo {
  const client = useHubClient();
  const get = () => client.connection;
  return useSyncExternalStore(client.subscribeConnection, get, get);
}

/** `connecting | authenticating | syncing | live | reconnecting | closed | auth_failed` */
export function useConnectionState(): ConnectionState {
  const client = useHubClient();
  const get = () => client.connection.state;
  return useSyncExternalStore(client.subscribeConnection, get, get);
}

/** Conversations, most recently updated first. Archived ones only with `includeArchived`. */
export function useConversations(
  options: { includeArchived?: boolean } = {},
): readonly Conversation[] {
  const includeArchived = options.includeArchived === true;
  return useHubSelector((s) => selectConversations(s, { includeArchived }));
}

export function useConversation(
  conversationId: string | null | undefined,
): Conversation | undefined {
  return useHubSelector((s) =>
    conversationId ? selectConversation(s, conversationId) : undefined,
  );
}

/**
 * The messages of a conversation: user messages and final answers only. Pass
 * `{ streaming: true }` to include an answer that is still being written (`final: false`).
 */
export function useMessages(
  conversationId: string | null | undefined,
  options: { streaming?: boolean } = {},
): readonly Message[] {
  const streaming = options.streaming === true;
  return useHubSelector((s) =>
    conversationId
      ? selectMessages(s, conversationId, { streaming })
      : NO_MESSAGES,
  );
}

/** The trace of a run (reasoning, tool calls and results, notes), ordered by step index. */
export function useTrace(
  runId: string | null | undefined,
): readonly TraceStep[] {
  return useHubSelector((s) => (runId ? selectTrace(s, runId) : NO_STEPS));
}

export function useRun(runId: string | null | undefined): Run | undefined {
  return useHubSelector((s) => (runId ? selectRun(s, runId) : undefined));
}

/** The conversation's run that hasn't ended yet, if any. */
export function useActiveRun(
  conversationId: string | null | undefined,
): Run | undefined {
  return useHubSelector((s) =>
    conversationId ? selectActiveRun(s, conversationId) : undefined,
  );
}

/** Known devices with their status, online ones first. */
export function useDevices(): readonly Device[] {
  return useHubSelector(selectDevices);
}

/** RD-02: one device's desktop side, kept live by `desktop.updated`. */
export function useDesktop(
  deviceId: string | null | undefined,
): DesktopDeviceView | undefined {
  return useHubSelector((s) =>
    deviceId ? selectDesktop(s, deviceId) : undefined,
  );
}

/** The owner's projects, newest first (P-11/U-39). */
export function useProjects(): readonly Project[] {
  return useHubSelector(selectProjects);
}

export function useProject(
  projectId: string | null | undefined,
): Project | undefined {
  return useHubSelector((s) =>
    projectId ? selectProject(s, projectId) : undefined,
  );
}

/** A project's cards, oldest first: the board, which is also its plan. */
export function useProjectCards(
  projectId: string | null | undefined,
): readonly Card[] {
  return useHubSelector((s) =>
    projectId ? selectProjectCards(s, projectId) : NO_CARDS,
  );
}

/** A project's orchestrator and reviewer notes, oldest first. */
export function useProjectNotes(
  projectId: string | null | undefined,
): readonly CardNote[] {
  return useHubSelector((s) =>
    projectId ? selectProjectNotes(s, projectId) : NO_CARD_NOTES,
  );
}

/** Approvals waiting for a decision, oldest first. */
export function usePendingApprovals(): readonly Approval[] {
  return useHubSelector(selectPendingApprovals);
}

/**
 * Approvals waiting for this user in no conversation of theirs (U-14): a call on a device
 * shared with the run's user is decided by the device's owner, and the owner's chat never
 * shows the sharee's conversation. These are the "waiting for you" cards.
 */
export function useWaitingApprovals(): readonly Approval[] {
  return useHubSelector(selectWaitingApprovals);
}

/** Every approval of a run, oldest first. */
export function useRunApprovals(
  runId: string | null | undefined,
): readonly Approval[] {
  return useHubSelector((s) =>
    runId ? selectRunApprovals(s, runId) : NO_APPROVALS,
  );
}

/**
 * Every approval of a conversation, oldest first (U-14: the chat renders the cards of
 * the open conversation). Resolved ones stay in the list so a card that was just
 * decided shows its outcome instead of vanishing.
 */
export function useConversationApprovals(
  conversationId: string | null | undefined,
): readonly Approval[] {
  return useHubSelector((s) =>
    conversationId
      ? selectConversationApprovals(s, conversationId)
      : NO_APPROVALS,
  );
}

/**
 * RA-25: the conversation's live screen-control grants, soonest to expire first. The chat
 * shows one notice each, with the time left and a Stop button.
 */
export function useConversationScreenSessions(
  conversationId: string | null | undefined,
): readonly ScreenSessionGrant[] {
  return useHubSelector((s) =>
    conversationId
      ? selectConversationScreenSessions(s, conversationId)
      : NO_SCREEN_SESSIONS,
  );
}

/**
 * RD-01: the browser handovers still waiting for (or being driven by) this chat's owner,
 * oldest first. A terminal one is not returned: its card is gone and the run moved on.
 */
export function useConversationBrowserHelps(
  conversationId: string | null | undefined,
): readonly BrowserHelp[] {
  return useHubSelector((s) =>
    conversationId
      ? selectWaitingBrowserHelps(s, conversationId)
      : NO_BROWSER_HELPS,
  );
}

/**
 * RD-05: the desktop hand-offs still waiting for this chat's owner, oldest first. A
 * terminal one is not returned: its card is gone and the run moved on.
 */
export function useConversationDesktopHelps(
  conversationId: string | null | undefined,
): readonly DesktopHelp[] {
  return useHubSelector((s) =>
    conversationId
      ? selectWaitingDesktopHelps(s, conversationId)
      : NO_DESKTOP_HELPS,
  );
}

/** Every secret request of a conversation, oldest first (U-33), as for approvals. */
export function useConversationSecretRequests(
  conversationId: string | null | undefined,
): readonly SecretRequest[] {
  return useHubSelector((s) =>
    conversationId
      ? selectConversationSecretRequests(s, conversationId)
      : NO_SECRET_REQUESTS,
  );
}

/**
 * The held secrets a run of this conversation found, oldest first (U-34): the chat shows
 * a pending one as a card and the rest as their outcome.
 */
export function useConversationQuarantines(
  conversationId: string | null | undefined,
): readonly SecretQuarantine[] {
  return useHubSelector((s) =>
    conversationId
      ? selectConversationQuarantines(s, conversationId)
      : NO_QUARANTINES,
  );
}

/** Every held secret this user was asked about, newest first (U-34: Settings). */
export function useQuarantines(): readonly SecretQuarantine[] {
  return useHubSelector(selectQuarantines);
}

/**
 * SV-03: the caller's Secret Vault items, newest first. Metadata only; a value from
 * `vaultReveal` belongs to the component that asked for it, never to the store.
 */
export function useVaultItems(): readonly VaultItem[] {
  return useHubSelector(selectVaultItems);
}

/**
 * The projects the chat bot proposed in this conversation, oldest first (U-36: the Start
 * project card). A proposal is not a project: nothing exists until the owner taps Start.
 */
export function useConversationProjectProposals(
  conversationId: string | null | undefined,
): readonly ProjectProposal[] {
  return useHubSelector((s) =>
    conversationId
      ? selectConversationProjectProposals(s, conversationId)
      : NO_PROJECT_PROPOSALS,
  );
}
