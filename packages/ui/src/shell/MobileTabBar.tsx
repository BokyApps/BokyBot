/**
 * Mobile overhaul (phase B): the phone's bottom tab bar. Below `md` the app's root screens —
 * the chat list, Wiki, Tasks and the Settings index — share one `nav[aria-label="Primary"]`
 * pinned to the bottom edge, above the gesture bar (`env(safe-area-inset-bottom)`; the
 * Android shell already pads its WebView, so there the inset is 0).
 *
 * It renders nothing at desktop width: the bot bar's foot keeps its Wiki/Tasks/Settings
 * buttons there, and jsdom (no `matchMedia`) counts as desktop, so no test ever sees two
 * buttons with the same name. Routines lives inside Tasks when Tasks is reachable (so the
 * Tasks tab stays highlighted on `#routines`), and keeps a foot button otherwise.
 */
import { useConnection } from "@bokybot/client/react";
import type { ReactNode } from "react";
import { useFeature } from "../shared/features.tsx";
import { useIsDesktop } from "../shared/ResizableColumn.tsx";
import { ChatsIcon, GearIcon, TasksIcon, WikiIcon } from "./NavBar.tsx";
import type { Tab } from "./tabs";
import { useTaskBadges } from "./task-badges.tsx";

/** The tabs the phone bar can show, in order. */
export type MobileTab = "chats" | "wiki" | "tasks" | "settings";

export function MobileTabBar({
  active,
  onSelect,
}: {
  /** The screen on show; Settings when the Settings overlay is up. */
  active: Tab;
  onSelect: (tab: MobileTab) => void;
}) {
  const desktop = useIsDesktop();
  const isOwner = useConnection().user?.role === "owner";
  const projectsOn = useFeature("projects");
  const { workingTaskCount, taskNeedsAttention } = useTaskBadges();
  if (desktop) return null;
  const tasksName =
    workingTaskCount > 0 && taskNeedsAttention
      ? `Tasks (${workingTaskCount} working, needs attention)`
      : workingTaskCount > 0
        ? `Tasks (${workingTaskCount} working)`
        : taskNeedsAttention
          ? "Tasks (needs attention)"
          : undefined;
  return (
    <nav
      aria-label="Primary"
      data-testid="mobile-tab-bar"
      className="grid shrink-0 auto-cols-fr grid-flow-col border-t border-border bg-surface pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      <TabButton
        label="Chats"
        active={active === "chats"}
        onClick={() => onSelect("chats")}
        icon={<ChatsIcon />}
      />
      <TabButton
        label="Wiki"
        active={active === "wiki"}
        onClick={() => onSelect("wiki")}
        icon={<WikiIcon />}
      />
      {projectsOn && isOwner ? (
        <TabButton
          label="Tasks"
          {...(tasksName === undefined ? {} : { name: tasksName })}
          active={active === "tasks" || active === "routines"}
          onClick={() => onSelect("tasks")}
          icon={<TasksIcon />}
          badge={
            taskNeedsAttention ? (
              <span
                aria-hidden="true"
                data-testid="tab-tasks-attention"
                className="absolute -top-0.5 -right-1 size-2.5 rounded-full bg-warning ring-2 ring-surface"
              />
            ) : workingTaskCount > 0 ? (
              <span
                aria-hidden="true"
                data-testid="tab-tasks-working"
                className="absolute -top-1.5 -right-3 min-w-4 rounded-full bg-accent px-1 text-center text-[10px] leading-4 font-semibold text-accent-fg"
              >
                {workingTaskCount > 99 ? "99+" : workingTaskCount}
              </span>
            ) : undefined
          }
        />
      ) : null}
      <TabButton
        label="Settings"
        active={active === "settings"}
        onClick={() => onSelect("settings")}
        icon={<GearIcon />}
      />
    </nav>
  );
}

function TabButton({
  label,
  name,
  active,
  onClick,
  icon,
  badge,
}: {
  /** The visible word, which the layout e2e clicks by. */
  label: string;
  /** A longer accessible name, when a badge adds something to say. */
  name?: string;
  active: boolean;
  onClick: () => void;
  icon: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      {...(name === undefined ? {} : { "aria-label": name })}
      className={`flex min-h-14 min-w-0 flex-col items-center justify-center gap-0.5 px-1 text-[11px] font-medium ${
        active ? "text-accent" : "text-muted hover:text-fg"
      }`}
    >
      <span className="relative inline-flex [&>svg]:size-5">
        {icon}
        {badge}
      </span>
      <span className="max-w-full truncate">{label}</span>
    </button>
  );
}
