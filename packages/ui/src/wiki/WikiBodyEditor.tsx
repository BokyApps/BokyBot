/**
 * OB-56: a wiki page's body editor with a Visual ⇄ Markdown toggle (Sarel 2026-11-12: "with a
 * toggle to switch between md view and WYSIWYG"). The choice is remembered per device; a page
 * whose markdown the visual schema would rewrite stays in the text box and says why.
 *
 * This module is on the chat's entry path once OB-55 mounts it, so it must not import TipTap.
 * The visual editor is a separate chunk, loaded on the first Visual selection (and again by the
 * round-trip gate, which lives with the editor's own extensions).
 */
import {
  type JSX,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const VisualEditor = lazy(() => import("./WikiVisualEditor.tsx"));

export interface WikiBodyEditorProps {
  value: string; // the page body, markdown
  onChange: (markdown: string) => void;
  label: string; // accessible name of the editing surface
  disabled?: boolean;
  /** Pages that exist, so a [[slug]] link can be shown as existing or missing. */
  knownSlugs?: ReadonlySet<string>;
}

const STORAGE_KEY = "boky.wiki.editorMode";
const UNSUPPORTED_NOTE =
  "This page uses formatting the visual editor can't keep, so it opens as Markdown.";
const LOAD_FAILED_NOTE =
  "The visual editor couldn't be loaded, so the page opens as Markdown.";

type Mode = "visual" | "markdown";
type Gate = "idle" | "checking" | "allowed";

/** The saved mode, or Visual when this device blocks storage. Never throws (OB-56). */
function readStoredMode(): Mode {
  try {
    // `window`, not the bare global: the mobile/webview contexts that block storage throw from
    // the accessor itself, and the proof harness renders without a window at all.
    if (typeof window === "undefined") return "visual";
    return window.localStorage.getItem(STORAGE_KEY) === "markdown"
      ? "markdown"
      : "visual";
  } catch {
    return "visual";
  }
}

function storeMode(mode: Mode): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STORAGE_KEY, mode);
    }
  } catch {
    // Private mode, a quota or a blocked third-party context: the session still works.
  }
}

const SEGMENT =
  "min-h-11 md:min-h-9 rounded-md px-3 text-sm text-fg aria-pressed:bg-surface aria-pressed:text-fg aria-pressed:shadow-sm";
const TEXTAREA =
  "min-h-48 min-w-0 md:min-h-64 w-full scroll-my-16 resize-y rounded-card border border-border bg-bg px-3 py-2 font-mono text-sm text-fg disabled:opacity-60";

export function WikiBodyEditor({
  value,
  onChange,
  label,
  disabled = false,
  knownSlugs,
}: WikiBodyEditorProps): JSX.Element {
  const [mode, setMode] = useState<Mode>(readStoredMode);
  const [gate, setGate] = useState<Gate>(() =>
    mode === "visual" ? "checking" : "idle",
  );
  const [note, setNote] = useState<string>();
  // The value the gate last approved, so an external edit made in Markdown mode is checked
  // again when the user next asks for Visual, without re-checking on every visual keystroke.
  const checkedValue = useRef<string | undefined>(undefined);
  // What the visual editor itself last sent up. Any other new `value` while Visual is open
  // (another page, a reload after a conflict) came from outside and must pass the gate
  // again before the editor sees it (Sol, #466): installed unchecked, the next keystroke
  // would write back the page without what the visual schema can't hold.
  const emitted = useRef<string | undefined>(undefined);
  const fromVisual = useCallback(
    (markdown: string) => {
      emitted.current = markdown;
      onChange(markdown);
    },
    [onChange],
  );
  const external =
    mode === "visual" &&
    gate === "allowed" &&
    value !== emitted.current &&
    value !== checkedValue.current;

  useEffect(() => {
    if (external) setGate("checking");
  }, [external]);

  useEffect(() => {
    if (mode !== "visual" || gate !== "checking") return;
    if (checkedValue.current === value) {
      setGate("allowed");
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const { inspectMarkdown } = await import("./WikiVisualEditor.tsx");
        if (cancelled) return;
        if (inspectMarkdown(value).safe) {
          checkedValue.current = value;
          setGate("allowed");
          return;
        }
        setGate("idle");
        setMode("markdown");
        setNote(UNSUPPORTED_NOTE);
      } catch {
        if (cancelled) return;
        setGate("idle");
        setMode("markdown");
        setNote(LOAD_FAILED_NOTE);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mode, gate, value]);

  const choose = useCallback((next: Mode) => {
    setNote(undefined);
    if (next === "markdown") {
      setMode("markdown");
      setGate("idle");
      storeMode("markdown");
      return;
    }
    // Remember the person's choice even when this particular page has to stay in Markdown:
    // the next page may be one the visual editor can keep.
    storeMode("visual");
    setMode("visual");
    setGate("checking");
  }, []);

  // The visual component is already loaded by the gate; Suspense's fallback is only a frame
  // on a slow device.
  const Visual = VisualEditor;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <fieldset className="m-0 inline-flex min-w-0 items-center rounded-card border border-border bg-surface-2 p-0.5">
          <legend className="sr-only">Editor mode</legend>
          <button
            type="button"
            aria-pressed={mode === "visual"}
            onClick={() => choose("visual")}
            className={SEGMENT}
          >
            Visual
          </button>
          <button
            type="button"
            aria-pressed={mode === "markdown"}
            onClick={() => choose("markdown")}
            className={SEGMENT}
          >
            Markdown
          </button>
        </fieldset>
        {gate === "checking" && (
          <span className="text-xs text-muted" role="status">
            Checking the page…
          </span>
        )}
      </div>
      {note && (
        <p
          role="status"
          className="rounded-card border border-border bg-surface px-3 py-2 text-xs text-muted"
        >
          {note}
        </p>
      )}
      {mode === "visual" ? (
        gate === "allowed" && !external ? (
          <Suspense
            fallback={
              <p className="rounded-card border border-border bg-surface px-3 py-2 text-sm text-muted">
                Loading the visual editor…
              </p>
            }
          >
            <Visual
              value={value}
              onChange={fromVisual}
              label={label}
              disabled={disabled}
              {...(knownSlugs ? { knownSlugs } : {})}
            />
          </Suspense>
        ) : (
          <p
            className="rounded-card border border-border bg-surface px-3 py-2 text-sm text-muted"
            aria-busy="true"
          >
            Loading the visual editor…
          </p>
        )
      ) : (
        <textarea
          aria-label={label}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          spellCheck={false}
          className={TEXTAREA}
        />
      )}
    </div>
  );
}
