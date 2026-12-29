import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withDom } from "@bokybot/client/testing/rtl";
import { mountDesktopUi } from "./setup.js";

withDom();

const UI_DIR = import.meta.dir;
const INDEX_HTML = readFileSync(join(UI_DIR, "index.html"), "utf8");
const SETUP_JS = readFileSync(join(UI_DIR, "setup.js"), "utf8");
const SETUP_CSS = readFileSync(join(UI_DIR, "setup.css"), "utf8");

type HubMode = "local" | "remote";

interface HubEntry {
  id: string;
  label: string;
  mode: HubMode;
  url: string;
  port?: number;
}

interface SettingsV3 {
  version: 3;
  activeHubId: string | null;
  keepRunningInBackground: boolean;
  localHub: {
    enabled: boolean;
    preferredPort: number;
    bindMode: "loopback" | "custom";
    bindHost: string;
    tlsTerminatedUpstream: boolean;
    allowedOrigins: string[];
    localNodeEnabled: boolean;
  };
  hubs: HubEntry[];
}

interface LocalHubStatusPayload {
  configured: boolean;
  state: "stopped" | "starting" | "running" | "stopping" | "error";
  port: number | null;
  url: string | null;
  pid: number | null;
  localNodeEnabled: boolean;
  localNodeState:
    | "not_installed"
    | "installing"
    | "running"
    | "stopped"
    | "error";
  error: string | null;
}

interface LocalHubLogsPayload {
  hubLog: string;
  nodeLog: string;
  dataDir: string;
}

interface InvokeCall {
  cmd: string;
  args: Record<string, unknown>;
}

const DEFAULT_SETTINGS: SettingsV3 = {
  version: 3,
  activeHubId: null,
  keepRunningInBackground: true,
  localHub: {
    enabled: false,
    preferredPort: 18080,
    bindMode: "loopback",
    bindHost: "127.0.0.1",
    tlsTerminatedUpstream: false,
    allowedOrigins: [],
    localNodeEnabled: true,
  },
  hubs: [],
};

const DEFAULT_LOCAL_STATUS: LocalHubStatusPayload = {
  configured: false,
  state: "stopped",
  port: null,
  url: null,
  pid: null,
  localNodeEnabled: false,
  localNodeState: "not_installed",
  error: null,
};

function makeSettings(over: Partial<SettingsV3> = {}): SettingsV3 {
  return {
    ...DEFAULT_SETTINGS,
    ...over,
    localHub: {
      ...DEFAULT_SETTINGS.localHub,
      ...over.localHub,
    },
    hubs: over.hubs ? [...over.hubs] : [],
  };
}

function makeStatus(
  over: Partial<LocalHubStatusPayload> = {},
): LocalHubStatusPayload {
  return { ...DEFAULT_LOCAL_STATUS, ...over };
}

async function flush(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

interface HarnessOptions {
  search?: string;
  invoke?: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
  hasEventApi?: boolean;
  clipboardWrite?: (text: string) => Promise<void>;
}

interface Harness {
  calls: InvokeCall[];
  emitStatus: (payload: LocalHubStatusPayload) => void;
  unlistenCalls: () => number;
  runNextTimer: (minDelay?: number) => Promise<void>;
  pendingTimers: () => Array<{ id: number; delay: number }>;
  copied: () => string[];
  cleanup: () => void;
}

const activeCleanups: Array<() => void> = [];

function mustGet<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
}

