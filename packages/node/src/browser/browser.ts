/**
 * The `browser` tool (N-10): drives a web browser on the device with Playwright,
 * streaming progress to the Hub as it goes.
 *
 * - **Which browser:** installed Chrome (`channel: "chrome"`) then Edge
 *   (`"msedge"`) by default — no download, the user's own browser stays
 *   untouched (a persistent context never opens the real profile). An explicit
 *   `browser: "chromium"` uses Playwright's downloaded Chromium instead, which
 *   the operator installs once with `playwright install chromium`.
 * - **Profiles:** one persistent profile per bot and `profile` name, under the node's
 *   browser-profiles directory (`<profilesDir>/<bot>/<profile>`), so logins and cookies
 *   survive across calls but never mix between bots (T8.07, SEC-32). The bot is the one
 *   the Hub asserted in the call (`ctx.bot`), never a model argument; a call that names
 *   no bot gets no profile and is refused.
 *   Names are caller-chosen slugs inside the bot's own directory.
 * - **One call, one context:** each call opens a persistent context on its
 *   profile dir and closes it afterwards. Calls on the same profile serialize
 *   on a lock: Chromium refuses a second writer on one profile directory.
 * - **Downloads are quarantined** (T8.07, SEC-32): a page's downloads land in a
 *   fresh private temp directory per call, never in the user's `Downloads` and
 *   never inside the profile they were fetched from; it is removed after the call.
 * - **Actions:** navigate, click, type (optionally submitting with Enter),
 *   extract (rendered text, capped) and screenshot (saved to a file; the path
 *   comes back — bytes travel later through the H-44 vision bridge and render
 *   later in U-23).
 * - URLs are http(s) only: `file:`, `javascript:`, `data:` and friends are
 *   refused before anything launches.
 * - stdin is not a thing here; a call ends on the action, the Hub's timeout,
 *   or a cancel, which closes the page and context first.
 * - **`desktop: true`** (RD-04): the same actions in the desktop box's own Chromium, over
 *   CDP (`desktop-box/browser.ts`), so the person sees the bot's tab when they open the
 *   desktop. The bot keeps one tab of its own there between calls (the person's tabs are
 *   theirs), the call disconnects instead of closing anything, and downloads stay in the
 *   box. The live-origin checks are the same code on the same Playwright page. RD-06: an
 *   `ask_person` here hands over the *desktop* (RD-05's Open desktop card and its fixed
 *   sentences), not RD-01's page screencast.
 */
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { DesktopBoxId, ErrorInfo } from "@bokybot/protocol";
import {
  DESKTOP_HELP_DONE,
  DESKTOP_HELP_TIMEOUT,
  sandboxDesktopBoxId,
} from "@bokybot/protocol";
import type { z } from "zod";
import { RefStore } from "../a11y/index.ts";
import {
  type DesktopHandoffResult,
  waitForDesktopHandoff,
} from "../desktop-box/handoff.ts";
import { confinementFor, type PathContext } from "../files/paths.ts";
import type { Node } from "../node.ts";
import type { ToolContext, ToolOutput } from "../registry.ts";
import { type AskPersonResult, askPerson } from "./ask-person.ts";
import {
  isExtendedAction,
  runBrowserBatch,
  runBrowserExtendedAction,
  validateExtendedAction,
} from "./batch.ts";
import {
  type CardFillOutcome,
  cardNumberGroupings,
  type FillCardOptions,
  fillCard,
  shortCardValues,
} from "./card.ts";
import { checkHttpUrl } from "./cdp-actions.ts";
import {
  type BrowserChoice,
  browserTool,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_BROWSER_TIMEOUT_MS,
  DEFAULT_PASSKEY_WAIT_MS,
  MAX_EXTRACT_CHARS,
  PROFILE_RE,
} from "./def.ts";
import {
  type FillLoginOptions,
  type FillOutcome,
  type FillTotpOptions,
  fillLogin,
  fillTotp,
} from "./login.ts";
import {
  type RegisterPasskeyOptions,
  type RegisterPasskeyOutcome,
  registerPasskey,
  type SignInPasskeyOptions,
  type SignInPasskeyOutcome,
  signInPasskey,
} from "./passkey.ts";
import {
  adaptPageSnapshot,
  type BrowserSnapshotCapabilities,
} from "./snapshot.ts";
import {
  type CdpSession,
  createCdpTakeover,
  type TakeoverDriver,
} from "./takeover.ts";

// The spec lives in def.ts so the Hub can read it without loading Playwright (I-01).
export * from "./def.ts";

export interface BrowserToolOptions {
  /** Default: the OS home directory (profiles live under it). */
  home?: string;
  /** Where profile directories live. Default: `<home>/.bokybot/browser-profiles`. */
  profilesDir?: string;
  /** Launches a persistent context. Default: Playwright. */
  launch?: BrowserLauncher;
  /** Per-action Playwright timeout. Default 30 s. */
  actionTimeoutMs?: number;
  /**
   * SV-08: how long a passkey registration waits for the page to create the credential, and
   * a sign-in for the assertion. Bounded and injectable, so a test does not wait a minute
   * for a timeout it is checking.
   */
  passkeyWaitMs?: number;
  /**
   * RD-04: the desktop box's browser, for `desktop: true`. Absent on a node without the
   * desktop extension; such a call then says so instead of using the node's own browser.
   */
  desktop?: DesktopBrowser;
  refStore?: RefStore;
  redact?: (text: string) => string;
  /** Platform for sandbox scratch confinement resolution. */
  platform?: NodeJS.Platform;
  /** Protected node credential paths for sandbox scratch confinement checks. */
  protectedPaths?: readonly string[];
  /** Strict descendants of protected paths carved out for workspaces. */
  allowedSubpaths?: readonly string[];
}

/** RD-04: a desktop-box failure the bot can act on, already in fixed words. */
export class DesktopBrowserError extends Error {
  constructor(readonly info: ErrorInfo) {
    super(info.message);
    this.name = "DesktopBrowserError";
  }
}

/**
 * RD-06: what an `ask_person` in the box needs from the box the browser is in — the same
 * hand-off the `desktop` tool runs (RD-05). `boxId` names the box `open` connected to, so
 * the card opens the box whose window the bot's tab is in; `hold` is RD-05's rule that the
 * idle sweep may not stop the box while the person has it. Implemented by `createBoxBrowser`
 * (the only real one); the fakes answer with their own box.
 */
