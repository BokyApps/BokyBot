/**
 * The room's turn policy, in plain English, with the ToS lock built in.
 *
 * The governance is computed by the caller with `evaluateRoomTosGovernance` (the very same
 * function the Hub runs), so the wording and the lock here can never drift from what the Hub
 * enforces: one bot on a personal subscription locks the room to human-gated, and the
 * autonomous option cannot be picked.
 */
import {
  ROOM_MAX_AUTONOMOUS_HOPS,
  ROOM_MIN_AUTONOMOUS_HOPS,
  type RoomTosGovernance,
  type RoomTurnPolicy,
} from "@bokybot/protocol";
import { useId } from "react";
import { pillBase, textField } from "./styles.ts";

function clampHops(raw: number): number {
  return Math.min(
    ROOM_MAX_AUTONOMOUS_HOPS,
    Math.max(ROOM_MIN_AUTONOMOUS_HOPS, Math.round(raw)),
  );
}

function PolicyOption({
  name,
  title,
  description,
  checked,
  disabled,
  locked,
  onSelect,
}: {
  name: string;
  title: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  locked: boolean;
  onSelect: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  return (
    <label
      className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-card border p-3 ${
        checked ? "border-accent bg-accent/10" : "border-border"
      } ${disabled ? "cursor-not-allowed opacity-70" : ""}`}
    >
      <input
        type="radio"
        name={name}
        className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
        checked={checked}
        disabled={disabled}
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onChange={onSelect}
      />
      <span className="flex min-w-0 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-2">
          <span id={titleId} className="text-sm font-medium text-fg">
            {title}
          </span>
          {locked ? (
            <span
              className={`${pillBase} border-warning/40 bg-warning/10 text-warning`}
            >
              Locked
            </span>
          ) : null}
        </span>
        <span id={descriptionId} className="text-sm text-muted">
          {description}
        </span>
      </span>
    </label>
  );
}

export function TurnPolicyPicker({
  governance,
  maxHops,
  onChange,
  onMaxHopsChange,
  disabled = false,
}: {
  governance: RoomTosGovernance;
  maxHops: number;
  onChange: (policy: RoomTurnPolicy) => void;
  onMaxHopsChange: (hops: number) => void;
  disabled?: boolean;
}) {
  const groupName = useId();
  const hopsId = useId();
  const effective = governance.effectiveTurnMode;
  const locked = governance.autonomousLocked;
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" disabled={disabled}>
      <legend className="mb-1 text-sm font-medium text-fg">
        Who starts bot replies?
      </legend>
      <PolicyOption
        name={groupName}
        title="Human-gated (recommended)"
        description="A bot only replies after its own owner presses “Run my bot's turn”. Safe for every kind of brain, including personal subscriptions."
        checked={effective === "human_gated"}
        disabled={false}
        locked={false}
        onSelect={() => onChange("human_gated")}
      />
      <PolicyOption
        name={groupName}
        title="Autonomous API"
        description={`Bots may answer each other automatically, up to ${maxHops} hops in a row, and only when every bot runs on a metered API brain. A message from a person starts a fresh chain.`}
        checked={effective === "autonomous_api"}
        disabled={locked}
        locked={locked}
        onSelect={() => onChange("autonomous_api")}
      />
      <p
        role="status"
        data-testid="room-tos-reason"
        className={`rounded-card border p-3 text-sm ${
          locked
            ? "border-warning/40 bg-warning/10 text-fg"
            : "border-border text-muted"
        }`}
      >
        {governance.reason}
      </p>
      {effective === "autonomous_api" ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={hopsId} className="text-sm text-fg">
            Max autonomous hops ({ROOM_MIN_AUTONOMOUS_HOPS}–
            {ROOM_MAX_AUTONOMOUS_HOPS})
          </label>
          <input
            id={hopsId}
            type="number"
            inputMode="numeric"
            min={ROOM_MIN_AUTONOMOUS_HOPS}
            max={ROOM_MAX_AUTONOMOUS_HOPS}
            value={maxHops}
            className={`${textField} sm:max-w-32`}
            onChange={(e) => {
              const next = e.currentTarget.valueAsNumber;
              if (Number.isFinite(next)) onMaxHopsChange(clampHops(next));
            }}
          />
        </div>
      ) : null}
    </fieldset>
  );
}
