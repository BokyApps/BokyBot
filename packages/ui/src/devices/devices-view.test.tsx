/**
 * U-05: what the devices view puts on screen.
 *
 * Rendered with `react-dom/server`, so this needs no DOM and no browser — the component is
 * presentational by design. The security-relevant assertion is the hostile-name one: untrusted
 * text from a node must come out as text, never as markup (INV-21).
 */
import { describe, expect, test } from "bun:test";
import type { ConnectionState } from "@bokybot/client";
import type { Device } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DevicesView,
  describeOs,
  formatLastSeen,
  isoOrUndefined,
} from "./DevicesView.tsx";

/** The fixtures' fixed clock (`packages/protocol/testing/fixtures.ts`), so ages are stable. */
const T0 = 1_791_000_000_000;
const LAST_SEEN = T0 + 5_000;

function view(
  devices: readonly Device[],
  options: { now?: number; connectionState?: ConnectionState } = {},
): string {
  return renderToStaticMarkup(
    <DevicesView
      devices={devices}
      now={options.now ?? LAST_SEEN}
      {...(options.connectionState
        ? { connectionState: options.connectionState }
        : {})}
    />,
  );
}

describe("DevicesView", () => {
  test("shows each device with its status, its system and when it was last seen", () => {
    const html = view([f.vm, f.phone]);
    const rows = html.split("<li").slice(1);
    expect(rows).toHaveLength(2);

    // The VM: online, with a node report.
    expect(rows[0]).toContain("VM");
    expect(rows[0]).toContain("Online");
    expect(rows[0]).toContain("Online now");
    expect(rows[0]).toContain("Linux Ubuntu 24.04");
    expect(rows[0]).toContain("bash, sh");
    expect(rows[0]).toContain("☁"); // server

    // The phone: paired but never connected, so there is no report and no last-seen time.
    expect(rows[1]).toContain("Phone");
    expect(rows[1]).toContain("Offline");
    expect(rows[1]).toContain("never seen");
    expect(rows[1]).toContain("—");
    expect(rows[1]).not.toContain("Online");

    expect(html).toContain("1 of 2 online");
  });

  test("says so when there is nothing paired yet", () => {
    const html = view([]);
    expect(html).toContain("No devices yet");
    expect(html).not.toContain("online");
  });

  test("explains a connection that is not live, and stays quiet once it is", () => {
    expect(view([f.vm], { connectionState: "reconnecting" })).toContain(
      "reconnecting",
    );
    expect(view([f.vm], { connectionState: "auth_failed" })).toContain(
      "refused this token",
    );
    expect(view([f.vm], { connectionState: "live" })).not.toContain(
      'role="status"',
    );
    expect(view([f.vm])).not.toContain('role="status"');
  });

  test("renders a hostile device name as text, never as markup", () => {
    const hostile: Device = {
      ...f.pc,
      name: '<img src=x onerror="alert(1)">',
    };
    const html = view([hostile]);
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<img");
  });
});

