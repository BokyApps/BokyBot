import { afterEach, describe, expect, test } from "bun:test";
import { createStore, type HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { ErrorCode, type HubUpdateStatus } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { authApi } from "../settings/auth-api.ts";
import { HubUpdateButton, HubUpdatesPanel } from "./HubUpdateControl.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

function baseStatus(over: Partial<HubUpdateStatus> = {}): HubUpdateStatus {
  return {
    state: "idle",
    mode: "docker-compose",
    channel: "release",
    canApply: true,
    currentVersion: "0.1.0",
    currentCommit: "1ff44ce",
    latestVersion: "0.1.0",
    latestCommit: "1ff44ce",
    releaseNotes: null,
    releaseUrl: null,
    publishedAt: null,
    checkedAt: 1_791_000_000_000,
    dismissedVersion: null,
    error: null,
    progressMessage: null,
    requestId: null,
    ...over,
  };
}

function makeMockClient(initial: HubUpdateStatus) {
  let current = initial;
  let seq = 1;
  let connState: HubClient["state"] = "live";
  const store = createStore();
  const connListeners = new Set<() => void>();
  const calls: string[] = [];
  let applyAttempts = 0;
  let requireReauthFirst = false;
  let checkResultOverride: HubUpdateStatus | null = null;

  const pushEvent = (next: HubUpdateStatus) => {
    current = next;
    seq += 1;
    store.applyEvents([
      {
        seq,
        ts: Date.now(),
        type: "hub.update.changed",
        data: { status: next },
      },
    ]);
  };

  const setConnState = (next: HubClient["state"]) => {
    connState = next;
    for (const cb of connListeners) cb();
  };

  const client = {
    store,
    get state() {
      return connState;
    },
    subscribeConnection(cb: () => void) {
      connListeners.add(cb);
      return () => connListeners.delete(cb);
    },
    hubUpdateStatus: async () => {
      calls.push("hub.update.status");
      return structuredClone(current);
    },
    hubUpdateCheck: async () => {
      calls.push("hub.update.check");
      if (checkResultOverride) {
        return structuredClone(checkResultOverride);
      }
      pushEvent({ ...current, checkedAt: Date.now() });
      return structuredClone(current);
    },
    hubUpdateApply: async () => {
      calls.push("hub.update.apply");
      applyAttempts += 1;
      if (requireReauthFirst && applyAttempts === 1) {
        throw Object.assign(new Error("confirm it's you"), {
          code: ErrorCode.ReauthRequired,
        });
      }
      const next = baseStatus({
        ...current,
        state: "applying",
        progressMessage: "Pulling updated image...",
        requestId: "req-ui-1",
      });
      pushEvent(next);
      return next;
    },
    hubUpdateDismiss: async () => {
      calls.push("hub.update.dismiss");
      const next: HubUpdateStatus = {
        ...current,
        dismissedVersion: current.latestVersion ?? current.latestCommit,
      };
      pushEvent(next);
      return next;
    },
    connection: { state: "live", user: f.owner },
  } as unknown as HubClient;

  return {
    client,
    calls,
    pushEvent,
    setConnState,
    setRequireReauth: (v: boolean) => {
      requireReauthFirst = v;
    },
    setCheckResultOverride: (next: HubUpdateStatus | null) => {
      checkResultOverride = next;
    },
  };
}

describe("HubUpdateControl UI", () => {
  test("hides update button for non-owner and when idle", async () => {
    const m = makeMockClient(
      baseStatus({ state: "available", latestVersion: "0.2.0" }),
    );
    const nonOwner = rtl.render(
      <HubUpdateButton client={m.client} isOwner={false} rail={false} />,
    );
    expect(nonOwner.container.textContent).toBe("");
    await rtl.act(async () => rtl.cleanup());

    const idle = makeMockClient(baseStatus({ state: "idle" }));
    const ownerIdle = rtl.render(
      <HubUpdateButton client={idle.client} isOwner={true} rail={false} />,
    );
    await rtl.act(async () => {});
    expect(ownerIdle.container.textContent).toBe("");
  });

  test("prompts owner when available and lets them dismiss with Later", async () => {
    const m = makeMockClient(
      baseStatus({
        state: "available",
        latestVersion: "v0.2.0",
        releaseNotes: "Smoother updates and performance boost",
        releaseUrl: "https://github.com/BokyApps/BokyBot/releases/tag/v0.2.0",
      }),
    );

    const view = rtl.render(
      <HubUpdateButton client={m.client} isOwner={true} rail={false} />,
    );
    const q = rtl.within(view.container);

    await q.findByText("Update available");
    expect(q.getByText("Smoother updates and performance boost")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Later" }));
    });
    expect(m.calls).toContain("hub.update.dismiss");
    expect(q.queryByText("Update available")).toBeNull();
  });

  test("handles step-up Reauth, retries apply, shows progress, and reloads when updated", async () => {
    const m = makeMockClient(
      baseStatus({
        state: "available",
        latestVersion: "v0.2.0",
      }),
    );
    m.setRequireReauth(true);
    let reloaded = false;
    const api = authApi({
      fetch: async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });

    const view = rtl.render(
      <HubUpdateButton
        client={m.client}
        isOwner={true}
        rail={false}
        auth={{ api, totp: false }}
        onReload={() => {
          reloaded = true;
        }}
      />,
    );
    const q = rtl.within(view.container);

    const applyBtn = await q.findByRole("button", { name: "Update now" });
    await rtl.act(async () => {
      rtl.fireEvent.click(applyBtn);
    });

    await q.findByText("Confirm it's you");
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Password"), {
        target: { value: "correct-password-123" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Confirm" }));
    });

    await q.findByText("Updating…");
    expect(m.calls.filter((c) => c === "hub.update.apply")).toHaveLength(2);

    await rtl.act(async () => {
      m.setConnState("reconnecting");
      m.pushEvent(
        baseStatus({
          state: "restarting",
          progressMessage: "Restarting BokyBot...",
          requestId: "req-ui-1",
        }),
      );
    });
    await q.findByText("Restarting…");

    await rtl.act(async () => {
      m.pushEvent(
        baseStatus({
          state: "updated",
          currentVersion: "v0.2.0",
          latestVersion: "v0.2.0",
          requestId: "req-ui-1",
        }),
      );
      m.setConnState("live");
    });

    await Bun.sleep(250);
    expect(reloaded).toBe(true);
  });

  test("HubUpdatesPanel displays version and triggers manual update check", async () => {
    const m = makeMockClient(
      baseStatus({
        state: "idle",
        currentVersion: "0.1.0",
        currentCommit: "1ff44ceabcdef",
      }),
    );
    const view = rtl.render(<HubUpdatesPanel client={m.client} totp={false} />);
    const q = rtl.within(view.container);

    await q.findByText("Software updates");
    await q.findByText(/0\.1\.0 \(1ff44ce\)/);

    const checkBtn = q.getByRole("button", { name: "Check for updates" });
    await rtl.act(async () => {
      rtl.fireEvent.click(checkBtn);
    });
    expect(m.calls).toContain("hub.update.check");
  });

  test("HubUpdatesPanel lets RPC check result override stale store error and keeps Check enabled when updated", async () => {
    const m = makeMockClient(
      baseStatus({
        state: "idle",
        currentVersion: "dev-5484b64",
        currentCommit: "5484b64",
      }),
    );
    const view = rtl.render(<HubUpdatesPanel client={m.client} totp={false} />);
    const q = rtl.within(view.container);

    await q.findByText("Software updates");

    // Store receives a failed update status event.
    await rtl.act(async () => {
      m.pushEvent(
        baseStatus({
          state: "failed",
          error: "Working tree has local changes; refusing automatic update.",
        }),
      );
    });
    await q.findByText("Attention needed");

    // Explicit check returns a newer status without updating store.hubUpdate first.
    m.setCheckResultOverride(
      baseStatus({
        state: "available",
        latestVersion: "main@df8f2db",
        latestCommit: "df8f2db04602",
        error: null,
      }),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Check for updates" }));
    });
    await q.findByText("New version ready: main@df8f2db");
    expect(q.queryByText("Attention needed")).toBeNull();

    // Check for updates stays enabled even while status.state is "updated".
    await rtl.act(async () => {
      m.pushEvent(
        baseStatus({
          state: "updated",
          currentVersion: "dev-df8f2db",
          currentCommit: "df8f2db04602",
        }),
      );
    });
    const checkBtn = q.getByRole("button", { name: "Check for updates" });
    expect(checkBtn.hasAttribute("disabled")).toBe(false);
  });

  test("renders granular progress bar, GPU scaleX fill, milestones, monotonic clamping, and live log drawer", async () => {
    const startTs = Date.now() - 22_000;
    const m = makeMockClient(
      baseStatus({
        state: "applying",
        requestId: "req-prog-1",
        progressMessage: "Pulling image · layer 4/7 (68%)",
        progress: {
          percent: 58,
          phase: "transfer",
          detail: "Pulling image · layer 4/7 (68%)",
          startedAt: startTs,
          updatedAt: startTs + 20_000,
          etaSeconds: 15,
          recentLines: [
            "Copying blob sha256:111111 done",
            "Copying blob sha256:222222 12MiB / 20MiB",
          ],
        },
      }),
    );

    const view = rtl.render(<HubUpdatesPanel client={m.client} totp={false} />);
    const q = rtl.within(view.container);

    const bar = await q.findByRole("progressbar", {
      name: "BokyBot update progress",
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("58");
    expect(bar.getAttribute("aria-valuetext")).toContain(
      "Pulling image · layer 4/7 (68%)",
    );
    expect(q.getByText("58%")).toBeTruthy();
    expect(q.getByText("Pulling image · layer 4/7 (68%)")).toBeTruthy();

    const fill = q.getByTestId("update-progress-fill");
    expect(fill.getAttribute("style")).toContain(
      "inset(0 42% 0 0 round 9999px)",
    );

    // Milestones rendered cleanly
    expect(q.getByText("Check")).toBeTruthy();
    expect(q.getByText("Snapshot")).toBeTruthy();
    expect(q.getByText("Download")).toBeTruthy();
    expect(q.getByText("Restart")).toBeTruthy();

    // Collapsible live log drawer toggles cleanly
    const logToggle = q.getByRole("button", { name: /Show live log \(2\)/ });
    expect(logToggle.getAttribute("aria-expanded")).toBe("false");
    await rtl.act(async () => {
      rtl.fireEvent.click(logToggle);
    });
    expect(logToggle.getAttribute("aria-expanded")).toBe("true");
    expect(q.getByText(/Copying blob sha256:111111 done/)).toBeTruthy();

    // Out-of-order lower percent for the same request must NEVER move backwards
    await rtl.act(async () => {
      m.pushEvent(
        baseStatus({
          state: "applying",
          requestId: "req-prog-1",
          progress: {
            percent: 34,
            phase: "transfer",
            detail: "Pulling image · layer 2/7 (34%)",
            startedAt: startTs,
            updatedAt: startTs + 21_000,
          },
        }),
      );
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("58");
    expect(q.getByText("58%")).toBeTruthy();

    // Stalled state renders clear amber callout with text cue
    await rtl.act(async () => {
      m.pushEvent(
        baseStatus({
          state: "applying",
          requestId: "req-prog-1",
          progress: {
            percent: 58,
            phase: "transfer",
            detail: "Pulling image · layer 4/7 (68%)",
            startedAt: startTs,
            updatedAt: startTs + 20_000,
            stalled: true,
          },
        }),
      );
    });
    await q.findByText("Update looks stalled");
    expect(q.getByRole("alert").textContent).toContain("Update looks stalled");
    expect(q.getByRole("alert").textContent).not.toContain(
      "No new activity for",
    );
  });

  test("resets cleanly if an update returns to available without disconnecting or changing build", async () => {
    const startTs = Date.now() - 10_000;
    const m = makeMockClient(
      baseStatus({
        state: "applying",
        currentVersion: "dev-1111111",
        currentCommit: "1111111",
        latestVersion: "main@2222222",
        latestCommit: "2222222",
        requestId: "req-aborted-1",
        progress: {
          percent: 35,
          phase: "transfer",
          detail: "Pulling image…",
          startedAt: startTs,
          updatedAt: Date.now(),
        },
      }),
    );

    const view = rtl.render(<HubUpdatesPanel client={m.client} totp={false} />);
    const q = rtl.within(view.container);

    await q.findByRole("progressbar", { name: "BokyBot update progress" });

    // Host updater returned to available without restarting or changing build
    await rtl.act(async () => {
      m.pushEvent(
        baseStatus({
          state: "available",
          currentVersion: "dev-1111111",
          currentCommit: "1111111",
          latestVersion: "main@2222222",
          latestCommit: "2222222",
        }),
      );
    });

    expect(
      q.queryByRole("progressbar", { name: "BokyBot update progress" }),
    ).toBeNull();
    const updateBtn = q.getByRole("button", { name: "Update now" });
    expect(updateBtn.hasAttribute("disabled")).toBe(false);
  });

  test("handles seamless restart reconnect handoff without resetting to 0% or flashing errors", async () => {
    const startTs = Date.now() - 40_000;
    const m = makeMockClient(
      baseStatus({
        state: "applying",
        currentVersion: "dev-1111111",
        currentCommit: "1111111",
        requestId: "req-restart-1",
        progress: {
          percent: 82,
          phase: "restart",
          detail: "Running pre-flight migration check…",
          startedAt: startTs,
          updatedAt: Date.now(),
        },
      }),
    );

    let reloaded = false;
    const view = rtl.render(
      <HubUpdatesPanel
        client={m.client}
        totp={false}
        onReload={() => {
          reloaded = true;
        }}
      />,
    );
    const q = rtl.within(view.container);

    const bar = await q.findByRole("progressbar", {
      name: "BokyBot update progress",
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("82");

    // Hub container drops connection during restart
    await rtl.act(async () => {
      m.setConnState("reconnecting");
    });

    expect(Number(bar.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(
      88,
    );
    expect(q.getByText("Restarting Hub — reconnecting…")).toBeTruthy();
    expect(q.queryByRole("alert")).toBeNull();

    // Connection begins syncing after container comes back
    await rtl.act(async () => {
      m.setConnState("syncing");
    });
    expect(q.getByText("Reconnected — verifying updated Hub…")).toBeTruthy();

    // Hub confirms new build is live -> snaps cleanly to 100% and reloads
    await rtl.act(async () => {
      m.pushEvent(
        baseStatus({
          state: "idle",
          currentVersion: "dev-2222222",
          currentCommit: "2222222",
          latestVersion: "main@2222222",
          latestCommit: "2222222",
        }),
      );
      m.setConnState("live");
    });

    expect(bar.getAttribute("aria-valuenow")).toBe("100");
    await Bun.sleep(250);
    expect(reloaded).toBe(true);
  });

  test("degrades gracefully when an older Hub omits structured progress", async () => {
    const m = makeMockClient(
      baseStatus({
        state: "applying",
        progressMessage: "Building (3/4): bundling web UI & Hub (abc1234)",
        // Explicitly omit `progress` to emulate an older Hub
      }),
    );

    const view = rtl.render(<HubUpdatesPanel client={m.client} totp={false} />);
    const q = rtl.within(view.container);

    const bar = await q.findByRole("progressbar", {
      name: "BokyBot update progress",
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("58");
    expect(q.getByText("Build")).toBeTruthy();
    expect(
      q.getByText("Building (3/4): bundling web UI & Hub (abc1234)"),
    ).toBeTruthy();
  });
});
