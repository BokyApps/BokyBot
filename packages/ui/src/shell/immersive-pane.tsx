import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

interface ImmersivePaneValue {
  readonly active: boolean;
  readonly enter: () => void;
  readonly leave: () => void;
}

const ImmersivePaneContext = createContext<ImmersivePaneValue | undefined>(
  undefined,
);

/**
 * Tracks whether a mobile detail pane (such as an open Task or Routine thread)
 * wants full-bleed chrome: hiding the mobile brand header, bottom tab bar, and
 * outer pane padding to match an open Chat conversation.
 */
export function ImmersivePaneProvider({ children }: { children: ReactNode }) {
  const [count, setCount] = useState(0);
  const enter = useCallback(() => setCount((c) => c + 1), []);
  const leave = useCallback(() => setCount((c) => Math.max(0, c - 1)), []);
  const value = useMemo<ImmersivePaneValue>(
    () => ({ active: count > 0, enter, leave }),
    [count, enter, leave],
  );
  return (
    <ImmersivePaneContext.Provider value={value}>
      {children}
    </ImmersivePaneContext.Provider>
  );
}

/** True when any mounted descendant has claimed mobile full-bleed chrome. */
export function useImmersivePaneActive(): boolean {
  return useContext(ImmersivePaneContext)?.active ?? false;
}

/**
 * Claims mobile full-bleed chrome while `active` is true, and releases it on
 * unmount or when `active` flips to false.
 */
export function useImmersivePane(active: boolean): void {
  const ctx = useContext(ImmersivePaneContext);
  const enter = ctx?.enter;
  const leave = ctx?.leave;
  useEffect(() => {
    if (!active || !enter || !leave) return;
    enter();
    return () => leave();
  }, [active, enter, leave]);
}