export interface DesktopBoxHandoff {
  /** The box the last `open` picked, once it has picked one. */
  boxId(): DesktopBoxId | undefined;
  /** The idle-exempt hold around the wait: on before the ask, off on every way out. */
  hold(boxId: DesktopBoxId, active: boolean): void;
}

/**
 * RD-04: connects to the desktop box's own browser and returns a context on the bot's tab
 * there. Throws `DesktopBrowserError` with a rule-only message when it can't.
 */
export interface DesktopBrowser {
  open(options: {
    timeoutMs: number;
    signal: AbortSignal;
    sandbox?: {
      boxId: DesktopBoxId;
      workDir: string;
      publicOrigin?: string | undefined;
    };
  }): Promise<BrowserContext>;
  /** RD-06: the box a hand-off from the bot's tab hands over, and its idle hold. */
  handoff: DesktopBoxHandoff;
}

/** A page behind the narrow interface the tool drives. */
export interface BrowserPage extends BrowserSnapshotCapabilities {
  goto(url: string, options: { timeout: number }): Promise<void>;
  click(selector: string, options: { timeout: number }): Promise<void>;
  fill(
    selector: string,
    text: string,
    options: { timeout: number },
  ): Promise<void>;
  press(
    selector: string,
    key: string,
    options: { timeout: number },
  ): Promise<void>;
  innerText(selector: string, options: { timeout: number }): Promise<string>;
  title(): Promise<string>;
  url(): string;
  screenshot(options: { path: string; timeout: number }): Promise<void>;
  close(): Promise<void>;
  /**
   * SV-06: fill a login or a one-time code. Optional because a fake page (and a launch a
   * test injects) need not implement them; the action then fails with `unsupported`.
   */
  fillLogin?(options: FillLoginOptions): Promise<FillOutcome>;
  fillTotp?(options: FillTotpOptions): Promise<FillOutcome>;
  /**
   * SV-08: a CDP virtual authenticator. Optional for the same reason: a fake page without
   * one says `unsupported` instead of pretending a passkey was made.
   */
  registerPasskey?(
    options: RegisterPasskeyOptions,
  ): Promise<RegisterPasskeyOutcome>;
  signInPasskey?(options: SignInPasskeyOptions): Promise<SignInPasskeyOutcome>;
  /** SV-07: fill a payment card. Optional like the login actions. */
  fillCard?(options: FillCardOptions): Promise<CardFillOutcome>;
  /**
   * RD-01: a CDP session for the live view (`ask_person`). Optional: a fake page without
   * one answers `unsupported` instead of pretending a person could take over.
   */
  takeover?(): Promise<TakeoverDriver>;
}

/** A persistent context: its storage outlives the call. */
export interface BrowserContext {
  newPage(): Promise<BrowserPage>;
  close(): Promise<void>;
  /**
   * RD-04: a cancel, as opposed to the call's normal end. A context whose `close` keeps
   * something open (the desktop box's tab) tears it down here, so whatever action is still
   * pending in it stops rather than finishing after the run was stopped. Idempotent, and
   * `close` after it is a no-op.
   */
  cancel?(): Promise<void>;
  /** Desktop box id when connected to a desktop box browser (avoids cross-bot races). */
  boxId?: DesktopBoxId | undefined;
}

/** How long a cancel waits for the box's tab to close before it disconnects anyway. */
const CANCEL_CLOSE_MS = 2_000;

export interface LaunchOptions {
  profileDir: string;
  headless: boolean;
  browser: BrowserChoice;
  timeoutMs: number;
  /**
   * Where a page's downloads land: one directory per call, owned by this node
   * (T8.07, SEC-32). Never the browser's own default (the user's `Downloads`),
   * and never inside the profile, where a page could otherwise write next to its
   * own cookies and restored sessions.
   */
  downloadsDir: string;
}

/** Opens a persistent context on `profileDir`. Must serialize callers itself. */
export type BrowserLauncher = (
  options: LaunchOptions,
) => Promise<BrowserContext>;

async function defaultLaunch(options: LaunchOptions): Promise<BrowserContext> {
  const channels =
    options.browser === "auto"
      ? ["chrome", "msedge"]
      : options.browser === "chromium"
        ? [undefined]
        : [options.browser === "edge" ? "msedge" : "chrome"];
  // Loaded on first use, not at start: the compiled node (D-11) leaves Playwright out, so a
  // device without it still runs every other tool, and this one says what's missing.
  let chromium: typeof import("playwright").chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    throw new Error(
      "the browser tool needs Playwright on this device: npm install -g playwright",
    );
  }
  let lastError: unknown;
  for (const channel of channels) {
    try {
      const context = await chromium.launchPersistentContext(
        options.profileDir,
        {
          ...(channel ? { channel } : {}),
          headless: options.headless,
          timeout: options.timeoutMs,
          // Downloads are quarantined in the node's own directory rather than the
          // browser's default: the user's own files stay out of a page's reach.
          acceptDownloads: true,
          downloadsPath: options.downloadsDir,
          // The user's real profile is never touched: this directory is ours.
          args: ["--no-first-run"],
        },
      );
      return adaptContext(context);
    } catch (e) {
      // A missing browser is the expected miss; anything else is the answer.
      if (!isMissingBrowser(e) || channel === channels[channels.length - 1]) {
        throw e;
      }
      lastError = e;
    }
  }
  throw lastError ?? new Error("no usable browser");
}

/** Playwright's "not installed" errors, which mean try the next candidate. */
function isMissingBrowser(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return /is not found|doesn't exist|not installed|could not find/i.test(
    message.split("\n")[0] ?? "",
  );
}

/** Wraps a Playwright context; exported so a fixture test can drive the real actions. */
export function adaptContext(
  context: import("playwright").BrowserContext,
): BrowserContext {
  return {
    newPage: async () => adaptPage(await context.newPage()),
    close: () => context.close(),
  };
}