function setInputValue(id: string, value: string): void {
  const input = mustGet<HTMLInputElement>(id);
  input.value = value;
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function mountApp(options: HarnessOptions = {}): Harness {
  const parser = new window.DOMParser();
  const parsed = parser.parseFromString(INDEX_HTML, "text/html");
  document.body.replaceChildren(...Array.from(parsed.body.childNodes));

  const search = options.search ?? "";
  window.history.replaceState({}, "", `/index.html${search}`);

  const calls: InvokeCall[] = [];
  const copiedTexts: string[] = [];
  let unlistenCount = 0;
  let statusListener: ((event: { payload: unknown }) => void) | null = null;

  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; delay: number }>();

  const fakeSetTimeout = (fn: () => void, delay = 0): number => {
    const id = nextTimerId;
    nextTimerId += 1;
    timers.set(id, { fn, delay });
    return id;
  };
  const fakeClearTimeout = (id: number): void => {
    timers.delete(id);
  };

  Object.defineProperty(window, "setTimeout", {
    value: fakeSetTimeout,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, "clearTimeout", {
    value: fakeClearTimeout,
    configurable: true,
    writable: true,
  });

  const tauri: {
    core: {
      invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
    event?: {
      listen: (
        name: string,
        handler: (event: { payload: unknown }) => void,
      ) => Promise<() => void>;
    };
  } = {
    core: {
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        calls.push({ cmd, args });
        if (options.invoke) {
          return await options.invoke(cmd, args);
        }
        if (cmd === "list_hubs") return DEFAULT_SETTINGS;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        throw new Error(`unexpected invoke: ${cmd}`);
      },
    },
  };

  if (options.hasEventApi !== false) {
    tauri.event = {
      listen: async (name, handler) => {
        if (name === "local-hub-status") {
          statusListener = handler;
        }
        return () => {
          unlistenCount += 1;
          if (statusListener === handler) {
            statusListener = null;
          }
        };
      },
    };
  }

  Object.defineProperty(window, "__TAURI__", {
    value: tauri,
    configurable: true,
    writable: true,
  });

  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: async (text: string) => {
        if (options.clipboardWrite) {
          await options.clipboardWrite(text);
        }
        copiedTexts.push(text);
      },
    },
    configurable: true,
    writable: true,
  });

  // Mount the real setup.js module directly against this isolated happy-dom window.
  mountDesktopUi({ window, document, navigator, URLSearchParams });

  const cleanup = () => {
    window.dispatchEvent(new window.Event("pagehide"));
    timers.clear();
  };
  activeCleanups.push(cleanup);

  return {
    calls,
    emitStatus: (payload) => {
      if (statusListener) {
        statusListener({ payload });
      }
    },
    unlistenCalls: () => unlistenCount,
    runNextTimer: async (minDelay = 0) => {
      const entry = [...timers.entries()].find(([, t]) => t.delay >= minDelay);
      if (!entry) return;
      const [id, timer] = entry;
      timers.delete(id);
      timer.fn();
      await flush();
    },
    pendingTimers: () =>
      [...timers.entries()].map(([id, t]) => ({ id, delay: t.delay })),
    copied: () => copiedTexts,
    cleanup,
  };
}

beforeEach(() => {
  document.body.replaceChildren();
});

afterEach(() => {
  while (activeCleanups.length > 0) {
    activeCleanups.pop()?.();
  }
});

describe("first-launch dual-mode chooser", () => {
  test("shows both Local and Remote cards when no hubs exist and Local Hub is unconfigured", async () => {
    mountApp();
    await flush();

    expect(mustGet("chooser-view").hidden).toBe(false);
    expect(mustGet("splash-view").hidden).toBe(true);
    expect(mustGet("manager-view").hidden).toBe(true);

    const toggle = mustGet<HTMLInputElement>("chooser-local-node");
    expect(toggle.checked).toBe(true);
    expect(mustGet("chooser-local-heading").textContent).toContain(
      "Run locally on this computer",
    );
    expect(mustGet("chooser-remote-heading").textContent).toContain(
      "Connect to a remote Hub",
    );
    expect(mustGet("chooser-view").textContent).toContain("Recommended");
    expect(mustGet("chooser-view").textContent?.replace(/\s+/g, " ")).toContain(
      "no VPS, Docker, or terminal needed",
    );
    expect(mustGet("chooser-view").textContent).toContain(
      "Allow bots to use this computer",
    );
  });

  test("starts Local Hub with enableLocalNode matching the toggle and transitions to splash while starting", async () => {
    const app = mountApp({
      invoke: async (cmd, args) => {
        if (cmd === "list_hubs") return DEFAULT_SETTINGS;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "setup_local_hub") {
          expect(args).toEqual({ enableLocalNode: false });
          return makeStatus({
            configured: true,
            state: "starting",
            port: 18080,
            url: "http://127.0.0.1:18080",
            localNodeEnabled: false,
          });
        }
        return makeSettings();
      },
    });
    await flush();

    mustGet<HTMLInputElement>("chooser-local-node").checked = false;
    mustGet("chooser-start-local").click();
    await flush();

    expect(mustGet("splash-view").hidden).toBe(false);
    expect(mustGet("chooser-view").hidden).toBe(true);
    expect(mustGet("splash-state-text").textContent).toBe("Starting…");
    expect(app.calls.some((c) => c.cmd === "setup_local_hub")).toBe(true);
    expect(app.pendingTimers().some((t) => t.delay === 1000)).toBe(true);
  });

  test("connects to a remote Hub from the chooser form and trims label and URL", async () => {
    const app = mountApp({
      invoke: async (cmd) => {
        if (cmd === "list_hubs") return DEFAULT_SETTINGS;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "add_hub") {
          return {
            id: "home-abc",
            label: "Home VPS",
            mode: "remote",
            url: "https://hub.example.com",
          };
        }
        return null;
      },
    });
    await flush();

    setInputValue("chooser-remote-label", "  Home VPS  ");
    setInputValue("chooser-remote-url", "  https://hub.example.com  ");
    mustGet<HTMLFormElement>("chooser-remote-form").dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }),
    );
    await flush();

    const addCall = app.calls.find((c) => c.cmd === "add_hub");
    expect(addCall?.args).toEqual({
      url: "https://hub.example.com",
      label: "Home VPS",
    });
  });

  test("shows error recovery actions (Retry, View logs, Switch to remote Hub) when setup_local_hub fails", async () => {
    let attempts = 0;
    const app = mountApp({
      invoke: async (cmd) => {
        if (cmd === "list_hubs") return DEFAULT_SETTINGS;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "setup_local_hub") {
          attempts += 1;
          if (attempts === 1) throw "Sidecar binary missing";
          return makeStatus({
            configured: true,
            state: "running",
            port: 18080,
            url: "http://127.0.0.1:18080",
            localNodeEnabled: true,
            localNodeState: "running",
          });
        }
        if (cmd === "get_local_hub_logs") {
          return {
            hubLog: "boot failed",
            nodeLog: "",
            dataDir: "/tmp/boky",
          } satisfies LocalHubLogsPayload;
        }
        return DEFAULT_SETTINGS;
      },
    });
    await flush();

    mustGet("chooser-start-local").click();
    await flush();

    expect(mustGet("chooser-error-panel").hidden).toBe(false);
    expect(mustGet("chooser-error-text").textContent).toBe(
      "Sidecar binary missing",
    );
    expect(mustGet("chooser-retry-btn").textContent).toBe("Retry");
    expect(mustGet("chooser-view-logs-btn").textContent).toBe("View logs");
    expect(mustGet("chooser-use-remote-btn").textContent).toContain(
      "Switch to remote Hub",
    );

    // Retry re-invokes setup_local_hub cleanly.
    mustGet("chooser-retry-btn").click();
    await flush();
    expect(attempts).toBe(2);
    expect(mustGet("manager-view").hidden).toBe(false);
    expect(mustGet("local-state-text").textContent).toBe("Running on :18080");
    expect(app.calls.filter((c) => c.cmd === "setup_local_hub").length).toBe(2);
  });

  test("falls back cleanly with inline error when remote URL is blank", async () => {
    const app = mountApp();
    await flush();

    setInputValue("chooser-remote-url", "   ");
    mustGet<HTMLFormElement>("chooser-remote-form").dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }),
    );
    await flush();

    expect(mustGet("chooser-remote-error").hidden).toBe(false);
    expect(app.calls.some((c) => c.cmd === "add_hub")).toBe(false);
  });
});