describe("DevicesView, managing a device", () => {
  /** The view with the U-13 settings button wired to a probe. */
  function managing(
    devices: readonly Device[],
    canManage?: (d: Device) => boolean,
  ): string {
    return renderToStaticMarkup(
      <DevicesView
        devices={devices}
        onManage={() => {}}
        {...(canManage ? { canManage } : {})}
      />,
    );
  }

  test("shows a Settings button next to Revoke so a device's policy is reachable", () => {
    const html = managing([f.pc], () => true);
    expect(html).toContain("Settings");
    // Without `onManage` the row must not grow a dead button.
    expect(view([f.pc])).not.toContain("Settings");
  });

  test("hides Settings on a device the caller may only use, not set", () => {
    // A device shared with the signed-in user follows its owner's policy (H-13), so offering
    // settings on it would send the owner's policy RPC from the wrong account.
    const html = managing([f.pc, f.vm], (d) => d.id === f.pc.id);
    const rows = html.split("<li").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Settings");
    expect(rows[1]).not.toContain("Settings");
  });

  test("gives a revoked device no Settings button, whatever it can do elsewhere", () => {
    const html = managing([{ ...f.pc, revokedAt: 1_791_000_000_000 }]);
    expect(html).not.toContain("Settings");
    expect(html).toContain("Revoked");
  });

  test("shows Delete on active and revoked devices when onDelete is given, and hides all actions when canManage is false", () => {
    const active = f.pc;
    const revoked: Device = { ...f.vm, revokedAt: 1_791_000_000_000 };
    const shared: Device = f.phone;

    expect(view([active, revoked])).not.toContain(">Delete<");

    const html = renderToStaticMarkup(
      <DevicesView
        devices={[active, revoked, shared]}
        onManage={() => {}}
        onRevoke={() => {}}
        onDelete={() => {}}
        canManage={(d) => d.id !== shared.id}
      />,
    );
    const rows = html.split("<li").slice(1);
    expect(rows).toHaveLength(3);

    expect(rows[0]).toContain(">Settings<");
    expect(rows[0]).toContain(">Revoke<");
    expect(rows[0]).toContain(">Delete<");

    expect(rows[1]).toContain("Revoked");
    expect(rows[1]).not.toContain(">Settings<");
    expect(rows[1]).not.toContain(">Revoke<");
    expect(rows[1]).toContain(">Delete<");

    expect(rows[2]).not.toContain(">Settings<");
    expect(rows[2]).not.toContain(">Revoke<");
    expect(rows[2]).not.toContain(">Delete<");
  });
});

describe("describeOs", () => {
  test("describes the system from what the node reported", () => {
    expect(describeOs(f.vm)).toBe("Linux Ubuntu 24.04");
    expect(describeOs(f.pc)).toBe("Windows 11 24H2");
  });

  test("has nothing to say about a device that never reported", () => {
    expect(describeOs(f.phone)).toBeUndefined();
  });

  test("does not need a version to name the system", () => {
    const bare: Device = {
      ...f.vm,
      info: { ...f.vmInfo, osVersion: undefined } as typeof f.vmInfo,
    };
    expect(describeOs(bare)).toBe("Linux");
  });
});

describe("formatLastSeen", () => {
  test("turns a timestamp into prose, the same way in every locale", () => {
    expect(formatLastSeen(undefined, LAST_SEEN)).toBe("never seen");
    expect(formatLastSeen(LAST_SEEN, LAST_SEEN)).toBe("just now");
    expect(formatLastSeen(LAST_SEEN, LAST_SEEN + 60_000)).toBe("1 minute ago");
    expect(formatLastSeen(LAST_SEEN, LAST_SEEN + 5 * 60_000)).toBe(
      "5 minutes ago",
    );
    expect(formatLastSeen(LAST_SEEN, LAST_SEEN + 3 * 3_600_000)).toBe(
      "3 hours ago",
    );
    expect(formatLastSeen(LAST_SEEN, LAST_SEEN + 2 * 86_400_000)).toBe(
      "2 days ago",
    );
  });

  test("falls back to a date once a week has passed", () => {
    expect(formatLastSeen(LAST_SEEN, LAST_SEEN + 30 * 86_400_000)).toBe(
      "on 2026-10-03",
    );
  });

  test("reads a Hub clock that runs ahead as 'just now', not a negative age", () => {
    expect(formatLastSeen(LAST_SEEN + 60_000, LAST_SEEN)).toBe("just now");
  });

  test("rounds up to the next unit instead of counting to sixty", () => {
    // 3 599 s and 86 399 s are the boundaries where a raw-seconds comparison would say
    // "60 minutes ago" and "24 hours ago".
    expect(formatLastSeen(LAST_SEEN, LAST_SEEN + 3_599_000)).toBe("1 hour ago");
    expect(formatLastSeen(LAST_SEEN, LAST_SEEN + 86_399_000)).toBe("1 day ago");
    expect(formatLastSeen(LAST_SEEN, LAST_SEEN + 6 * 86_400_000)).toBe(
      "6 days ago",
    );
    expect(formatLastSeen(LAST_SEEN, LAST_SEEN + 7 * 86_400_000)).toBe(
      "on 2026-10-03",
    );
  });
});

