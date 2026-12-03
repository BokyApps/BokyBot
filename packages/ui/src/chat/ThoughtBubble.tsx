/**
 * U-04: the "thinking" bubble shown in the message list while a run is working. It is a button:
 * tapping it opens the trace of the run that is in progress.
 *
 * OB-49 (Sarel 2026-11-11): the word after the dots turns over every few seconds, so a long run
 * looks alive rather than frozen. The cycle is a fixed list walked in order (never a random pick
 * inside render, which a re-render could jump) and the word itself is `aria-hidden`: the button's
 * label is its accessible name, so a screen reader is not asked to announce every change.
 *
 * Reduced motion: the dots only pulse when the OS asks for no reduction. Until the media query
 * has been read (on mount) the dots stay still, so a user who asked for less motion never sees
 * one frame of it. OB-49 extends that to the words: one word, no turnover.
 */
import type { Run } from "@bokybot/protocol";
import { useEffect, useState } from "react";

/** OB-49: the words the bubble turns over while it waits. The first is what it opens on. */
export const THINKING_WORDS = [
  "Thinking",
  "Pondering",
  "Mulling it over",
  "Calculating",
  "Connecting the dots",
  "Consulting the circuits",
  "Brewing ideas",
  "Untangling",
  "Weighing options",
  "Crunching",
  "Daydreaming productively",
  "Piecing it together",
  "Noodling",
  "Scheming (nicely)",
  "Cogitating",
] as const;

/** OB-49: how long each word holds. The component takes an override so tests need no clock. */
export const THINKING_INTERVAL_MS = 2500;

/** The bubble is for a run that is doing something now, not one queued or already finished. */
export function isBubbleRun(run: Run | undefined): run is Run {
  return (
    run !== undefined &&
    (run.status === "running" || run.status === "awaiting_approval")
  );
}

const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";

/** Whether the OS asks for reduced motion. Starts true, so the first paint never animates. */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(true);
  useEffect(() => {
    try {
      const query = window.matchMedia(REDUCED_QUERY);
      const update = () => setReduced(query.matches);
      update();
      query.addEventListener("change", update);
      return () => query.removeEventListener("change", update);
    } catch {
      // No media query support: keep the calm default.
      return undefined;
    }
  }, []);
  return reduced;
}

export function ThoughtBubble({
  onOpen,
  reducedMotion,
  intervalMs = THINKING_INTERVAL_MS,
}: {
  onOpen: () => void;
  /** Overrides the OS setting. Tests and the visual proof pin it. */
  reducedMotion?: boolean;
  /** OB-49: milliseconds each word holds. Tests inject a small value. */
  intervalMs?: number;
}) {
  const osReduced = usePrefersReducedMotion();
  const animate = !(reducedMotion ?? osReduced);
  const [wordIndex, setWordIndex] = useState(0);
  useEffect(() => {
    if (!animate) return undefined;
    const timer = setInterval(() => {
      setWordIndex((i) => (i + 1) % THINKING_WORDS.length);
    }, intervalMs);
    // OB-49: an unmounted bubble must not keep a timer alive for the rest of the session.
    return () => clearInterval(timer);
  }, [animate, intervalMs]);
  // OB-49: reduced motion holds the first word; the cycle itself is the motion to avoid.
  const word = animate
    ? (THINKING_WORDS[wordIndex % THINKING_WORDS.length] ?? THINKING_WORDS[0])
    : THINKING_WORDS[0];
  return (
    <button
      type="button"
      aria-label="Show what the bot is doing"
      onClick={onOpen}
      className="inline-flex min-h-11 items-center gap-2 rounded-card border border-border bg-surface px-3 text-sm text-muted"
    >
      <span aria-hidden="true" className="inline-flex items-center gap-1">
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            className={`size-1.5 rounded-full bg-muted ${animate ? "animate-pulse" : ""}`}
            style={animate ? { animationDelay: `${i * 150}ms` } : undefined}
          />
        ))}
      </span>
      <span aria-hidden="true">{word}…</span>
    </button>
  );
}
