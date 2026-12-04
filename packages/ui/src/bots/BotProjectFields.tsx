/**
 * Bot-collaborative Kanban: the owner's own hints about what a bot is good at. The Planning
 * Bot, the Project Lead Bot and the Hub's suitability matcher read them to give each card to
 * the bot best suited to it.
 *
 * - **Description**: one short line (no line breaks, `BOT_DESCRIPTION_MAX`).
 * - **Specialties**: lowercase slugs (`research`, `writing`, `coding`…), up to
 *   `BOT_SPECIALTIES_MAX`, typed as chips.
 * - **Project role**: none, or a default role hint (`worker`, `lead`, `planner`, `reviewer`).
 *
 * These are owner-managed: the Hub ignores them from a bot's own authoring tools, so nothing a
 * chat says can rewrite which cards a bot takes.
 */
import {
  BOT_DESCRIPTION_MAX,
  BOT_SPECIALTIES_MAX,
  type BotProjectRole,
  BotSpecialtyTag,
} from "@bokybot/protocol";
import { useState } from "react";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const chip =
  "inline-flex min-h-8 items-center gap-1 rounded-card border border-border bg-surface-2 px-2 text-xs text-fg";

/** Suggestions the owner can tap; any other slug can be typed. */
export const SPECIALTY_SUGGESTIONS: readonly string[] = [
  "research",
  "writing",
  "coding",
  "architecture",
  "testing",
  "design",
  "review",
  "data",
  "ops",
];

export const PROJECT_ROLE_OPTIONS: readonly {
  value: BotProjectRole | "";
  label: string;
}[] = [
  { value: "", label: "None" },
  { value: "worker", label: "Worker" },
  { value: "lead", label: "Lead" },
  { value: "planner", label: "Planner" },
  { value: "reviewer", label: "Reviewer" },
];

export const PROJECT_ROLE_LABEL: Readonly<Record<BotProjectRole, string>> = {
  worker: "Worker",
  lead: "Lead",
  planner: "Planner",
  reviewer: "Reviewer",
};

/**
 * Turns what the owner typed into a specialty slug: lowercase, spaces and underscores to
 * dashes, anything else dropped. Undefined when nothing valid is left.
 */
export function normalizeSpecialty(raw: string): string | undefined {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  return BotSpecialtyTag.safeParse(slug).success ? slug : undefined;
}

/** Adds what was typed (comma-separated allowed) to `current`, deduplicated and capped. */
export function addSpecialties(
  current: readonly string[],
  typed: string,
): string[] {
  const next = [...current];
  for (const part of typed.split(",")) {
    const slug = normalizeSpecialty(part);
    if (slug === undefined || next.includes(slug)) continue;
    if (next.length >= BOT_SPECIALTIES_MAX) break;
    next.push(slug);
  }
  return next;
}

/** A description as the protocol takes it: one line, trimmed and capped. */
export function cleanDescription(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, BOT_DESCRIPTION_MAX);
}

export interface BotProjectFieldsProps {
  description: string;
  specialties: readonly string[];
  projectRole: BotProjectRole | "";
  disabled?: boolean;
  onDescription: (value: string) => void;
  onSpecialties: (value: string[]) => void;
  onProjectRole: (value: BotProjectRole | "") => void;
}

export function BotProjectFields({
  description,
  specialties,
  projectRole,
  disabled = false,
  onDescription,
  onSpecialties,
  onProjectRole,
}: BotProjectFieldsProps) {
  const [typed, setTyped] = useState("");
  const full = specialties.length >= BOT_SPECIALTIES_MAX;
  const commit = () => {
    if (typed.trim() === "") return;
    onSpecialties(addSpecialties(specialties, typed));
    setTyped("");
  };
  const suggestions = SPECIALTY_SUGGESTIONS.filter(
    (s) => !specialties.includes(s),
  );
  return (
    <>
      <p className="text-xs text-muted">
        What this bot is best at. Project boards use these to give each card to
        the bot most suited to it.
      </p>
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">Description</span>
        <input
          className={input}
          value={description}
          placeholder="Researches sources and writes clear summaries."
          maxLength={BOT_DESCRIPTION_MAX}
          disabled={disabled}
          onChange={(e) => onDescription(e.target.value.replace(/\n/g, " "))}
        />
        <span className="text-xs text-muted">
          {description.length}/{BOT_DESCRIPTION_MAX}
        </span>
      </label>

      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="text-sm text-muted">Specialties</legend>
        {specialties.length > 0 ? (
          <ul aria-label="Specialties" className="flex flex-wrap gap-1">
            {specialties.map((tag) => (
              <li key={tag} className={chip}>
                <span>{tag}</span>
                <button
                  type="button"
                  aria-label={`Remove ${tag}`}
                  disabled={disabled}
                  className="px-1 text-muted"
                  onClick={() =>
                    onSpecialties(specialties.filter((s) => s !== tag))
                  }
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted">No specialties yet.</p>
        )}
        <div className="flex gap-2">
          <input
            className={input}
            aria-label="Add a specialty"
            value={typed}
            placeholder={
              full ? "That's the most a bot holds." : "e.g. research"
            }
            disabled={disabled || full}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === ",") {
                e.preventDefault();
                commit();
              }
            }}
          />
          <button
            type="button"
            className="min-h-11 shrink-0 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-60"
            disabled={disabled || full || typed.trim() === ""}
            onClick={commit}
          >
            Add
          </button>
        </div>
        {suggestions.length > 0 && !full ? (
          <div className="flex flex-wrap gap-1">
            {suggestions.map((s) => (
              <button
                key={s}
                type="button"
                className={`${chip} text-muted`}
                disabled={disabled}
                onClick={() => onSpecialties(addSpecialties(specialties, s))}
              >
                + {s}
              </button>
            ))}
          </div>
        ) : null}
        <span className="text-xs text-muted">
          {specialties.length}/{BOT_SPECIALTIES_MAX}
        </span>
      </fieldset>

      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">Project role</span>
        <select
          className={input}
          value={projectRole}
          disabled={disabled}
          onChange={(e) => {
            const picked = PROJECT_ROLE_OPTIONS.find(
              (o) => o.value === e.target.value,
            );
            onProjectRole(picked?.value ?? "");
          }}
        >
          {PROJECT_ROLE_OPTIONS.map((o) => (
            <option key={o.value || "none"} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

/**
 * The Kanban hints for `bot.create` / `bot.update`: a new bot carries only what the owner set;
 * an edit always carries all three, with `null` clearing an emptied one.
 */
export function projectHints(
  patch: {
    description: string;
    specialties: readonly string[];
    projectRole: BotProjectRole | "";
  },
  creating: boolean,
): {
  description?: string | null;
  specialties?: string[] | null;
  projectRole?: BotProjectRole | null;
} {
  if (creating) {
    return {
      ...(patch.description !== "" ? { description: patch.description } : {}),
      ...(patch.specialties.length > 0
        ? { specialties: [...patch.specialties] }
        : {}),
      ...(patch.projectRole !== "" ? { projectRole: patch.projectRole } : {}),
    };
  }
  return {
    description: patch.description === "" ? null : patch.description,
    specialties: patch.specialties.length === 0 ? null : [...patch.specialties],
    projectRole: patch.projectRole === "" ? null : patch.projectRole,
  };
}
