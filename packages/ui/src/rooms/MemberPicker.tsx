/**
 * Picks a Hub person to invite. When the People directory is known (the Hub owner can read
 * it) it is a list of names; otherwise it falls back to typing a Hub user ID, because there
 * is no member-listing call a regular member may make.
 */
import { UserId } from "@bokybot/protocol";
import { useId, useState } from "react";
import { type DirectoryEntry, displayName } from "./rooms-model.ts";
import { secondaryButton, textField } from "./styles.ts";

export function MemberPicker({
  directory,
  exclude,
  onPick,
  disabled = false,
}: {
  /** Everyone the person can see in the People list; undefined when it cannot be read. */
  directory: readonly DirectoryEntry[] | undefined;
  /** User IDs that are already in (or already chosen for) the room. */
  exclude: ReadonlySet<string>;
  onPick: (userId: UserId, name: string) => void;
  disabled?: boolean;
}) {
  const fieldId = useId();
  const [typed, setTyped] = useState("");
  const [choice, setChoice] = useState("");
  const [problem, setProblem] = useState<string>();
  const options = (directory ?? []).filter(
    (entry) => !exclude.has(entry.userId),
  );

  if (directory !== undefined && directory.length > 0) {
    return (
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <label htmlFor={fieldId} className="text-sm text-fg">
            Invite a Hub member
          </label>
          <select
            id={fieldId}
            className={textField}
            value={choice}
            disabled={disabled}
            onChange={(e) => setChoice(e.currentTarget.value)}
          >
            <option value="">Choose someone…</option>
            {options.map((entry) => (
              <option key={entry.userId} value={entry.userId}>
                {displayName(entry.name)}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          className={secondaryButton}
          disabled={disabled || choice === ""}
          onClick={() => {
            const parsed = UserId.safeParse(choice);
            const entry = options.find((o) => o.userId === choice);
            if (!parsed.success || !entry) return;
            onPick(parsed.data, entry.name);
            setChoice("");
          }}
        >
          Add member
        </button>
      </div>
    );
  }

  const submit = () => {
    const parsed = UserId.safeParse(typed.trim());
    if (!parsed.success) {
      setProblem("That doesn't look like a Hub user ID.");
      return;
    }
    if (exclude.has(parsed.data)) {
      setProblem("They are already in this room.");
      return;
    }
    setProblem(undefined);
    onPick(parsed.data, parsed.data);
    setTyped("");
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <label htmlFor={fieldId} className="text-sm text-fg">
            Invite by Hub user ID
          </label>
          <input
            id={fieldId}
            className={textField}
            value={typed}
            placeholder="usr_…"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            onChange={(e) => setTyped(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              submit();
            }}
          />
        </div>
        <button
          type="button"
          className={secondaryButton}
          disabled={disabled || typed.trim() === ""}
          onClick={submit}
        >
          Add member
        </button>
      </div>
      <p className="text-xs text-muted">
        Ask them for the ID shown on their account page.
      </p>
      {problem ? (
        <p role="alert" className="text-sm text-danger">
          {problem}
        </p>
      ) : null}
    </div>
  );
}