/** Wraps a Playwright page; exported so a fixture test can drive the real actions. */
export function adaptPage(page: import("playwright").Page): BrowserPage {
  return {
    goto: (url, options) => page.goto(url, options).then(() => {}),
    click: (selector, options) => page.click(selector, options).then(() => {}),
    fill: (selector, text, options) =>
      page.fill(selector, text, options).then(() => {}),
    press: (selector, key, options) =>
      page.press(selector, key, options).then(() => {}),
    innerText: (selector, options) => page.innerText(selector, options),
    title: () => page.title(),
    url: () => page.url(),
    screenshot: (options) => page.screenshot(options).then(() => {}),
    close: () => page.close(),
    fillLogin: (options) => fillLogin(page, options),
    fillTotp: (options) => fillTotp(page, options),
    registerPasskey: (options) => registerPasskey(page, options),
    signInPasskey: (options) => signInPasskey(page, options),
    fillCard: (options) => fillCard(page, options),
    ...adaptPageSnapshot(page),
    // RD-01: Chrome's own screencast and input events, over the page's CDP session. Not
    // loaded until a person actually takes over, so a normal call never pays for it.
    takeover: async () => {
      const cdp = await page.context().newCDPSession(page);
      return createCdpTakeover(cdp as unknown as CdpSession, () =>
        page.evaluate(() => ({
          width: window.innerWidth,
          height: window.innerHeight,
        })),
      );
    },
  };
}

/** Where the bot's tab in the box is remembered between calls (RD-04). */
export interface BoxTab {
  /** The CDP target id of the bot's tab from an earlier call, if any. */
  tabId: string | undefined;
  /** Called with the tab's id when the bot gets a new one. */
  onTab(tabId: string): void;
  /** Ends the transport once Playwright has disconnected. */
  release(): Promise<void>;
}

/**
 * RD-04: a CDP-connected desktop-box browser as the tool's context. `newPage` finds the
 * bot's own tab (by its CDP target id, kept by the caller) or opens one, and brings it to
 * the front so a person opening the desktop sees what the bot is doing. On a normal end
 * neither the page's `close` nor the context's closes anything the person can see: the tab
 * stays, and `close` only disconnects Playwright and the bridge.
 *
 * A cancel is different (Sol's review of #525): an action still waiting in the tab (a click
 * on a Pay button that isn't there yet) must not finish after the run was stopped. `cancel`
 * closes the bot's tab, which fails whatever is pending in it, then disconnects Playwright
 * and the bridge, so no further input can reach the box from this call.
 */
export function adaptBoxBrowser(
  browser: import("playwright").Browser,
  tab: BoxTab,
): BrowserContext {
  let current: import("playwright").Page | undefined;
  // One teardown, shared: a `close` that lands while a cancel is still closing the tab
  // waits for it, so the call never returns before its connection is gone.
  let ending: Promise<void> | undefined;
  let cancelling: Promise<void> | undefined;
  const disconnect = (): Promise<void> =>
    (ending ??= (async () => {
      await browser.close().catch(() => {});
      await tab.release().catch(() => {});
    })());
  return {
    newPage: async () => {
      if (ending !== undefined || cancelling !== undefined) {
        throw new DesktopBrowserError({
          code: "cancelled",
          message: "browser: cancelled",
        });
      }
      const context = browser.contexts()[0];
      if (context === undefined) {
        throw new DesktopBrowserError({
          code: "browser_unreachable",
          message: "browser: the desktop box's browser has no window",
        });
      }
      const targetIdOf = async (
        page: import("playwright").Page,
      ): Promise<string | undefined> => {
        const session = await context.newCDPSession(page);
        try {
          const info = (await session.send("Target.getTargetInfo")) as {
            targetInfo?: { targetId?: string };
          };
          return info.targetInfo?.targetId;
        } finally {
          await session.detach().catch(() => {});
        }
      };
      const pages = context.pages();
      let page: import("playwright").Page | undefined;
      if (tab.tabId !== undefined) {
        for (const candidate of pages) {
          const id = await targetIdOf(candidate).catch(() => undefined);
          if (id === tab.tabId) {
            page = candidate;
            break;
          }
        }
      }
      if (page === undefined) {
        // A browser the node just started opened one blank tab: that one is the bot's.
        // Otherwise a fresh tab, so a page the person has open is never taken over.
        const blank =
          tab.tabId === undefined && pages.length === 1 ? pages[0] : undefined;
        page =
          blank !== undefined && blank.url() === "about:blank"
            ? blank
            : await context.newPage();
        const id = await targetIdOf(page).catch(() => undefined);
        if (id !== undefined) tab.onTab(id);
      }
      current = page;
      await page.bringToFront().catch(() => {});
      // The tab is the person's to see: the call's normal end leaves it open. A cancel goes
      // through the context's `cancel`, which closes it.
      return { ...adaptPage(page), close: async () => {} };
    },
    close: () => cancelling ?? disconnect(),
    cancel: () =>
      (cancelling ??= (async () => {
        const page = current;
        current = undefined;
        if (page !== undefined && ending === undefined) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            page.close({ runBeforeUnload: false }).catch(() => {}),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, CANCEL_CLOSE_MS);
            }),
          ]);
          clearTimeout(timer);
        }
        await disconnect();
      })()),
  };
}

interface ShotPaths {
  dir: string;
  file: string;
}

function shotPath(callId: string): ShotPaths {
  // Screenshots land outside any profile or workdir: they are call outputs, and
  // the OS reclaims temp. U-23 renders them; H-44 reads them as bytes.
  const dir = join(tmpdir(), "bokybot-browser");
  const safe = callId.replace(/[^A-Za-z0-9_-]/g, "_");
  return { dir, file: join(dir, `${safe}.png`) };
}

/** One serialization lock per profile directory, per node process. */
const profileLocks = new Map<string, Promise<void>>();

/**
 * RD-01: profiles a person is driving right now. A bot's own call on one is refused rather
 * than queued, so an injected run cannot fight the person for the page.
 */
const drivingProfiles = new Set<string>();

function withProfileLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const previous = profileLocks.get(dir) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  profileLocks.set(
    dir,
    previous.then(() => mine),
  );
  return previous.then(work).finally(release);
}

export function registerBrowserTool(
  node: Node,
  options: BrowserToolOptions = {},
): void {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const protectedPaths = options.protectedPaths ?? [];
  const allowedSubpaths = options.allowedSubpaths ?? [];
  const profilesDir =
    options.profilesDir ?? join(home, ".bokybot", "browser-profiles");
  const launch = options.launch ?? defaultLaunch;
  const actionTimeoutMs = options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
  const passkeyWaitMs = options.passkeyWaitMs ?? DEFAULT_PASSKEY_WAIT_MS;
  const refStore = options.refStore ?? new RefStore();
  node.registerTool(browserTool, (args, ctx) =>
    runBrowser(args, ctx, {
      home,
      platform,
      protectedPaths,
      allowedSubpaths,
      profilesDir,
      launch,
      actionTimeoutMs,
      passkeyWaitMs,
      refStore,
      ...(options.redact ? { redact: options.redact } : {}),
      ...(options.desktop ? { desktop: options.desktop } : {}),
    }),
  );
}

