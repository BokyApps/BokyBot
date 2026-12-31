/**
 * The owner's view of what other people spent on the brains they share: per brain, then per
 * person, today and this month against that person's caps. Past spend stays listed after
 * access is removed.
 */
import type { HubClient } from "@bokybot/client";
import type {
  BrainRecipientSpend,
  BrainSpendSummary,
  OwnedBrainSpend,
} from "@bokybot/protocol";
import { useCallback, useState } from "react";
import { BrainChip } from "./brain-card.tsx";
import { BudgetMeters, formatUsd } from "./SharedBrains.tsx";
import { type ProviderConnection, useProviderRead } from "./useProviderRead.ts";

const COUNT = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export type BrainSpendClient = ProviderConnection &
  Partial<Pick<HubClient, "request">>;

function RecipientSpend({ spend }: { spend: BrainRecipientSpend }) {
  const tokens = spend.inputTokens + spend.outputTokens;
  return (
    <li className="flex min-w-0 flex-col gap-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-words font-medium">
          {spend.displayName}
        </span>
        {spend.active ? null : <BrainChip>No access now</BrainChip>}
      </div>
      <BudgetMeters budget={spend} who={spend.displayName} />
      <p className="text-xs text-muted tabular-nums">
        {formatUsd(spend.totalSpentUsd)} in total · {spend.runCount} run
        {spend.runCount === 1 ? "" : "s"} · {COUNT.format(tokens)} tokens
      </p>
    </li>
  );
}

function BrainSpend({ brain }: { brain: OwnedBrainSpend }) {
  return (
    <section
      aria-label={`Spending on ${brain.label}`}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-3 text-sm"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 className="min-w-0 break-words font-semibold">{brain.label}</h4>
        <p className="text-xs text-muted tabular-nums">
          {formatUsd(brain.dailySpentUsd)} today ·{" "}
          {formatUsd(brain.monthlySpentUsd)} this month
        </p>
      </div>
      {brain.recipients.length === 0 ? (
        <p className="text-muted">
          Shared with all members. Nobody used it yet.
        </p>
      ) : (
        <ul className="flex min-w-0 flex-col gap-3">
          {brain.recipients.map((spend) => (
            <RecipientSpend key={spend.userId} spend={spend} />
          ))}
        </ul>
      )}
    </section>
  );
}

export function BrainSpendBreakdown({
  client,
  initialSummary,
}: {
  client: BrainSpendClient;
  /** What to start from, for a static render or a test. */
  initialSummary?: BrainSpendSummary | undefined;
}) {
  const [summary, setSummary] = useState(initialSummary);
  const load = useCallback(
    () => client.request?.("brain.spend.summary", {}),
    [client],
  );
  const accept = useCallback((r: BrainSpendSummary) => setSummary(r), []);
  const { failed, retry } = useProviderRead(client, load, accept);
  const owned = summary?.owned ?? [];
  if (owned.length === 0 && !failed) return null;
  return (
    <section
      aria-label="Shared brain spending"
      className="flex min-w-0 max-w-[45rem] flex-col gap-2"
    >
      <h3 className="font-medium">Shared brain spending</h3>
      <p className="text-xs text-muted">
        What each person spent on the brains you share. Days and months start at
        midnight UTC.
      </p>
      {failed ? (
        <p className="text-sm text-danger">
          Couldn't read the spending.{" "}
          <button type="button" className="underline" onClick={retry}>
            Read it again
          </button>
        </p>
      ) : null}
      {owned.map((brain) => (
        <BrainSpend key={brain.brainId} brain={brain} />
      ))}
    </section>
  );
}
