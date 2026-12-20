/**
 * Extended semantic/ref action execution and guarded multi-step action batching
 * (`action: "batch"`) for the `browser` tool.
 *
 * Safety invariants:
 * - `batch` runs at most `MAX_BATCH_STEPS` (8) steps strictly limited to
 *   `BROWSER_BATCH_ACTIONS` (Vault fills and `ask_person` are rejected at schema parse time).
 * - Checks `ctx.signal.aborted` before every step so cancellation stops immediately.
 * - Stops immediately on the first error, `stale_ref`, or unexpected cross-origin
 *   navigation (unless the step itself is an explicit `navigate` step).
 * - Never echoes typed text (`typed N chars into ...`).
 * - Appends a post-batch structural `diffSnapshots` summary and preserves the final
 *   step's image attachment if the last step produced one.
 */
import { mkdir, stat } from "node:fs/promises";
import type { ErrorInfo } from "@bokybot/protocol";
import type { z } from "zod";
import {
  type A11yBounds,
  diffSnapshots,
  isVisibleBounds,
  type RefId,
  type RefStore,
  type SnapshotId,
} from "../a11y/index.ts";
import type { ToolContext, ToolImage, ToolOutput } from "../registry.ts";
import {
  BROWSER_BATCH_ACTIONS,
  type BrowserBatchAction,
  type BrowserBatchStep,
  type browserTool,
  MAX_BATCH_STEPS,
  MAX_EXTRACT_CHARS,
  type ScrollDirection,
} from "./def.ts";
import {
  type BrowserCdpSession,
  captureBrowserSnapshot,
  centerOf,
  originOf,
  readViewport,
  resolveLiveRef,
  runAnnotatedScreenshot,
  runGuideOverlay,
  type SnapshotPage,
  STALE_REF_MSG,
  shotFileFor,
  type VerifiedLiveRef,
  withCdp,
} from "./snapshot.ts";

export interface ExtendedActionContext {
  page: SnapshotPage;
  ctx: ToolContext;
  refStore: RefStore;
  scopeKey: string;
  actionTimeoutMs: number;
  url?: string;
  redact?: (text: string) => string;
}

export interface RunBatchOptions {
  page: SnapshotPage;
  ctx: ToolContext;
  refStore: RefStore;
  scopeKey: string;
  steps: readonly BrowserBatchStep[];
  actionTimeoutMs: number;
  url?: string;
  redact?: (text: string) => string;
}

const ALLOWED_BATCH_ACTIONS: ReadonlySet<string> = new Set(
  BROWSER_BATCH_ACTIONS,
);
const SCROLL_STEP_PX = 120;
const DEFAULT_WAIT_MS = 1_000;
const MODIFIER_BITS: Readonly<Record<string, number>> = {
  alt: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};
const NAMED_KEYS: Readonly<
  Record<string, { code: string; keyCode: number; text?: string }>
> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Escape: { code: "Escape", keyCode: 27 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { code: "Space", keyCode: 32, text: " " },
};