describe("boot splash (?boot=local)", () => {
  test("updates live from local-hub-status events and opens manager on escape hatch", async () => {
    const app = mountApp({
      search: "?boot=local",
      invoke: async (cmd) => {
        if (cmd === "list_hubs") {
          return makeSettings({
            activeHubId: "local",
            localHub: { ...DEFAULT_SETTINGS.localHub, enabled: true },
            hubs: [
              {
                id: "local",
                label: "This Computer",
                mode: "local",
                url: "http://127.0.0.1:18080",
                port: 18080,
              },
            ],
          });
        }
        if (cmd === "get_local_hub_status") {
          return makeStatus({
            configured: true,
            state: "starting",
            port: 18080,
            url: "http://127.0.0.1:18080",
            localNodeEnabled: true,
            localNodeState: "installing",
          });
        }
        return null;
      },
    });
    await flush();

    expect(mustGet("splash-view").hidden).toBe(false);
    expect(mustGet("splash-state-text").textContent).toBe("Starting…");
    expect(mustGet("splash-node-pill").textContent).toBe(
      "Computer access: Setting up…",
    );

    app.emitStatus(
      makeStatus({
        configured: true,
        state: "running",
        port: 18081,
        url: "http://127.0.0.1:18081",
        pid: 4242,
        localNodeEnabled: true,
        localNodeState: "running",
      }),
    );
    await flush();

    expect(mustGet("splash-state-text").textContent).toBe("Running on :18081");
    expect(mustGet("splash-open-btn").hidden).toBe(false);
    expect(mustGet("splash-spinner").hidden).toBe(true);

    mustGet("splash-manager-btn").click();
    await flush();
    expect(mustGet("manager-view").hidden).toBe(false);
    expect(mustGet("local-hub-url").textContent).toBe("http://127.0.0.1:18081");
    expect(mustGet("local-hub-pid").textContent).toBe("PID 4242");
  });

  test("polls every 1000ms while starting when event listener is unavailable", async () => {
    let statusCalls = 0;
    const app = mountApp({
      search: "?boot=local",
      hasEventApi: false,
      invoke: async (cmd) => {
        if (cmd === "list_hubs") {
          return makeSettings({
            activeHubId: "local",
            localHub: { ...DEFAULT_SETTINGS.localHub, enabled: true },
          });
        }
        if (cmd === "get_local_hub_status") {
          statusCalls += 1;
          if (statusCalls === 1) {
            return makeStatus({
              configured: true,
              state: "starting",
              port: 18080,
            });
          }
          return makeStatus({
            configured: true,
            state: "running",
            port: 18080,
            url: "http://127.0.0.1:18080",
            localNodeEnabled: true,
            localNodeState: "running",
          });
        }
        return null;
      },
    });
    await flush();

    expect(statusCalls).toBe(1);
    expect(app.pendingTimers()).toEqual([{ id: 1, delay: 1000 }]);

    await app.runNextTimer(1000);
    expect(statusCalls).toBe(2);
    expect(mustGet("splash-state-text").textContent).toBe("Running on :18080");
  });

  test("automatically transitions from splash to diagnostics when Local Hub enters error state", async () => {
    const app = mountApp({
      search: "?boot=local",
      invoke: async (cmd) => {
        if (cmd === "list_hubs") {
          return makeSettings({
            activeHubId: "local",
            localHub: { ...DEFAULT_SETTINGS.localHub, enabled: true },
          });
        }
        if (cmd === "get_local_hub_status") {
          return makeStatus({
            configured: true,
            state: "starting",
            port: 18080,
          });
        }
        if (cmd === "get_local_hub_logs") {
          return {
            hubLog: "fatal: migration incompatible",
            nodeLog: "node stopped",
            dataDir: "/home/user/.local/share/bot.boky.desktop/hub-data",
          } satisfies LocalHubLogsPayload;
        }
        return null;
      },
    });
    await flush();

    expect(mustGet("splash-view").hidden).toBe(false);

    app.emitStatus(
      makeStatus({
        configured: true,
        state: "error",
        port: 18080,
        error: "Database schema is incompatible.",
      }),
    );
    await flush();

    expect(mustGet("manager-view").hidden).toBe(false);
    expect(mustGet("local-error-banner").hidden).toBe(false);
    expect(mustGet("local-error-text").textContent).toBe(
      "Database schema is incompatible.",
    );
    expect(mustGet<HTMLDetailsElement>("diagnostics-details").open).toBe(true);
    expect(mustGet("hub-log").textContent).toBe(
      "fatal: migration incompatible",
    );
    expect(mustGet("node-log").textContent).toBe("node stopped");
  });
});

