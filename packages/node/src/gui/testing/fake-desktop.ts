/**
 * Fake Wayland desktops on the in-process bus (RA-11c): the XDG portals, the GNOME Shell
 * extension and KWin, each with the D-Bus shape the backend calls. No portal, no
 * compositor and no dbus-daemon is involved.
 *
 * The portal half follows the real request protocol on purpose: the method returns a
 * `Request` object path, and the user's answer arrives as a `Response` signal from the
 * portal's own name, so the backend's subscribe-before-call and sender checks are
 * exercised rather than bypassed. `FakeKwin` reads the script the backend wrote and
 * reports with the token inside it, as KWin's `callDBus` would.
 */
import { lstat, readFile } from "node:fs/promises";
import { type DBusMessageIn, type DBusValue, Variant } from "../dbus-wire.ts";
import { portalRequestPath } from "../wayland-backend.ts";
import {
  FAKE_BUS_NAME,
  type FakeBus,
  type InterfaceReply,
} from "./fake-bus.ts";

export const FAKE_PORTAL_NAME = "org.freedesktop.portal.Desktop";
export const FAKE_GNOME_NAME = "org.gnome.Shell";
export const FAKE_KWIN_NAME = "org.kde.KWin";

const REQUEST_INTERFACE = "org.freedesktop.portal.Request";
const SESSION_INTERFACE = "org.freedesktop.portal.Session";
const SCREENSHOT_INTERFACE = "org.freedesktop.portal.Screenshot";
const REMOTE_DESKTOP = "org.freedesktop.portal.RemoteDesktop";
const SCREEN_CAST = "org.freedesktop.portal.ScreenCast";

const WINDOW_SINK_PATH = "/rocks/myburgh/BokyBot/WindowSink";
const WINDOW_SINK_INTERFACE = "rocks.myburgh.BokyBot.WindowSink";

function asMap(
  value: DBusValue | undefined,
): Map<DBusValue, DBusValue> | undefined {
  return value instanceof Map ? value : undefined;
}

function optionString(
  map: Map<DBusValue, DBusValue> | undefined,
  key: string,
): string | undefined {
  const value = map?.get(key);
  return value instanceof Variant && typeof value.value === "string"
    ? value.value
    : undefined;
}

function optionNumber(
  map: Map<DBusValue, DBusValue> | undefined,
  key: string,
): number | undefined {
  const value = map?.get(key);
  return value instanceof Variant && typeof value.value === "number"
    ? value.value
    : undefined;
}

function optionBoolean(
  map: Map<DBusValue, DBusValue> | undefined,
  key: string,
): boolean | undefined {
  const value = map?.get(key);
  return value instanceof Variant && typeof value.value === "boolean"
    ? value.value
    : undefined;
}

/** One monitor the fake Start reports. No `x`/`y`: a desktop that omits `position`. */
export interface FakeStream {
  readonly node: number;
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
}

export interface FakePortalOptions {
  /** The screenshot's `file://` URI. Default: a cancellation. */
  screenshotUri?: string;
  /** The Screenshot Response code. Default: 0 when a URI is set, else 1. */
  screenshotResponse?: number;
  /** The RemoteDesktop streams. Default one 1920×1080 at (0, 0). */
  streams?: readonly FakeStream[];
  /** The restore tokens Start hands back, one per Start. Default `rotated-1`, … */
  restoreTokens?: readonly string[];
  /** The `devices` result. Default 3 (keyboard | pointer). */
  devices?: number;
}

/**
 * What xdg-desktop-portal-kde 6.0/6.1 reports from Start: `size` and `source_type`, no
 * `position`. A real Plasma session with one monitor answers exactly this shape, and
 * dropping the stream made every action fail, keyboard included (RA-11c fix round).
 */
export const FAKE_KDE_STREAMS: readonly FakeStream[] = [
  { node: 0, width: 1920, height: 1080 },
];