/** Dispatches a single key or modifier chord (e.g. `Control+a`, `Enter`) over CDP. */
export async function dispatchCdpKey(
  cdp: BrowserCdpSession,
  rawKey: string,
): Promise<void> {
  const parts = rawKey.split("+").filter((p) => p.length > 0);
  const mainKey = parts[parts.length - 1];
  if (!mainKey) return;
  let modifiers = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    modifiers |= MODIFIER_BITS[(parts[i] as string).toLowerCase()] ?? 0;
  }
  const named = NAMED_KEYS[mainKey];
  const noCtrlMetaAlt = (modifiers & ~8) === 0;
  const keyCode =
    named?.keyCode ??
    (mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0);
  const code =
    named?.code ??
    (mainKey.length === 1 && /[a-zA-Z]/.test(mainKey)
      ? `Key${mainKey.toUpperCase()}`
      : mainKey.length === 1 && /[0-9]/.test(mainKey)
        ? `Digit${mainKey}`
        : mainKey);
  const text = noCtrlMetaAlt
    ? (named?.text ?? (mainKey.length === 1 ? mainKey : undefined))
    : undefined;
  const base = {
    key: mainKey,
    code,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
    modifiers,
  };
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    ...base,
    ...(text !== undefined ? { text } : {}),
  });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function cdpClickBounds(
  cdp: BrowserCdpSession,
  bounds: A11yBounds,
): Promise<void> {
  const { x, y } = centerOf(bounds);
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    buttons: 0,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

async function cdpCallOnNode<T>(
  cdp: BrowserCdpSession,
  backendNodeId: number,
  functionDeclaration: string,
  args: unknown[] = [],
): Promise<T | undefined> {
  const resolved = (await cdp.send("DOM.resolveNode", { backendNodeId })) as {
    object?: { objectId?: string };
  };
  const objectId = resolved?.object?.objectId;
  if (!objectId) return undefined;
  try {
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    })) as { result?: { value?: T } };
    return res?.result?.value;
  } finally {
    await cdp.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

/** Validates params for extended actions before launching a browser context. */
export function validateExtendedAction(
  args: z.output<typeof browserTool.params>,
): ErrorInfo | undefined {
  if (args.action === "select") {
    if (!args.selector && !args.ref) {
      return {
        code: "missing_selector",
        message: "selector or ref: required to select",
      };
    }
    if (args.value === undefined) {
      return { code: "missing_value", message: "value: required to select" };
    }
  } else if (
    (args.action === "hover" ||
      args.action === "focus" ||
      args.action === "guide") &&
    !args.selector &&
    !args.ref
  ) {
    return {
      code: "missing_selector",
      message: `selector or ref: required to ${args.action}`,
    };
  } else if (args.action === "press" && !args.key) {
    return { code: "missing_key", message: "key: required to press" };
  } else if (
    args.action === "batch" &&
    (!args.steps || args.steps.length === 0)
  ) {
    return { code: "missing_steps", message: "steps: required to run a batch" };
  }
  return undefined;
}

/** Returns true when `drive()` should delegate this call to `runBrowserExtendedAction`. */
export function isExtendedAction(
  args: z.output<typeof browserTool.params>,
): boolean {
  if (
    args.action === "snapshot" ||
    args.action === "select" ||
    args.action === "hover" ||
    args.action === "focus" ||
    args.action === "press" ||
    args.action === "scroll" ||
    args.action === "wait" ||
    args.action === "guide"
  ) {
    return true;
  }
  if (args.action === "screenshot") return args.annotate === true;
  return (
    (args.action === "click" ||
      args.action === "type" ||
      args.action === "extract") &&
    args.ref !== undefined
  );
}

function errorOut(code: string, message: string): ToolOutput {
  return { status: "error", output: "", error: { code, message } };
}

function scrollDeltas(direction: ScrollDirection, amount: number) {
  const px = amount * SCROLL_STEP_PX;
  return direction === "down"
    ? { deltaX: 0, deltaY: px }
    : direction === "up"
      ? { deltaX: 0, deltaY: -px }
      : direction === "right"
        ? { deltaX: px, deltaY: 0 }
        : { deltaX: -px, deltaY: 0 };
}

function abortableWait(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function withLiveRef(
  ref: RefId,
  snapshotId: SnapshotId | undefined,
  ext: ExtendedActionContext,
  work: (cdp: BrowserCdpSession, live: VerifiedLiveRef) => Promise<ToolOutput>,
): Promise<ToolOutput> {
  return withCdp(ext.page, undefined, async (cdp) => {
    const live = await resolveLiveRef({
      page: ext.page,
      cdp,
      refStore: ext.refStore,
      scopeKey: ext.scopeKey,
      ref,
      ...(snapshotId !== undefined ? { snapshotId } : {}),
      ...(ext.redact ? { redact: ext.redact } : {}),
    });
    return live.ok ? work(cdp, live) : errorOut(live.code, live.message);
  });
}

/** Runs snapshot, ref-based actions, semantic actions, `guide`, and `screenshot` (`annotate: true`). */
export async function runBrowserExtendedAction(
  args: z.output<typeof browserTool.params>,
  ext: ExtendedActionContext,
  shotSuffix?: string,
): Promise<ToolOutput> {
  const { page, ctx, refStore, scopeKey, actionTimeoutMs, url, redact } = ext;
  if (ctx.signal.aborted) return { status: "cancelled", output: "" };
  if (url !== undefined) await page.goto(url, { timeout: actionTimeoutMs });

  try {
    switch (args.action) {
      case "snapshot": {
        const snap = await captureBrowserSnapshot({
          page,
          refStore,
          scopeKey,
          interactiveOnly: args.interactiveOnly ?? true,
          ...(args.maxRefs !== undefined ? { maxRefs: args.maxRefs } : {}),
          ...(redact ? { redact } : {}),
        });
        return { status: "ok", output: snap.text };
      }

      case "wait": {
        const ms = args.waitMs ?? DEFAULT_WAIT_MS;
        return (await abortableWait(ms, ctx.signal))
          ? { status: "ok", output: `waited ${ms}ms` }
          : { status: "cancelled", output: "" };
      }

      case "screenshot":
        return await runAnnotatedScreenshot({
          page,
          callId: ctx.callId,
          refStore,
          scopeKey,
          actionTimeoutMs,
          ...(args.interactiveOnly !== undefined
            ? { interactiveOnly: args.interactiveOnly }
            : {}),
          ...(args.maxRefs !== undefined ? { maxRefs: args.maxRefs } : {}),
          ...(redact ? { redact } : {}),
          ...(shotSuffix ? { shotSuffix } : {}),
        });

      case "guide":
        return await runGuideOverlay({
          page,
          callId: ctx.callId,
          refStore,
          scopeKey,
          actionTimeoutMs,
          ...(args.ref !== undefined ? { ref: args.ref } : {}),
          ...(args.snapshotId !== undefined
            ? { snapshotId: args.snapshotId }
            : {}),
          ...(args.selector !== undefined ? { selector: args.selector } : {}),
          ...(redact ? { redact } : {}),
          ...(shotSuffix ? { shotSuffix } : {}),
        });

      case "click": {
        const ref = args.ref;
        if (!ref) {
          return errorOut(
            "missing_selector",
            "selector or ref: required to click",
          );
        }
        return await withLiveRef(
          ref,
          args.snapshotId,
          ext,
          async (cdp, live) => {
            if (!live.bounds) return errorOut("stale_ref", STALE_REF_MSG);
            await cdpClickBounds(cdp, live.bounds);
            return {
              status: "ok",
              output: `clicked [${ref}] ${live.role}${live.name ? ` "${live.name}"` : ""}`,
            };
          },
        );
      }

      case "type": {
        const ref = args.ref;
        if (!ref) {
          return errorOut(
            "missing_selector",
            "selector or ref: required to type",
          );
        }
        if (!args.text)
          return errorOut("missing_text", "text: required to type");
        const text = args.text;
        return await withLiveRef(
          ref,
          args.snapshotId,
          ext,
          async (cdp, live) => {
            if (live.backendDOMNodeId !== undefined) {
              await cdp.send("DOM.focus", {
                backendNodeId: live.backendDOMNodeId,
              });
            } else if (live.bounds) {
              await cdpClickBounds(cdp, live.bounds);
            } else {
              return errorOut("stale_ref", STALE_REF_MSG);
            }
            await cdp.send("Input.insertText", { text });
            if (args.submit) await dispatchCdpKey(cdp, "Enter");
            return {
              status: "ok",
              output: `typed ${text.length} chars into [${ref}]${args.submit ? " and submitted" : ""}`,
            };
          },
        );
      }

      case "select": {
        if (args.value === undefined) {
          return errorOut("missing_value", "value: required to select");
        }
        const val = args.value;
        if (args.ref !== undefined) {
          const ref = args.ref;
          return await withLiveRef(
            ref,
            args.snapshotId,
            ext,
            async (cdp, live) => {
              if (live.backendDOMNodeId === undefined) {
                return errorOut("stale_ref", STALE_REF_MSG);
              }
              const ok = await cdpCallOnNode<boolean>(
                cdp,
                live.backendDOMNodeId,
                `function(t){if(!(this instanceof HTMLSelectElement))return false;for(const o of this.options){if(o.value===t||(o.textContent&&o.textContent.trim()===t)){this.value=o.value;this.dispatchEvent(new Event("input",{bubbles:true}));this.dispatchEvent(new Event("change",{bubbles:true}));return true}}return false}`,
                [val],
              );
              return ok
                ? { status: "ok", output: `selected option on [${ref}]` }
                : errorOut("option_not_found", `option not found on [${ref}]`);
            },
          );
        }
        if (!args.selector) {
          return errorOut(
            "missing_selector",
            "selector or ref: required to select",
          );
        }
        if (!page.selectOption) {
          return errorOut("unsupported", "browser: this browser cannot select");
        }
        await page.selectOption(args.selector, val, {
          timeout: actionTimeoutMs,
        });
        return { status: "ok", output: `selected option on ${args.selector}` };
      }

      case "hover":
        if (args.ref !== undefined) {
          const ref = args.ref;
          return await withLiveRef(
            ref,
            args.snapshotId,
            ext,
            async (cdp, live) => {
              if (!live.bounds) return errorOut("stale_ref", STALE_REF_MSG);
              const { x, y } = centerOf(live.bounds);
              await cdp.send("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x,
                y,
                buttons: 0,
              });
              return { status: "ok", output: `hovered [${ref}]` };
            },
          );
        }
        if (!args.selector) {
          return errorOut(
            "missing_selector",
            "selector or ref: required to hover",
          );
        }
        if (!page.hover) {
          return errorOut("unsupported", "browser: this browser cannot hover");
        }
        await page.hover(args.selector, { timeout: actionTimeoutMs });
        return { status: "ok", output: `hovered ${args.selector}` };

      case "focus":
        if (args.ref !== undefined) {
          const ref = args.ref;
          return await withLiveRef(
            ref,
            args.snapshotId,
            ext,
            async (cdp, live) => {
              if (live.backendDOMNodeId === undefined) {
                return errorOut("stale_ref", STALE_REF_MSG);
              }
              await cdp.send("DOM.focus", {
                backendNodeId: live.backendDOMNodeId,
              });
              return { status: "ok", output: `focused [${ref}]` };
            },
          );
        }
        if (!args.selector) {
          return errorOut(
            "missing_selector",
            "selector or ref: required to focus",
          );
        }
        if (!page.focus) {
          return errorOut("unsupported", "browser: this browser cannot focus");
        }
        await page.focus(args.selector, { timeout: actionTimeoutMs });
        return { status: "ok", output: `focused ${args.selector}` };

      case "press": {
        if (!args.key) return errorOut("missing_key", "key: required to press");
        const key = args.key;
        if (args.ref !== undefined) {
          const ref = args.ref;
          return await withLiveRef(
            ref,
            args.snapshotId,
            ext,
            async (cdp, live) => {
              if (live.backendDOMNodeId !== undefined) {
                await cdp.send("DOM.focus", {
                  backendNodeId: live.backendDOMNodeId,
                });
              }
              await dispatchCdpKey(cdp, key);
              return { status: "ok", output: `pressed ${key} on [${ref}]` };
            },
          );
        }
        if (args.selector !== undefined) {
          await page.press(args.selector, key, { timeout: actionTimeoutMs });
          return { status: "ok", output: `pressed ${key} on ${args.selector}` };
        }
        if (page.keyboardPress) {
          await page.keyboardPress(key);
          return { status: "ok", output: `pressed ${key}` };
        }
        return await withCdp(page, undefined, async (cdp) => {
          await dispatchCdpKey(cdp, key);
          return { status: "ok", output: `pressed ${key}` };
        });
      }

      case "scroll": {
        const direction: ScrollDirection = args.direction ?? "down";
        const amount = args.amount ?? 3;
        const { deltaX, deltaY } = scrollDeltas(direction, amount);
        if (args.ref !== undefined) {
          const ref = args.ref;
          return await withLiveRef(
            ref,
            args.snapshotId,
            ext,
            async (cdp, live) => {
              if (!live.bounds) return errorOut("stale_ref", STALE_REF_MSG);
              const { x, y } = centerOf(live.bounds);
              await cdp.send("Input.dispatchMouseEvent", {
                type: "mouseWheel",
                x,
                y,
                deltaX,
                deltaY,
              });
              return {
                status: "ok",
                output: `scrolled ${direction} (${amount}) on [${ref}]`,
              };
            },
          );
        }
        if (
          args.selector !== undefined &&
          page.boundingBox &&
          page.cdpSession
        ) {
          const box = await page.boundingBox(args.selector, {
            timeout: actionTimeoutMs,
          });
          if (box && isVisibleBounds(box)) {
            const { x, y } = centerOf(box);
            await withCdp(page, undefined, (cdp) =>
              cdp.send("Input.dispatchMouseEvent", {
                type: "mouseWheel",
                x,
                y,
                deltaX,
                deltaY,
              }),
            );
            return {
              status: "ok",
              output: `scrolled ${direction} (${amount}) on ${args.selector}`,
            };
          }
        }
        if (page.mouseWheel) {
          await page.mouseWheel(deltaX, deltaY);
          return { status: "ok", output: `scrolled ${direction} (${amount})` };
        }
        return await withCdp(page, undefined, async (cdp) => {
          const vp = await readViewport(page, cdp);
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: Math.round(vp.width / 2),
            y: Math.round(vp.height / 2),
            deltaX,
            deltaY,
          });
          return { status: "ok", output: `scrolled ${direction} (${amount})` };
        });
      }

      case "extract": {
        const ref = args.ref;
        if (!ref) {
          return errorOut("missing_selector", "ref: required to extract");
        }
        return await withLiveRef(
          ref,
          args.snapshotId,
          ext,
          async (cdp, live) => {
            if (live.isPassword) {
              return { status: "ok", output: "[password value redacted]" };
            }
            if (live.backendDOMNodeId === undefined) {
              return errorOut("stale_ref", STALE_REF_MSG);
            }
            const raw =
              (await cdpCallOnNode<string>(
                cdp,
                live.backendDOMNodeId,
                `function(){return typeof this.innerText==="string"?this.innerText:(this.textContent||"")}`,
              )) ?? "";
            const text = redact ? redact(raw) : raw;
            if (text.length <= MAX_EXTRACT_CHARS) {
              return { status: "ok", output: text };
            }
            return {
              status: "ok",
              output: `${text.slice(0, MAX_EXTRACT_CHARS)}\n[… ${text.length - MAX_EXTRACT_CHARS} characters left out …]`,
              truncated: true,
            };
          },
        );
      }

      default:
        return errorOut(
          "unsupported",
          `browser: unsupported action ${args.action}`,
        );
    }
  } catch (err) {
    if (ctx.signal.aborted) return { status: "cancelled", output: "" };
    if (err instanceof Error && err.message === "cdp_unsupported") {
      return errorOut(
        "unsupported",
        `browser: this browser cannot ${args.action}`,
      );
    }
    throw err;
  }
}

