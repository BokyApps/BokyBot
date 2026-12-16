/**
 * U-22 against a real Hub: the routines screen as the user meets it — a routine a bot made
 * is listed with its next run in its own timezone, an edit reaches the Hub, and the history
 * shows the run the scheduler produced.
 *
 * `routines-panel.test.tsx` covers the screen against a stub client; this one covers the
 * seam the stub cannot: the real client, the real Hub's `routine.*` methods and the Hub's
 * own scheduler, so a change to either side of that contract shows up here.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  ensureDefaultBot,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TestSocket,
  testConfig,
} from "@bokybot/hub/testing";
import { ClientToHub, type Routine } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { RoutinesPanel } from "./RoutinesPanel.tsx";

withDom();

/** Bun's WebSocket takes the session cookie and the origin in its init object. */
type WsInit = { headers: Record<string, string> };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  // This file's own tree goes while this file's window is still up: the next file installs
  // its own, and React's cleanup would then remove a node from the wrong document.
  rtl.cleanup();
  for (const c of cleanups.splice(0).reverse()) await c();
});

/**
 * The Hub's clock, so the routine's next run and the run it makes are on a known day:
 * 2026-10-09T08:00:00Z is 10:00 in Johannesburg, the routine's timezone below.
 */
let clock = Date.parse("2026-10-09T08:00:00Z");
const now = () => clock;

/**
 * A claimed Hub with a session, a real client on it and the raw protocol socket the
 * routine is created with (the bot's `routines` tool creates one the same way).
 */
async function hubWithClient() {
  const dir = mkdtempSync(join(tmpdir(), "u22-routines-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = testConfig({ dataDir: dir });
  const llm = new mockLlm.MockLlm([
    { when: "disk", turn: mockLlm.reply({ text: "Plenty of room." }) },
  ]);
  const assembled = await assembleHub(config, {
    logger: silentLogger,
    model: { llm, model: "scripted" },
    judge: null,
    now,
  });
  // DF-65: routines are off on a fresh Hub; this screen's suite turns them on.
  enableAllFeatures(assembled.storage);
  ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  const server = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
  });
  const port = new URL(server.url).port;
  const origin = `http://localhost:${port}`;
  const claimed = await fetch(`${server.url}/api/setup/admin`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: `localhost:${port}`,
      origin,
    },
    body: JSON.stringify({
      username: "sarel",
      password: "correct horse battery staple",
    }),
  });
  if (claimed.status !== 201) throw new Error("the claim failed");
  const cookie = (claimed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const client = new HubClient({
    url: `ws://localhost:${port}/ws/client`,
    session: true,
    cache: false,
    webSocket: (url: string) =>
      new WebSocket(url, {
        headers: { cookie, Origin: origin },
      } satisfies WsInit as never),
  });
  cleanups.push(() => client.close());
  await client.connect();

  const socket = await TestSocket.connect(`ws://localhost:${port}/ws/client`, {
    headers: { cookie, Origin: origin },
  });
  cleanups.push(() => socket.close());
  await socket.call(ClientToHub, "client.hello", {
    protocolVersion: 0,
    client: { name: "test", version: "0" },
  });
  await socket.call(ClientToHub, "client.auth", { method: "session" });
  return { assembled, client, socket };
}

/** The routine the bot made, on the Hub. */
async function createRoutine(
  socket: Awaited<ReturnType<typeof hubWithClient>>["socket"],
  botId: string,
): Promise<Routine> {
  const created = await socket.call(ClientToHub, "routine.create", {
    botId,
    title: "Morning disk check",
    prompt: "How is the disk?",
    cron: "0 10 * * *",
    timezone: "Africa/Johannesburg",
  });
  if (!("result" in created)) throw new Error("routine.create failed");
  return (created.result as { routine: Routine }).routine;
}

describe("the routines screen on a real Hub", () => {
  test("lists a routine with its next run in its own timezone, edits it and shows its history", async () => {
    const { assembled, client, socket } = await hubWithClient();
    const [bot] = assembled.storage.bots.list(BOOTSTRAP_USER_ID);
    if (!bot) throw new Error("the Hub has no bot");
    const routine = await createRoutine(socket, bot.id);

    const view = rtl.render(<RoutinesPanel client={client} />);
    const q = rtl.within(view.container);

    // The row shows the schedule and the next run in the routine's own timezone: 10:00 in
    // Johannesburg, not the 08:00 UTC it is at the same moment.
    expect(await q.findByText("Morning disk check")).toBeTruthy();
    expect(view.container.textContent).toContain(
      "Every day at 10:00 · Africa/Johannesburg",
    );
    expect(view.container.textContent).toContain(
      "Next run: Saturday, 10 October 2026 at 10:00",
    );
    expect(view.container.textContent).not.toContain("08:00");

    // An edit reaches the Hub: the schedule it answers with is the one on screen.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Edit" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Time"), {
        target: { value: "06:30" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    expect(
      await q.findByText("Every day at 06:30 · Africa/Johannesburg"),
    ).toBeTruthy();
    const listed = await client.routineList();
    expect(listed.routines[0]?.cron).toBe("30 6 * * *");

    // The routine fires on the Hub's own scheduler; the history then shows that run.
    const next = listed.routines[0]?.nextRunAt;
    if (next === undefined) throw new Error("the routine has no next run");
    clock = next + 1000;
    assembled.routines.tick();
    await rtl.waitFor(async () => {
      const runs = await client.routineRuns(routine.id);
      expect(runs.runs[0]?.status).toBe("succeeded");
    });

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "History" }));
    });
    const past = await q.findByRole("list", { name: "Past runs" });
    expect(rtl.within(past).getByText("succeeded")).toBeTruthy();
  });

  test("pausing takes the next run away and resuming gives it back", async () => {
    const { assembled, client, socket } = await hubWithClient();
    const [bot] = assembled.storage.bots.list(BOOTSTRAP_USER_ID);
    if (!bot) throw new Error("the Hub has no bot");
    await createRoutine(socket, bot.id);

    const view = rtl.render(<RoutinesPanel client={client} />);
    const q = rtl.within(view.container);
    expect(await q.findByText("Morning disk check")).toBeTruthy();
    expect(view.container.textContent).toContain("Next run:");

    // Pausing: the Hub drops the next run, and the row stops offering one.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Edit" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Running on its schedule"));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    expect(
      await q.findByText("It will not run until you resume it."),
    ).toBeTruthy();
    expect(view.container.textContent).not.toContain("Next run:");
    const paused = await client.routineList();
    expect(paused.routines[0]?.enabled).toBe(false);
    expect(paused.routines[0]?.nextRunAt).toBeUndefined();

    // Resuming: the Hub schedules it again, and the row says when.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Edit" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Running on its schedule"));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    await rtl.waitFor(() => {
      expect(view.container.textContent).toContain("Next run:");
    });
    const resumed = await client.routineList();
    expect(resumed.routines[0]?.enabled).toBe(true);
    expect(resumed.routines[0]?.nextRunAt).toBeGreaterThan(0);
  });
});
