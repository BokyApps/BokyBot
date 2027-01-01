import type { HubClient } from "@bokybot/client";
import type { ReactNode } from "react";
import { SubscriptionUsagePanel } from "../brains/SubscriptionUsage.tsx";
import { DesktopNodePrompt } from "../desktop/DesktopNodePrompt.tsx";
import { HubUpdateButton } from "../updates/HubUpdateControl.tsx";
import { HubVersionIndicator } from "../updates/HubVersionIndicator.tsx";
import type { Tab } from "./tabs";
import type { ShellAuth } from "./types.ts";

/**
 * OB-71: the bar's foot hears whether the bar is its icon rail, so its buttons stack and
 * the one word ("Settings") goes; the usage monitor needs the room its popout button takes.
 */
export function BarFooter({
  client,
  isOwner,
  rail,
  phone = false,
  activeTab,
  routinesOn,
  projectsOn,
  workingTaskCount = 0,
  taskNeedsAttention = false,
  navBadges,
  auth,
  onOpenWiki,
  onOpenRooms,
  onOpenRoutines,
  onOpenTasks,
  onOpenSettings,
  onOpenUpdates,
}: {
  client: HubClient;
  isOwner: boolean;
  rail: boolean;
  /**
   * Mobile overhaul: below `md` the bottom tab bar owns Wiki, Tasks and Settings, so the foot
   * keeps only what has no tab (usage, updates, the desktop prompt, and Routines when Tasks
   * is not reachable).
   */
  phone?: boolean;
  /** OB-44: the screen the bar is beside (Settings, Routines, Tasks, Wiki, Chats). */
  activeTab: Tab;
  /** DF-65: only a switched-on area keeps its button. */
  routinesOn: boolean;
  projectsOn: boolean;
  workingTaskCount?: number;
  taskNeedsAttention?: boolean;
  /** Optional badge counts keyed by nav id (`wiki`, `routines`, `tasks`, `settings`, etc.). */
  navBadges?: Readonly<Record<string, number>> | undefined;
  auth?: ShellAuth | undefined;
  /** OB-55: the wiki, which every signed-in person has. */
  onOpenWiki: () => void;
  /** Multi-user Rooms; absent where Rooms is not offered (it then has no button). */
  onOpenRooms?: (() => void) | undefined;
  onOpenRoutines: () => void;
  onOpenTasks: () => void;
  onOpenSettings: () => void;
  onOpenUpdates?: (() => void) | undefined;
}) {
  const tasksReachable = projectsOn && isOwner;
  // Routines live inside Tasks (collapsible section + Manage / Open Routines) whenever Tasks is reachable.
  const showRoutines = routinesOn && !tasksReachable;
  const tasksTitle =
    workingTaskCount > 0 && taskNeedsAttention
      ? `Tasks (${workingTaskCount} working, needs attention)`
      : workingTaskCount > 0
        ? `Tasks (${workingTaskCount} working)`
        : taskNeedsAttention
          ? "Tasks (needs attention)"
          : "Tasks";
  return (
    <div
      className={
        rail
          ? "sidebar-footer flex flex-col items-center gap-2 md:gap-1.5"
          : "sidebar-footer flex flex-col gap-2 md:gap-1.5"
      }
    >
      {/* OB-28/OB-U5, moved to the bar's foot (OB-44): subscription + API brain usage popout. */}
      {!rail ? (
        <SubscriptionUsagePanel client={client} isOwner={isOwner} />
      ) : null}
      {isOwner ? (
        <HubUpdateButton
          client={client}
          isOwner={isOwner}
          rail={rail}
          auth={auth}
        />
      ) : null}
      <DesktopNodePrompt rail={rail} />
      {phone && !showRoutines && !onOpenRooms ? null : (
        <div
          className={
            rail ? "flex flex-col items-center gap-1" : "flex flex-col gap-0.5"
          }
        >
          {phone ? null : (
            <BarButton
              label="Wiki"
              rail={rail}
              active={activeTab === "wiki"}
              onClick={onOpenWiki}
              icon={<WikiIcon />}
              badge={
                !rail && (navBadges?.wiki ?? 0) > 0 ? (
                  <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium leading-none text-accent">
                    {navBadges?.wiki}
                  </span>
                ) : undefined
              }
            />
          )}
          {onOpenRooms ? (
            <BarButton
              label="Rooms"
              rail={rail}
              active={activeTab === "rooms"}
              onClick={onOpenRooms}
              icon={<RoomsIcon />}
            />
          ) : null}
          {showRoutines ? (
            <BarButton
              label="Routines"
              rail={rail}
              active={activeTab === "routines"}
              onClick={onOpenRoutines}
              icon={<RoutinesIcon />}
              badge={
                !rail && (navBadges?.routines ?? 0) > 0 ? (
                  <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium leading-none text-accent">
                    {navBadges?.routines}
                  </span>
                ) : undefined
              }
            />
          ) : null}
          {tasksReachable && !phone ? (
            <BarButton
              label="Tasks"
              title={tasksTitle}
              rail={rail}
              active={
                activeTab === "tasks" ||
                (activeTab === "routines" && !showRoutines)
              }
              onClick={onOpenTasks}
              icon={
                <span className="relative inline-flex shrink-0">
                  <TasksIcon />
                  {taskNeedsAttention ? (
                    <span
                      aria-hidden="true"
                      data-testid="tasks-attention-dot"
                      className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-warning ring-1 ring-surface"
                    />
                  ) : rail && workingTaskCount > 0 ? (
                    <span
                      aria-hidden="true"
                      data-testid="tasks-working-dot"
                      className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-accent ring-1 ring-surface"
                    />
                  ) : null}
                </span>
              }
              badge={
                !rail && (navBadges?.tasks ?? workingTaskCount) > 0 ? (
                  <span
                    data-testid="tasks-working-badge"
                    className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium leading-none text-accent"
                  >
                    {navBadges?.tasks ?? workingTaskCount}
                  </span>
                ) : undefined
              }
            />
          ) : null}
          {phone ? null : (
            <button
              type="button"
              onClick={onOpenSettings}
              aria-label="Settings"
              title="Settings"
              aria-current={activeTab === "settings" ? "page" : undefined}
              className={`sidebar-nav-btn flex min-h-11 md:min-h-8 min-w-0 items-center gap-1.5 rounded-card px-2 text-sm md:text-[13px] whitespace-nowrap ${
                activeTab === "settings"
                  ? "bg-surface-2 text-accent"
                  : "text-muted hover:bg-surface-2"
              }`}
            >
              <GearIcon />
              {rail ? null : <span className="truncate">Settings</span>}
              {!rail && (navBadges?.settings ?? 0) > 0 ? (
                <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium leading-none text-accent">
                  {navBadges?.settings}
                </span>
              ) : null}
            </button>
          )}
        </div>
      )}
      {isOwner ? (
        <HubVersionIndicator
          client={client}
          isOwner={isOwner}
          rail={rail}
          phone={phone}
          onOpenUpdates={onOpenUpdates ?? onOpenSettings}
        />
      ) : null}
    </div>
  );
}