interface RunDeps {
  home: string;
  platform: NodeJS.Platform;
  protectedPaths: readonly string[];
  allowedSubpaths: readonly string[];
  profilesDir: string;
  launch: BrowserLauncher;
  actionTimeoutMs: number;
  passkeyWaitMs: number;
  refStore: RefStore;
  redact?: (text: string) => string;
  desktop?: DesktopBrowser;
}

/** RD-04: every desktop-box call shares the box's one browser, so they take turns. */
const DESKTOP_LOCK = "\u0000desktop-box";

function fail(error: ErrorInfo): Promise<ToolOutput> {
  return Promise.resolve({ status: "error", output: "", error });
}

function checkUrl(raw: string): string | ErrorInfo {
  return checkHttpUrl(raw);
}

async function runBrowser(
  args: z.output<typeof browserTool.params>,
  ctx: ToolContext,
  deps: RunDeps,
): Promise<ToolOutput> {
  const profile = args.profile ?? "default";
  if (!PROFILE_RE.test(profile)) {
    return fail({
      code: "bad_profile",
      message: "profile: lowercase letters, digits and hyphens",
    });
  }
  // T8.07, SEC-32: a profile belongs to a bot, and the bot is the one the Hub asserted
  // in the call, never one the model picked. Without it there is no profile to open, so
  // the call is refused rather than run in a profile two bots would share.
  const bot = ctx.bot;
  if (!bot) {
    return fail({
      code: "no_bot",
      message: "browser: the call names no bot, so it gets no profile",
    });
  }
  const needsSelector = args.action === "click" || args.action === "type";
  if (needsSelector && !args.selector && !args.ref) {
    return fail({
      code: "missing_selector",
      message: `selector: required to ${args.action}`,
    });
  }
  const extendedErr = validateExtendedAction(args);
  if (extendedErr !== undefined) return fail(extendedErr);
  if (args.action === "type" && !args.text) {
    return fail({ code: "missing_text", message: "text: required to type" });
  }
  if (args.action === "ask_person" && !args.reason) {
    return fail({
      code: "missing_reason",
      message: "reason: required to ask a person",
    });
  }
  if (args.action === "fill_login" || args.action === "fill_totp") {
    if (args.sites === undefined || args.sites.length === 0) {
      return fail({
        code: "missing_sites",
        message: "sites: required to fill a login",
      });
    }
  }
  if (
    args.action === "fill_login" &&
    args.username === undefined &&
    args.password === undefined
  ) {
    return fail({
      code: "missing_login",
      message: "username or password: required to fill a login",
    });
  }
  if (args.action === "fill_totp" && args.code === undefined) {
    return fail({
      code: "missing_code",
      message: "code: required to fill a TOTP",
    });
  }
  if (args.action === "fill_card") {
    if (args.origin === undefined) {
      return fail({
        code: "missing_origin",
        message: "origin: required to fill a card",
      });
    }
    if (
      args.number === undefined ||
      args.expMonth === undefined ||
      args.expYear === undefined
    ) {
      return fail({
        code: "missing_card",
        message: "number, expMonth and expYear: required to fill a card",
      });
    }
  }
  let url: string | undefined;
  if (args.url !== undefined) {
    const checked = checkUrl(args.url);
    if (typeof checked !== "string") return fail(checked);
    url = checked;
  } else if (args.action === "navigate") {
    return fail({ code: "missing_url", message: "url: required to navigate" });
  }
  if (args.action === "passkey_register") {
    if (url === undefined) {
      return fail({
        code: "missing_url",
        message: "url: required to register",
      });
    }
    if (args.rpId === undefined) {
      return fail({
        code: "missing_rp_id",
        message: "rpId: required to register a passkey",
      });
    }
  }
  if (args.action === "passkey_sign_in") {
    if (args.rpId === undefined) {
      return fail({
        code: "missing_rp_id",
        message: "rpId: required to sign in with a passkey",
      });
    }
    if (args.credential === undefined) {
      return fail({
        code: "missing_credential",
        message: "credential: required to sign in with a passkey",
      });
    }
  }

  if (args.desktop === true || ctx.sandbox !== undefined) {
    return runInDesktop(args, ctx, deps, url);
  }

  const profileDir = resolve(deps.profilesDir, bot, profile);
  // Backstop: the bot id and the profile name cannot carry separators (a bot id is
  // `bot_…`, PROFILE_RE covers the name), so this never fires on valid input. The
  // separator is platform-native: `/` breaks Windows.
  if (
    profileDir !== deps.profilesDir &&
    !profileDir.startsWith(deps.profilesDir + sep)
  ) {
    return fail({
      code: "bad_profile",
      message: "profile: stays in its directory",
    });
  }

  // RD-01: one page is being driven by a person. The bot's own browser calls on the same
  // profile wait nowhere and are refused at once with a rule it can report, instead of
  // queueing behind a 10-minute handover. Kept node-side: a Hub cannot talk it away.
  if (drivingProfiles.has(profileDir)) {
    return fail({
      code: "person_driving",
      message:
        args.action === "ask_person"
          ? "paused: a person is already driving this page"
          : "paused: the person is driving",
    });
  }
  if (args.action === "ask_person") drivingProfiles.add(profileDir);

  const work = withProfileLock(profileDir, async () => {
    let quarantine: string | undefined;
    try {
      let context: BrowserContext;
      try {
        // mkdtemp, not a fixed name: a fresh 0700 directory no other local user can
        // pre-create, link or read, and no call shares with another.
        quarantine = await mkdtemp(join(tmpdir(), "bokybot-downloads-"));
        context = await deps.launch({
          profileDir,
          headless: args.headless,
          browser: args.browser,
          timeoutMs: args.timeoutMs ?? DEFAULT_BROWSER_TIMEOUT_MS,
          downloadsDir: quarantine,
        });
      } catch (e) {
        return {
          status: "error",
          output: "",
          error: browserLaunchError(e),
        } satisfies ToolOutput;
      }
      try {
        return await drive(
          args,
          ctx,
          context,
          url,
          deps,
          `browser:${bot}:${profile}`,
        );
      } finally {
        await context.close().catch(() => {});
      }
    } finally {
      // Best-effort reclaim (SEC-32 review): the quarantine holds page-written,
      // attacker-influenced bytes. Screenshots are left alone: H-44 reads them after
      // the call.
      if (quarantine !== undefined) {
        await rm(quarantine, { recursive: true, force: true }).catch(() => {});
      }
    }
  });
  if (args.action !== "ask_person") return work;
  // Cleared however the handover ended (Done, Cancel, expiry, a throw), so a browser
  // session never stays paused after its person is gone.
  return work.finally(() => {
    drivingProfiles.delete(profileDir);
  });
}

