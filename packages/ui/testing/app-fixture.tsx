/**
 * The app, rendered against a fake client: what a test needs to click a card and see what
 * the app sent to the Hub.
 *
 * It lives here, and not in a test file, because two suites need it: the app's own
 * (`packages/ui/src/approval-confirm.test.tsx`) and the abuse cases in the security suite
 * (`tests/security/approval-confirm.test.ts`), which cannot write JSX of its own — the
 * security suite has no React of its own to transform it with.
 */
import {
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import { rtl } from "@bokybot/client/testing/rtl";
import type { Approval } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../src/App.tsx";
import type { AuthApi } from "../src/settings/auth-api.ts";

/** The app, and what it sent. */
export interface ApprovalApp {
  /** The rendered app. */
  view: ReturnType<typeof rtl.render>;
  /** What the app sent to the Hub, in order. */
  sent: unknown[];
}

export interface ApprovalAppOptions {
  /** The approval the app shows. */
  approval: Approval;
  /**
   * The session's sign-in actions. Without them the app has no way to ask the person to
   * confirm it's them, so it refuses to approve a destructive call.
   */
  signedIn?: boolean;
  /** What the passkey ceremony answers. */
  reauth?: () => Promise<{ ok: boolean }>;
  /**
   * What `approval.respond` answers. Default: approved. A test uses it to answer
   * `reauth_required` once, as a step-up card does (OB-52), and check the retry.
   */
  respond?: (params: unknown) => Promise<{ status: string }>;
}

/** The client the app talks to: the store, and a record of what was sent. */
function clientWith(
  approval: Approval,
  sent: unknown[],
  respond: NonNullable<ApprovalAppOptions["respond"]>,
): HubClient {
  const state: HubState = {
    ...initialState,
    conversations: { [f.conversation.id]: f.conversation },
    messages: {
      [f.conversation.id]: { all: [f.userMessage], final: [f.userMessage] },
    },
    approvals: { [approval.id]: approval },
  };
  return {
    store: createStore(state),
    connection: {
      state: "live",
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      user: f.owner,
      headSeq: 1,
    },
    subscribeConnection: () => () => {},
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),
    approvalRespond: (params: unknown) => {
      sent.push(params);
      return respond(params);
    },
    projectList: () => Promise.resolve({ projects: [] }),
  } as unknown as HubClient;
}

/** The Hub's sign-in actions, as the app uses them. */
function authApi(reauth: () => Promise<{ ok: boolean }>): AuthApi {
  return {
    passkeysAvailable: true,
    reauthWithPasskey: reauth,
    reauth: reauth,
  } as unknown as AuthApi;
}

/** The app with one approval waiting, and a record of what it sends. */
export function renderAppWithApproval(
  options: ApprovalAppOptions,
): ApprovalApp {
  const sent: unknown[] = [];
  const reauth = options.reauth ?? (() => Promise.resolve({ ok: true }));
  const respond =
    options.respond ?? (() => Promise.resolve({ status: "approved" as const }));
  const view = rtl.render(
    <App
      client={clientWith(options.approval, sent, respond)}
      {...(options.signedIn === false
        ? {}
        : { auth: { api: authApi(reauth), totp: false } })}
      initialConversationId={f.conversation.id}
      initialBots={[f.boss]}
    />,
  );
  return { view, sent };
}
