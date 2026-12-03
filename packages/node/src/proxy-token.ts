/**
 * A token for the Hub's LLM proxy (H-18), for a program on this device to use as its API
 * key: `OPENAI_BASE_URL=<hub>/api/llm/v1 OPENAI_API_KEY=<token>`. Signed with the device's
 * own key, so the Hub sends nothing secret to make it; it ends when the device is revoked
 * or when it expires, whichever comes first. Anything that can read it can spend this
 * user's budget until then, so keep it short-lived and out of logs (T6.05).
 */
import {
  formatProxyToken,
  PROXY_TOKEN_MAX_TTL_MS,
  proxyTokenSigningInput,
  sign,
} from "@bokybot/protocol";
import type { DeviceIdentity } from "./identity.ts";

export const DEFAULT_PROXY_TOKEN_TTL_MS = 12 * 60 * 60_000;

export async function mintProxyToken(
  device: Pick<DeviceIdentity, "deviceId" | "hubKeyId" | "privateKey">,
  options: { ttlMs?: number; now?: () => number } = {},
): Promise<string> {
  const ttl = Math.min(
    options.ttlMs ?? DEFAULT_PROXY_TOKEN_TTL_MS,
    PROXY_TOKEN_MAX_TTL_MS,
  );
  const issuedAt = (options.now ?? Date.now)();
  const claims = {
    deviceId: device.deviceId,
    issuedAt,
    expiresAt: issuedAt + ttl,
  };
  const sig = await sign(
    device.privateKey,
    proxyTokenSigningInput({ ...claims, hubKeyId: device.hubKeyId }),
  );
  return formatProxyToken({ ...claims, sig });
}