/**
 * A fake xdg-desktop-portal: Screenshot, RemoteDesktop and ScreenCast on one service.
 * It answers every request through the real Request/Response path.
 */
export class FakePortal {
  readonly calls: DBusMessageIn[] = [];
  /** The `a{sv}` each SelectDevices carried, in order. */
  readonly selectDevicesOptions: Map<DBusValue, DBusValue>[] = [];
  /** The `a{sv}` each SelectSources carried, in order. */
  readonly selectSourcesOptions: Map<DBusValue, DBusValue>[] = [];
  /** The restore token each SelectDevices sent, in order. */
  readonly receivedRestoreTokens: (string | undefined)[] = [];
  /** The Screenshot call's options, for "interactive is false" assertions. */
  screenshotOptions: Map<DBusValue, DBusValue> | undefined;
  sessionHandle: string | undefined;

  private readonly streams: readonly FakeStream[];
  private readonly restoreTokens: readonly string[];
  private readonly devices: number;
  private readonly screenshotUri: string | undefined;
  private readonly screenshotResponse: number;
  private starts = 0;
  private owner: string | undefined;
  private bus: FakeBus | undefined;

  constructor(options: FakePortalOptions = {}) {
    this.streams = options.streams ?? [
      { node: 0, x: 0, y: 0, width: 1920, height: 1080 },
    ];
    this.restoreTokens = options.restoreTokens ?? [];
    this.devices = options.devices ?? 3;
    this.screenshotUri = options.screenshotUri;
    this.screenshotResponse =
      options.screenshotResponse ?? (this.screenshotUri === undefined ? 1 : 0);
  }

  install(bus: FakeBus): void {
    this.bus = bus;
    bus.serve(FAKE_PORTAL_NAME, (message) => this.handle(message));
  }

  /** Sends the session's `Closed` signal, as the portal does when it ends. */
  closeSession(): void {
    const bus = this.bus;
    if (bus === undefined || this.sessionHandle === undefined) return;
    bus.signal(FAKE_BUS_NAME, {
      ...(this.owner === undefined ? {} : { destination: this.owner }),
      path: this.sessionHandle,
      interface: SESSION_INTERFACE,
      member: "Closed",
      signature: "",
      body: [],
    });
  }

  /** Sends a signal with the portal's sender/path but an arbitrary body. */
  signal(message: {
    path: string;
    interface: string;
    member: string;
    signature: string;
    body: DBusValue[];
  }): void {
    this.bus?.signal(FAKE_BUS_NAME, {
      ...(this.owner === undefined ? {} : { destination: this.owner }),
      ...message,
    });
  }