describe("hub manager, local hub controls, and remote hubs", () => {
  test("renders Local Hub card separately from Remote Hubs and wires Start/Stop/Restart/Node toggle", async () => {
    const status = makeStatus({
      configured: true,
      state: "running",
      port: 18080,
      url: "http://127.0.0.1:18080",
      pid: 9001,
      localNodeEnabled: true,
      localNodeState: "running",
    });

    const app = mountApp({
      invoke: async (cmd, args) => {
        if (cmd === "list_hubs") {
          return makeSettings({
            activeHubId: "local",
            localHub: { ...DEFAULT_SETTINGS.localHub, enabled: true },
            hubs: [
              {
                id: "local",
                label: "This Computer",
                mode: "local",
                url: "http://127.0.0.1:18080",
                port: 18080,
              },
              {
                id: "vps-1",
                label: "Work VPS",
                mode: "remote",
                url: "https://work.example.com",
              },
            ],
          });
        }
        if (cmd === "get_local_hub_status") return status;
        if (cmd === "stop_local_hub") {
          return makeStatus({
            configured: true,
            state: "stopped",
            port: 18080,
            localNodeEnabled: true,
            localNodeState: "stopped",
          });
        }
        if (cmd === "start_local_hub") {
          return makeStatus({
            configured: true,
            state: "running",
            port: 18080,
            url: "http://127.0.0.1:18080",
            localNodeEnabled: true,
            localNodeState: "running",
          });
        }
        if (cmd === "restart_local_hub") {
          return makeStatus({
            configured: true,
            state: "stopping",
            port: 18080,
            localNodeEnabled: true,
            localNodeState: "stopped",
          });
        }
        if (cmd === "set_local_node_enabled") {
          return makeStatus({
            configured: true,
            state: "running",
            port: 18080,
            url: "http://127.0.0.1:18080",
            localNodeEnabled: Boolean(args.enabled),
            localNodeState: args.enabled ? "running" : "stopped",
          });
        }
        return null;
      },
    });
    await flush();

    expect(mustGet("manager-view").hidden).toBe(false);
    expect(mustGet("local-hub-configured").hidden).toBe(false);
    expect(mustGet("local-hub-setup-card").hidden).toBe(true);
    expect(mustGet("local-active-badge").hidden).toBe(false);
    expect(mustGet("local-state-text").textContent).toBe("Running on :18080");
    expect(mustGet("local-node-pill").textContent).toBe(
      "Computer access: Connected",
    );

    // Local Hub is not duplicated inside the Remote Hubs list.
    const remoteItems = mustGet("hub-list").querySelectorAll(".hub-card");
    expect(remoteItems.length).toBe(1);
    expect(remoteItems[0]?.textContent).toContain("Work VPS");

    // Stop -> Start
    mustGet("local-stop-btn").click();
    await flush();
    expect(mustGet("local-state-text").textContent).toBe("Stopped");
    expect(mustGet("local-start-btn").hidden).toBe(false);
    expect(mustGet("local-stop-btn").hidden).toBe(true);

    mustGet("local-start-btn").click();
    await flush();
    expect(mustGet("local-state-text").textContent).toBe("Running on :18080");

    // Toggle computer access off
    const nodeToggle = mustGet<HTMLInputElement>("manager-local-node");
    nodeToggle.checked = false;
    nodeToggle.dispatchEvent(new window.Event("change", { bubbles: true }));
    await flush();
    expect(
      app.calls.find((c) => c.cmd === "set_local_node_enabled")?.args,
    ).toEqual({ enabled: false });

    // Restart transitions through stopping and starts polling
    mustGet("local-restart-btn").click();
    await flush();
    expect(mustGet("local-state-text").textContent).toBe("Stopping…");
    expect(app.pendingTimers().some((t) => t.delay === 1000)).toBe(true);
  });

  test("shows compact 1-click Local Hub setup card when only remote hubs exist", async () => {
    const app = mountApp({
      invoke: async (cmd) => {
        if (cmd === "list_hubs") {
          return makeSettings({
            activeHubId: "vps-1",
            hubs: [
              {
                id: "vps-1",
                label: "Work VPS",
                mode: "remote",
                url: "https://work.example.com",
              },
            ],
          });
        }
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "setup_local_hub") {
          return makeStatus({
            configured: true,
            state: "starting",
            port: 18080,
          });
        }
        return null;
      },
    });
    await flush();

    expect(mustGet("manager-view").hidden).toBe(false);
    expect(mustGet("local-hub-configured").hidden).toBe(true);
    expect(mustGet("local-hub-setup-card").hidden).toBe(false);
    expect(mustGet("setup-card-start-btn").textContent).toContain(
      "Set up Local Hub on this computer",
    );

    mustGet("setup-card-start-btn").click();
    await flush();
    expect(app.calls.find((c) => c.cmd === "setup_local_hub")?.args).toEqual({
      enableLocalNode: true,
    });
  });

  test("uses inline confirmation for removing a remote Hub and Escape cancels it", async () => {
    const settings = makeSettings({
      activeHubId: "vps-1",
      hubs: [
        {
          id: "vps-1",
          label: "Work VPS",
          mode: "remote",
          url: "https://work.example.com",
        },
      ],
    });

    const app = mountApp({
      invoke: async (cmd) => {
        if (cmd === "list_hubs") return settings;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "remove_hub") return makeSettings({ hubs: [] });
        return null;
      },
    });
    await flush();

    const firstRemove = () =>
      [...mustGet("hub-list").querySelectorAll("button")].find(
        (b) => b.textContent === "Remove",
      );
    firstRemove()?.click();
    expect(mustGet("hub-list").textContent).toContain("Confirm remove");

    // Escape cancels inline confirmation without calling remove_hub.
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape" }),
    );
    expect(mustGet("hub-list").textContent).not.toContain("Confirm remove");
    expect(app.calls.some((c) => c.cmd === "remove_hub")).toBe(false);

    // Clicking Remove then Confirm remove invokes remove_hub.
    firstRemove()?.click();
    const confirmBtn = [...mustGet("hub-list").querySelectorAll("button")].find(
      (b) => b.textContent === "Confirm remove",
    );
    confirmBtn?.click();
    await flush();

    expect(app.calls.find((c) => c.cmd === "remove_hub")?.args).toEqual({
      hubId: "vps-1",
    });
    expect(mustGet("hubs-section").hidden).toBe(true);
  });
});

