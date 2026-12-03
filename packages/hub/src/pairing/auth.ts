/**
 * `node.auth { method: "device-sig" }` (H-12, PR-10): a paired node signs this connection's
 * nonce with its device key. The device id it names is only a lookup key: the key to check,
 * the owner and the name all come from the registry, and a revoked device is refused (INV-17).
 */
import {
  type DeviceId,
  LIMITS,
  nodeAuthSigningInput,
  PROTOCOL_VERSION,
  verify,
} from "@bokybot/protocol";
import type { Authenticator, Identity } from "../auth.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { HubKey } from "./hub-key.ts";

export function deviceSigAuthenticator(options: {
  devices: Pick<DevicesRepo, "authRecord">;
  hubKey: Pick<HubKey, "keyId">;
  /** False for a disabled user. */
  userActive: (userId: string) => boolean;
}): Authenticator {
  return {
    async authenticate(role, _credential, ctx): Promise<Identity | null> {
      const claim = ctx.deviceSig;
      if (role !== "node" || ctx.method !== "device-sig" || !claim) return null;
      const record = options.devices.authRecord(claim.deviceId as DeviceId);
      // Unknown, never paired (a bootstrap-token device has no key) or revoked: all alike.
      if (!record?.publicKey || record.revoked) return null;
      const valid = await verify(
        record.publicKey,
        nodeAuthSigningInput({
          hubNonce: ctx.nonce,
          nodeNonce: claim.nodeNonce,
          hubKeyId: options.hubKey.keyId,
          deviceId: claim.deviceId,
          protocolVersion: PROTOCOL_VERSION,
        }),
        claim.sig,
      );
      if (!valid) return null;
      // Re-read: revoked or disabled while the signature was being checked still loses.
      const again = options.devices.authRecord(claim.deviceId as DeviceId);
      if (!again || again.revoked || !options.userActive(again.userId)) {
        return null;
      }
      return {
        role: "node",
        userId: again.userId,
        deviceId: claim.deviceId as DeviceId,
        deviceName: again.name.slice(0, LIMITS.name) || "node",
      };
    },
  };
}