  private handle(message: DBusMessageIn): InterfaceReply | undefined {
    this.calls.push(message);
    if (message.interface === SCREENSHOT_INTERFACE) {
      if (message.member !== "Screenshot") return undefined;
      this.screenshotOptions = asMap(message.body[1]);
      const results =
        this.screenshotUri === undefined
          ? new Map<DBusValue, DBusValue>()
          : new Map<DBusValue, DBusValue>([
              ["uri", new Variant("s", this.screenshotUri)],
            ]);
      return this.respond(message, this.screenshotResponse, results);
    }
    if (message.interface === REMOTE_DESKTOP) {
      switch (message.member) {
        case "CreateSession": {
          const options = asMap(message.body[0]);
          const sessionToken = optionString(options, "session_handle_token");
          if (sessionToken === undefined) return undefined;
          this.owner = message.sender;
          this.sessionHandle = portalRequestPath(
            message.sender ?? ":1.0",
            sessionToken,
          ).replace("/request/", "/session/");
          return this.respond(
            message,
            0,
            new Map<DBusValue, DBusValue>([
              ["session_handle", new Variant("s", this.sessionHandle)],
            ]),
          );
        }
        case "SelectDevices": {
          const options = asMap(message.body[1]);
          if (options !== undefined) {
            this.selectDevicesOptions.push(options);
            this.receivedRestoreTokens.push(
              optionString(options, "restore_token"),
            );
          }
          return this.respond(message, 0, new Map());
        }
        case "Start": {
          const restore =
            this.restoreTokens[this.starts] ?? `rotated-${this.starts + 1}`;
          this.starts += 1;
          const streams = this.streams.map((stream) => {
            const properties = new Map<DBusValue, DBusValue>([
              ["size", new Variant("(ii)", [stream.width, stream.height])],
              ["source_type", new Variant("u", 1)],
            ]);
            // KDE 6.0/6.1's portal leaves `position` out; the fixture can too.
            if (stream.x !== undefined && stream.y !== undefined) {
              properties.set(
                "position",
                new Variant("(ii)", [stream.x, stream.y]),
              );
            }
            return [stream.node, properties] satisfies [
              number,
              Map<DBusValue, DBusValue>,
            ];
          });
          return this.respond(
            message,
            0,
            new Map<DBusValue, DBusValue>([
              ["devices", new Variant("u", this.devices)],
              ["streams", new Variant("a(ua{sv})", streams)],
              ["restore_token", new Variant("s", restore)],
            ]),
          );
        }
        case "NotifyPointerMotionAbsolute":
        case "NotifyPointerMotion":
        case "NotifyPointerButton":
        case "NotifyPointerAxis":
        case "NotifyPointerAxisDiscrete":
        case "NotifyKeyboardKeycode":
        case "NotifyKeyboardKeysym":
          return { signature: "", body: [] };
        default:
          return undefined;
      }
    }
    if (message.interface === SCREEN_CAST) {
      if (message.member !== "SelectSources") return undefined;
      const options = asMap(message.body[1]);
      if (options !== undefined) this.selectSourcesOptions.push(options);
      return this.respond(message, 0, new Map());
    }
    if (message.interface === SESSION_INTERFACE && message.member === "Close") {
      return { signature: "", body: [] };
    }
    return undefined;
  }

  /** Answers a portal request: the Response signal, then the Request's object path. */
  private respond(
    message: DBusMessageIn,
    response: number,
    results: Map<DBusValue, DBusValue>,
  ): InterfaceReply | undefined {
    const options = asMap(
      message.interface === SCREENSHOT_INTERFACE
        ? message.body[1]
        : message.member === "CreateSession"
          ? message.body[0]
          : message.member === "Start"
            ? message.body[2]
            : message.body[1],
    );
    const token = optionString(options, "handle_token");
    const sender = message.sender;
    if (token === undefined || sender === undefined) return undefined;
    const path = portalRequestPath(sender, token);
    this.bus?.signal(FAKE_BUS_NAME, {
      destination: sender,
      path,
      interface: REQUEST_INTERFACE,
      member: "Response",
      signature: "ua{sv}",
      body: [response, results],
    });
    return { signature: "o", body: [path] };
  }
}

/** A fake GNOME Shell extension, answering `List() -> (s json)`. */
export class FakeGnomeShell {
  readonly calls: DBusMessageIn[] = [];

  constructor(private readonly json: string) {}

  install(bus: FakeBus): void {
    bus.serve(FAKE_GNOME_NAME, (message) => {
      this.calls.push(message);
      if (
        message.interface === "rocks.myburgh.BokyBot.Windows" &&
        message.member === "List"
      ) {
        return { signature: "s", body: [this.json] };
      }
      return undefined;
    });
  }
}

/** A valid window list both compositor fakes report. */
export const FAKE_WINDOW_JSON = JSON.stringify({
  windows: [
    {
      id: "w1",
      app: "code",
      title: "notes.md",
      x: 0,
      y: 0,
      width: 800,
      height: 600,
      focused: true,
      stack: 0,
    },
  ],
  displays: [{ id: "0", width: 1920, height: 1080, primary: true }],
});

