/**
 * What a recipient sees of a brain someone shares with them: who shares it, its models, and
 * what is left of their own budget. There is nothing to edit here, and no key to show: the
 * Hub never sends one.
 */
import type {
  BrainBudget,
  BrainSharedBy,
  BrainView,
  HarnessId,
  ModelPricing,
} from "@bokybot/protocol";
import { ProgressBarTrack } from "../shared/ProgressBarTrack.tsx";
import { BrainCard, BrainChip } from "./brain-card.tsx";
import { BrainLogo, harnessMark, providerMark } from "./brain-logos.tsx";
import { ModelPriceBadge } from "./ModelPricing.tsx";

const USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

/** Dollars as a person reads them: real spend under a cent never reads as nothing. */
export function formatUsd(value: number): string {
  return value > 0 && value < 0.01 ? "<$0.01" : USD.format(value);
}

/** What is left, in one line: "$1.50 left today · $12.00 left this month". */
export function budgetLeft(budget: BrainBudget): string {
  const parts = [
    budget.dailyRemainingUsd === null
      ? undefined
      : `${formatUsd(budget.dailyRemainingUsd)} left today`,
    budget.monthlyRemainingUsd === null
      ? undefined
      : `${formatUsd(budget.monthlyRemainingUsd)} left this month`,
  ].filter((part) => part !== undefined);
  return parts.length > 0 ? parts.join(" · ") : "No spending limit";
}

/** One window's spend, against its cap when it has one. */
export function BudgetMeter({
  label,
  who,
  spent,
  limit,
}: {
  label: string;
  /** Whose spend it is, for a screen reader hearing several meters. */
  who: string;
  spent: number;
  limit: number | null;
}) {
  const text =
    limit === null
      ? formatUsd(spent)
      : `${formatUsd(spent)} of ${formatUsd(limit)}`;
  const percent =
    limit === null ? 0 : limit === 0 ? 100 : (spent / limit) * 100;
  return (
    <div className="flex min-w-0 flex-1 basis-40 flex-col gap-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
        <span className="text-muted">{label}</span>
        <span className="tabular-nums">{text}</span>
      </div>
      {limit === null ? null : (
        <ProgressBarTrack
          mode="determinate"
          percent={percent}
          tone={
            percent >= 100 ? "danger" : percent >= 80 ? "warning" : "accent"
          }
          moving={false}
          size="xs"
          ariaLabel={`${who}: ${label.toLowerCase()}`}
          ariaValueText={text}
        />
      )}
    </div>
  );
}

export function BudgetMeters({
  budget,
  who,
}: {
  budget: BrainBudget;
  who: string;
}) {
  return (
    <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-2">
      <BudgetMeter
        label="Today"
        who={who}
        spent={budget.dailySpentUsd}
        limit={budget.dailyLimitUsd}
      />
      <BudgetMeter
        label="This month"
        who={who}
        spent={budget.monthlySpentUsd}
        limit={budget.monthlyLimitUsd}
      />
    </div>
  );
}

/** Beside a picked brain: whose it is, and what may still be spent on it. */
export function SharedByNote({ sharedBy }: { sharedBy: BrainSharedBy }) {
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted">
      <BrainChip tone="ready">Shared by {sharedBy.ownerName}</BrainChip>
      <span className="tabular-nums">{budgetLeft(sharedBy.budget)}</span>
    </p>
  );
}

function SharedBrainCard({
  brain,
  sharedBy,
  defaultOpen,
}: {
  brain: BrainView;
  sharedBy: BrainSharedBy;
  defaultOpen: boolean;
}) {
  const mark =
    brain.ref.kind === "harness"
      ? harnessMark(brain.ref.runtimeId as HarnessId)
      : providerMark({ name: brain.label });
  return (
    <BrainCard
      id={`brain-shared-${brain.id.replaceAll(":", "-")}`}
      logo={<BrainLogo mark={mark} />}
      title={brain.label}
      defaultOpen={defaultOpen}
      chips={
        <>
          <BrainChip tone="ready">Shared by {sharedBy.ownerName}</BrainChip>
          {brain.ready ? null : <BrainChip tone="alert">Unavailable</BrainChip>}
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-3 text-sm">
        {brain.reason ? <p className="text-danger">{brain.reason}.</p> : null}
        {brain.ref.kind === "api" ? (
          <>
            <p className="text-muted">{budgetLeft(sharedBy.budget)}</p>
            <BudgetMeters budget={sharedBy.budget} who="You" />
            <SharedModels models={brain.models} />
          </>
        ) : null}
        <p className="text-xs text-muted">
          {sharedBy.ownerName} pays for this brain and keeps its key. You can
          use it on your own private bots.
        </p>
      </div>
    </BrainCard>
  );
}

function SharedModels({
  models,
}: {
  models: readonly { id: string; pricing?: ModelPricing | undefined }[];
}) {
  if (models.length === 0) return null;
  return (
    <details>
      <summary className="min-h-11 cursor-pointer py-2 text-sm sm:min-h-9">
        {models.length} model{models.length === 1 ? "" : "s"} you can use
      </summary>
      <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto">
        {models.map((m) => (
          <li
            key={m.id}
            className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2"
          >
            <span className="min-w-0 break-all">{m.id}</span>
            <ModelPriceBadge pricing={m.pricing} compact />
          </li>
        ))}
      </ul>
    </details>
  );
}

/** The brains other people share with the viewer. Renders nothing when there are none. */
export function SharedWithYou({
  brains,
  initialExpanded,
}: {
  brains: readonly BrainView[];
  /** The card a static render opens, by brain id. */
  initialExpanded?: string | undefined;
}) {
  const received = brains.flatMap((brain) =>
    brain.sharedBy ? [{ brain, sharedBy: brain.sharedBy }] : [],
  );
  if (received.length === 0) return null;
  return (
    <div className="flex min-w-0 max-w-[45rem] flex-col gap-2">
      <h3 className="font-medium">Shared with you</h3>
      <ul aria-label="Shared with you" className="flex min-w-0 flex-col gap-3">
        {received.map(({ brain, sharedBy }) => (
          <SharedBrainCard
            key={brain.id}
            brain={brain}
            sharedBy={sharedBy}
            defaultOpen={initialExpanded === brain.id}
          />
        ))}
      </ul>
    </div>
  );
}
