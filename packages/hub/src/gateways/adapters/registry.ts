/**
 * Default registry mapping all 6 supported outbound-only gateway platforms to
 * their adapter implementations.
 */
import type {
  GatewayAdapter,
  GatewayAdapterRegistry,
  GatewayPlatform,
} from "./contract.ts";
import { createDiscordAdapter } from "./discord.ts";
import { createMatrixAdapter } from "./matrix.ts";
import { createNtfyAdapter } from "./ntfy.ts";
import { createSlackAdapter } from "./slack.ts";
import { createTelegramAdapter } from "./telegram.ts";
import { createWhatsAppAdapter } from "./whatsapp.ts";

export { createDiscordAdapter } from "./discord.ts";
export { createMatrixAdapter } from "./matrix.ts";
export { createNtfyAdapter } from "./ntfy.ts";
export { createSlackAdapter } from "./slack.ts";
export { createTelegramAdapter } from "./telegram.ts";
export { createWhatsAppAdapter } from "./whatsapp.ts";

export function createDefaultGatewayAdapterRegistry(): GatewayAdapterRegistry {
  const adapters: GatewayAdapter[] = [
    createTelegramAdapter(),
    createDiscordAdapter(),
    createSlackAdapter(),
    createWhatsAppAdapter(),
    createMatrixAdapter(),
    createNtfyAdapter(),
  ];
  const map = new Map<GatewayPlatform, GatewayAdapter>();
  for (const adapter of adapters) {
    map.set(adapter.platform, adapter);
  }
  return map;
}
