/**
 * UI tests for the Rooms screen (`RoomsPanel`, `RoomCreator`, `TurnPolicyPicker`): the room
 * list, the New Room creator with its own-bots-only picker, the ToS lock on the autonomous API
 * option, member invites, and the list staying live.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  fakeRoomsClient,
  OWNER,
  PARTNER,
  roomBot,
  roomDetail,
  turn,
} from "./fake-rooms-client.ts";
import { RoomsPanel } from "./RoomsPanel.tsx";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

async function openCreator(
  fake: ReturnType<typeof fakeRoomsClient>,
  loadDirectory?: () => Promise<{ userId: string; name: string }[]>,
) {
  const view = rtl.render(
    <RoomsPanel client={fake.client} loadDirectory={loadDirectory} />,
  );
  const q = rtl.within(view.container);
  await rtl.waitFor(() => expect(q.getByText("Design sync")).toBeTruthy());
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "New Room" }));
  });
  return q;
}

const autonomousRadio = (q: ReturnType<typeof rtl.within>) =>
  q.getByRole("radio", { name: "Autonomous API" }) as HTMLInputElement;
const gatedRadio = (q: ReturnType<typeof rtl.within>) =>
  q.getByRole("radio", {
    name: "Human-gated (recommended)",
  }) as HTMLInputElement;

describe("RoomsPanel list", () => {
  test("lists rooms with their mode and what waits for me, and opens one", async () => {
    const fake = fakeRoomsClient({
      userId: OWNER,
      detail: roomDetail({ turns: [turn()] }),
    });
    const view = rtl.render(<RoomsPanel client={fake.client} />);
    const q = rtl.within(view.container);
    await rtl.waitFor(() => expect(q.getByText("Design sync")).toBeTruthy());
    expect(q.getByText("1 waiting for you")).toBeTruthy();
    expect(q.getByText("3 people · 1 bot")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: /Design sync/ }));
    });
    await rtl.waitFor(() =>
      expect(q.getByRole("region", { name: "Room Design sync" })).toBeTruthy(),
    );
    expect(fake.calls).toContainEqual(["room.get", { roomId: f.ids.room }]);
  });

  test("an empty list explains how to start", async () => {
    const fake = fakeRoomsClient();
    fake.client.roomList = async () => ({ rooms: [] });
    const view = rtl.render(<RoomsPanel client={fake.client} />);
    await rtl.waitFor(() =>
      expect(
        rtl.within(view.container).getByText(/not in any rooms yet/),
      ).toBeTruthy(),
    );
  });

  test("stays live: a room event refreshes the list", async () => {
    const fake = fakeRoomsClient({
      userId: OWNER,
      detail: roomDetail({ turns: [] }),
    });
    const view = rtl.render(<RoomsPanel client={fake.client} />);
    const q = rtl.within(view.container);
    await rtl.waitFor(() => expect(q.getByText("Design sync")).toBeTruthy());
    expect(q.queryByText(/waiting for you/)).toBeNull();

    fake.setDetail(roomDetail({ turns: [turn()] }));
    await rtl.act(async () => {
      fake.emit("room.turn.updated", { roomId: f.ids.room, turn: turn() });
    });
    await rtl.waitFor(() =>
      expect(q.getByText("1 waiting for you")).toBeTruthy(),
    );
  });
});

describe("New Room ToS lock", () => {
  test("offers only the caller's own bots", async () => {
    const q = await openCreator(fakeRoomsClient({ userId: OWNER }));
    await rtl.waitFor(() =>
      expect(q.getByRole("checkbox", { name: /Boss/ })).toBeTruthy(),
    );
    expect(q.getByRole("checkbox", { name: /Coder/ })).toBeTruthy();
    // The other person's bot is never on offer.
    expect(q.queryByRole("checkbox", { name: /Partner Bot/ })).toBeNull();
    expect(q.getAllByRole("checkbox").length).toBe(2);
  });

  test("autonomous API is enabled with only API bots", async () => {
    const q = await openCreator(fakeRoomsClient({ userId: OWNER }));
    await rtl.waitFor(() =>
      expect(q.getByRole("checkbox", { name: /Boss/ })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("checkbox", { name: /Boss/ }));
    });
    expect(autonomousRadio(q).disabled).toBe(false);
    expect(q.queryByText("Locked")).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.click(autonomousRadio(q));
    });
    expect(autonomousRadio(q).checked).toBe(true);
    expect(q.getByTestId("room-tos-reason").textContent).toContain(
      "Every bot here runs on a metered API brain",
    );
  });

  test("a subscription bot locks autonomous API and says why, in the Hub's own words", async () => {
    const q = await openCreator(fakeRoomsClient({ userId: OWNER }));
    await rtl.waitFor(() =>
      expect(q.getByRole("checkbox", { name: /Coder/ })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("checkbox", { name: /Coder/ }));
    });
    expect(autonomousRadio(q).disabled).toBe(true);
    expect(gatedRadio(q).checked).toBe(true);
    expect(q.getByText("Locked")).toBeTruthy();
    const reason = q.getByTestId("room-tos-reason").textContent ?? "";
    expect(reason).toContain('"Coder" runs on a personal subscription');
    expect(reason).toContain("Run my bot's turn");
  });

  test("ticking a subscription bot after choosing autonomous flips the room back to human-gated", async () => {
    const fake = fakeRoomsClient({ userId: OWNER });
    const q = await openCreator(fake);
    await rtl.waitFor(() =>
      expect(q.getByRole("checkbox", { name: /Boss/ })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("checkbox", { name: /Boss/ }));
      rtl.fireEvent.click(autonomousRadio(q));
    });
    expect(autonomousRadio(q).checked).toBe(true);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("checkbox", { name: /Coder/ }));
    });
    expect(autonomousRadio(q).disabled).toBe(true);
    expect(gatedRadio(q).checked).toBe(true);

    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Room title"), {
        target: { value: "Mixed room" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Create room" }));
    });
    await rtl.waitFor(() => {
      const created = fake.calls.find(([name]) => name === "room.create");
      expect(created?.[1]).toMatchObject({
        title: "Mixed room",
        turnPolicy: "human_gated",
      });
    });
  });

  test("creates an autonomous room with the chosen bots, hops and people", async () => {
    const fake = fakeRoomsClient({ userId: OWNER });
    const q = await openCreator(fake, async () => [
      { userId: OWNER, name: "Sarel" },
      { userId: PARTNER, name: "Partner" },
    ]);
    await rtl.waitFor(() =>
      expect(q.getByLabelText("Invite a Hub member")).toBeTruthy(),
    );
    // The directory lists everyone except the caller.
    const picker = q.getByLabelText("Invite a Hub member") as HTMLSelectElement;
    expect([...picker.options].map((o) => o.textContent)).toEqual([
      "Choose someone…",
      "Partner",
    ]);
    await rtl.act(async () => {
      rtl.fireEvent.change(picker, { target: { value: PARTNER } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add member" }));
    });
    expect(q.getByRole("button", { name: "Remove Partner" })).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Room title"), {
        target: { value: "API chain" },
      });
      rtl.fireEvent.click(q.getByRole("checkbox", { name: /Boss/ }));
      rtl.fireEvent.click(autonomousRadio(q));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText(/Max autonomous hops/), {
        target: { value: "6" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Create room" }));
    });
    await rtl.waitFor(() =>
      expect(fake.calls).toContainEqual([
        "room.create",
        {
          title: "API chain",
          turnPolicy: "autonomous_api",
          maxAutonomousHops: 6,
          memberUserIds: [PARTNER],
          botIds: [f.ids.boss],
        },
      ]),
    );
    // The new room opens.
    await rtl.waitFor(() =>
      expect(q.getByRole("region", { name: "Room Design sync" })).toBeTruthy(),
    );
  });

  test("without a People list, invites by a typed Hub user ID and rejects junk", async () => {
    const fake = fakeRoomsClient({ userId: OWNER });
    const q = await openCreator(fake);
    const field = q.getByLabelText("Invite by Hub user ID");
    await rtl.act(async () => {
      rtl.fireEvent.change(field, { target: { value: "not an id" } });
      rtl.fireEvent.click(q.getByRole("button", { name: "Add member" }));
    });
    expect(q.getByRole("alert").textContent).toContain("Hub user ID");

    await rtl.act(async () => {
      rtl.fireEvent.change(field, { target: { value: PARTNER } });
      rtl.fireEvent.click(q.getByRole("button", { name: "Add member" }));
    });
    expect(q.getByRole("list", { name: "Invited" }).textContent).toContain(
      PARTNER,
    );
    expect(q.queryByRole("alert")).toBeNull();
  });

  test("shows the room security note while creating", async () => {
    const q = await openCreator(fakeRoomsClient({ userId: OWNER }));
    expect(q.getByRole("note", { name: "Room security" }).textContent).toMatch(
      /untrusted external content/,
    );
  });

  test("an existing room's bots keep the lock in the member view too", async () => {
    const coder = roomBot(f.ids.boss, "Coder", OWNER, "Sarel", "subscription");
    const fake = fakeRoomsClient({
      userId: OWNER,
      detail: roomDetail({ bots: [coder] }),
    });
    const view = rtl.render(<RoomsPanel client={fake.client} />);
    const q = rtl.within(view.container);
    await rtl.waitFor(() => expect(q.getByText("Design sync")).toBeTruthy());
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: /Design sync/ }));
    });
    await rtl.waitFor(() =>
      expect(q.getByRole("region", { name: "Room settings" })).toBeTruthy(),
    );
    expect(autonomousRadio(q).disabled).toBe(true);
    expect(q.getAllByText("Locked").length).toBeGreaterThan(0);
  });
});