function checkStepUrl(raw: string): string | ErrorInfo {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { code: "bad_url", message: "url: not a URL" };
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:"
    ? parsed.href
    : { code: "bad_url", message: "url: http(s) only" };
}

function toExtendedArgs(
  step: BrowserBatchStep,
): Parameters<typeof runBrowserExtendedAction>[0] {
  return {
    action: step.action,
    ...(step.url !== undefined ? { url: step.url } : {}),
    ...(step.selector !== undefined ? { selector: step.selector } : {}),
    ...(step.ref !== undefined ? { ref: step.ref } : {}),
    ...(step.snapshotId !== undefined ? { snapshotId: step.snapshotId } : {}),
    ...(step.text !== undefined ? { text: step.text } : {}),
    submit: step.submit ?? false,
    ...(step.key !== undefined ? { key: step.key } : {}),
    ...(step.value !== undefined ? { value: step.value } : {}),
    ...(step.direction !== undefined ? { direction: step.direction } : {}),
    ...(step.amount !== undefined ? { amount: step.amount } : {}),
    ...(step.waitMs !== undefined ? { waitMs: step.waitMs } : {}),
    ...(step.annotate !== undefined ? { annotate: step.annotate } : {}),
    ...(step.interactiveOnly !== undefined
      ? { interactiveOnly: step.interactiveOnly }
      : {}),
    ...(step.maxRefs !== undefined ? { maxRefs: step.maxRefs } : {}),
    headless: true,
    browser: "auto",
  };
}