/**
 * RD-04: the same actions in the desktop box's browser. The bot's per-profile directories
 * don't apply (the box has one profile, the person's), nor does the downloads quarantine
 * (a download stays inside the box's volume, never on the node's disk).
 *
 * RD-06: `ask_person` here is RD-05's hand-off, not RD-01's screencast — the person opens
 * the box (the chat's Open desktop card) and works the page in the bot's own tab, so the
 * result is the desktop tool's fixed sentence and never anything the person typed.
 */
async function resolveSandboxBoxTarget(
  sandbox: NonNullable<ToolContext["sandbox"]>,
  deps: RunDeps,
): Promise<
  | {
      ok: true;
      target: {
        boxId: DesktopBoxId;
        workDir: string;
        publicOrigin?: string | undefined;
      };
    }
  | { ok: false; result: ToolOutput }
> {
  const protectedReal = deps.protectedPaths.map((entry) => {
    try {
      return realpathSync(entry);
    } catch {
      return entry;
    }
  });
  const pathCtx: PathContext = {
    home: deps.home,
    platform: deps.platform,
    pid: process.pid,
    protectedPaths: deps.protectedPaths,
    allowedSubpaths: deps.allowedSubpaths,
  };
  const confined = await confinementFor(
    { ...sandbox, roots: [] },
    pathCtx,
    protectedReal,
  );
  if ("code" in confined) {
    return {
      ok: false,
      result: { status: "error", output: "", error: confined },
    };
  }
  const boxId = await sandboxDesktopBoxId(sandbox.bot, sandbox.user);
  return {
    ok: true,
    target: {
      boxId,
      workDir: confined.roots[0].path,
      ...(sandbox.publicOrigin !== undefined
        ? { publicOrigin: sandbox.publicOrigin }
        : {}),
    },
  };
}

async function runInDesktop(
  args: z.output<typeof browserTool.params>,
  ctx: ToolContext,
  deps: RunDeps,
  url: string | undefined,
): Promise<ToolOutput> {
  let sandboxTarget:
    | {
        boxId: DesktopBoxId;
        workDir: string;
        publicOrigin?: string | undefined;
      }
    | undefined;
  if (ctx.sandbox !== undefined) {
    const resolved = await resolveSandboxBoxTarget(ctx.sandbox, deps);
    if (!resolved.ok) return resolved.result;
    sandboxTarget = resolved.target;
  }
  if (args.action === "ask_person") {
    return askPersonInBox(args, ctx, deps, sandboxTarget);
  }
  const desktop = deps.desktop;
  if (desktop === undefined) {
    return fail({
      code: "no_desktop",
      message: "browser: this device can't run a desktop box",
    });
  }
  const lockKey = sandboxTarget
    ? `${DESKTOP_LOCK}:${sandboxTarget.boxId}`
    : DESKTOP_LOCK;
  return withProfileLock(lockKey, async () => {
    if (ctx.signal.aborted) {
      return { status: "cancelled", output: "" } satisfies ToolOutput;
    }
    let context: BrowserContext;
    try {
      context = await desktop.open({
        timeoutMs: args.timeoutMs ?? DEFAULT_BROWSER_TIMEOUT_MS,
        signal: ctx.signal,
        ...(sandboxTarget !== undefined ? { sandbox: sandboxTarget } : {}),
      });
    } catch (e) {
      if (ctx.signal.aborted) {
        return { status: "cancelled", output: "" } satisfies ToolOutput;
      }
      return {
        status: "error",
        output: "",
        error:
          e instanceof DesktopBrowserError
            ? e.info
            : {
                code: "launch_failed",
                message:
                  "browser: the desktop box's browser could not be reached",
              },
      } satisfies ToolOutput;
    }
    // Sol's review of #525: a cancel must stop the action, not only change what the call
    // returns. The page's own `close` keeps the box's tab (see `adaptBoxBrowser`), so the
    // cancel tears the tab and the connection down here, at once.
    const teardown = (): Promise<void> =>
      (context.cancel?.() ?? context.close()).catch(() => {});
    const onAbort = (): void => {
      void teardown();
    };
    if (ctx.signal.aborted) {
      // Sol's #525 round 2: awaited, so the caller's profile lock outlives the teardown,
      // as on the normal abort path.
      await teardown();
      return { status: "cancelled", output: "" } satisfies ToolOutput;
    }
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const boxId =
        sandboxTarget?.boxId ?? context.boxId ?? desktop.handoff.boxId();
      const scopeKey = `browser-box:${boxId ?? "default"}`;
      return await drive(args, ctx, context, url, deps, scopeKey);
    } catch (e) {
      if (ctx.signal.aborted) {
        return { status: "cancelled", output: "" } satisfies ToolOutput;
      }
      // Finding or opening the bot's tab failed before any action ran.
      return {
        status: "error",
        output: "",
        error: e instanceof DesktopBrowserError ? e.info : actionError(e),
      } satisfies ToolOutput;
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
      await context.close().catch(() => {});
    }
  });
}

