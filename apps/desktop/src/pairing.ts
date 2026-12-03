/**
 * U-20 auto-pairing, step 2: approve the request the bundled sidecar just registered.
 *
 * The desktop app is two principals (threat-model.md §2): a client session (the human) and a
 * node identity (the device). `login` registered the node and printed its user code, its
 * check code and its key fingerprint; the webview already holds the session. So it looks the
 * pending request up, checks the request's key is the one our sidecar printed, and approves
 * with the check code only this process has. That last check is the whole point: an attacker
 * can register a key and send a user code, but `device.lookup` shows a *different* fingerprint
 * and this refuses (T1.03, device-code phishing).
 *
 * `PairingClient` is the two HubClient methods this needs, as a structural type, so the core
 * stays free of the client package and tests can drive it with the fake hub.
 */
import type { DeviceId } from "@bokybot/protocol";

/** The slice of `HubClient` auto-pairing uses. */
export interface PairingClient {
  deviceLookup(userCode: string): Promise<{
    request: { keyFingerprint: string };
  }>;
  deviceApprove(input: {
    userCode: string;
    checkCode: string;
    name?: string;
  }): Promise<{ deviceId: DeviceId }>;
}

/** Auto-pairing failed. `message` names the rule, never a value. */
export class PairingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PairingError";
  }
}

/**
 * Approves the join request `prompt` describes, under `name` if given. Returns the new device
 * id. Throws `PairingError` when the request isn't for our node's key; the Hub's own errors
 * (the request is gone, a refused check code, `ReauthRequired` for a stale sign-in) pass
 * through unchanged so the caller can ask for a fresh passkey and retry (T2.15).
 */
export async function autoPair(
  client: PairingClient,
  prompt: { userCode: string; checkCode: string; fingerprint: string },
  name?: string,
): Promise<DeviceId> {
  const lookup = await client.deviceLookup(prompt.userCode);
  if (lookup.request.keyFingerprint !== prompt.fingerprint) {
    // Generic on purpose (T1.03): naming "the pending request" would tell a
    // caller probing user codes that one exists for a different key. The message states the
    // rule, never the values (INV-09, auth.ts house style).
    throw new PairingError("fingerprint mismatch");
  }
  const { deviceId } = await client.deviceApprove({
    userCode: prompt.userCode,
    checkCode: prompt.checkCode,
    ...(name ? { name } : {}),
  });
  return deviceId;
}