export interface FakeKwinOptions {
  /** What the script reports. Default {@link FAKE_WINDOW_JSON}. */
  report?: string;
  /**
   * The tokens to report with, in order. `"script"` uses the token in the script the
   * backend wrote; any other string is sent as-is (the wrong-token case).
   * Default: `["script"]`.
   */
  reportTokens?: readonly string[];
  /** Send no report at all. */
  silent?: boolean;
  /** Fail `loadScript`, as a compositor without scripting would. */
  failLoad?: boolean;
  /** Fail `run`, as a broken script would. */
  failRun?: boolean;
}

/**
 * A fake KWin: records loadScript/run/unloadScript, reads the script the backend wrote,
 * and calls back into the exported `Report` object as the script's `callDBus` does.
 */
export class FakeKwin {
  readonly calls: DBusMessageIn[] = [];
  readonly loadedPaths: string[] = [];
  readonly scriptSources: string[] = [];
  readonly scriptModes: number[] = [];
  readonly ranScripts: string[] = [];
  readonly unloadedPlugins: string[] = [];
  private readonly report: string;
  private readonly reportTokens: readonly string[];
  private readonly silent: boolean;
  private readonly failLoad: boolean;
  private readonly failRun: boolean;
  private bus: FakeBus | undefined;

  constructor(options: FakeKwinOptions = {}) {
    this.report = options.report ?? FAKE_WINDOW_JSON;
    this.reportTokens = options.reportTokens ?? ["script"];
    this.silent = options.silent ?? false;
    this.failLoad = options.failLoad ?? false;
    this.failRun = options.failRun ?? false;
  }

  install(bus: FakeBus): void {
    this.bus = bus;
    bus.serve(FAKE_KWIN_NAME, (message) => this.handle(message));
  }

  private async handle(
    message: DBusMessageIn,
  ): Promise<InterfaceReply | undefined> {
    this.calls.push(message);
    if (
      message.interface === "org.kde.kwin.Scripting" &&
      message.member === "loadScript"
    ) {
      if (this.failLoad) return undefined;
      const [path, plugin] = message.body;
      if (typeof path !== "string" || typeof plugin !== "string") {
        return undefined;
      }
      this.loadedPaths.push(path);
      this.scriptSources.push(await readFile(path, "utf8"));
      this.scriptModes.push((await lstat(path)).mode & 0o777);
      return { signature: "i", body: [7] };
    }
    if (
      message.interface === "org.kde.kwin.Scripting" &&
      message.member === "unloadScript"
    ) {
      const [plugin] = message.body;
      if (typeof plugin === "string") this.unloadedPlugins.push(plugin);
      return { signature: "b", body: [true] };
    }
    if (
      message.interface === "org.kde.kwin.Script" &&
      message.member === "run"
    ) {
      this.ranScripts.push(message.path ?? "");
      if (this.failRun) return undefined;
      if (!this.silent) this.callReport();
      return { signature: "", body: [] };
    }
    return undefined;
  }

  /** The `callDBus` the rendered script makes, one per token in `reportTokens`. */
  private callReport(): void {
    const bus = this.bus;
    if (bus === undefined) return;
    const source = this.scriptSources[this.scriptSources.length - 1] ?? "";
    const match = /var TOKEN = ("(?:[^"\\]|\\.)*");/.exec(source);
    let scriptToken = "";
    if (match?.[1] !== undefined) {
      try {
        scriptToken = JSON.parse(match[1]) as string;
      } catch {
        scriptToken = "";
      }
    }
    for (const which of this.reportTokens) {
      const token = which === "script" ? scriptToken : which;
      void bus
        .callClient({
          path: WINDOW_SINK_PATH,
          interface: WINDOW_SINK_INTERFACE,
          member: "Report",
          signature: "ss",
          body: [token, this.report],
        })
        .catch(() => {});
    }
  }
}

export { optionBoolean, optionNumber, optionString };