/**
 * OB-44: a nav button beside the gear in the bot bar, showing its label when expanded
 * and compact icon-only when collapsed to the icon rail.
 */
function BarButton({
  label,
  title,
  rail,
  active,
  onClick,
  icon,
  badge,
}: {
  label: string;
  title?: string;
  rail: boolean;
  active: boolean;
  onClick: () => void;
  icon: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={title ?? label}
      aria-current={active ? "page" : undefined}
      className={`sidebar-nav-btn flex min-h-11 md:min-h-8 min-w-0 items-center gap-1.5 rounded-card px-2 text-sm md:text-[13px] whitespace-nowrap ${
        active ? "bg-surface-2 text-accent" : "text-muted hover:bg-surface-2"
      }`}
    >
      {icon}
      {rail ? null : <span className="truncate">{label}</span>}
      {rail ? null : badge}
    </button>
  );
}

export function GearIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

/** OB-55: an open book, for the vault of pages. */
export function WikiIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 6.5C10.5 5 8.5 4.5 4 4.5v13c4.5 0 6.5.5 8 2 1.5-1.5 3.5-2 8-2v-13c-4.5 0-6.5.5-8 2z" />
      <path d="M12 6.5v13" />
    </svg>
  );
}

export function RoomsIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="9" cy="8" r="3" />
      <path d="M3 19c0-3 2.7-5 6-5s6 2 6 5" />
      <path d="M16 5.2a3 3 0 0 1 0 5.6" />
      <path d="M18 14.2c1.8.6 3 2.2 3 4.8" />
    </svg>
  );
}

export function RoutinesIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

export function TasksIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 3 3 8l9 5 9-5-9-5z" />
      <path d="m3 13 9 5 9-5" />
    </svg>
  );
}

/** Minimalist single-color pixel-art home icon matching `.icon-home` in styles.css. */
export function ChatsIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 13 13"
      width="20"
      height="20"
      fill="currentColor"
      shapeRendering="crispEdges"
    >
      <rect x="6" y="1" width="1" height="1" />
      <rect x="5" y="2" width="3" height="1" />
      <rect x="4" y="3" width="5" height="1" />
      <rect x="3" y="4" width="7" height="1" />
      <rect x="2" y="5" width="9" height="1" />
      <rect x="1" y="6" width="11" height="1" />
      <rect x="2" y="7" width="9" height="1" />
      <rect x="2" y="8" width="3" height="4" />
      <rect x="8" y="8" width="3" height="4" />
    </svg>
  );
}
