/**
 * The Hub's key, pinned by the app (SEC-30, INV-18).
 *
 * A Hub has one long-lived Ed25519 key. Its fingerprint (`hubKeyId`, the same one a node
 * pins when it joins) says which Hub this is. An app pins the fingerprint the first time it
 * connects and refuses a Hub that names a different one: the session token goes out right
 * after the hello, so a Hub whose key changed must never get the credential.
 *
 * The pin is a public value (a fingerprint, not a secret), so it may live in web storage.
 * It is per Hub URL, so two Hubs in one app don't fight over it.
 */
import { KeyFingerprint } from "@bokybot/protocol";

/**
 * Whether a changed Hub key stops the app (SEC-30, INV-18).
 *
 * Off for the testing phase (DF-52, Sarel 2026-10-29): every redeploy gives the Hub a new
 * key, and the warning screen blocked the app each time. Off, a changed key replaces the
 * pin and the app connects. Turn it back on before v0.1 or any public release (DF-53).
 */
export const HUB_KEY_PINNING_ENFORCED = false;

/** Where the pinned fingerprint lives. The app supplies it; the SDK holds no secret. */
export interface HubKeyStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

/** The storage key for one Hub's pin. */
export function hubKeyStoreKey(url: string): string {
  return `boky.hubKey:${url}`;
}

/** What the check found. */
export type HubKeyCheck =
  /** The Hub names the key this app pinned. */
  | { kind: "ok" }
  /** The Hub names a key and none was pinned: the first use, and it is pinned now. */
  | { kind: "pinned"; fingerprint: string }
  /** The Hub names no key and none is pinned: there is nothing to compare, or to pin. */
  | { kind: "no-key" }
  /** The Hub names another key than the one pinned: this is not the Hub this app knows. */
  | { kind: "changed"; pinned: string; offered: string | undefined };

/**
 * Whether a stored value counts as a pin.
 *
 * A pin is a fingerprint and nothing else. A value that is not one was never a pin — it is
 * untrusted input, and `checkHubKey` discards it and pins afresh — so it must not be able
 * to hold the app on the warning screen either.
 */
export function isPinnedFingerprint(value: string | null): value is string {
  return value !== null && KeyFingerprint.safeParse(value).success;
}

/**
 * Compares the key the Hub named with the one this app pinned, and pins it the first time.
 *
 * A stored value that is not a fingerprint is discarded and re-pinned: it is untrusted
 * input, and whoever could write it could delete it too.
 *
 * Not enforced (`HUB_KEY_PINNING_ENFORCED`, DF-52), a changed key is never `changed`: the
 * pin follows the Hub, with a warning in the console, and the result is what a first use
 * would give.
 */
export async function checkHubKey(
  store: HubKeyStore,
  url: string,
  offered: string | undefined,
  enforce = HUB_KEY_PINNING_ENFORCED,
): Promise<HubKeyCheck> {
  const key = hubKeyStoreKey(url);
  const stored = await store.get(key);
  const pinned = isPinnedFingerprint(stored) ? stored : null;
  if (offered === undefined) {
    if (pinned === null) return { kind: "no-key" };
    if (enforce) return { kind: "changed", pinned, offered: undefined };
    await store.remove(key);
    // Fingerprints are public values, so they may be logged.
    console.warn(
      `Hub key pinning is off: ${url} no longer names a key (was ${pinned}); pin removed`,
    );
    return { kind: "no-key" };
  }
  if (pinned === null) {
    await store.set(key, offered);
    return { kind: "pinned", fingerprint: offered };
  }
  if (pinned === offered) return { kind: "ok" };
  if (enforce) return { kind: "changed", pinned, offered };
  await store.set(key, offered);
  console.warn(
    `Hub key pinning is off: ${url} changed its key from ${pinned} to ${offered}; re-pinned`,
  );
  return { kind: "pinned", fingerprint: offered };
}

/**
 * The store the SDK uses when the app doesn't give one: web storage, if it works.
 *
 * Best effort by design, for the two halves that decide whether a pin exists. Web storage
 * can refuse (a full quota, a private window), and then there is no pin: the app keeps
 * working, unprotected. An app that needs the pin to be enforced passes its own store, and
 * a store that fails there stops the client instead.
 *
 * Forgetting the pin is the exception: that is the user saying "this is still my Hub", and
 * a removal that quietly failed would leave the app refusing the same Hub again with no
 * explanation. So a failed removal is reported, and the app says it changed nothing.
 */
export function defaultHubKeyStore(): HubKeyStore | undefined {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return undefined;
    return {
      get: async (key) => {
        try {
          return storage.getItem(key);
        } catch {
          return null;
        }
      },
      set: async (key, value) => {
        try {
          storage.setItem(key, value);
        } catch {
          // No pin, then. The app keeps working.
        }
      },
      remove: async (key) => {
        // Not swallowed: the user asked for this, and a silent failure would look like a
        // success that never happened.
        storage.removeItem(key);
      },
    };
  } catch {
    // No web storage here (a sandboxed frame, a server runtime).
    return undefined;
  }
}
