import { type ReactNode, useEffect, useMemo } from "react";
import { useFeature, useFeaturesReady } from "../shared/features.tsx";
import type { Tab } from "./tabs";

/** The empty set, for the frame's caller that gates nothing (no Hub). */
export const NO_TABS: ReadonlySet<Tab> = new Set();

/**
 * Reads the owner's switches (DF-65), so a switched-off area has no screen: a link to one
 * (`#routines`) lands on the chats. Devices and Registry are Settings sections now, so only
 * the areas that still have a screen of their own are listed here.
 */
export function ShellOwner({
  render,
  tab,
  onTabOff,
}: {
  render: (off: ReadonlySet<Tab>) => ReactNode;
  tab: Tab;
  onTabOff: () => void;
}) {
  const ready = useFeaturesReady();
  const routines = useFeature("routines");
  const projects = useFeature("projects");
  const off = useMemo(
    () =>
      new Set<Tab>([
        ...(routines ? [] : (["routines"] as const)),
        ...(projects ? [] : (["projects"] as const)),
      ]),
    [routines, projects],
  );
  const hidden = off.has(tab);
  useEffect(() => {
    if (hidden && ready) onTabOff();
  }, [hidden, onTabOff, ready]);
  return <>{render(off)}</>;
}
