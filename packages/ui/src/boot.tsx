import { HubClient } from "@bokybot/client";
import {
  HubProvider,
  useConnection,
  useConnectionState,
  useDevices,
} from "@bokybot/client/react";
import { type JoinPrompt, watchLocalJoinPrompt } from "@bokybot/desktop";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App, RegistryTab } from "./App";
import { AndroidAppPanel } from "./android/AndroidAppPanel.tsx";
import {
  AndroidBridgeProvider,
  detectAndroidBridge,
} from "./android/android-bridge.ts";
import { BotsSection } from "./bots/BotsPanel";
import { BrainsPanel } from "./brains/BrainsPanel";
import { applyStoredChatFontSize } from "./chat/chat-font.ts";
import { useHubDictationSync } from "./chat/dictation-preferences.ts";
import { clearAllDrafts } from "./chat/drafts.ts";
import { CapabilitiesPanel } from "./connectors/CapabilitiesPanel";
import { ConnectorsSection } from "./connectors/ConnectorsPanel";
import { EmailAddressesPanel } from "./connectors/EmailAddressesPanel.tsx";
import { ExternalAppsPanel } from "./connectors/ExternalAppsPanel.tsx";
import { MemorySection } from "./connectors/KnowledgePanel";
import { SkillsPanel } from "./connectors/SkillsPanel";
import {
  createDesktopBridge,
  DesktopBridgeProvider,
  useDesktopBridge,
} from "./desktop/desktop-bridge.ts";
import { DeviceApprove } from "./devices/DeviceApprove";
import { DevicesSettingsSection } from "./devices/DevicesSettingsSection.tsx";
import {
  clearPendingDeviceLink,
  resolveInitialDeviceLink,
} from "./devices/device-link";
import { BotGatewaysPanel } from "./gateways/BotGatewaysPanel.tsx";
import { QuarantineSection } from "./quarantine/QuarantinePanel";
import { AccountPanel } from "./settings/AccountPanel";
import { AuthScreen } from "./settings/AuthScreen";
import {
  type AuthApi,
  authApi,
  browserWebAuthn,
  fragmentInviteToken,
} from "./settings/auth-api";
import { ChatFontControl } from "./settings/ChatFontControl.tsx";
import { DictationSettings } from "./settings/DictationSettings.tsx";
import { ForcePasswordChangeScreen } from "./settings/ForcePasswordChangeScreen.tsx";
import { NotificationsPanel } from "./settings/NotificationsPanel.tsx";
import { ProfileCard } from "./settings/ProfileCard.tsx";
import { SecurityApprovalsSection } from "./settings/SecurityApprovalsPanel";
import { SettingsPage } from "./settings/SettingsPage";
import { ThemeControl } from "./settings/ThemeControl.tsx";
import { UsersPanel } from "./settings/UsersPanel.tsx";
import { useSignOutCoordinator } from "./settings/use-sign-out.ts";
import { FeaturesPanel } from "./shared/features.tsx";
import {
  clientUrl,
  configFromPage,
  rememberToken,
  safeStorage,
} from "./shared/hub-config";
import { browserPushEnv, syncBrowserPushSubscription } from "./shared/push.ts";
import { UiModeProvider, WhenAdvanced } from "./shared/ui-mode.tsx";
import {
  fragmentDeepLink,
  fragmentTab,
  redirectBrainRoute,
  tabUrl,
} from "./shell/tabs";
import { applyStoredTheme, useHubThemeSync } from "./theme.ts";
import { HubUpdatesPanel } from "./updates/HubUpdateControl.tsx";
import { VaultSection } from "./vault/VaultPanel";
import "./styles.css";

// OB-44: Settings owns the theme control now, but a saved choice must still be in force on a
// page that never opens it.
applyStoredTheme();
applyStoredChatFontSize();

// The SPA manages its own scroll containers (and resets chats to the latest message on
// navigation); prevent the browser / Android WebView from restoring stale scroll positions
// across `popstate` transitions.
try {
  if ("scrollRestoration" in history) {
    history.scrollRestoration = "manual";
  }
} catch {
  // Opaque origin or sandboxed environment.
}

// Reading `sessionStorage` itself can throw (blocked cookies, an opaque origin, a sandboxed
// iframe), not just calling it. `safeStorage` degrades to memory, so such a browser still gets
// the app and an explanation instead of a blank page.
const storage = safeStorage(() => sessionStorage);

const config = configFromPage({
  origin: location.origin,
  hash: location.hash,
  search: location.search,
  storage,
});

