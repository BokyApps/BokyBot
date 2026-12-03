import type { HubClient } from "@bokybot/client";
import { useEffect, useRef, useState } from "react";

export type ProviderConnection = Partial<
  Pick<HubClient, "connection" | "subscribeConnection">
>;

/** DF-56: a dropped connection must not leave either bot provider picker stuck. */
export function useProviderRead<T>(
  client: ProviderConnection,
  load: () => Promise<T> | undefined,
  accept: (result: T, refresh: boolean) => void,
) {
  const [failed, setFailed] = useState(false);
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    let alive = true;
    let version = 0;
    let needsRecovery = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = () =>
      client.connection?.state === "syncing" ||
      client.connection?.state === "live";
    let wasReady = ready();
    const read = async (refresh = false, attempt = 1) => {
      clearTimeout(timer);
      const current = ++version;
      try {
        const request = load();
        if (!request) return;
        const result = await request;
        if (!alive || current !== version) return;
        accept(result, refresh);
        needsRecovery = false;
        setFailed(false);
      } catch {
        if (!alive || current !== version) return;
        needsRecovery = true;
        setFailed(true);
        // Three attempts per read; reconnect and the owner's Retry start a new read.
        if (attempt < 3) {
          timer = setTimeout(
            () => {
              void read(refresh, attempt + 1);
            },
            1000 * 2 ** (attempt - 1),
          );
        }
      }
    };
    retry.current = () => void read();
    const refresh = () => void read(true);
    const unsubscribe = client.subscribeConnection?.(() => {
      const connected = ready();
      if (connected && !wasReady && needsRecovery) void read();
      wasReady = connected;
    });
    void read();
    window.addEventListener("provider-models-changed", refresh);
    return () => {
      alive = false;
      clearTimeout(timer);
      unsubscribe?.();
      window.removeEventListener("provider-models-changed", refresh);
      retry.current = () => {};
    };
  }, [client, load, accept]);
  return { failed, retry: () => retry.current() };
}