describe("diagnostics view (?view=diagnostics) and XSS safety", () => {
  test("auto-expands logs, refreshes, copies logs, and renders untrusted log HTML as plain text", async () => {
    let logVersion = 0;
    const xss = '<img src=x onerror="window.__pwn=1">';
    const app = mountApp({
      search: "?view=diagnostics",
      invoke: async (cmd) => {
        if (cmd === "list_hubs") {
          return makeSettings({
            activeHubId: "local",
            localHub: { ...DEFAULT_SETTINGS.localHub, enabled: true },
          });
        }
        if (cmd === "get_local_hub_status") {
          return makeStatus({
            configured: true,
            state: "error",
            port: 18080,
            error: `Crash ${xss}`,
          });
        }
        if (cmd === "get_local_hub_logs") {
          logVersion += 1;
          return {
            hubLog: `line ${logVersion} ${xss}`,
            nodeLog: "node ok",
            dataDir: "/tmp/boky-data",
          } satisfies LocalHubLogsPayload;
        }
        return null;
      },
    });
    await flush();

    expect(mustGet("manager-view").hidden).toBe(false);
    expect(mustGet("local-error-banner").hidden).toBe(false);
    expect(mustGet<HTMLDetailsElement>("diagnostics-details").open).toBe(true);
    expect(mustGet("hub-log").textContent).toBe(`line 1 ${xss}`);
    expect(mustGet("hub-log").querySelector("img")).toBeNull();
    expect(mustGet("local-error-text").querySelector("img")).toBeNull();
    expect(mustGet("logs-data-dir").textContent).toBe("/tmp/boky-data");

    mustGet("refresh-logs-btn").click();
    await flush();
    expect(mustGet("hub-log").textContent).toBe(`line 2 ${xss}`);

    mustGet("copy-logs-btn").click();
    await flush();
    expect(app.copied().length).toBe(1);
    expect(app.copied()[0]).toContain("line 2");
    expect(app.copied()[0]).toContain("/tmp/boky-data");
  });

  test("unsubscribes event listener and clears timers on pagehide", async () => {
    const app = mountApp({
      search: "?boot=local",
      invoke: async (cmd) => {
        if (cmd === "list_hubs") return DEFAULT_SETTINGS;
        if (cmd === "get_local_hub_status") {
          return makeStatus({ configured: true, state: "starting" });
        }
        return null;
      },
    });
    await flush();

    expect(app.pendingTimers().length).toBe(1);
    app.cleanup();
    expect(app.unlistenCalls()).toBe(1);
    expect(app.pendingTimers().length).toBe(0);
  });
});

