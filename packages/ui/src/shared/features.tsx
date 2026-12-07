/**
 * DF-65, the scope cut (Sarel 2026-10-30): "turn off the following: bot sharing, bot
 * sandboxing, routines, the project page, devices. Let's get the CHAT working flawlessly
 * first." The Hub refuses a switched-off area itself; this only hides what would be refused.
 *
 * The switches are read once each time the connection goes live. New Hubs hide the cut
 * areas while loading. Settings changes arrive over the event stream.
 */
import type { HubClient } from "@bokybot/client";
import {
  useConnection,
  useConnectionState,
  useHubClient,
  useHubSelector,
} from "@bokybot/client/react";
import {
  ErrorCode,
  type HubFeature,
  type HubSettingKey,
  type HubSettings,
} from "@bokybot/protocol";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";

interface HubSettingsValue {
  ready: boolean;
  owner: boolean;
  settings: HubSettings | undefined;
  /** Saves one switch; resolves with the Hub's values after it. Throws the Hub's error. */
  set(key: HubSettingKey, value: boolean): Promise<void>;
}

const HubSettingsContext = createContext<HubSettingsValue>({
  ready: true,
  owner: false,
  settings: undefined,
  set: () => Promise.reject(new Error("no Hub")),
});

export const DEFAULT_SETTINGS: HubSettings = {
  features: {
    sharing: false,
    routines: true,
    projects: true,
    devices: true,
  },
  runtimeSandbox: true,
};

/** While `hub.settings.get` is still in flight, keep optional tabs hidden so gated screens don't flash or fire RPCs before the Hub confirms (DF-65). */
const LOADING_SETTINGS: HubSettings = {
  features: {
    sharing: false,
    routines: false,
    projects: false,
    devices: false,
  },
  runtimeSandbox: true,
};

type SettingsClient = Partial<Pick<HubClient, "request">>;

/** Inside `HubProvider`: reads the switches whenever the connection goes live. */
export function HubSettingsProvider({ children }: { children: ReactNode }) {
  const client = useHubClient() as SettingsClient;
  const state = useConnectionState();
  const owner = useConnection().user?.role === "owner";
  const supported = typeof client.request === "function";
  const [settings, setSettings] = useState<HubSettings>();
  const streamed = useHubSelector((s) => s.hubSettings);
  useEffect(() => {
    if (streamed) setSettings(streamed);
  }, [streamed]);
  useEffect(() => {
    if (state !== "live" || typeof client.request !== "function") return;
    let live = true;
    client.request("hub.settings.get", {}).then(
      (r) => {
        if (live) setSettings(r);
      },
      () => {
        if (live) setSettings(DEFAULT_SETTINGS);
      },
    );
    return () => {
      live = false;
    };
  }, [client, state]);
  const set = useCallback(
    async (key: HubSettingKey, value: boolean) => {
      if (typeof client.request !== "function") throw new Error("no Hub");
      setSettings(await client.request("hub.settings.set", { key, value }));
    },
    [client],
  );
  const value = useMemo(
    () => ({
      settings: supported ? (settings ?? LOADING_SETTINGS) : undefined,
      ready: !supported || settings !== undefined,
      set,
      owner,
    }),
    [settings, set, owner, supported],
  );
  return (
    <HubSettingsContext.Provider value={value}>
      {children}
    </HubSettingsContext.Provider>
  );
}

/** Wait for the connection read before redirecting a bookmarked feature page. */
export function useFeaturesReady(): boolean {
  return useContext(HubSettingsContext).ready;
}

export function useFeature(feature: HubFeature): boolean {
  return useContext(HubSettingsContext).settings?.features[feature] ?? true;
}

export const FEATURE_LABELS: Record<HubFeature, string> = {
  sharing: "Bot sharing",
  routines: "Routines",
  projects: "Projects",
  devices: "Devices",
};

/** The note under a switched-off area: the same words wherever it is hidden. */
export const SCOPE_CUT_NOTE =
  "turned off right now — turn it back on in Settings → Advanced";

/** One owner switch, with the "Confirm it's you" step-up the Hub asks for. */
function useSwitch(api: AuthApi | undefined) {
  const { set } = useContext(HubSettingsContext);
  const [pending, setPending] = useState<() => Promise<void>>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const change = async (key: HubSettingKey, value: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      await set(key, value);
    } catch (e) {
      const code = (e as { code?: number } | null)?.code;
      if (code === ErrorCode.ReauthRequired && api)
        setPending(() => () => change(key, value));
      else setError("Couldn't change the switch.");
    } finally {
      setBusy(false);
    }
  };
  return { change, pending, setPending, error, busy };
}

function Confirm({
  api,
  totp,
  pending,
  done,
}: {
  api: AuthApi | undefined;
  totp: boolean;
  pending: (() => Promise<void>) | undefined;
  done: () => void;
}) {
  if (!pending || !api) return null;
  return (
    <Reauth
      api={api}
      totp={totp}
      reason="Changing what this Hub offers needs a recent sign-in."
      onDone={async (ok) => {
        done();
        if (ok) await pending();
      }}
    />
  );
}

/** Settings > Features: the owner's four switches. */
export function FeaturesPanel({
  api,
  totp,
}: {
  api?: AuthApi | undefined;
  totp: boolean;
}) {
  const { settings, owner, ready } = useContext(HubSettingsContext);
  const s = useSwitch(api);
  if (!settings || !owner || !ready) return null;
  return (
    <section aria-label="Features" className="flex min-w-0 flex-col gap-2">
      <h2 className="text-lg font-semibold">Features</h2>
      <p className="text-sm text-muted">
        Chat comes first. These areas are off until you turn them on; nothing
        stored in them is removed.
      </p>
      {(Object.keys(FEATURE_LABELS) as HubFeature[]).map((f) => (
        <label key={f} className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="checkbox"
            role="switch"
            className="size-4"
            checked={settings.features[f]}
            aria-checked={settings.features[f]}
            disabled={s.busy || !!s.pending}
            onChange={(e) => void s.change(f, e.currentTarget.checked)}
          />
          <span>
            {FEATURE_LABELS[f]}
            {settings.features[f] ? null : (
              <span className="text-muted"> · {SCOPE_CUT_NOTE}</span>
            )}
          </span>
        </label>
      ))}
      {s.error ? (
        <p role="alert" className="text-sm text-danger">
          {s.error}
        </p>
      ) : null}
      <Confirm
        api={api}
        totp={totp}
        pending={s.pending}
        done={() => s.setPending(undefined)}
      />
    </section>
  );
}

/** Its children only while an area is on (Projects or Routines navigation, say). */
export function WhenFeature({
  feature,
  children,
}: {
  feature: HubFeature;
  children: ReactNode;
}) {
  return useFeature(feature) ? children : null;
}
