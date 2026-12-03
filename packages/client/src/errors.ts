import { ErrorCode, RpcError } from "@bokybot/protocol";

/**
 * A JSON-RPC error answered by the Hub (or a result that failed validation). It is the
 * protocol package's `RpcError`: `code` is an `ErrorCode`, `message` is the Hub's text and
 * `data` whatever it attached. All three are untrusted input: show them, never act on them.
 */
export { ErrorCode, RpcError };

export type ClientErrorKind =
  /** No response in time. */
  | "timeout"
  /** The connection dropped before a response arrived. The request may or may not have run. */
  | "disconnected"
  /** The client was closed (`close()`, a definitive auth failure). Retrying won't help. */
  | "closed"
  /** The request itself is invalid (it failed the protocol schema). A bug in the caller. */
  | "invalid"
  /**
   * The Hub named a key other than the one this client pinned (SEC-30, INV-18). The
   * credential was not sent and the client stops: retrying would offer it again.
   */
  | "hub_key_changed"
  /**
   * The pin could not be kept or read: the app's store refused (SEC-30, INV-18). The
   * credential was not sent and the client stops: a Hub that cannot be vouched for gets
   * nothing. This is not a changed key — the key was never compared.
   */
  | "hub_key_unavailable";

/** A failure on our side of the wire: a timeout, a dropped connection, a bad request. */
export class ClientError extends Error {
  constructor(
    readonly kind: ClientErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "ClientError";
  }
}

/** True for failures where resending the same request is safe if it is idempotent. */
export function isTransient(e: unknown): boolean {
  return (
    e instanceof ClientError &&
    (e.kind === "timeout" || e.kind === "disconnected")
  );
}

/** Thrown by the constructor for a Hub URL the client refuses to talk to. */
export class HubUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HubUrlError";
  }
}