describe("CSP and accessibility contracts", () => {
  test("index.html and setup.js obey strict CSP without inline scripts, styles, handlers, or innerHTML", () => {
    expect(INDEX_HTML).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(INDEX_HTML).not.toMatch(/\sstyle\s*=/i);
    expect(INDEX_HTML).not.toMatch(/\son[a-z]+\s*=/i);
    expect(INDEX_HTML).not.toMatch(
      /\b(?:src|href|action|formaction|poster|data)\s*=\s*["']https?:\/\//i,
    );

    const setupCode = SETUP_JS.replace(/^\s*\/\/.*$/gm, "");
    expect(setupCode).not.toMatch(/\binnerHTML\b/);
    expect(setupCode).not.toMatch(/\bouterHTML\b/);
    expect(setupCode).not.toMatch(/\binsertAdjacentHTML\b/);
    expect(setupCode).not.toMatch(/\bdocument\.write\b/);
    expect(setupCode).not.toMatch(/\.style\./);
    expect(setupCode).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/i);
  });

  test("setup.css defines visible focus rings, dark mode, responsive stacking, RTL back-arrow flip, and reduced-motion support", () => {
    expect(SETUP_CSS).toContain(":focus-visible");
    expect(SETUP_CSS).toContain("prefers-color-scheme: dark");
    expect(SETUP_CSS).toContain("prefers-reduced-motion: reduce");
    expect(SETUP_CSS).toContain("@media (max-width: 640px)");
    expect(SETUP_CSS).toContain(".back-btn");
    expect(SETUP_CSS).toContain(":dir(rtl) .back-icon");
    expect(SETUP_CSS).toContain('[dir="rtl"] .back-icon');
  });

  test("index.html includes semantic landmarks and live regions", () => {
    expect(INDEX_HTML).toContain("<main");
    expect(INDEX_HTML).toContain('aria-live="polite"');
    expect(INDEX_HTML).toContain('role="alert"');
    expect(INDEX_HTML).toContain('role="status"');
  });
});

