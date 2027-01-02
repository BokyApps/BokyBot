/**
 * Password input with an inline eye / eye-off visibility toggle inside the right edge.
 *
 * Keeps standard `<input>` semantics (`autoComplete`, `name`, `id`, form submission on Enter)
 * intact for password managers and keyboard users, uses `type="button"` on the toggle so it
 * never hijacks Enter-key submission, and resets visibility back to hidden on native form reset.
 */
import {
  type ComponentPropsWithoutRef,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const BASE_INPUT_CLASS =
  "password-input-field min-h-11 w-full rounded-card border border-border bg-bg py-2 pl-3 pr-12 text-sm text-fg placeholder:text-muted";

export interface PasswordInputProps
  extends Omit<ComponentPropsWithoutRef<"input">, "type"> {
  /** Optional controlled visibility state. Defaults to uncontrolled (`false`). */
  visible?: boolean;
  /** Called whenever visibility changes (toggle click or enclosing form reset). */
  onVisibleChange?: (visible: boolean) => void;
  /** Accessible label when the password is hidden. Defaults to `"Show password"`. */
  showLabel?: string;
  /** Accessible label when the password is visible. Defaults to `"Hide password"`. */
  hideLabel?: string;
  /** Extra classes for the outer relative wrapper. */
  wrapperClassName?: string;
}

function EyeIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
      <path d="m2 2 20 20" />
    </svg>
  );
}

export function PasswordInput({
  visible,
  onVisibleChange,
  showLabel = "Show password",
  hideLabel = "Hide password",
  className,
  wrapperClassName,
  disabled,
  ...rest
}: PasswordInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [internalVisible, setInternalVisible] = useState(false);
  const isControlled = visible !== undefined;
  const isVisible = isControlled ? visible : internalVisible;

  const setVisible = useCallback(
    (next: boolean) => {
      if (!isControlled) setInternalVisible(next);
      onVisibleChange?.(next);
    },
    [isControlled, onVisibleChange],
  );

  useEffect(() => {
    const form = inputRef.current?.form;
    if (!form) return;
    const handleReset = () => {
      setVisible(false);
    };
    form.addEventListener("reset", handleReset);
    return () => {
      form.removeEventListener("reset", handleReset);
    };
  }, [setVisible]);

  const toggleLabel = isVisible ? hideLabel : showLabel;
  const inputClass = className
    ? `${BASE_INPUT_CLASS} ${className}`
    : BASE_INPUT_CLASS;
  const wrapperClass = wrapperClassName
    ? `relative flex items-center ${wrapperClassName}`
    : "relative flex items-center";

  return (
    <div className={wrapperClass}>
      <input
        {...rest}
        ref={inputRef}
        type={isVisible ? "text" : "password"}
        className={inputClass}
        disabled={disabled}
      />
      <button
        type="button"
        disabled={disabled}
        aria-label={toggleLabel}
        aria-pressed={isVisible}
        title={toggleLabel}
        onClick={() => setVisible(!isVisible)}
        className="touch-target-compact group absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-r-card text-muted focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
      >
        <span className="flex size-8 items-center justify-center rounded-lg transition-colors group-hover:bg-surface-2 group-hover:text-fg group-focus-visible:text-fg group-focus-visible:outline-2 group-focus-visible:outline-offset-0 group-focus-visible:outline-accent group-active:scale-95">
          {isVisible ? <EyeOffIcon /> : <EyeIcon />}
        </span>
      </button>
    </div>
  );
}
