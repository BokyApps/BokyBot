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
});
