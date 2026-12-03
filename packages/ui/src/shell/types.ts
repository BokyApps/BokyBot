import type { AuthApi } from "../settings/auth-api";

/**
 * RF-17: the session's sign-in actions and whether it can do TOTP, exactly as
 * `AppProps.auth`. App stays the one owner of that shape; every tab container
 * that App composes (`ChatTab`, `ProjectsTab`, `RegistryTab`, `DevicesTab`)
 * takes this, so moving a container into `shell/` never widens what a caller
 * may pass it. Undefined means a token-only tab that cannot step up at all.
 */
export type ShellAuth = { api: AuthApi; totp: boolean } | undefined;

/**
 * AA-02: an `open` from the shell, or a deep link, with a new `nonce` per request.
 * The nonce makes the same target twice still a new request (a notification tapped
 * again after going back); the chat screen consumes it and writes the matching
 * history entry. App re-exports this from its old home for `boot.tsx` and the
 * visual proof.
 */
export interface OpenRequest {
  conversationId?: string;
  botId?: string;
  nonce: number;
}