function summarizeStepOutput(step: BrowserBatchStep, out: ToolOutput): string {
  if (step.action === "type") {
    const count = step.text?.length ?? 0;
    const target = step.ref ? `[${step.ref}]` : (step.selector ?? "element");
    return `typed ${count} chars into ${target}${step.submit ? " and submitted" : ""}`;
  }
  if (step.action === "snapshot") {
    return out.output.split("\n")[0] ?? "snapshot captured";
  }
  return out.output;
}

async function runSingleStep(
  step: BrowserBatchStep,
  stepNum: number,
  opts: RunBatchOptions,
): Promise<ToolOutput> {
  const { page, ctx, refStore, scopeKey, actionTimeoutMs, redact } = opts;
  const ext: ExtendedActionContext = {
    page,
    ctx,
    refStore,
    scopeKey,
    actionTimeoutMs,
    ...(redact ? { redact } : {}),
  };
  switch (step.action) {
    case "navigate": {
      if (!step.url)
        return errorOut("missing_url", "url: required to navigate");
      const checked = checkStepUrl(step.url);
      if (typeof checked !== "string")
        return errorOut(checked.code, checked.message);
      await page.goto(checked, { timeout: actionTimeoutMs });
      const title = await page.title().catch(() => "");
      return { status: "ok", output: `opened ${page.url()} — ${title}` };
    }
    case "click":
      if (step.ref !== undefined) {
        return runBrowserExtendedAction(
          toExtendedArgs(step),
          ext,
          `step-${stepNum}`,
        );
      }
      if (!step.selector) {
        return errorOut(
          "missing_selector",
          "selector or ref: required to click",
        );
      }
      await page.click(step.selector, { timeout: actionTimeoutMs });
      return { status: "ok", output: `clicked ${step.selector}` };
    case "type":
      if (!step.text) return errorOut("missing_text", "text: required to type");
      if (step.ref !== undefined) {
        return runBrowserExtendedAction(
          toExtendedArgs(step),
          ext,
          `step-${stepNum}`,
        );
      }
      if (!step.selector) {
        return errorOut(
          "missing_selector",
          "selector or ref: required to type",
        );
      }
      await page.fill(step.selector, step.text, { timeout: actionTimeoutMs });
      if (step.submit) {
        await page.press(step.selector, "Enter", { timeout: actionTimeoutMs });
      }
      return {
        status: "ok",
        output: `typed ${step.text.length} chars into ${step.selector}${step.submit ? " and submitted" : ""}`,
      };
    case "screenshot": {
      if (step.annotate === true) {
        return runBrowserExtendedAction(
          toExtendedArgs(step),
          ext,
          `step-${stepNum}`,
        );
      }
      const shot = shotFileFor(ctx.callId, `step-${stepNum}`);
      await mkdir(shot.dir, { recursive: true });
      await page.screenshot({ path: shot.file, timeout: actionTimeoutMs });
      const bytes = (await stat(shot.file)).size;
      return {
        status: "ok",
        output: `screenshot saved to ${shot.file} (${bytes} bytes)`,
        images: [
          { path: shot.file, mediaType: "image/png", name: "screenshot.png" },
        ],
      };
    }
    default:
      return runBrowserExtendedAction(
        toExtendedArgs(step),
        ext,
        `step-${stepNum}`,
      );
  }
}