async function askPersonInBox(
  args: z.output<typeof browserTool.params>,
  ctx: ToolContext,
  deps: RunDeps,
  sandboxTarget?: {
    boxId: DesktopBoxId;
    workDir: string;
    publicOrigin?: string | undefined;
  },
): Promise<ToolOutput> {
  const handoff = ctx.desktop;
  if (handoff === undefined) {
    return fail({
      code: "unsupported",
      message: "browser: this node cannot ask a person",
    });
  }
  const desktop = deps.desktop;
  if (desktop === undefined) {
    return fail({
      code: "no_desktop",
      message: "browser: this device can't run a desktop box",
    });
  }
  const lockKey = sandboxTarget
    ? `${DESKTOP_LOCK}:${sandboxTarget.boxId}`
    : DESKTOP_LOCK;
  return withProfileLock(lockKey, async () => {
    if (ctx.signal.aborted) {
      return { status: "cancelled", output: "" } satisfies ToolOutput;
    }
    let context: BrowserContext;
    try {
      context = await desktop.open({
        timeoutMs: args.timeoutMs ?? DEFAULT_BROWSER_TIMEOUT_MS,
        signal: ctx.signal,
        ...(sandboxTarget !== undefined ? { sandbox: sandboxTarget } : {}),
      });
    } catch (e) {
      if (ctx.signal.aborted) {
        return { status: "cancelled", output: "" } satisfies ToolOutput;
      }
      return {
        status: "error",
        output: "",
        error:
          e instanceof DesktopBrowserError
            ? e.info
            : {
                code: "launch_failed",
                message:
                  "browser: the desktop box's browser could not be reached",
              },
      } satisfies ToolOutput;
    }
    try {
      // RD-04: `newPage` finds (or opens) the bot's tab and brings it to the front, so the
      // person who opens the desktop lands on the page the bot is on. The tab stays theirs
      // to work in; nothing here is driven.
      await context.newPage();
      const boxId =
        sandboxTarget?.boxId ?? context.boxId ?? desktop.handoff.boxId();
      if (boxId === undefined) {
        return fail({
          code: "no_desktop",
          message: "browser: the desktop box could not be named for the ask",
        });
      }
      // The box is about to be the person's: the idle sweep must not stop it mid-hand-off
      // (RD-05's rule, wired through the box browser's own hold), and the rest of the wait
      // is under the ten-minute window anyway.
      desktop.handoff.hold(boxId, true);
      let result: DesktopHandoffResult;
      try {
        result = await waitForDesktopHandoff({
          handoff,
          boxId,
          reason: args.reason ?? "it needs a person",
          signal: ctx.signal,
        });
      } finally {
        desktop.handoff.hold(boxId, false);
      }
      if (result === "done") {
        return { status: "ok", output: DESKTOP_HELP_DONE } satisfies ToolOutput;
      }
      if (result === "cancel") {
        return fail({
          code: "person_couldnt_help",
          message: "The person could not finish on the desktop.",
        });
      }
      if (result === "refused") {
        return fail({
          code: "help_unavailable",
          message: "nobody could be asked to take the desktop over.",
        });
      }
      if (result === "cancelled") {
        return fail({
          code: "cancelled",
          message: "The run stopped before the person was asked.",
        });
      }
      return fail({ code: "help_expired", message: DESKTOP_HELP_TIMEOUT });
    } finally {
      await context.close().catch(() => {});
    }
  });
}

/** A launch failure as a rule-only error: paths and versions stay out of it. */
function browserLaunchError(e: unknown): ErrorInfo {
  if (isMissingBrowser(e)) {
    return {
      code: "no_browser",
      message:
        "browser: no Chrome, Edge or downloaded Chromium found; install one or pick another",
    };
  }
  return {
    code: "launch_failed",
    message: "browser: the browser could not start",
  };
}

