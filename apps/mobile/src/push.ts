/**
 * Push registration for the mobile app (U-21, H-31, S-07).
 *
 * The Hub speaks standard Web Push and sends content-free wake-ups only. The app asks
 * `push.config` for the VAPID key, lets the platform connector (UnifiedPush on `foss`, FCM on
 * `play`) subscribe, checks the subscription against the protocol schema, and registers it.
 *
 * A monitored socket is impossible while backgrounded (S-04 §1), so a wake-up reconnects and
 * replays the event cursor. The wake-up's payload is never read: the Hub does not put content
 * in it, and if something did, this module must not surface it.
 */
import { PushSubscribeParams } from "@bokybot/protocol";
import type { NativeBridge } from "./bridge.ts";
import type { Rpc } from "./rpc.ts";

export class PushError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushError";
  }
}

/** Asks the platform connector to subscribe, then registers the endpoint with the Hub. */
export async function registerPush(
  rpc: Rpc,
  bridge: NativeBridge,
): Promise<string> {
  const config = await rpc("push.config", {});
  const publicKey = (config as { publicKey?: unknown }).publicKey;
  if (
    typeof publicKey !== "string" ||
    publicKey.length < 40 ||
    publicKey.length > 120
  )
    throw new PushError("the Hub did not send a push key");

  const raw = await bridge.subscribePush(publicKey);
  const parsed = PushSubscribeParams.safeParse(raw);
  if (!parsed.success)
    throw new PushError("the push subscription from the device is not valid");

  const result = await rpc("push.subscribe", parsed.data);
  const subscriptionId = (result as { subscriptionId?: unknown })
    .subscriptionId;
  if (typeof subscriptionId !== "string" || subscriptionId === "")
    throw new PushError("the Hub did not confirm the subscription");
  return subscriptionId;
}

/** Stops waking this device's endpoint. */
export async function unregisterPush(
  rpc: Rpc,
  bridge: NativeBridge,
  endpoint: string,
): Promise<void> {
  await rpc("push.unsubscribe", { endpoint });
  await bridge.unsubscribePush(endpoint);
}

/**
 * A wake-up says "something changed" and nothing else. It never carries text, a conversation
 * id or a message body, and this returns no part of whatever arrived, so no future caller can
 * accidentally render it (INV-15).
 */
export function handlePushWakeup(_raw: unknown): { refresh: true } {
  return { refresh: true };
}
