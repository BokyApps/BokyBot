/**
 * Settings > Brains for a member: the API brains they added with their own keys, and the ones
 * other people share with them. Subscriptions and Hub-wide roles are the Hub owner's, so
 * nothing here offers them.
 */
import type { HubClient } from "@bokybot/client";
import type {
  Bot,
  BrainSpendSummary,
  BrainView,
  ProviderView,
} from "@bokybot/protocol";
import { useCallback, useState } from "react";
import type { AuthApi } from "../settings/auth-api";
import { ApiBrainAdd, ApiBrainCard } from "./ApiBrains";
import { BrainShareModal, type ShareableBrain } from "./BrainShareModal.tsx";
import { BrainSpendBreakdown } from "./BrainSpendBreakdown.tsx";
import { SharedWithYou } from "./SharedBrains.tsx";
import { useProviderRead } from "./useProviderRead";

const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm disabled:opacity-60";

export interface MemberBrains {
  bots: readonly Bot[];
  providers: readonly ProviderView[];
  brains: readonly BrainView[];
}

const announce = () =>
  window.dispatchEvent(new window.Event("provider-models-changed"));

export function MemberBrainsPanel({
  client,
  api,
  totp,
  initialData,
  initialSpend,
  initialExpanded,
}: {
  client: HubClient;
  api: AuthApi;
  totp: boolean;
  /** Seeded reads and an open card, for a static render or a test. */
  initialData?: MemberBrains;
  initialSpend?: BrainSpendSummary;
  initialExpanded?: string;
}) {
  const [data, setData] = useState(initialData);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [sharing, setSharing] = useState<ShareableBrain>();
  const load = useCallback(async (): Promise<MemberBrains> => {
    const [bots, providers, brains] = await Promise.all([
      client.botList(),
      client.providerList(),
      client.request("brain.list", {}),
    ]);
    return {
      bots: bots.bots,
      providers: providers.providers,
      brains: brains.brains,
    };
  }, [client]);
  const accept = useCallback((value: MemberBrains) => setData(value), []);
  const { failed, retry } = useProviderRead(client, load, accept);

  const added = (provider: ProviderView) => {
    setAdding(false);
    setNotice(`${provider.name} is added.`);
    // Best effort: a key that cannot list models now is tested again by its card.
    void client.providerTest(provider.id).then(announce, announce);
  };

  return (
    <section
      id="brains"
      aria-label="Brains"
      className="flex min-w-0 flex-col gap-3"
    >
      <h2 className="text-lg font-semibold">Brains</h2>
      <p className="text-sm text-muted">
        What your own bots think with: API brains you add with your own key, and
        the ones other people share with you.
      </p>
      {failed ? (
        <div role="alert">
          Couldn't read your brains.{" "}
          <button type="button" className={button} onClick={retry}>
            Retry
          </button>
        </div>
      ) : null}
      {adding ? (
        <div className="min-w-0 max-w-[45rem]">
          <ApiBrainAdd
            client={client}
            api={api}
            totp={totp}
            owner={false}
            onAdded={added}
            onCancel={() => setAdding(false)}
          />
        </div>
      ) : (
        <button
          type="button"
          className={`${button} self-start`}
          onClick={() => setAdding(true)}
        >
          Add an API brain
        </button>
      )}
      {notice ? (
        <p role="status" className="text-sm">
          {notice}
        </p>
      ) : null}
      {data ? (
        <>
          <SharedWithYou
            brains={data.brains}
            initialExpanded={initialExpanded}
          />
          {data.providers.length > 0 ? (
            <ul
              aria-label="Your brains"
              className="flex w-full max-w-[45rem] min-w-0 flex-col gap-3"
            >
              {data.providers.map((provider) => (
                <ApiBrainCard
                  key={provider.id}
                  client={client}
                  api={api}
                  totp={totp}
                  owner={false}
                  provider={provider}
                  brains={{ bots: [...data.bots], runtimes: [], presets: {} }}
                  extraModels={[]}
                  uses={[]}
                  presetRefs={{}}
                  usageReady={true}
                  defaultOpen={initialExpanded === `api:${provider.id}`}
                  onChanged={announce}
                  onShare={setSharing}
                />
              ))}
            </ul>
          ) : null}
          {data.providers.length === 0 &&
          !data.brains.some((b) => b.sharedBy) ? (
            <p className="text-sm text-muted">
              No brains yet. Add one above, or ask someone on this Hub to share
              theirs.
            </p>
          ) : null}
          <BrainSpendBreakdown client={client} initialSummary={initialSpend} />
        </>
      ) : failed ? null : (
        <p role="status">Reading brains…</p>
      )}
      {sharing ? (
        <BrainShareModal
          client={client}
          api={api}
          totp={totp}
          brain={sharing}
          onClose={() => setSharing(undefined)}
          onChanged={announce}
        />
      ) : null}
    </section>
  );
}
