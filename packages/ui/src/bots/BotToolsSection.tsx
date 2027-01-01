/**
 * Tools and Skills section extracted from `BotConfig.tsx` so `BotConfig.tsx` stays concise.
 */
import {
  CONFINABLE_TOOLS,
  DEVICE_TOOL_NAMES,
  resolveRecommendedBotTools,
  type SandboxMode,
  type SkillCuratorEntry,
} from "@bokybot/protocol";
import { useId } from "react";
import type { ToolCatalogEntry } from "./BotConfig.tsx";

const wraps = "min-w-0 wrap-anywhere";

export interface BotToolsSectionProps {
  busy: boolean;
  /** The Hub owner: only they may read the Hub's skills and turn one on. */
  canPickSkills: boolean;
  skills: readonly SkillCuratorEntry[] | undefined;
  chosenSkills: readonly string[];
  onToggleSkill: (name: string, enabled: boolean) => void;
  fullAccess: boolean;
  sandboxMode: SandboxMode;
  tools: readonly string[];
  onToggleTool: (name: string, enabled: boolean) => void;
  onAddRecommendedTools?: () => void;
  catalogFailed: boolean;
  toolCatalog: readonly ToolCatalogEntry[] | undefined;
  otherTools: readonly ToolCatalogEntry[];
}

export function BotToolsSection({
  busy,
  canPickSkills,
  skills,
  chosenSkills,
  onToggleSkill,
  fullAccess,
  sandboxMode,
  tools,
  onToggleTool,
  onAddRecommendedTools,
  catalogFailed,
  toolCatalog,
  otherTools,
}: BotToolsSectionProps) {
  const skillDescIdBase = useId();
  const recommendedAvailable = toolCatalog
    ? resolveRecommendedBotTools(toolCatalog.map((t) => t.name))
    : [];
  const hasMissingRecommended = recommendedAvailable.some(
    (name) => !tools.includes(name),
  );
  return (
    <>
      <fieldset aria-label="Skills" className="flex flex-col gap-2">
        <legend className="text-sm font-medium">Skills</legend>
        <p className="text-xs text-muted">
          {canPickSkills
            ? "Installed on this Hub — enable the ones this bot should use."
            : "The Hub owner manages this Hub's skills."}
        </p>
        {!canPickSkills ? null : skills === undefined ? (
          <p className="text-sm text-muted">Reading skills…</p>
        ) : skills.length === 0 ? (
          <p className="text-sm text-muted">
            No skills are installed on this Hub yet.
          </p>
        ) : (
          skills.map((s, i) => {
            const descId = s.description
              ? `${skillDescIdBase}-skill-${i}`
              : undefined;
            return (
              <div key={s.name} className="flex flex-col">
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 shrink-0"
                    aria-describedby={descId}
                    checked={chosenSkills.includes(s.name)}
                    disabled={busy}
                    onChange={(e) =>
                      onToggleSkill(s.name, e.currentTarget.checked)
                    }
                  />
                  <span className={wraps}>{s.name}</span>
                  {s.disabled ? (
                    <span className="text-xs text-muted">
                      turned off by the curator
                    </span>
                  ) : null}
                </label>
                {s.description ? (
                  <p
                    id={descId}
                    className={`-mt-2 pb-1 pl-6 text-xs text-muted ${wraps}`}
                  >
                    {s.description}
                  </p>
                ) : null}
              </div>
            );
          })
        )}
      </fieldset>
      <fieldset aria-label="Device tools" className="flex flex-col gap-2">
        <legend className="text-sm font-medium">
          {sandboxMode === "sandboxed"
            ? "Sandbox & device tools"
            : "Device tools"}
        </legend>
        {sandboxMode === "sandboxed" ? (
          <p className="text-xs text-muted">
            Sandboxed bots run <code>sandbox</code>, <code>browser</code>,{" "}
            <code>desktop</code>, and <code>files_*</code> inside their own
            isolated sandbox with zero paired device access needed.
          </p>
        ) : null}
        {fullAccess ? (
          <p className="text-sm text-muted">
            Full access: this bot gets every device tool, including new ones.
            {sandboxMode !== "host"
              ? " This bot is confined, so its sandbox runs only the ones that stay inside it."
              : ""}
          </p>
        ) : null}
        <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
          {DEVICE_TOOL_NAMES.map((name) => {
            const offered =
              sandboxMode === "host" ||
              name === "shell" ||
              CONFINABLE_TOOLS.has(name);
            return (
              <label
                key={name}
                className="flex min-h-11 items-center gap-2 text-sm"
              >
                <input
                  type="checkbox"
                  className="size-4"
                  checked={fullAccess ? offered : tools.includes(name)}
                  disabled={fullAccess || busy}
                  onChange={(e) => {
                    if (fullAccess) return;
                    onToggleTool(name, e.currentTarget.checked);
                  }}
                />
                {name}
              </label>
            );
          })}
        </div>
      </fieldset>
      <fieldset aria-label="Other tools" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <legend className="text-sm font-medium">Other tools</legend>
          {onAddRecommendedTools && recommendedAvailable.length > 0 ? (
            <button
              type="button"
              className="min-h-9 rounded-card border border-border px-2.5 py-1 text-xs font-medium text-fg disabled:opacity-50"
              disabled={busy || !hasMissingRecommended}
              onClick={onAddRecommendedTools}
            >
              Add recommended tools
            </button>
          ) : null}
        </div>
        {catalogFailed ? (
          <p className="text-sm text-muted">
            The Hub's tools couldn't be read.
          </p>
        ) : toolCatalog === undefined ? (
          <p className="text-sm text-muted">Reading tools…</p>
        ) : otherTools.length === 0 ? (
          <p className="text-sm text-muted">No other tools on this Hub.</p>
        ) : (
          <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
            {otherTools.map((t) => (
              <label
                key={t.name}
                className="flex min-h-11 items-start gap-2 text-sm"
              >
                <input
                  type="checkbox"
                  className="mt-1 size-4"
                  checked={tools.includes(t.name)}
                  disabled={busy}
                  onChange={(e) =>
                    onToggleTool(t.name, e.currentTarget.checked)
                  }
                />
                <span className="flex min-w-0 flex-col">
                  <span className={wraps}>{t.name}</span>
                  {t.summary ? (
                    <span className="text-xs text-muted">{t.summary}</span>
                  ) : null}
                </span>
              </label>
            ))}
          </div>
        )}
      </fieldset>
    </>
  );
}