describe("timestamps that a Date cannot hold", () => {
  test("isoOrUndefined gives up instead of throwing", () => {
    // `Timestamp` is only `int().nonnegative()`: these all pass the schema and then throw in
    // `toISOString()`, so validated data must not be able to take the render down.
    expect(isoOrUndefined(9e15)).toBeUndefined();
    expect(isoOrUndefined(Number.MAX_SAFE_INTEGER)).toBeUndefined();
    expect(isoOrUndefined(Number.NaN)).toBeUndefined();
    expect(isoOrUndefined(undefined)).toBeUndefined();
    expect(isoOrUndefined(0)).toBe("1970-01-01T00:00:00.000Z");
  });

  test("the view renders such a device instead of blanking the page", () => {
    const absurd: Device = { ...f.pc, status: "offline", lastSeenAt: 9e15 };
    let html = "";
    expect(() => {
      html = view([absurd]);
    }).not.toThrow();
    expect(html).toContain("a while ago");
    expect(html).not.toContain("Invalid Date");

    // The online branch renders the same tooltip, so it goes through the same helper.
    expect(() => view([{ ...absurd, status: "online" }])).not.toThrow();
    expect(formatLastSeen(Number.NaN, 0)).toBe("a while ago");
  });
});

describe("details the row gets right", () => {
  test("an online device reads as online now, whatever its last-seen value says", () => {
    const rows = view([
      { ...f.vm, lastSeenAt: LAST_SEEN - 5 * 3_600_000 },
    ]).split("<li");
    expect(rows[1]).toContain("Online now");
    expect(rows[1]).not.toContain("5 hours ago");
  });

  test("a report with no shells says so, rather than leaving the value blank", () => {
    const bare: Device = {
      ...f.vm,
      info: { ...f.vmInfo, shells: [] },
    };
    const html = view([bare]);
    // The system is known, so the only em dash on the row is the shells placeholder.
    expect(html).toContain("Linux Ubuntu 24.04");
    expect(html).toContain("—");
  });

  test("the exact time is a machine-readable attribute, not only a tooltip", () => {
    const html = view([{ ...f.pc, status: "offline", lastSeenAt: LAST_SEEN }]);
    // `react-dom/server` writes the camelCase prop name; HTML attribute names are
    // case-insensitive, so a browser's DOM exposes it as `datetime` (the proof page asserts
    // that in a real browser).
    expect(html.toLowerCase()).toContain('<time datetime="2026-10-03');
    // A device whose timestamp cannot be rendered must not claim one.
    expect(
      view([{ ...f.pc, status: "offline", lastSeenAt: 9e15 }]),
    ).not.toContain("<time datetime=");
  });

  test("the kind chip is described, not just drawn", () => {
    const html = view([f.vm]);
    expect(html).toContain('role="img" aria-label="Server"');
  });

  test("the kind is visible as text, not only in the glyph's aria-label", () => {
    const html = view([f.vm, f.pc, f.phone]);
    const rows = html.split("<li").slice(1);
    // Strip the tags, so an aria-label attribute cannot satisfy the assertion.
    expect(visibleText(rows[0] ?? "")).toContain("Server");
    expect(visibleText(rows[1] ?? "")).toContain("Desktop");
    expect(visibleText(rows[2] ?? "")).toContain("Mobile");
  });

  test("while the connection is down, an online device is last known online, not online now", () => {
    const html = view([f.vm, f.phone], {
      connectionState: "reconnecting",
      now: LAST_SEEN + 5 * 60_000,
    });
    const rows = html.split("<li").slice(1);
    expect(rows).toHaveLength(2);

    // The status is stale, so the pill must not be the bare live "Online" claim.
    expect(rows[0]).toContain("Last known: Online");
    expect(rows[0]).not.toContain(">Online<");
    // The last-seen line says when the device was last heard from, not that it is online now.
    expect(visibleText(rows[0] ?? "")).toContain("5 minutes ago");
    expect(visibleText(rows[0] ?? "")).not.toMatch(/\bnow\b/);
    expect(html).not.toContain("Online now");

    // A device that is offline stays offline, and the header says the count is last known.
    expect(rows[1]).toContain("Offline");
    expect(html).toContain("1 of 2 last known online");
  });
});