describe("Back navigation and Local Hub setup cancellation", () => {
  test("choosing Start on This Computer -> clicking Back on splash cancels Local Hub setup and allows connecting to a remote Hub", async () => {
    const app = mountApp({
      invoke: async (cmd) => {
        if (cmd === "list_hubs") return DEFAULT_SETTINGS;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "setup_local_hub") {
          return makeStatus({
            configured: true,
            state: "starting",
            port: 18080,
            url: "http://127.0.0.1:18080",
            localNodeEnabled: true,
          });
        }
        if (cmd === "cancel_local_hub_setup") {
          return {
            settings: DEFAULT_SETTINGS,
            status: DEFAULT_LOCAL_STATUS,
          };
        }
        if (cmd === "add_hub") {
          return {
            id: "vps-abc",
            label: "Existing Hub",
            mode: "remote",
            url: "https://existing.example.com",
          };
        }
        return null;
      },
    });
    await flush();

    // Step 1: accidentally pick Local Hub
    mustGet("chooser-start-local").click();
    await flush();

    expect(mustGet("splash-view").hidden).toBe(false);
    expect(mustGet("chooser-view").hidden).toBe(true);
    expect(app.pendingTimers().length).toBeGreaterThan(0);

    const splashBack = mustGet<HTMLButtonElement>("splash-back-btn");
    expect(splashBack.hidden).toBe(false);
    expect(splashBack.disabled).toBe(false);
    expect(splashBack.getAttribute("aria-label")).toBe("Back to setup choices");

    // Step 2: click Back -> stops/cancels Local Hub and returns cleanly to chooser
    splashBack.click();
    await flush();

    expect(app.calls.some((c) => c.cmd === "cancel_local_hub_setup")).toBe(
      true,
    );
    expect(mustGet("chooser-view").hidden).toBe(false);
    expect(mustGet("splash-view").hidden).toBe(true);
    expect(app.pendingTimers().length).toBe(0);

    // Step 3: now connect to an existing remote Hub cleanly
    setInputValue("chooser-remote-label", "Existing Hub");
    setInputValue("chooser-remote-url", "https://existing.example.com");
    mustGet<HTMLFormElement>("chooser-remote-form").dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }),
    );
    await flush();

    expect(app.calls.find((c) => c.cmd === "add_hub")?.args).toEqual({
      url: "https://existing.example.com",
      label: "Existing Hub",
    });
  });

  test("clicking Cancel while setup_local_hub IPC is still in flight cancels setup and ignores late resolution", async () => {
    const deferred: {
      resolve?: (value: LocalHubStatusPayload) => void;
    } = {};
    const app = mountApp({
      invoke: async (cmd) => {
        if (cmd === "list_hubs") return DEFAULT_SETTINGS;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "setup_local_hub") {
          return await new Promise<LocalHubStatusPayload>((resolve) => {
            deferred.resolve = resolve;
          });
        }
        if (cmd === "cancel_local_hub_setup") {
          return {
            settings: DEFAULT_SETTINGS,
            status: DEFAULT_LOCAL_STATUS,
          };
        }
        return null;
      },
    });
    await flush();

    mustGet("chooser-start-local").click();
    await flush(2);

    const cancelBtn = mustGet<HTMLButtonElement>("chooser-local-cancel-btn");
    expect(cancelBtn.hidden).toBe(false);
    expect(cancelBtn.disabled).toBe(false);

    cancelBtn.click();
    await flush();

    expect(app.calls.some((c) => c.cmd === "cancel_local_hub_setup")).toBe(
      true,
    );
    expect(mustGet("chooser-view").hidden).toBe(false);
    expect(cancelBtn.hidden).toBe(true);

    // Late resolution from the cancelled setup_local_hub must NOT jump to splash.
    deferred.resolve?.(
      makeStatus({
        configured: true,
        state: "starting",
        port: 18080,
      }),
    );
    await flush();

    expect(mustGet("chooser-view").hidden).toBe(false);
    expect(mustGet("splash-view").hidden).toBe(true);
    expect(mustGet<HTMLButtonElement>("chooser-start-local").disabled).toBe(
      false,
    );
  });

  test("clicking Back from Diagnostics after a Local Hub startup error cancels Local Hub and returns to chooser", async () => {
    const app = mountApp({
      invoke: async (cmd) => {
        if (cmd === "list_hubs") return DEFAULT_SETTINGS;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "setup_local_hub") {
          return makeStatus({
            configured: true,
            state: "error",
            port: 18080,
            error: "Port bind failed",
          });
        }
        if (cmd === "get_local_hub_logs") {
          return {
            hubLog: "bind failed",
            nodeLog: "",
            dataDir: "/tmp/boky",
          } satisfies LocalHubLogsPayload;
        }
        if (cmd === "cancel_local_hub_setup") {
          return {
            settings: DEFAULT_SETTINGS,
            status: DEFAULT_LOCAL_STATUS,
          };
        }
        return null;
      },
    });
    await flush();

    mustGet("chooser-start-local").click();
    await flush();

    expect(mustGet("manager-view").hidden).toBe(false);
    expect(mustGet("manager-back-bar").hidden).toBe(false);

    mustGet("manager-back-btn").click();
    await flush();

    expect(app.calls.some((c) => c.cmd === "cancel_local_hub_setup")).toBe(
      true,
    );
    expect(mustGet("chooser-view").hidden).toBe(false);
    expect(mustGet("manager-view").hidden).toBe(true);
    expect(mustGet<HTMLDetailsElement>("diagnostics-details").open).toBe(false);
  });

  test("clicking View logs from chooser error opens diagnostics and Back returns cleanly to chooser without cancelling unconfigured Local Hub", async () => {
    const app = mountApp({
      invoke: async (cmd) => {
        if (cmd === "list_hubs") return DEFAULT_SETTINGS;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "setup_local_hub") throw "Sidecar binary missing";
        if (cmd === "get_local_hub_logs") {
          return {
            hubLog: "",
            nodeLog: "",
            dataDir: "/tmp/boky",
          } satisfies LocalHubLogsPayload;
        }
        return null;
      },
    });
    await flush();

    mustGet("chooser-start-local").click();
    await flush();
    expect(mustGet("chooser-error-panel").hidden).toBe(false);

    mustGet("chooser-view-logs-btn").click();
    await flush();
    expect(mustGet("manager-view").hidden).toBe(false);
    expect(mustGet("manager-back-bar").hidden).toBe(false);

    mustGet("manager-back-btn").click();
    await flush();
    expect(mustGet("chooser-view").hidden).toBe(false);
    expect(app.calls.some((c) => c.cmd === "cancel_local_hub_setup")).toBe(
      false,
    );
  });

  test("clicking Back on ?boot=local splash when no remote hubs exist resets Local Hub and opens chooser", async () => {
    const app = mountApp({
      search: "?boot=local",
      invoke: async (cmd) => {
        if (cmd === "list_hubs") {
          return makeSettings({
            activeHubId: "local",
            localHub: { ...DEFAULT_SETTINGS.localHub, enabled: true },
            hubs: [
              {
                id: "local",
                label: "This Computer",
                mode: "local",
                url: "http://127.0.0.1:18080",
                port: 18080,
              },
            ],
          });
        }
        if (cmd === "get_local_hub_status") {
          return makeStatus({
            configured: true,
            state: "starting",
            port: 18080,
          });
        }
        if (cmd === "cancel_local_hub_setup") {
          return {
            settings: DEFAULT_SETTINGS,
            status: DEFAULT_LOCAL_STATUS,
          };
        }
        return null;
      },
    });
    await flush();

    expect(mustGet("splash-view").hidden).toBe(false);
    mustGet("splash-back-btn").click();
    await flush();

    expect(app.calls.some((c) => c.cmd === "cancel_local_hub_setup")).toBe(
      true,
    );
    expect(mustGet("chooser-view").hidden).toBe(false);
    expect(mustGet("splash-view").hidden).toBe(true);
  });

  test("clicking Back from Local Hub setup initiated inside Hub Manager cancels Local Hub and keeps remote Hubs intact", async () => {
    const remoteSettings = makeSettings({
      activeHubId: "vps-1",
      hubs: [
        {
          id: "vps-1",
          label: "Work VPS",
          mode: "remote",
          url: "https://work.example.com",
        },
      ],
    });
    const app = mountApp({
      invoke: async (cmd) => {
        if (cmd === "list_hubs") return remoteSettings;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "setup_local_hub") {
          return makeStatus({
            configured: true,
            state: "starting",
            port: 18080,
          });
        }
        if (cmd === "cancel_local_hub_setup") {
          return {
            settings: remoteSettings,
            status: DEFAULT_LOCAL_STATUS,
          };
        }
        return null;
      },
    });
    await flush();

    mustGet("setup-card-start-btn").click();
    await flush();
    expect(mustGet("splash-view").hidden).toBe(false);

    mustGet("splash-back-btn").click();
    await flush();

    expect(app.calls.some((c) => c.cmd === "cancel_local_hub_setup")).toBe(
      true,
    );
    expect(mustGet("manager-view").hidden).toBe(false);
    expect(mustGet("local-hub-setup-card").hidden).toBe(false);
    expect(mustGet("hub-list").textContent).toContain("Work VPS");
  });

  test("clicking Cancel while remote Hub connection is in flight re-enables chooser and ignores late rejection", async () => {
    const deferred: { reject?: (reason: unknown) => void } = {};
    mountApp({
      invoke: async (cmd) => {
        if (cmd === "list_hubs") return DEFAULT_SETTINGS;
        if (cmd === "get_local_hub_status") return DEFAULT_LOCAL_STATUS;
        if (cmd === "add_hub") {
          return await new Promise((_, reject) => {
            deferred.reject = reject;
          });
        }
        return null;
      },
    });
    await flush();

    setInputValue("chooser-remote-url", "https://slow.example.com");
    mustGet<HTMLFormElement>("chooser-remote-form").dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }),
    );
    await flush(2);

    const cancelRemote = mustGet<HTMLButtonElement>(
      "chooser-remote-cancel-btn",
    );
    expect(cancelRemote.hidden).toBe(false);
    expect(mustGet<HTMLButtonElement>("chooser-remote-submit").disabled).toBe(
      true,
    );

    cancelRemote.click();
    await flush();

    expect(cancelRemote.hidden).toBe(true);
    expect(mustGet<HTMLButtonElement>("chooser-remote-submit").disabled).toBe(
      false,
    );

    // Late rejection from cancelled attempt must not show a stale error.
    deferred.reject?.("Connection timed out");
    await flush();
    expect(mustGet("chooser-remote-error").hidden).toBe(true);
  });
});
