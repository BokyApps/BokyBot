// Dual-mode BokyBot Desktop setup, boot splash, Hub manager, and diagnostics UI.
// Strict CSP (`script-src 'self'`): no inline handlers, no inline styles, and
// createElement + textContent exclusively (never innerHTML).

const POLL_INTERVAL_MS = 1000;
const STATUS_EVENT = "local-hub-status";

const DEFAULT_LOCAL_STATUS = {
  configured: false,
  state: "stopped",
  port: null,
  url: null,
  pid: null,
  localNodeEnabled: false,
  localNodeState: "not_installed",
  error: null,
};

const NODE_STATE_LABELS = {
  not_installed: "Ready to pair",
  installing: "Setting up…",
  running: "Connected",
  stopped: "Stopped",
  error: "Error",
};

const LOCAL_STATE_CLASSES = new Set([
  "stopped",
  "starting",
  "running",
  "stopping",
  "error",
]);

function normalizeLocalStatus(raw) {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_LOCAL_STATUS };
  }
  const state = LOCAL_STATE_CLASSES.has(raw.state) ? raw.state : "stopped";
  const localNodeState =
    typeof raw.localNodeState === "string" &&
    Object.hasOwn(NODE_STATE_LABELS, raw.localNodeState)
      ? raw.localNodeState
      : "not_installed";
  return {
    configured: Boolean(raw.configured),
    state,
    port: typeof raw.port === "number" ? raw.port : null,
    url: typeof raw.url === "string" && raw.url.length > 0 ? raw.url : null,
    pid: typeof raw.pid === "number" ? raw.pid : null,
    localNodeEnabled: Boolean(raw.localNodeEnabled),
    localNodeState,
    error:
      typeof raw.error === "string" && raw.error.trim().length > 0
        ? raw.error.trim()
        : null,
  };
}

function errorMessage(reason, fallback) {
  if (typeof reason === "string" && reason.trim().length > 0) {
    return reason.trim();
  }
  if (
    reason &&
    typeof reason === "object" &&
    typeof reason.message === "string" &&
    reason.message.trim().length > 0
  ) {
    return reason.message.trim();
  }
  return fallback;
}

function formatStateLabel(status) {
  switch (status.state) {
    case "running":
      return status.port !== null ? `Running on :${status.port}` : "Running";
    case "starting":
      return "Starting…";
    case "stopping":
      return "Stopping…";
    case "error":
      return "Error";
    default:
      return "Stopped";
  }
}

function formatNodePill(status) {
  if (
    !status.localNodeEnabled &&
    status.localNodeState !== "installing" &&
    status.localNodeState !== "running" &&
    status.localNodeState !== "error"
  ) {
    return "Computer access: Off";
  }
  return `Computer access: ${NODE_STATE_LABELS[status.localNodeState] ?? "Stopped"}`;
}

function shouldPoll(status, mode) {
  if (!status) return false;
  if (mode === "chooser" && !status.configured) return false;
  if (status.state === "starting" || status.state === "stopping") return true;
  return mode === "splash" && status.configured && status.state !== "error";
}

function byId(id) {
  return document.getElementById(id);
}