async function drive(
  args: z.output<typeof browserTool.params>,
  ctx: ToolContext,
  context: BrowserContext,
  url: string | undefined,
  deps: RunDeps,
  scopeKey: string,
): Promise<ToolOutput> {
  const { actionTimeoutMs, passkeyWaitMs, refStore, redact } = deps;
  const page = await context.newPage();
  const done = () => page.close().catch(() => {});
  const stop = async (): Promise<ToolOutput> => {
    await done();
    return { status: "cancelled", output: "" };
  };
  if (ctx.signal.aborted) return stop();
  const onAbort = () => {
    void done();
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (args.action === "batch") {
      return await runBrowserBatch({
        page,
        ctx,
        refStore,
        scopeKey,
        steps: args.steps ?? [],
        actionTimeoutMs,
        ...(url !== undefined ? { url } : {}),
        ...(redact !== undefined ? { redact } : {}),
      });
    }
    if (isExtendedAction(args)) {
      return await runBrowserExtendedAction(args, {
        page,
        ctx,
        refStore,
        scopeKey,
        actionTimeoutMs,
        ...(url !== undefined ? { url } : {}),
        ...(redact !== undefined ? { redact } : {}),
      });
    }
    const selector = args.selector;
    switch (args.action) {
      case "navigate": {
        if (!url) {
          return {
            status: "error",
            output: "",
            error: {
              code: "missing_url",
              message: "url: required to navigate",
            },
          };
        }
        await page.goto(url, { timeout: actionTimeoutMs });
        return {
          status: "ok",
          output: `opened ${page.url()} — ${await page.title()}`,
        };
      }
      case "click": {
        if (!selector) {
          return {
            status: "error",
            output: "",
            error: {
              code: "missing_selector",
              message: "selector: required to click",
            },
          };
        }
        if (url) await page.goto(url, { timeout: actionTimeoutMs });
        await page.click(selector, { timeout: actionTimeoutMs });
        return { status: "ok", output: `clicked ${selector}` };
      }
      case "type": {
        if (!selector) {
          return {
            status: "error",
            output: "",
            error: {
              code: "missing_selector",
              message: "selector: required to type",
            },
          };
        }
        if (!args.text) {
          return {
            status: "error",
            output: "",
            error: { code: "missing_text", message: "text: required to type" },
          };
        }
        if (url) await page.goto(url, { timeout: actionTimeoutMs });
        await page.fill(selector, args.text, {
          timeout: actionTimeoutMs,
        });
        if (args.submit) {
          await page.press(selector, "Enter", {
            timeout: actionTimeoutMs,
          });
        }
        return { status: "ok", output: `typed into ${selector}` };
      }
      case "extract": {
        if (url) await page.goto(url, { timeout: actionTimeoutMs });
        const text = await page.innerText(selector ?? "body", {
          timeout: actionTimeoutMs,
        });
        return clipText(text);
      }
      case "screenshot": {
        if (url) await page.goto(url, { timeout: actionTimeoutMs });
        const shot = shotPath(ctx.callId);
        await mkdir(shot.dir, { recursive: true });
        await page.screenshot({ path: shot.file, timeout: actionTimeoutMs });
        const bytes = (await stat(shot.file)).size;
        return {
          status: "ok",
          output: `screenshot saved to ${shot.file} (${bytes} bytes)`,
          // The node uploads this file and the result references the Hub's id (U-23): the
          // screenshot reaches the client as an image, not as a path in the text.
          images: [
            { path: shot.file, mediaType: "image/png", name: "screenshot.png" },
          ],
        };
      }
      case "ask_person": {
        if (url) await page.goto(url, { timeout: actionTimeoutMs });
        if (ctx.person === undefined) return unsupported("ask_person");
        // The card names the page, not a URL the person has to read. An empty page (no
        // `url`) still gets a label a person can act on.
        const host = hostOf(page.url());
        let opened: { expiresAt: number };
        try {
          opened = await ctx.person.open(
            args.reason ?? "it needs a person",
            host,
          );
        } catch {
          // The Hub refused (a shared bot's run, a run that already asked, no link). It
          // never echoes the reason or the page; the model gets a rule-only answer.
          return {
            status: "error",
            output: "",
            error: {
              code: "help_unavailable",
              message: "browser: nobody could be asked to help with this page",
            },
          };
        }
        const shot = shotPath(ctx.callId);
        await mkdir(shot.dir, { recursive: true });
        const result = await askPerson({
          page,
          person: ctx.person,
          signal: ctx.signal,
          screenshotPath: shot.file,
          expiresAt: opened.expiresAt,
          timeoutMs: actionTimeoutMs,
          // RD-01: a page that echoes the typed value into its rendered text must not
          // carry it into the tool result (and so into the trace and the model).
          onTyped: (text) => ctx.registerSecret(text),
        });
        return askPersonOutput(result, shot.file);
      }
      case "fill_login": {
        if (args.sites === undefined) {
          return {
            status: "error",
            output: "",
            error: {
              code: "missing_sites",
              message: "sites: required to fill",
            },
          };
        }
        if (url) await page.goto(url, { timeout: actionTimeoutMs });
        if (page.fillLogin === undefined) {
          return unsupported("fill_login");
        }
        // SEC-23/SV-06: the values are registered before anything else can see them, so a
        // node log line or a page-echoed result is redacted like the node's own secrets.
        if (args.username !== undefined) ctx.registerSecret(args.username);
        if (args.password !== undefined) ctx.registerSecret(args.password);
        return fillOutput(
          await page.fillLogin({
            sites: args.sites,
            username: args.username,
            password: args.password,
            submit: args.submit,
            timeoutMs: actionTimeoutMs,
            signal: ctx.signal,
          }),
        );
      }
      case "fill_totp": {
        if (args.sites === undefined) {
          return {
            status: "error",
            output: "",
            error: {
              code: "missing_sites",
              message: "sites: required to fill",
            },
          };
        }
        if (args.code === undefined) {
          return {
            status: "error",
            output: "",
            error: { code: "missing_code", message: "code: required to fill" },
          };
        }
        if (url) await page.goto(url, { timeout: actionTimeoutMs });
        if (page.fillTotp === undefined) {
          return unsupported("fill_totp");
        }
        ctx.registerSecret(args.code);
        return fillOutput(
          await page.fillTotp({
            sites: args.sites,
            code: args.code,
            submit: args.submit,
            timeoutMs: actionTimeoutMs,
            signal: ctx.signal,
          }),
        );
      }
      case "passkey_register": {
        if (url === undefined) {
          return {
            status: "error",
            output: "",
            error: {
              code: "missing_url",
              message: "url: required to register",
            },
          };
        }
        if (args.rpId === undefined) {
          return {
            status: "error",
            output: "",
            error: {
              code: "missing_rp_id",
              message: "rpId: required to register a passkey",
            },
          };
        }
        if (page.registerPasskey === undefined) {
          return unsupported("passkey_register");
        }
        // The private key is NOT registered with the redactor here: this result is the one
        // sanctioned carrier (the Hub seals it in the vault). Registering it would replace
        // it with `[redacted]` on the way out and lose the credential. It is registered on
        // every later call that adds it back (passkey_sign_in), where the result has no key.
        return passkeyRegisterOutput(
          await page.registerPasskey({
            url,
            rpId: args.rpId,
            timeoutMs: actionTimeoutMs,
            waitMs: passkeyWaitMs,
            ...(args.click === undefined ? {} : { click: args.click }),
            signal: ctx.signal,
          }),
        );
      }
      case "passkey_sign_in": {
        if (args.rpId === undefined) {
          return {
            status: "error",
            output: "",
            error: {
              code: "missing_rp_id",
              message: "rpId: required to sign in with a passkey",
            },
          };
        }
        if (args.credential === undefined) {
          return {
            status: "error",
            output: "",
            error: {
              code: "missing_credential",
              message: "credential: required to sign in with a passkey",
            },
          };
        }
        if (page.signInPasskey === undefined) {
          return unsupported("passkey_sign_in");
        }
        // SEC-23/SV-08: the key is a secret the Hub sent, so a node log line or an echoed
        // result cannot carry it; the output is only `{signedIn, origin, signCount}`.
        ctx.registerSecret(args.credential.keyValue);
        return passkeySignInOutput(
          await page.signInPasskey({
            ...(url === undefined ? {} : { url }),
            rpId: args.rpId,
            credential: args.credential,
            timeoutMs: actionTimeoutMs,
            waitMs: passkeyWaitMs,
            ...(args.click === undefined ? {} : { click: args.click }),
            signal: ctx.signal,
          }),
        );
      }
      case "fill_card": {
        if (
          args.origin === undefined ||
          args.number === undefined ||
          args.expMonth === undefined ||
          args.expYear === undefined
        ) {
          return {
            status: "error",
            output: "",
            error: {
              code: "missing_card",
              message: "origin, number, expMonth and expYear: required",
            },
          };
        }
        // A fresh page is `about:blank`; a page already on the checkout is not reloaded.
        if (url !== undefined && page.url() !== url) {
          await page.goto(url, { timeout: actionTimeoutMs });
        }
        if (page.fillCard === undefined) {
          return unsupported("fill_card");
        }
        // SEC-23/SV-07: the values are registered before anything can see them, so a node
        // log line or a page-echoed result is redacted like the node's own secrets.
        if (args.cardholderName !== undefined) {
          ctx.registerSecret(args.cardholderName);
        }
        ctx.registerSecret(args.number);
        // F2: a merchant usually prints the number grouped, so the grouped spellings go
        // too; the bare digits alone left `4242 4242 4242 4242` in a later `extract`.
        for (const grouped of cardNumberGroupings(args.number)) {
          ctx.registerSecret(grouped);
        }
        // A 4-digit code is long enough for `registerSecret` too, which adds its
        // base64/hex/reversed forms; `registerDigits` alone matched only the plain digits
        // (SV-07 review 2).
        if (args.securityCode !== undefined) {
          ctx.registerSecret(args.securityCode);
        }
        // F1: the security code and the expiry spellings are too short for
        // `registerSecret`, so they match on digit boundaries only: a checkout echoing
        // `CVC: 739` loses it, while `17390` and `$7.39` survive.
        for (const value of shortCardValues({
          securityCode: args.securityCode,
          expMonth: args.expMonth,
          expYear: args.expYear,
        })) {
          ctx.registerDigits(value);
        }
        return fillOutput(
          await page.fillCard({
            origin: args.origin,
            number: args.number,
            expMonth: args.expMonth,
            expYear: args.expYear,
            ...(args.cardholderName === undefined
              ? {}
              : { cardholderName: args.cardholderName }),
            ...(args.securityCode === undefined
              ? {}
              : { securityCode: args.securityCode }),
            // F3: approving the card is approving the payment, so the fill always places
            // it. A fill that does not submit would vanish with this call's context, and
            // the person's approval named a payment on this origin.
            submit: true,
            timeoutMs: actionTimeoutMs,
            signal: ctx.signal,
          }),
        );
      }
      default:
        return unsupported(args.action);
    }
  } catch (e) {
    if (ctx.signal.aborted) return { status: "cancelled", output: "" };
    return {
      status: "error",
      output: "",
      error: actionError(e),
    };
  } finally {
    ctx.signal.removeEventListener("abort", onAbort);
    await done();
  }
}

