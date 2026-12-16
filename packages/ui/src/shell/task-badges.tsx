/**
 * Mobile overhaul (phase B): the Tasks badge the phone tab bar shows. `ChatTab` already
 * works out how many tasks are working and whether one needs attention for the bar's foot;
 * it publishes the same pair here so the bottom tab bar (and its copy under the Settings
 * index, which lives outside the chat screen) can show it without a second computation.
 */
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

export interface TaskBadges {
  workingTaskCount: number;
  taskNeedsAttention: boolean;
}

const NO_BADGES: TaskBadges = {
  workingTaskCount: 0,
  taskNeedsAttention: false,
};

const TaskBadgesContext = createContext<TaskBadges>(NO_BADGES);
const SetTaskBadgesContext = createContext<
  ((badges: TaskBadges) => void) | undefined
>(undefined);

export function TaskBadgesProvider({ children }: { children: ReactNode }) {
  const [badges, setBadges] = useState<TaskBadges>(NO_BADGES);
  const set = useMemo(
    () => (next: TaskBadges) =>
      setBadges((current) =>
        current.workingTaskCount === next.workingTaskCount &&
        current.taskNeedsAttention === next.taskNeedsAttention
          ? current
          : next,
      ),
    [],
  );
  return (
    <SetTaskBadgesContext.Provider value={set}>
      <TaskBadgesContext.Provider value={badges}>
        {children}
      </TaskBadgesContext.Provider>
    </SetTaskBadgesContext.Provider>
  );
}

/** The current Tasks badge; zero outside a provider. */
export function useTaskBadges(): TaskBadges {
  return useContext(TaskBadgesContext);
}

/** Publishes the Tasks badge; a no-op outside a provider (a bare `ChatTab` in a test). */
export function usePublishTaskBadges(
  workingTaskCount: number,
  taskNeedsAttention: boolean,
): void {
  const set = useContext(SetTaskBadgesContext);
  useEffect(() => {
    set?.({ workingTaskCount, taskNeedsAttention });
  }, [set, workingTaskCount, taskNeedsAttention]);
}