const brainRoute = redirectBrainRoute(location);
const initialTab = brainRoute ? "settings" : fragmentTab(location.hash);
// AA-02: native opens the page with `#chats&conversation=…` or `#chats&bot=…`
// when no WebView exists yet. Read before the token rewrite below.
const initialDeepLink = fragmentDeepLink(location.hash);
// A joining device's link (H-12, OB-104): `/device#code=…&check=…`. Stashed in
// `sessionStorage` so a sign-in / passkey / setup flow never loses the fragment; consumed
// and deleted once the user enters the signed-in app.
const deviceLink = resolveInitialDeviceLink(location);
const onDevicePage = deviceLink.onDevicePage;
const deviceCode = deviceLink.code;
const deviceCheckCode = deviceLink.checkCode;
// An invite link (H-11): `/invite#token=…`. A credential: taken out of the address bar below.
const inviteToken =
  location.pathname.replace(/\/+$/, "") === "/invite"
    ? fragmentInviteToken(location.hash)
    : undefined;

if ((config.ok && config.from === "fragment") || inviteToken) {
  // Keep a token for this tab, then take it (and an invite token) out of the address bar: the
  // fragment is not sent to a server, but it does sit in the URL, screenshots and
  // screenshares. A named screen survives.
  if (config.ok && config.from === "fragment")
    rememberToken(storage, config.token);
  // Guarded for the same reason storage is: `replaceState` throws on an opaque origin, and this
  // runs at module scope, where a throw means the page never mounts.
  try {
    history.replaceState(
      null,
      "",
      `${inviteToken ? "/" : location.pathname}${location.search}${initialTab ? tabUrl(initialTab) : ""}`,
    );
  } catch {
    // The credential is already off the wire and in memory; the address bar keeps a stale fragment.
  }
}

const api = authApi({ webAuthn: browserWebAuthn() });

type Phase =
  | { kind: "loading" }
  | { kind: "setup" }
  | { kind: "signin" }
  | { kind: "invite" }
  | { kind: "force_password_change"; loginName: string; displayName?: string }
  | {
      kind: "app";
      client?: HubClient;
      session: boolean;
      totp: boolean;
      owner: boolean;
    };

/**
 * Which screen this page opens on (H-10):
 * - the Hub says this browser is signed in → the app, over the session cookie;
 * - the Hub is claimed but this browser isn't signed in → sign in (a token no longer works, R11);
 * - the Hub has no owner → create its admin (W-01: the first visitor does), unless the page
 *   brought a bootstrap token (M1, dev);
 * - no Hub answers (the Vite dev server) → the M1 token path, or its explanation.
 */
async function decide(auth: AuthApi): Promise<Phase> {
  const state = await auth.state();
  const url = clientUrl(location.origin);
  if (state?.signedIn && state.mustChangePassword) {
    return {
      kind: "force_password_change",
      loginName: state.loginName ?? "",
      ...(state.displayName ? { displayName: state.displayName } : {}),
    };
  }
  if (state?.signedIn && url) {
    return {
      kind: "app",
      client: new HubClient({
        url,
        session: true,
        clientInfo: { name: "web", version: "0.0.0" },
      }),
      session: true,
      totp: state.totp === true,
      owner: state.role === "owner",
    };
  }
  if (state?.claimed && inviteToken) return { kind: "invite" };
  if (state?.claimed) return { kind: "signin" };
  if (state && !state.claimed && !config.ok) return { kind: "setup" };
  return config.ok
    ? {
        kind: "app",
        client: new HubClient({
          url: config.url,
          token: config.token,
          clientInfo: { name: "web", version: "0.0.0" },
        }),
        session: false,
        totp: false,
        owner: false,
      }
    : { kind: "app", session: false, totp: false, owner: false };
}

/** The approval page, told when its client is live (child effects run before the provider's). */
function ConnectedDeviceApprove(
  props: Omit<Parameters<typeof DeviceApprove>[0], "ready" | "botAccess"> & {
    client: HubClient;
  },
) {
  const user = useConnection().user;
  const devices = useDevices();
  // RA-17: whoever adds the device picks which of their own bots may use it.
  const botAccess = user
    ? {
        client: props.client,
        ownerId: user.id,
        otherDevices: devices
          .filter((d) => d.userId === user.id && d.revokedAt === undefined)
          .map((d) => d.id),
      }
    : undefined;
  return (
    <DeviceApprove
      {...props}
      {...(botAccess ? { botAccess } : {})}
      ready={useConnectionState() === "live"}
    />
  );
}