/**
 * Runs 1..8 browser actions sequentially with abort, error, and cross-origin guards,
 * returning per-step summaries and a post-batch structural snapshot diff.
 */
export async function runBrowserBatch(
  opts: RunBatchOptions,
): Promise<ToolOutput> {
  const { page, ctx, refStore, scopeKey, steps, actionTimeoutMs, url, redact } =
    opts;

  if (steps.length === 0 || steps.length > MAX_BATCH_STEPS) {
    return errorOut(
      "invalid_batch",
      `batch requires between 1 and ${MAX_BATCH_STEPS} steps`,
    );
  }
  for (const step of steps) {
    if (!ALLOWED_BATCH_ACTIONS.has(step.action)) {
      return errorOut(
        "disallowed_batch_action",
        `action ${String(step.action)} is not allowed inside batch`,
      );
    }
  }
  if (ctx.signal.aborted) return { status: "cancelled", output: "" };
  if (url !== undefined) await page.goto(url, { timeout: actionTimeoutMs });

  const beforeSnapshot = refStore.getLatest(scopeKey);
  let expectedOrigin = originOf(page.url());
  const lines: string[] = [];
  let lastImages: ToolImage[] | undefined;
  let lastAction: BrowserBatchAction | undefined;
  let lastAnnotated = false;

  for (let i = 0; i < steps.length; i++) {
    if (ctx.signal.aborted) {
      lines.push(`aborted before step ${i + 1}`);
      return { status: "cancelled", output: lines.join("\n") };
    }
    const step = steps[i] as BrowserBatchStep;
    const stepNum = i + 1;
    let out: ToolOutput;
    try {
      out = await runSingleStep(step, stepNum, opts);
    } catch (err) {
      if (ctx.signal.aborted) {
        lines.push(`aborted during step ${stepNum} (${step.action})`);
        return { status: "cancelled", output: lines.join("\n") };
      }
      const message =
        err instanceof Error ? err.message : "browser: the action failed";
      const error: ErrorInfo = /timeout/i.test(message.split("\n")[0] ?? "")
        ? {
            code: "action_timeout",
            message: "browser: the page did not respond in time",
          }
        : { code: "action_failed", message: "browser: the action failed" };
      lines.push(`step ${stepNum} (${step.action}): error (${error.code})`);
      return { status: "error", output: lines.join("\n"), error };
    }

    if (out.status === "cancelled") {
      lines.push(`aborted during step ${stepNum} (${step.action})`);
      return { status: "cancelled", output: lines.join("\n") };
    }
    if (out.status === "error") {
      const error = out.error ?? {
        code: "action_failed",
        message: "browser: the action failed",
      };
      lines.push(
        `step ${stepNum} (${step.action}): error (${error.code}: ${error.message})`,
      );
      return { status: "error", output: lines.join("\n"), error };
    }

    const currentOrigin = originOf(page.url());
    if (step.action === "navigate") {
      expectedOrigin = currentOrigin;
    } else if (
      expectedOrigin !== undefined &&
      currentOrigin !== undefined &&
      currentOrigin !== expectedOrigin
    ) {
      const error: ErrorInfo = {
        code: "origin_mismatch",
        message: `batch stopped at step ${stepNum} (${step.action}): unexpected cross-origin navigation from ${expectedOrigin} to ${currentOrigin}`,
      };
      lines.push(
        `step ${stepNum} (${step.action}): stopped (origin_mismatch: ${expectedOrigin} -> ${currentOrigin})`,
      );
      return { status: "error", output: lines.join("\n"), error };
    } else if (expectedOrigin === undefined && currentOrigin !== undefined) {
      expectedOrigin = currentOrigin;
    }

    lines.push(
      `step ${stepNum} (${step.action}): ${summarizeStepOutput(step, out)}`,
    );
    lastImages = out.images;
    lastAction = step.action;
    lastAnnotated = step.action === "screenshot" && step.annotate === true;
  }

  let afterSnapshot =
    lastAction === "snapshot" || lastAnnotated
      ? refStore.getLatest(scopeKey)
      : undefined;
  if (afterSnapshot === undefined && page.cdpSession !== undefined) {
    try {
      const post = await captureBrowserSnapshot({
        page,
        refStore,
        scopeKey,
        interactiveOnly: true,
        ...(redact ? { redact } : {}),
      });
      afterSnapshot = post.record;
    } catch {
      // Best-effort post-batch diff.
    }
  }
  if (afterSnapshot !== undefined) {
    const diff = diffSnapshots(beforeSnapshot, afterSnapshot);
    lines.push(`batch diff (${afterSnapshot.snapshotId}): ${diff.summary}`);
  }

  return {
    status: "ok",
    output: lines.join("\n"),
    ...(lastImages && lastImages.length > 0 ? { images: lastImages } : {}),
  };
}