/** The text a reader sees: the markup with its tags (and attributes) removed. */
function visibleText(markup: string): string {
  return markup.replace(/<[^>]*>/g, " ");
}

describe("remote node updates", () => {
  const render = (fields: Partial<typeof f.deviceUpdate>, owned = true) => {
    const update = {
      ...f.deviceUpdate,
      nodeVersion: "1.2.0",
      nodeCommit: "abcdef123456",
      ...fields,
    };
    return renderToStaticMarkup(
      <DevicesView
        devices={[f.vm]}
        updates={{ [f.vm.id]: update }}
        canManage={() => owned}
        onUpdate={() => {}}
        onUpdateAll={() => {}}
      />,
    );
  };
  test("owned cards show build and exactly the eligible actions", () => {
    const online = render({ stage: "idle" });
    for (const text of [
      "1.2.0",
      "abcdef12",
      "Update available",
      "Push update to nodes",
      ">Update<",
      "min-h-11",
    ])
      expect(online).toContain(text);
    const offlineIdle = render({ stage: "idle", online: false });
    expect(offlineIdle).toContain("Queue update");
    expect(offlineIdle).toContain("Push update to nodes");
    expect(offlineIdle).toContain("1 offline behind");

    const offlineQueued = render({ stage: "queued", online: false });
    expect(offlineQueued).toContain("Update queued — will update when online");
    expect(offlineQueued).toContain("Cancel update");
    expect(offlineQueued).not.toContain("Push update to nodes");

    expect(render({ stage: "queued" })).toContain("Cancel update");
    expect(render({ stage: "queued" })).not.toContain("Push update to nodes");
    expect(render({ stage: "idle", updateAvailable: false })).toContain(
      "Up to date",
    );
    expect(render({ stage: "updated", updateAvailable: false })).toContain(
      "Updated",
    );
    expect(render({ stage: "idle" }, false)).not.toContain("Update");
  });
  test("progress and fixed failure guidance never interpolate raw messages", () => {
    for (const stage of [
      "pushing",
      "downloading",
      "verifying",
      "installing",
      "restarting",
    ] as const) {
      const html = render({ stage });
      expect(html).toContain("40%");
      expect(html).toContain(
        stage === "pushing"
          ? "Sending update"
          : stage[0]?.toUpperCase() + stage.slice(1),
      );
      expect(html).not.toContain("Push update to nodes");
    }
    const fields = {
      stage: "failed",
      errorCode: "checksum_mismatch",
      message: "private path",
    } as const;
    expect(render(fields)).toContain("signed checksum");
    expect(render(fields)).toContain("Retry update");
    expect(render(fields)).not.toContain(fields.message);

    const exhausted = render({
      stage: "failed",
      online: false,
      errorCode: "still_old",
      attemptCount: 2,
      autoRetryExhausted: true,
    });
    expect(exhausted).toContain("previous version");
    expect(exhausted).toContain("Auto-update paused after repeated failures");
    expect(exhausted).toContain("Push update to nodes");

    const retryingOffline = render({
      stage: "failed",
      online: false,
      errorCode: "download_failed",
      queuedAt: T0,
      attemptCount: 1,
      autoRetryExhausted: false,
    });
    expect(retryingOffline).toContain("download was interrupted");
    expect(retryingOffline).toContain("Will retry automatically when online");
  });
  test("unsupported devices get guidance instead of update buttons", () => {
    for (const [unsupportedReason, copy] of [
      ["hub_managed", "Managed with Hub"],
      ["not_writable", "writable"],
      ["node_too_old", "install command"],
      ["mobile_app", "mobile app"],
    ] as const) {
      const html = render({
        stage: "idle",
        pushSupported: false,
        unsupportedReason,
      });
      expect(html).toContain(copy);
      expect(html).not.toContain("Push update to nodes");
      expect(html).not.toContain(">Update<");
    }
  });
});