export function mountDesktopUi(env = globalThis) {
  const window = env.window ?? globalThis.window;
  const document = env.document ?? globalThis.document;
  const navigator = env.navigator ?? globalThis.navigator;
  const URLSearchParams = env.URLSearchParams ?? globalThis.URLSearchParams;
  const loadingView = byId("loading-view");
  const chooserView = byId("chooser-view");
  const splashView = byId("splash-view");
  const managerView = byId("manager-view");
  const liveStatus = byId("live-status");

  if (!chooserView || !splashView || !managerView || !loadingView) {
    return;
  }

  const chooserHeading = byId("chooser-heading");
  const chooserErrorPanel = byId("chooser-error-panel");
  const chooserErrorText = byId("chooser-error-text");
  const chooserRetryBtn = byId("chooser-retry-btn");
  const chooserViewLogsBtn = byId("chooser-view-logs-btn");
  const chooserUseRemoteBtn = byId("chooser-use-remote-btn");
  const chooserLocalNode = byId("chooser-local-node");
  const chooserStartLocalBtn = byId("chooser-start-local");
  const chooserLocalStatus = byId("chooser-local-status");
  const chooserLocalCancelBtn = byId("chooser-local-cancel-btn");
  const chooserRemoteForm = byId("chooser-remote-form");
  const chooserRemoteLabel = byId("chooser-remote-label");
  const chooserRemoteUrl = byId("chooser-remote-url");
  const chooserRemoteSubmit = byId("chooser-remote-submit");
  const chooserRemoteCancelBtn = byId("chooser-remote-cancel-btn");
  const chooserRemoteError = byId("chooser-remote-error");

  const splashBackBtn = byId("splash-back-btn");
  const splashBackLabel = byId("splash-back-label");
  const splashSpinner = byId("splash-spinner");
  const splashHeading = byId("splash-heading");
  const splashStatusText = byId("splash-status");
  const splashStatePill = byId("splash-state-pill");
  const splashStateText = byId("splash-state-text");
  const splashNodePill = byId("splash-node-pill");
  const splashErrorPanel = byId("splash-error-panel");
  const splashErrorText = byId("splash-error-text");
  const splashRetryBtn = byId("splash-retry-btn");
  const splashErrorLogsBtn = byId("splash-error-logs-btn");
  const splashSwitchRemoteBtn = byId("splash-switch-remote-btn");
  const splashOpenBtn = byId("splash-open-btn");
  const splashStartBtn = byId("splash-start-btn");
  const splashManagerBtn = byId("splash-manager-btn");
  const splashLogsBtn = byId("splash-logs-btn");

  const managerBackBar = byId("manager-back-bar");
  const managerBackBtn = byId("manager-back-btn");
  const managerBackLabel = byId("manager-back-label");
  const managerHeading = byId("manager-heading");
  const localErrorBanner = byId("local-error-banner");
  const localErrorText = byId("local-error-text");
  const localErrorRetryBtn = byId("local-error-retry-btn");
  const localErrorLogsBtn = byId("local-error-logs-btn");
  const localErrorRemoteBtn = byId("local-error-remote-btn");

  const managerErrorBanner = byId("manager-error-banner");
  const managerErrorText = byId("manager-error-text");
  const managerErrorRetryBtn = byId("manager-error-retry-btn");
  const managerErrorLogsBtn = byId("manager-error-logs-btn");
  const managerErrorRemoteBtn = byId("manager-error-remote-btn");

  const localConfiguredCard = byId("local-hub-configured");
  const localActiveBadge = byId("local-active-badge");
  const localStatePill = byId("local-state-pill");
  const localStateText = byId("local-state-text");
  const localNodePill = byId("local-node-pill");
  const localEndpointRow = byId("local-endpoint-row");
  const localHubUrl = byId("local-hub-url");
  const localHubPid = byId("local-hub-pid");
  const localOpenBtn = byId("local-open-btn");
  const localStartBtn = byId("local-start-btn");
  const localStopBtn = byId("local-stop-btn");
  const localRestartBtn = byId("local-restart-btn");
  const managerLocalNode = byId("manager-local-node");

  const localSetupCard = byId("local-hub-setup-card");
  const setupCardLocalNode = byId("setup-card-local-node");
  const setupCardStartBtn = byId("setup-card-start-btn");

  const diagnosticsDetails = byId("diagnostics-details");
  const logsDataDir = byId("logs-data-dir");
  const refreshLogsBtn = byId("refresh-logs-btn");
  const copyLogsBtn = byId("copy-logs-btn");
  const logsErrorPanel = byId("logs-error-panel");
  const logsErrorText = byId("logs-error-text");
  const logsRetryBtn = byId("logs-retry-btn");
  const hubLogEl = byId("hub-log");
  const nodeLogEl = byId("node-log");

  const hubsSection = byId("hubs-section");
  const hubList = byId("hub-list");
  const addRemoteSection = byId("add-remote-section");
  const hubForm = byId("hub-form");
  const labelInput = byId("label");
  const urlInput = byId("hub");
  const submitBtn = byId("submit-btn");
  const formErrorEl = byId("error");

  const params = new URLSearchParams(window.location.search);
  const queryBootLocal = params.get("boot") === "local";
  const queryDiagnostics = params.get("view") === "diagnostics";

  let settings = { version: 3, activeHubId: null, hubs: [] };
  let localStatus = { ...DEFAULT_LOCAL_STATUS };
  let viewMode = "loading";
  let busy = false;
  let logsLoading = false;
  let lastLogs = null;
  let pollTimer = null;
  let pollingInFlight = false;
  let unlistenStatus = null;
  let pendingRemoveHubId = null;
  let lastAnnouncedState = null;
  let diagnosticsForcedVisible = false;
  let chooserRetryAction = "load";
  let localSetupUncommitted = false;
  let splashReturnTarget = null;
  let managerReturnTarget = null;
  let localSetupEpoch = 0;
  let remoteSubmitEpoch = 0;
  let backInFlight = false;

  const invoke = (cmd, args = {}) => window.__TAURI__.core.invoke(cmd, args);

  function remoteHubs() {
    const hubs = Array.isArray(settings?.hubs) ? settings.hubs : [];
    return hubs.filter((hub) => hub.mode !== "local");
  }

  function shouldCancelLocalSetupOnBack() {
    return (
      localSetupUncommitted ||
      (localStatus.configured && remoteHubs().length === 0)
    );
  }

  function focusHeading(el) {
    if (el && typeof el.focus === "function") {
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
    }
  }

  function syncBackControls() {
    if (splashBackBtn) {
      const returnToManager =
        splashReturnTarget === "manager" &&
        remoteHubs().length > 0 &&
        !localSetupUncommitted;
      splashBackBtn.disabled = backInFlight;
      splashBackBtn.setAttribute(
        "aria-label",
        returnToManager ? "Back to Hub Manager" : "Back to setup choices",
      );
      if (splashBackLabel) {
        splashBackLabel.textContent = returnToManager ? "Back to Hubs" : "Back";
      }
    }

    if (managerBackBar && managerBackBtn) {
      const showManagerBack =
        managerReturnTarget !== null || remoteHubs().length === 0;
      managerBackBar.hidden = !showManagerBack;
      const returnToSplash =
        managerReturnTarget === "splash" &&
        remoteHubs().length > 0 &&
        !localSetupUncommitted;
      managerBackBtn.disabled = backInFlight;
      managerBackBtn.setAttribute(
        "aria-label",
        returnToSplash ? "Back to Local Hub status" : "Back to setup choices",
      );
      if (managerBackLabel) {
        managerBackLabel.textContent = "Back";
      }
    }
  }

  function applyCancelledLocalState(result) {
    if (result && typeof result === "object" && result.settings) {
      settings = result.settings;
    } else {
      const remaining = remoteHubs();
      const activeStillExists = remaining.some(
        (hub) => hub.id === settings?.activeHubId,
      );
      settings = {
        ...settings,
        activeHubId: activeStillExists
          ? settings.activeHubId
          : (remaining[0]?.id ?? null),
        localHub: {
          ...(settings?.localHub ?? {}),
          enabled: false,
        },
        hubs: remaining,
      };
    }

    if (result && typeof result === "object" && result.status) {
      localStatus = normalizeLocalStatus(result.status);
    } else {
      localStatus = { ...DEFAULT_LOCAL_STATUS };
    }
  }

  function announce(message) {
    if (!liveStatus || !message) return;
    liveStatus.textContent = "";
    liveStatus.textContent = message;
  }

  function showView(nextMode) {
    viewMode = nextMode;
    loadingView.hidden = nextMode !== "loading";
    chooserView.hidden = nextMode !== "chooser";
    splashView.hidden = nextMode !== "splash";
    managerView.hidden = nextMode !== "manager";
    syncBackControls();
  }

  function setBanner(panel, textEl, message) {
    const text = typeof message === "string" ? message.trim() : "";
    textEl.textContent = text;
    panel.hidden = text.length === 0;
  }

  function setInlineError(el, message) {
    const text = typeof message === "string" ? message.trim() : "";
    el.textContent = text;
    el.hidden = text.length === 0;
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    chooserStartLocalBtn.disabled = nextBusy;
    chooserLocalNode.disabled = nextBusy;
    chooserRemoteSubmit.disabled = nextBusy;
    setupCardStartBtn.disabled = nextBusy;
    setupCardLocalNode.disabled = nextBusy;
    submitBtn.disabled = nextBusy;
    splashOpenBtn.disabled = nextBusy;
    splashStartBtn.disabled = nextBusy;
    splashRetryBtn.disabled = nextBusy;
    localErrorRetryBtn.disabled = nextBusy;
    managerErrorRetryBtn.disabled = nextBusy;
    for (const button of hubList.querySelectorAll("button")) {
      button.disabled = nextBusy;
    }
    syncLocalControlDisabled();
  }

  function syncLocalControlDisabled() {
    const transitional =
      localStatus.state === "starting" || localStatus.state === "stopping";
    localOpenBtn.disabled = busy || localStatus.state === "stopping";
    localStartBtn.disabled = busy || transitional;
    localStopBtn.disabled = busy || localStatus.state === "stopping";
    localRestartBtn.disabled = busy || transitional;
    managerLocalNode.disabled = busy;
    localConfiguredCard.setAttribute(
      "aria-busy",
      busy || transitional ? "true" : "false",
    );
  }

  function clearPoll() {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePollIfNeeded() {
    clearPoll();
    if (!shouldPoll(localStatus, viewMode)) return;
    pollTimer = window.setTimeout(() => {
      pollTimer = null;
      void pollLocalStatus();
    }, POLL_INTERVAL_MS);
  }

  async function pollLocalStatus() {
    if (pollingInFlight) return;
    const epoch = localSetupEpoch;
    pollingInFlight = true;
    try {
      const next = await invoke("get_local_hub_status", {});
      if (epoch !== localSetupEpoch) return;
      applyLocalStatus(next, { fromPoll: true });
    } catch (reason) {
      if (epoch !== localSetupEpoch) return;
      if (viewMode === "splash") {
        setBanner(
          splashErrorPanel,
          splashErrorText,
          errorMessage(reason, "Couldn't check the Local Hub status."),
        );
      } else {
        setBanner(
          managerErrorBanner,
          managerErrorText,
          errorMessage(reason, "Couldn't check the Local Hub status."),
        );
      }
      schedulePollIfNeeded();
    } finally {
      pollingInFlight = false;
    }
  }

  async function subscribeToStatusEvents() {
    const listen = window.__TAURI__?.event?.listen;
    if (typeof listen !== "function") return;
    try {
      const fn = await listen(STATUS_EVENT, (event) => {
        if (event && typeof event === "object" && "payload" in event) {
          applyLocalStatus(event.payload, { fromEvent: true });
        }
      });
      if (typeof fn === "function") {
        unlistenStatus = fn;
      }
    } catch {
      // Fallback polling remains active whenever the Hub is starting or stopping.
    }
  }

  async function refreshSettings() {
    const updated = await invoke("list_hubs", {});
    if (updated && typeof updated === "object") {
      settings = updated;
    }
    renderManager();
  }

  function applyLocalStatus(raw, options = {}) {
    const previousState = localStatus.state;
    localStatus = normalizeLocalStatus(raw);

    const stateKey = `${localStatus.state}:${localStatus.port ?? ""}:${localStatus.error ?? ""}`;
    if (stateKey !== lastAnnouncedState) {
      lastAnnouncedState = stateKey;
      if (localStatus.state === "running") {
        announce(
          localStatus.port !== null
            ? `Local Hub is running on port ${localStatus.port}.`
            : "Local Hub is running.",
        );
      } else if (localStatus.state === "starting") {
        announce("Local Hub is starting…");
      } else if (localStatus.state === "stopping") {
        announce("Local Hub is stopping…");
      } else if (localStatus.state === "error") {
        announce(
          localStatus.error
            ? `Local Hub error: ${localStatus.error}`
            : "Local Hub stopped with an error.",
        );
      } else if (previousState !== "stopped") {
        announce("Local Hub is stopped.");
      }
    }

    if (viewMode === "splash") {
      if (localStatus.state === "error") {
        openDiagnostics();
      } else {
        renderSplash();
      }
    } else if (viewMode === "manager") {
      renderLocalCard();
      if (localStatus.state === "error" && !options.fromInitial) {
        if (diagnosticsDetails.open && !logsLoading) {
          void loadLogs();
        }
      }
    } else if (viewMode === "chooser" && localStatus.state === "error") {
      setBanner(
        chooserErrorPanel,
        chooserErrorText,
        localStatus.error ?? "The Local Hub couldn't start.",
      );
    }

    if (
      previousState !== "running" &&
      localStatus.state === "running" &&
      (options.fromEvent || options.fromPoll)
    ) {
      void refreshSettings().catch(() => {});
    }

    schedulePollIfNeeded();
  }

  function renderSplash() {
    syncBackControls();
    const label = formatStateLabel(localStatus);
    splashStatePill.className = `status-pill status-${localStatus.state}`;
    splashStateText.textContent = label;

    if (
      localStatus.localNodeEnabled ||
      localStatus.localNodeState !== "not_installed"
    ) {
      splashNodePill.textContent = formatNodePill(localStatus);
      splashNodePill.hidden = false;
    } else {
      splashNodePill.hidden = true;
    }

    const isRunning = localStatus.state === "running";
    const isStopped = localStatus.state === "stopped";
    const isError = localStatus.state === "error";

    splashSpinner.hidden = isRunning || isStopped || isError;
    splashOpenBtn.hidden = !isRunning;
    splashStartBtn.hidden = !isStopped;

    if (isRunning) {
      splashHeading.textContent = "Local BokyBot is ready";
      splashStatusText.textContent =
        localStatus.port !== null
          ? `Your private Hub is running on port ${localStatus.port}.`
          : "Your private Hub is running on this computer.";
      setBanner(splashErrorPanel, splashErrorText, "");
    } else if (isStopped) {
      splashHeading.textContent = "Local Hub is stopped";
      splashStatusText.textContent =
        "Start your Local Hub to open BokyBot on this computer, or open the Hub Manager.";
      setBanner(splashErrorPanel, splashErrorText, "");
    } else if (isError) {
      splashHeading.textContent = "Couldn't start Local BokyBot";
      splashStatusText.textContent =
        "Check the error details below or switch to a remote Hub.";
      setBanner(
        splashErrorPanel,
        splashErrorText,
        localStatus.error ?? "The Local Hub stopped with an error.",
      );
    } else {
      splashHeading.textContent = "Starting Local BokyBot…";
      splashStatusText.textContent =
        "Preparing your private Hub on this computer. This usually takes a few seconds.";
      setBanner(splashErrorPanel, splashErrorText, "");
    }
  }

  function renderLocalCard() {
    const configured = localStatus.configured;
    const showLocalCard = configured || diagnosticsForcedVisible;
    localConfiguredCard.hidden = !showLocalCard;
    localSetupCard.hidden = showLocalCard;

    if (localStatus.state === "error") {
      setBanner(
        localErrorBanner,
        localErrorText,
        localStatus.error ?? "The Local Hub stopped with an error.",
      );
    } else {
      setBanner(localErrorBanner, localErrorText, "");
    }

    if (!showLocalCard) return;

    const hubs = Array.isArray(settings?.hubs) ? settings.hubs : [];
    const localHubEntry = hubs.find((hub) => hub.mode === "local");
    const isActive =
      localHubEntry !== undefined && settings?.activeHubId === localHubEntry.id;
    localActiveBadge.hidden = !isActive;

    localStatePill.className = `status-pill status-${localStatus.state}`;
    localStateText.textContent = formatStateLabel(localStatus);
    localNodePill.textContent = formatNodePill(localStatus);

    const displayUrl = localStatus.url ?? localHubEntry?.url ?? null;
    if (displayUrl) {
      localHubUrl.textContent = displayUrl;
      localEndpointRow.hidden = false;
    } else {
      localHubUrl.textContent = "";
      localEndpointRow.hidden = true;
    }

    if (localStatus.pid !== null) {
      localHubPid.textContent = `PID ${localStatus.pid}`;
      localHubPid.hidden = false;
    } else {
      localHubPid.textContent = "";
      localHubPid.hidden = true;
    }

    const canStart =
      localStatus.state === "stopped" || localStatus.state === "error";
    const canStop =
      localStatus.state === "running" || localStatus.state === "starting";

    localStartBtn.hidden = !canStart;
    localStopBtn.hidden = !canStop;
    localRestartBtn.hidden = false;
    localOpenBtn.textContent =
      localStatus.state === "running" ? "Open BokyBot" : "Start & Open";

    managerLocalNode.checked = localStatus.localNodeEnabled;
    syncLocalControlDisabled();
  }

  function createRemoteHubCard(hub, activeHubId) {
    const item = document.createElement("li");
    item.className = "hub-card";

    const meta = document.createElement("div");
    meta.className = "hub-meta";

    const titleRow = document.createElement("div");
    titleRow.className = "hub-title-row";

    const title = document.createElement("span");
    title.className = "hub-label";
    title.textContent = hub.label;
    titleRow.appendChild(title);

    if (hub.id === activeHubId) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = "Active";
      titleRow.appendChild(badge);
    }

    const origin = document.createElement("code");
    origin.className = "hub-url";
    origin.textContent = hub.url;

    meta.appendChild(titleRow);
    meta.appendChild(origin);

    const actions = document.createElement("div");
    actions.className = "hub-actions";

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "secondary";
    openBtn.textContent = hub.id === activeHubId ? "Open" : "Switch";
    openBtn.disabled = busy;
    openBtn.addEventListener("click", async () => {
      setBanner(managerErrorBanner, managerErrorText, "");
      setInlineError(formErrorEl, "");
      setBusy(true);
      try {
        await invoke("switch_hub", { hubId: hub.id });
      } catch (reason) {
        setBanner(
          managerErrorBanner,
          managerErrorText,
          errorMessage(reason, "The Hub couldn't be opened."),
        );
        setBusy(false);
      }
    });

    actions.appendChild(openBtn);

    if (pendingRemoveHubId === hub.id) {
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "danger-solid";
      confirmBtn.textContent = "Confirm remove";
      confirmBtn.disabled = busy;
      confirmBtn.addEventListener("click", async () => {
        setBanner(managerErrorBanner, managerErrorText, "");
        setBusy(true);
        try {
          const updated = await invoke("remove_hub", { hubId: hub.id });
          pendingRemoveHubId = null;
          if (updated && typeof updated === "object") {
            settings = updated;
          }
          announce(`Removed ${hub.label}.`);
          renderManager();
        } catch (reason) {
          setBanner(
            managerErrorBanner,
            managerErrorText,
            errorMessage(reason, "The Hub couldn't be removed."),
          );
        } finally {
          setBusy(false);
        }
      });

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "secondary";
      cancelBtn.textContent = "Cancel";
      cancelBtn.disabled = busy;
      cancelBtn.addEventListener("click", () => {
        pendingRemoveHubId = null;
        renderRemoteHubs();
      });

      actions.appendChild(confirmBtn);
      actions.appendChild(cancelBtn);
    } else {
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "danger";
      removeBtn.textContent = "Remove";
      removeBtn.disabled = busy;
      removeBtn.addEventListener("click", () => {
        pendingRemoveHubId = hub.id;
        renderRemoteHubs();
      });
      actions.appendChild(removeBtn);
    }

    item.appendChild(meta);
    item.appendChild(actions);
    return item;
  }

  function renderRemoteHubs() {
    const hubs = Array.isArray(settings?.hubs) ? settings.hubs : [];
    const remoteHubs = hubs.filter((hub) => hub.mode !== "local");
    hubList.replaceChildren(
      ...remoteHubs.map((hub) =>
        createRemoteHubCard(hub, settings?.activeHubId ?? null),
      ),
    );
    hubsSection.hidden = remoteHubs.length === 0;
  }

  function renderManager() {
    renderLocalCard();
    renderRemoteHubs();
    syncBackControls();
  }

  async function loadLogs() {
    if (logsLoading) return;
    logsLoading = true;
    refreshLogsBtn.disabled = true;
    copyLogsBtn.disabled = true;
    setBanner(logsErrorPanel, logsErrorText, "");
    hubLogEl.textContent = "Loading Hub log…";
    nodeLogEl.textContent = "Loading local node log…";
    try {
      const payload = await invoke("get_local_hub_logs", {});
      lastLogs = payload;
      logsDataDir.textContent =
        typeof payload?.dataDir === "string" && payload.dataDir.length > 0
          ? payload.dataDir
          : "—";
      hubLogEl.textContent =
        typeof payload?.hubLog === "string" && payload.hubLog.length > 0
          ? payload.hubLog
          : "No Hub logs recorded yet.";
      nodeLogEl.textContent =
        typeof payload?.nodeLog === "string" && payload.nodeLog.length > 0
          ? payload.nodeLog
          : "No local node logs recorded yet.";
    } catch (reason) {
      lastLogs = null;
      hubLogEl.textContent = "Unavailable.";
      nodeLogEl.textContent = "Unavailable.";
      setBanner(
        logsErrorPanel,
        logsErrorText,
        errorMessage(reason, "Couldn't load the local Hub logs."),
      );
    } finally {
      logsLoading = false;
      refreshLogsBtn.disabled = false;
      copyLogsBtn.disabled = false;
    }
  }

  async function copyLogs() {
    if (!lastLogs) {
      await loadLogs();
    }
    if (!lastLogs) return;
    const text = [
      `Data folder: ${lastLogs.dataDir || "unknown"}`,
      "",
      "=== Hub log ===",
      lastLogs.hubLog || "(empty)",
      "",
      "=== Local node log ===",
      lastLogs.nodeLog || "(empty)",
    ].join("\n");

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        announce("Logs copied to clipboard.");
        copyLogsBtn.textContent = "Copied";
        window.setTimeout(() => {
          copyLogsBtn.textContent = "Copy logs";
        }, 1600);
      } else {
        announce("Clipboard unavailable. Select logs manually to copy.");
      }
    } catch {
      announce("Couldn't copy logs. Select logs manually to copy.");
    }
  }

  function openDiagnostics() {
    if (viewMode === "chooser") {
      managerReturnTarget = "chooser";
    } else if (viewMode === "splash") {
      managerReturnTarget =
        localSetupUncommitted || remoteHubs().length === 0
          ? "chooser"
          : "splash";
    }
    if (!localStatus.configured) {
      diagnosticsForcedVisible = true;
    }
    showView("manager");
    renderManager();
    diagnosticsDetails.open = true;
    if (typeof diagnosticsDetails.scrollIntoView === "function") {
      diagnosticsDetails.scrollIntoView({ block: "start" });
    }
    void loadLogs();
    schedulePollIfNeeded();
  }

  function focusRemoteSetup() {
    if (viewMode === "chooser") {
      chooserRemoteUrl.focus();
      if (typeof chooserRemoteUrl.scrollIntoView === "function") {
        chooserRemoteUrl.scrollIntoView({ block: "center" });
      }
      return;
    }
    if (viewMode === "splash") {
      managerReturnTarget =
        localSetupUncommitted || remoteHubs().length === 0
          ? "chooser"
          : "splash";
    }
    showView("manager");
    renderManager();
    if (typeof addRemoteSection.scrollIntoView === "function") {
      addRemoteSection.scrollIntoView({ block: "start" });
    }
    urlInput.focus();
  }

  async function cancelLocalSetupFromChooser() {
    if (backInFlight) return;
    backInFlight = true;
    localSetupEpoch += 1;
    clearPoll();
    syncBackControls();
    try {
      const res = await invoke("cancel_local_hub_setup", {});
      applyCancelledLocalState(res);
      localSetupUncommitted = false;
      diagnosticsForcedVisible = false;
      chooserLocalStatus.hidden = true;
      chooserLocalCancelBtn.hidden = true;
      setBanner(chooserErrorPanel, chooserErrorText, "");
      announce("Cancelled Local Hub startup.");
      focusHeading(chooserHeading);
    } catch (reason) {
      setBanner(
        chooserErrorPanel,
        chooserErrorText,
        errorMessage(reason, "Couldn't cancel Local Hub startup."),
      );
    } finally {
      backInFlight = false;
      setBusy(false);
      syncBackControls();
    }
  }

  async function handleSplashBack(options = {}) {
    if (backInFlight) return;
    backInFlight = true;
    localSetupEpoch += 1;
    clearPoll();
    setBanner(splashErrorPanel, splashErrorText, "");
    syncBackControls();

    try {
      if (shouldCancelLocalSetupOnBack()) {
        const res = await invoke("cancel_local_hub_setup", {});
        applyCancelledLocalState(res);
        localSetupUncommitted = false;
        diagnosticsForcedVisible = false;
        chooserLocalStatus.hidden = true;
        chooserLocalCancelBtn.hidden = true;
        setBanner(chooserErrorPanel, chooserErrorText, "");
        setBanner(managerErrorBanner, managerErrorText, "");
        setBanner(localErrorBanner, localErrorText, "");

        if (
          !options.focusRemote &&
          splashReturnTarget === "manager" &&
          remoteHubs().length > 0
        ) {
          splashReturnTarget = null;
          managerReturnTarget = null;
          showView("manager");
          renderManager();
          announce("Returned to Hub Manager. Local Hub setup was cancelled.");
          focusHeading(managerHeading);
        } else {
          splashReturnTarget = null;
          managerReturnTarget = null;
          showView("chooser");
          announce("Returned to setup choices. Local Hub was stopped.");
          if (options.focusRemote) {
            focusRemoteSetup();
          } else {
            focusHeading(chooserHeading);
          }
        }
      } else {
        if (localStatus.state === "starting") {
          const stopped = await invoke("stop_local_hub", {});
          localStatus = normalizeLocalStatus(stopped);
        }
        splashReturnTarget = null;
        managerReturnTarget = null;
        showView("manager");
        renderManager();
        schedulePollIfNeeded();
        announce("Returned to Hub Manager.");
        if (options.focusRemote) {
          focusRemoteSetup();
        } else {
          focusHeading(managerHeading);
        }
      }
    } catch (reason) {
      const msg = errorMessage(reason, "Couldn't stop the Local Hub.");
      setBanner(splashErrorPanel, splashErrorText, msg);
      announce(msg);
    } finally {
      backInFlight = false;
      setBusy(false);
      syncBackControls();
    }
  }

  async function handleManagerBack() {
    if (backInFlight) return;
    backInFlight = true;
    localSetupEpoch += 1;
    clearPoll();
    setBanner(managerErrorBanner, managerErrorText, "");
    syncBackControls();

    try {
      const returnToSplash =
        managerReturnTarget === "splash" &&
        remoteHubs().length > 0 &&
        !localSetupUncommitted;
      if (returnToSplash) {
        managerReturnTarget = null;
        showView("splash");
        renderSplash();
        schedulePollIfNeeded();
        announce("Returned to Local Hub status.");
        focusHeading(splashHeading);
        return;
      }

      if (localStatus.configured || localSetupUncommitted) {
        const res = await invoke("cancel_local_hub_setup", {});
        applyCancelledLocalState(res);
      }
      localSetupUncommitted = false;
      diagnosticsForcedVisible = false;
      diagnosticsDetails.open = false;
      chooserLocalStatus.hidden = true;
      chooserLocalCancelBtn.hidden = true;
      managerReturnTarget = null;
      splashReturnTarget = null;
      setBanner(chooserErrorPanel, chooserErrorText, "");
      setBanner(splashErrorPanel, splashErrorText, "");
      setBanner(localErrorBanner, localErrorText, "");
      showView("chooser");
      announce("Returned to setup choices.");
      focusHeading(chooserHeading);
    } catch (reason) {
      const msg = errorMessage(reason, "Couldn't return to setup.");
      setBanner(managerErrorBanner, managerErrorText, msg);
      announce(msg);
    } finally {
      backInFlight = false;
      setBusy(false);
      syncBackControls();
    }
  }

  async function runLocalSetup(enableLocalNode, source) {
    const epoch = ++localSetupEpoch;
    setBanner(chooserErrorPanel, chooserErrorText, "");
    setBanner(managerErrorBanner, managerErrorText, "");
    setBusy(true);
    if (source === "chooser") {
      chooserRetryAction = "setup";
      chooserLocalStatus.textContent = "Starting your local Hub…";
      chooserLocalStatus.hidden = false;
      chooserLocalCancelBtn.hidden = false;
    }
    announce("Setting up Local Hub…");
    try {
      const status = await invoke("setup_local_hub", {
        enableLocalNode: Boolean(enableLocalNode),
      });
      if (epoch !== localSetupEpoch) return;
      localStatus = normalizeLocalStatus(status);
      localSetupUncommitted = true;
      try {
        const updated = await invoke("list_hubs", {});
        if (epoch !== localSetupEpoch) return;
        if (updated && typeof updated === "object") {
          settings = updated;
        }
      } catch {
        // Keep moving with the status returned by setup_local_hub.
      }
      if (epoch !== localSetupEpoch) return;
      chooserLocalStatus.hidden = true;
      chooserLocalCancelBtn.hidden = true;
      if (localStatus.state === "error") {
        managerReturnTarget = source === "chooser" ? "chooser" : null;
        openDiagnostics();
      } else if (localStatus.state === "starting") {
        splashReturnTarget = source === "chooser" ? "chooser" : "manager";
        showView("splash");
        renderSplash();
        schedulePollIfNeeded();
      } else {
        managerReturnTarget = source === "chooser" ? "chooser" : null;
        showView("manager");
        renderManager();
        schedulePollIfNeeded();
      }
    } catch (reason) {
      if (epoch !== localSetupEpoch) return;
      const msg = errorMessage(reason, "Couldn't set up the Local Hub.");
      if (source === "chooser") {
        setBanner(chooserErrorPanel, chooserErrorText, msg);
        chooserLocalStatus.hidden = true;
        chooserLocalCancelBtn.hidden = true;
      } else {
        setBanner(managerErrorBanner, managerErrorText, msg);
      }
      announce(msg);
    } finally {
      if (epoch === localSetupEpoch) {
        setBusy(false);
      }
    }
  }

  async function runLocalAction(command, args, fallbackError) {
    setBanner(managerErrorBanner, managerErrorText, "");
    setBanner(splashErrorPanel, splashErrorText, "");
    setBusy(true);
    try {
      const status = await invoke(command, args);
      applyLocalStatus(status);
      if (
        command === "start_local_hub" &&
        args.openWhenReady &&
        localStatus.state === "starting"
      ) {
        if (viewMode === "manager") {
          splashReturnTarget = "manager";
        }
        showView("splash");
        renderSplash();
        schedulePollIfNeeded();
      }
    } catch (reason) {
      renderLocalCard();
      const msg = errorMessage(reason, fallbackError);
      if (viewMode === "splash") {
        setBanner(splashErrorPanel, splashErrorText, msg);
      } else {
        setBanner(managerErrorBanner, managerErrorText, msg);
      }
      announce(msg);
    } finally {
      setBusy(false);
    }
  }

  async function submitRemoteHub(
    formLabelInput,
    formUrlInput,
    errorTarget,
    options = {},
  ) {
    setInlineError(errorTarget, "");
    setBanner(managerErrorBanner, managerErrorText, "");
    const rawUrl = formUrlInput.value.trim();
    if (!rawUrl) {
      setInlineError(errorTarget, "Enter a Hub URL to connect.");
      formUrlInput.focus();
      return;
    }
    const label = formLabelInput.value.trim();
    const epoch = ++remoteSubmitEpoch;
    setBusy(true);
    if (options.fromChooser && chooserRemoteCancelBtn) {
      chooserRemoteCancelBtn.hidden = false;
    }
    try {
      await invoke("add_hub", {
        url: rawUrl,
        label: label.length > 0 ? label : null,
      });
    } catch (reason) {
      if (epoch !== remoteSubmitEpoch) return;
      setInlineError(
        errorTarget,
        errorMessage(reason, "The Hub couldn't be opened."),
      );
      if (chooserRemoteCancelBtn) {
        chooserRemoteCancelBtn.hidden = true;
      }
      setBusy(false);
    }
  }

  async function loadInitialState() {
    clearPoll();
    setBanner(chooserErrorPanel, chooserErrorText, "");
    setBanner(managerErrorBanner, managerErrorText, "");
    setBanner(splashErrorPanel, splashErrorText, "");

    const [hubsResult, statusResult] = await Promise.allSettled([
      invoke("list_hubs", {}),
      invoke("get_local_hub_status", {}),
    ]);

    let loadError = null;
    if (hubsResult.status === "fulfilled" && hubsResult.value) {
      settings = hubsResult.value;
    } else if (hubsResult.status === "rejected") {
      loadError = errorMessage(
        hubsResult.reason,
        "Saved Hubs couldn't be loaded.",
      );
    }

    if (statusResult.status === "fulfilled") {
      localStatus = normalizeLocalStatus(statusResult.value);
    } else if (statusResult.status === "rejected") {
      localStatus = { ...DEFAULT_LOCAL_STATUS };
      if (!loadError) {
        loadError = errorMessage(
          statusResult.reason,
          "Local Hub status couldn't be loaded.",
        );
      }
    }

    const hubs = Array.isArray(settings?.hubs) ? settings.hubs : [];

    if (queryDiagnostics) {
      openDiagnostics();
      if (loadError) {
        setBanner(managerErrorBanner, managerErrorText, loadError);
      }
    } else if (queryBootLocal) {
      if (localStatus.state === "error") {
        openDiagnostics();
      } else {
        showView("splash");
        renderSplash();
        if (loadError) {
          setBanner(splashErrorPanel, splashErrorText, loadError);
        }
      }
    } else if (hubs.length === 0 && !localStatus.configured) {
      chooserRetryAction = "load";
      showView("chooser");
      if (loadError) {
        setBanner(chooserErrorPanel, chooserErrorText, loadError);
      }
    } else {
      showView("manager");
      renderManager();
      if (loadError) {
        setBanner(managerErrorBanner, managerErrorText, loadError);
      }
    }

    schedulePollIfNeeded();
  }

  // Chooser events
  chooserStartLocalBtn.addEventListener("click", () => {
    void runLocalSetup(chooserLocalNode.checked, "chooser");
  });
  chooserLocalCancelBtn.addEventListener("click", () => {
    void cancelLocalSetupFromChooser();
  });
  chooserRetryBtn.addEventListener("click", () => {
    if (chooserRetryAction === "setup") {
      void runLocalSetup(chooserLocalNode.checked, "chooser");
    } else {
      void loadInitialState();
    }
  });
  chooserViewLogsBtn.addEventListener("click", () => {
    openDiagnostics();
  });
  chooserUseRemoteBtn.addEventListener("click", () => {
    focusRemoteSetup();
  });
  chooserRemoteForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitRemoteHub(
      chooserRemoteLabel,
      chooserRemoteUrl,
      chooserRemoteError,
      { fromChooser: true },
    );
  });
  chooserRemoteCancelBtn.addEventListener("click", () => {
    remoteSubmitEpoch += 1;
    chooserRemoteCancelBtn.hidden = true;
    setInlineError(chooserRemoteError, "");
    setBusy(false);
    announce("Cancelled connecting to remote Hub.");
    chooserRemoteUrl.focus();
  });

  // Splash events
  splashBackBtn.addEventListener("click", () => {
    void handleSplashBack();
  });
  splashOpenBtn.addEventListener("click", () => {
    void runLocalAction(
      "start_local_hub",
      { openWhenReady: true },
      "Couldn't open the Local Hub.",
    );
  });
  splashStartBtn.addEventListener("click", () => {
    void runLocalAction(
      "start_local_hub",
      { openWhenReady: true },
      "Couldn't start the Local Hub.",
    );
  });
  splashRetryBtn.addEventListener("click", () => {
    void runLocalAction(
      "start_local_hub",
      { openWhenReady: true },
      "Couldn't start the Local Hub.",
    );
  });
  splashErrorLogsBtn.addEventListener("click", () => {
    openDiagnostics();
  });
  splashSwitchRemoteBtn.addEventListener("click", () => {
    if (shouldCancelLocalSetupOnBack() && remoteHubs().length === 0) {
      void handleSplashBack({ focusRemote: true });
    } else {
      focusRemoteSetup();
    }
  });
  splashManagerBtn.addEventListener("click", () => {
    managerReturnTarget =
      localSetupUncommitted || remoteHubs().length === 0 ? "chooser" : "splash";
    showView("manager");
    renderManager();
    schedulePollIfNeeded();
  });
  splashLogsBtn.addEventListener("click", () => {
    openDiagnostics();
  });

  // Manager navigation events
  managerBackBtn.addEventListener("click", () => {
    void handleManagerBack();
  });

  // Local Hub control events
  localOpenBtn.addEventListener("click", () => {
    void runLocalAction(
      "start_local_hub",
      { openWhenReady: true },
      "Couldn't open the Local Hub.",
    );
  });
  localStartBtn.addEventListener("click", () => {
    void runLocalAction(
      "start_local_hub",
      { openWhenReady: false },
      "Couldn't start the Local Hub.",
    );
  });
  localStopBtn.addEventListener("click", () => {
    void runLocalAction("stop_local_hub", {}, "Couldn't stop the Local Hub.");
  });
  localRestartBtn.addEventListener("click", () => {
    void runLocalAction(
      "restart_local_hub",
      { openWhenReady: false },
      "Couldn't restart the Local Hub.",
    );
  });
  managerLocalNode.addEventListener("change", () => {
    const enabled = managerLocalNode.checked;
    void runLocalAction(
      "set_local_node_enabled",
      { enabled },
      "Couldn't update local computer access.",
    );
  });
  setupCardStartBtn.addEventListener("click", () => {
    void runLocalSetup(setupCardLocalNode.checked, "manager");
  });

  // Error recovery events
  localErrorRetryBtn.addEventListener("click", () => {
    void runLocalAction(
      "restart_local_hub",
      { openWhenReady: false },
      "Couldn't restart the Local Hub.",
    );
  });
  localErrorLogsBtn.addEventListener("click", () => {
    openDiagnostics();
  });
  localErrorRemoteBtn.addEventListener("click", () => {
    focusRemoteSetup();
  });
  managerErrorRetryBtn.addEventListener("click", () => {
    void loadInitialState();
  });
  managerErrorLogsBtn.addEventListener("click", () => {
    openDiagnostics();
  });
  managerErrorRemoteBtn.addEventListener("click", () => {
    focusRemoteSetup();
  });

  // Diagnostics events
  diagnosticsDetails.addEventListener("toggle", () => {
    if (diagnosticsDetails.open && !logsLoading) {
      void loadLogs();
    }
  });
  refreshLogsBtn.addEventListener("click", () => {
    void loadLogs();
  });
  copyLogsBtn.addEventListener("click", () => {
    void copyLogs();
  });
  logsRetryBtn.addEventListener("click", () => {
    void loadLogs();
  });

  // Remote Hub add form
  hubForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitRemoteHub(labelInput, urlInput, formErrorEl);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && pendingRemoveHubId !== null) {
      pendingRemoveHubId = null;
      renderRemoteHubs();
    }
  });

  window.addEventListener("pagehide", () => {
    clearPoll();
    if (typeof unlistenStatus === "function") {
      unlistenStatus();
      unlistenStatus = null;
    }
  });

  void subscribeToStatusEvents();
  void loadInitialState();
}

if (
  typeof document !== "undefined" &&
  document.getElementById("chooser-view")
) {
  mountDesktopUi();
}
