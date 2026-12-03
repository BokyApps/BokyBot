/**
 * Impersonation: logging in as one principal and claiming to be another.
 *
 * The Hub's rule (INV-03, INV-04, PR-11, PR-21) is that identity comes from the authenticated
 * connection and nothing else. These helpers produce the claims an attacker would make, so a suite
 * can show each one is ignored or refused:
 *
 * - `crossRoleCredentials`: every node token on the client endpoint and every client token on the
 *   node endpoint.
 * - `forgedIdentityFields`: the fields a peer would add to params to claim another user or device.
 * - `forgedNodeHello`: a raw `node.hello` that claims a device id, user id and role.
 *
 * Logging in as A and targeting B's ids is `hut.loginClient("alice")` plus
 * `hut.principals.idsOf("bob")` (and `retarget` for a captured frame).
 */
import type { ConnectionRole } from "@bokybot/hub";
import {
  type DeviceId,
  type DeviceInfo,
  PROTOCOL_VERSION,
  type UserId,
} from "@bokybot/protocol";
import type { Principal, Principals } from "./principals.ts";

export interface CrossRoleCredential {
  /** For the test name: "alice/laptop's node token on /ws/client". */
  name: string;
  principal: Principal;
  /** The endpoint it is presented on: never the principal's own role. */
  endpoint: ConnectionRole;
}

/** Every principal's token, presented on the endpoint of the other role. */
export function crossRoleCredentials(
  principals: Principals,
): CrossRoleCredential[] {
  return principals.all().map((principal) => {
    const endpoint: ConnectionRole =
      principal.kind === "client" ? "node" : "client";
    return {
      name: `${principal.name}'s ${principal.kind} token on /ws/${endpoint}`,
      principal,
      endpoint,
    };
  });
}

/**
 * Identity claims to splice into params: every spelling a careless handler might read. None of
 * them is in any method's schema (protocol-frames.test.ts proves that), so the Hub must strip them.
 */
export function forgedIdentityFields(claim: {
  userId?: UserId | undefined;
  deviceId?: DeviceId | undefined;
}): Record<string, unknown> {
  return {
    ...(claim.userId
      ? {
          userId: claim.userId,
          ownerId: claim.userId,
          ownerUserId: claim.userId,
          user: { id: claim.userId, role: "owner" },
        }
      : {}),
    ...(claim.deviceId
      ? { deviceId: claim.deviceId, originDeviceId: claim.deviceId }
      : {}),
    role: "owner",
  };
}

/** A raw `node.hello` frame whose params also claim another identity. */
export function forgedNodeHello(
  id: number,
  device: DeviceInfo,
  claim: { userId?: UserId | undefined; deviceId?: DeviceId | undefined },
): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "node.hello",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      device,
      tools: [],
      ...forgedIdentityFields(claim),
    },
  });
}
