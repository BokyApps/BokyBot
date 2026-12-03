/**
 * U-42's wiring, end to end: `App.tsx` passes the real `HubClient` and the owner's dev team
 * into the project screen, so a project's override is saved with P-12's `project.setTeam`
 * through the real client and the fake Hub (P-04). The panel's own tests (P-12 types) cannot
 * show this — only that the call leaves `App` naming the selected project, and that a Hub
 * refusal surfaces instead of a false "Saved.".
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { type Project, ProjectId } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { ownerTeam, providers } from "../../testing/project-team.ts";
import { App } from "../App.tsx";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

/** Polls until `check` holds; bounded tightly so a broken flow fails fast. */
async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}`);
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

/**
 * The real `App` on a live fake Hub holding `projects`. The panel's two reads have no fake-hub
 * handler yet, so they are stubbed here; `project.setTeam` is the real call under test.
 */
async function app(projects: Project[]) {
  // The owner's team (U-35) as the project's starting team, so the rows and the picker agree
  // on the provider ids the fixture lists.
  const seeded = projects.map((p) => ({ ...p, team: ownerTeam }));
  const hub = await FakeHub.start({
    hubSettings: f.enabledHubSettings,
    bots: [f.boss],
    now: () => f.project.updatedAt + 1_000,
    projects: seeded,
    initialEvents: seeded.map((p) => ({
      type: "project.updated" as const,
      data: { project: p },
    })),
  });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 2000,
  });
  clients.push(client);
  client.devTeamGet = async () => ({ team: ownerTeam });
  client.providerList = async () => ({ providers: [...providers] });

  const view = rtl.render(<App client={client} initialTab="projects" />);
  const q = rtl.within(view.container);
  await until(
    () => q.queryByRole("button", { name: "Save team" }),
    "the team panel",
  );
  return { hub, q };
}

/** Picks "claude-opus" for a slot through the panel's real ModelPicker. */
async function override(
  q: ReturnType<typeof rtl.within>,
  slot: string,
  model: string,
) {
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByLabelText(`Override the ${slot}`));
  });
  await rtl.act(async () => {
    rtl.fireEvent.change(q.getByLabelText("Model"), {
      target: { value: model },
    });
  });
}

describe("U-42's App wiring", () => {
  test("an override saves through project.setTeam, naming the project it was made on", async () => {
    const second: Project = {
      ...f.project,
      id: ProjectId.parse("prj_second1"),
      goal: "Second project: notes and tags",
      // Older, so the board opens on the first project and the panel must follow the click.
      createdAt: f.project.createdAt - 1,
    };
    const { hub, q } = await app([f.project, second]);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: /Second project/ }));
    });
    await override(q, "low tier", "claude-opus");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save team" }));
    });

    // `project.setTeam` goes over the socket, so wait for the Hub to receive it and answer.
    const sent = await until(() => {
      const calls = hub.received.filter((c) => c.method === "project.setTeam");
      return calls.length === 1 ? calls : undefined;
    }, "the save call");
    expect(sent[0]?.params).toMatchObject({ projectId: second.id });
    await until(
      () => (q.getByRole("status").textContent ?? "").includes("Saved"),
      "the Saved status",
    );
  });

  test("the project screen shows the model's turns the Hub counted, per tier", async () => {
    // H-91: the Hub counts a run's turns under its card's tier and sends them with the
    // project, so the screen can say where the model's time went (9 turns in all).
    const { q } = await app([f.project]);
    await until(
      () => q.queryAllByText("Model turns").length > 0,
      "the turn rows",
    );
    expect(q.getByText("6 turns (67%)")).toBeTruthy();
    expect(q.getByText("2 turns (22%)")).toBeTruthy();
    expect(q.getByText("1 turn (11%)")).toBeTruthy();
  });

  test("a Hub refusal surfaces in the panel and never reads as Saved", async () => {
    // A stopped project's team is fixed (P-12): the Hub refuses, and the panel says so.
    const { hub, q } = await app([{ ...f.project, status: "stopped" }]);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save team" }));
    });

    const status = await until(() => {
      const text = q.getByRole("status").textContent ?? "";
      return text.length > 0 ? text : undefined;
    }, "the refusal");
    expect(status).not.toContain("Saved");
    expect(status).toContain("That didn't work");
    // The refusal came from the Hub, so the call was really made.
    expect(hub.received.some((c) => c.method === "project.setTeam")).toBe(true);
  });
});