function Root() {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [devicePage, setDevicePage] = useState(onDevicePage);
  const [generation, setGeneration] = useState(0);
  // Sol round 1: a sign-out the Hub never finished. The retry is the same call again
  // (logout or logout-everywhere); the warning sits over the sign-in screen until the
  // session is really gone or the person signs back in.
  const [signOutWarning, setSignOutWarning] = useState<{
    retry?: (() => void) | undefined;
  }>();
  // U-20: in Remote Hub desktop mode, its own node's join request, handed over by the shell.
  // In Local Hub mode, the bundled local node enrolls silently in the background, so never
  // intercept the UI with the manual "Add this computer" device-code screen.
  const desktop = useDesktopBridge();
  const isLocalDesktopHub = desktop?.status.mode === "local";
  const [localJoin, setLocalJoin] = useState<JoinPrompt>();
  useEffect(() => {
    if (isLocalDesktopHub) {
      setLocalJoin(undefined);
      return;
    }
    return watchLocalJoinPrompt(window, setLocalJoin);
  }, [isLocalDesktopHub]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: bumping `generation` is how a sign-in or sign-out asks to decide again
  useEffect(() => {
    let live = true;
    void decide(api).then((p) => {
      if (live) setPhase(p);
    });
    return () => {
      live = false;
    };
  }, [generation]);

  // OB-104: consume+delete any stashed `/device` link once the user is signed in so a
  // later reload never replays the approval screen.
  useEffect(() => {
    if (phase.kind === "app") clearPendingDeviceLink();
  }, [phase.kind]);

  const client = phase.kind === "app" ? phase.client : undefined;
  const session = phase.kind === "app" && phase.session;
  useEffect(() => {
    if (!client) return;
    // A revoked or expired session closes the socket and can't sign back in: show sign-in.
    const off = client.subscribeConnection(() => {
      if (session && client.connection.state === "auth_failed") {
        setGeneration((g) => g + 1);
      }
    });
    // `HubProvider` owns connect and close; this only watches.
    return off;
  }, [client, session]);

  // Upgrade existing browser push subscriptions from `"none"` to `"summary"` once per
  // signed-in session without prompting (skipped inside the Android native push shell).
  useEffect(() => {
    if (!client || !session) return;
    let cancelled = false;
    let inFlight = false;
    let done = false;
    const maybeSync = async () => {
      if (cancelled || inFlight || done || client.connection.state !== "live") {
        return;
      }
      inFlight = true;
      try {
        if (androidBridge) {
          const hello = await androidBridge.hello();
          if (cancelled || hello?.features.includes("push")) {
            done = true;
            return;
          }
        }
        if (cancelled || client.connection.state !== "live") return;
        await syncBrowserPushSubscription(client, browserPushEnv(), {
          hubKey: client.url || location.origin,
        });
        done = true;
      } finally {
        inFlight = false;
      }
    };
    const off = client.subscribeConnection(() => {
      void maybeSync();
    });
    void maybeSync();
    return () => {
      cancelled = true;
      off();
    };
  }, [client, session]);

  useHubThemeSync(client);
  useHubDictationSync(client);

  const again = () => setGeneration((g) => g + 1);

  // Live-testing fix 1: the account panel's sign-out acts on the first click. The live
  // client closes and the app unmounts at once (the sign-in screen is what's left), and
  // the page reloads once the Hub has cleared the session — so a signed-out page is
  // never left interactive, and nothing it loaded survives the reload. A sign-in keeps
  // the generation bump (`again`) it always had.
  // Sol round 1: a call that fails or is refused never reloads (the HttpOnly session
  // would still be valid, and the reload would boot straight back into the app); the
  // warning below says so and offers the same call again.
  // Sol round 1 (P2): keep a single coordinator per mount so its `inFlight`/`runId`/`done`
  // guards survive React re-renders and a stale render's callback cannot reload mid-flight.
  const onSignedOut = useSignOutCoordinator({
    phase,
    leave: setPhase,
    exit: { kind: "signin" },
    failed: (retry) => setSignOutWarning({ retry }),
    cleared: () => {
      clearAllDrafts();
      setSignOutWarning(undefined);
    },
  });

  // Signing back in is a deliberate choice: the unfinished-sign-out warning is moot.
  const signedIn = () => {
    setSignOutWarning(undefined);
    again();
  };

  const passwordChanged = () => {
    const rawReturn = new URLSearchParams(location.search).get("returnTo");
    if (rawReturn?.startsWith("/app") && !rawReturn.startsWith("//")) {
      location.replace(rawReturn);
      return;
    }
    signedIn();
  };

  if (phase.kind === "loading") return null;
  if (phase.kind === "force_password_change") {
    return (
      <ForcePasswordChangeScreen
        api={api}
        loginName={phase.loginName}
        onChanged={passwordChanged}
        onSignedOut={onSignedOut}
      />
    );
  }
  if (
    phase.kind === "setup" ||
    phase.kind === "signin" ||
    phase.kind === "invite"
  ) {
    return (
      <>
        {signOutWarning ? (
          <div
            role="alert"
            className="fixed inset-x-0 top-0 z-50 flex flex-wrap items-center justify-between gap-2 border-b border-danger bg-surface px-4 py-2 text-sm text-fg shadow-lg"
          >
            <span className="min-w-0">
              Couldn't finish signing out — your session may still be active.
            </span>
            {signOutWarning.retry ? (
              <button
                type="button"
                className="min-h-11 shrink-0 rounded-card border border-danger px-3 py-2 text-sm font-medium text-danger"
                onClick={() => {
                  const retry = signOutWarning.retry;
                  setSignOutWarning(undefined);
                  retry?.();
                }}
              >
                Try again
              </button>
            ) : null}
          </div>
        ) : null}
        <AuthScreen
          api={api}
          mode={phase.kind}
          {...(phase.kind === "invite" && inviteToken
            ? { initialCode: inviteToken }
            : {})}
          onSignedIn={signedIn}
        />
      </>
    );
  }
  if (localJoin && !isLocalDesktopHub && phase.client) {
    return (
      <HubProvider client={phase.client}>
        <div className="flex min-h-full justify-center bg-bg p-4 pt-12 text-fg">
          <ConnectedDeviceApprove
            // Keyed by the request: a new login after a refusal starts a fresh page.
            key={localJoin.userCode}
            client={phase.client}
            api={api}
            totp={phase.totp}
            initialCode={localJoin.userCode}
            local={localJoin}
            showCommand={false}
            onDone={() => setLocalJoin(undefined)}
          />
        </div>
      </HubProvider>
    );
  }
  if (devicePage && phase.client) {
    return (
      <HubProvider client={phase.client}>
        <div className="flex min-h-full justify-center bg-bg p-4 pt-12 text-fg">
          <ConnectedDeviceApprove
            client={phase.client}
            api={api}
            totp={phase.totp}
            {...(deviceCode ? { initialCode: deviceCode } : {})}
            {...(deviceCheckCode ? { initialCheckCode: deviceCheckCode } : {})}
            onDone={() => {
              try {
                history.replaceState(null, "", "/#devices");
              } catch {
                // An opaque origin: the address bar stays on /device.
              }
              setDevicePage(false);
            }}
          />
        </div>
      </HubProvider>
    );
  }
  return (
    // Spread rather than explicit `undefined`: `exactOptionalPropertyTypes` is on. The token
    // stays here and never becomes a prop.
    <App
      {...(phase.client ? { client: phase.client } : {})}
      {...(config.ok ? {} : { hubReason: config.reason })}
      {...(initialTab ? { initialTab } : {})}
      {...(initialDeepLink ? { initialDeepLink } : {})}
      {...(phase.session
        ? {
            settings: (
              <SettingsPage
                title={false}
                sections={{
                  // U-11: bots, for everyone: their own to manage, and the shared ones to
                  // switch between in the chat's picker.
                  bots: phase.client ? (
                    <BotsSection
                      client={phase.client}
                      api={api}
                      totp={phase.totp}
                      owner={phase.owner}
                    />
                  ) : null,
                  // SEC-60: Hub-wide roles (Approval/Computer Use/Backup/Capabilities) stay with
                  // the Hub owner. Every user manages their own harness accounts, own API brains,
                  // brain shares/spend, and sees brains shared with them.
                  brains: phase.client ? (
                    <>
                      <BrainsPanel
                        client={phase.client}
                        api={api}
                        totp={phase.totp}
                        owner={phase.owner}
                      />
                      {phase.owner ? (
                        <CapabilitiesPanel client={phase.client} />
                      ) : null}
                    </>
                  ) : null,
                  // CN-04a: mail accounts and calendar feeds. A connector's secret goes to
                  // the vault; the tile shows only the account and where it goes.
                  // External Bot Bridge: other programs linked to some of the user's
                  // own bots, under the connectors; its token is shown once.
                  connectors: phase.client ? (
                    <>
                      <ConnectorsSection client={phase.client} />
                      <BotGatewaysPanel
                        client={phase.client}
                        owner={phase.owner}
                      />
                      <WhenAdvanced>
                        <ExternalAppsPanel
                          client={phase.client}
                          api={api}
                          totp={phase.totp}
                        />
                      </WhenAdvanced>
                    </>
                  ) : null,
                  // OB-59: profile memory moved into the wiki, so Settings → Memory is the
                  // pointer to the Wiki tab. U-13's USER.md/MEMORY.md editors and SEC-25's
                  // pending list are gone.
                  memory: phase.client ? <MemorySection /> : null,
                  devices: phase.client ? (
                    // OB-44: the whole Devices screen, at the top of its Settings section,
                    // gated by the same feature switch that used to hide the tab.
                    // The Android client card and folder roots stay outside the switch so
                    // mobile installs and a bot's Folders access mode stay reachable.
                    <DevicesSettingsSection
                      client={phase.client}
                      api={api}
                      totp={phase.totp}
                      owner={phase.owner}
                    />
                  ) : null,
                  // Security and Approvals (decisions.md 2026-12-16): the unified home for
                  // approval modes, Approval brain summary, and per-bot access/folders/devices/repos.
                  security: phase.client ? (
                    <SecurityApprovalsSection
                      client={phase.client}
                      owner={phase.owner}
                    />
                  ) : null,
                  // OB-44: the Registry was its own tab; it is a Settings section now, shown
                  // to the same people (everyone with a session).
                  registry: phase.client ? (
                    <RegistryTab auth={{ api, totp: phase.totp }} />
                  ) : null,
                  // SV-03: the Secret Vault and any held secrets waiting for review.
                  vault: phase.client ? (
                    <div className="flex min-w-0 flex-col gap-6">
                      <VaultSection
                        client={phase.client}
                        api={api}
                        totp={phase.totp}
                      />
                      <QuarantineSection
                        client={phase.client}
                        api={api}
                        totp={phase.totp}
                      />
                    </div>
                  ) : null,
                  account: (
                    <>
                      {/* OB-44: the profile card and the theme moved out of the old shell's
                          account menu and theme button. */}
                      <ProfileCard />
                      <ThemeControl />
                      <ChatFontControl />
                      {/* Voice dictation: how the mic behaves, synced to every device. */}
                      <DictationSettings />
                      <AccountPanel api={api} onSignedOut={onSignedOut} />
                      {/* BE-01: the owner's own addresses, the only From that may instruct
                          a bot by mail. */}
                      {phase.client ? (
                        <EmailAddressesPanel client={phase.client} />
                      ) : null}
                      {/* H-31: this browser's push. A wake-up says only that something
                          happened; the text stays in the Hub, behind this session. */}
                      {phase.client ? (
                        <NotificationsPanel client={phase.client} />
                      ) : null}
                      {/* AA-07a: the phone app this Hub hands out, with a QR code for
                          scanning. Hidden inside the app itself. */}
                      <AndroidAppPanel />
                    </>
                  ),
                  users: phase.owner ? (
                    <UsersPanel api={api} totp={phase.totp} />
                  ) : null,
                  advanced: phase.owner ? (
                    <>
                      {/* DF-65: the scope cut's switches, the owner's alone. */}
                      <FeaturesPanel api={api} totp={phase.totp} />
                      {phase.client ? (
                        <HubUpdatesPanel
                          client={phase.client}
                          api={api}
                          totp={phase.totp}
                        />
                      ) : null}
                      {/* U-31: only the owner's runs draft skills, and only they install
                          into the Hub-wide directory (H-42). */}
                      {phase.client ? (
                        <SkillsPanel
                          client={phase.client}
                          api={api}
                          totp={phase.totp}
                        />
                      ) : null}
                    </>
                  ) : null,
                }}
              />
            ),
            auth: { api, totp: phase.totp },
            // The first-run wizard (U-10) is for the owner only; members never see it.
            firstRun: phase.owner,
          }
        : {})}
    />
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
// AA-02: detected once for this page. A browser gets null, and every screen keeps
// its web path; an Android WebView gets the shell's JSON channel.
const androidBridge = detectAndroidBridge();
const desktopBridge = createDesktopBridge();
createRoot(root).render(
  <StrictMode>
    <UiModeProvider>
      <AndroidBridgeProvider value={androidBridge}>
        <DesktopBridgeProvider value={desktopBridge}>
          <Root />
        </DesktopBridgeProvider>
      </AndroidBridgeProvider>
    </UiModeProvider>
  </StrictMode>,
);
