export { projectWorkspace } from "./folders.ts";
export type * from "./types.ts";

import type { RuntimeId } from "@bokybot/protocol";
import type { RuntimeAdapter, RuntimeRegistry } from "./types.ts";

/** DF-32: the runtimes a Hub can run brains on. A Hub without any refuses runtime brains. */
export function runtimeRegistry(
  adapters: readonly RuntimeAdapter[] = [],
  acquire?: (id: RuntimeId, signal: AbortSignal) => Promise<() => void>,
): RuntimeRegistry {
  const byId = new Map(adapters.map((a) => [a.id, a]));
  return {
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
    ...(acquire ? { acquire } : {}),
  };
}