/** RD-01: the card's host, or a phrase for a page that isn't on http(s) (blank, a file). */
function hostOf(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:") {
      // `UntrustedLabel` is 128 characters; a hostname is at most 253, so a huge one is cut.
      return url.host.slice(0, 120);
    }
  } catch {
    // Not a URL: the phrase below is what a person can act on.
  }
  return "this page";
}

/**
 * RD-01: what Done hands back. The page as an ordinary read — URL, title, rendered text
 * and one screenshot — never the typed input (nothing about it is logged or returned).
 */
function askPersonOutput(
  result: AskPersonResult,
  shotFile: string,
): ToolOutput {
  if (result.ok) {
    const { text, truncated } = clipPageText(result.page.text);
    return {
      status: "ok",
      output: `The person finished; here is the page now: ${result.page.url} — ${result.page.title}\n${text}`,
      ...(truncated ? { truncated: true } : {}),
      images: [{ path: shotFile, mediaType: "image/png", name: "page.png" }],
    };
  }
  switch (result.reason) {
    case "unsupported":
      return unsupported("ask_person");
    case "cancelled":
      return {
        status: "error",
        output: "",
        error: {
          code: "person_couldnt_help",
          message: "browser: the person couldn't help",
        },
      };
    case "expired":
      return {
        status: "error",
        output: "",
        error: {
          code: "help_expired",
          message: "browser: the person did not finish in time",
        },
      };
    default:
      return {
        status: "error",
        output: "",
        error: {
          code: "help_failed",
          message: "browser: the page could not be handed over",
        },
      };
  }
}

function clipPageText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_EXTRACT_CHARS) return { text, truncated: false };
  return {
    text: `${text.slice(0, MAX_EXTRACT_CHARS)}\n[… ${text.length - MAX_EXTRACT_CHARS} characters left out …]`,
    truncated: true,
  };
}

/** An injected launcher (or a fake page) that predates SV-06's actions. */
function unsupported(action: string): ToolOutput {
  return {
    status: "error",
    output: "",
    error: {
      code: "unsupported",
      message: `browser: this browser cannot ${action}`,
    },
  };
}

/** What a fill action answers, whichever one: `{filled, origin}`, never a value. */
interface FillLike {
  ok: boolean;
  result?: { filled: readonly string[]; origin: string };
  error?: { code: string; message: string };
}

/** The login, TOTP or card result as the tool's output: `{filled, origin}`, never a value. */
function fillOutput(outcome: FillLike): ToolOutput {
  if (outcome.ok) {
    return { status: "ok", output: JSON.stringify(outcome.result) };
  }
  const error = outcome.error;
  return {
    status: "error",
    output: outcome.result === undefined ? "" : JSON.stringify(outcome.result),
    error:
      error === undefined
        ? { code: "fill_failed", message: "browser: the fill failed" }
        : {
            code: error.code,
            message: `browser: ${error.message}`,
          },
  };
}

/** SV-08: the new credential, the one result that carries its key to the Hub. */
function passkeyRegisterOutput(outcome: RegisterPasskeyOutcome): ToolOutput {
  if (outcome.ok) {
    return { status: "ok", output: JSON.stringify(outcome.result) };
  }
  return {
    status: "error",
    output: "",
    error: {
      code: outcome.error.code,
      message: `browser: ${outcome.error.message}`,
    },
  };
}

/** SV-08: only `{signedIn, origin, signCount}`, never a key or page text. */
function passkeySignInOutput(outcome: SignInPasskeyOutcome): ToolOutput {
  if (outcome.ok) {
    return { status: "ok", output: JSON.stringify(outcome.result) };
  }
  return {
    status: "error",
    output: outcome.result === undefined ? "" : JSON.stringify(outcome.result),
    error: {
      code: outcome.error.code,
      message: `browser: ${outcome.error.message}`,
    },
  };
}

/** Playwright failures as rule-only errors: selectors and page text stay out. */
function actionError(e: unknown): ErrorInfo {
  const message = e instanceof Error ? e.message : String(e);
  if (/timeout/i.test(message.split("\n")[0] ?? "")) {
    return {
      code: "action_timeout",
      message: "browser: the page did not respond in time",
    };
  }
  if (
    /strict mode|resolved to .* elements|waiting for selector/i.test(message)
  ) {
    return {
      code: "ambiguous_selector",
      message: "browser: the selector matches none or several elements",
    };
  }
  return { code: "action_failed", message: "browser: the action failed" };
}

function clipText(text: string): ToolOutput {
  if (text.length <= MAX_EXTRACT_CHARS) {
    return { status: "ok", output: text };
  }
  return {
    status: "ok",
    output: `${text.slice(0, MAX_EXTRACT_CHARS)}\n[… ${text.length - MAX_EXTRACT_CHARS} characters left out …]`,
    truncated: true,
  };
}
