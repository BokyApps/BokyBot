/**
 * UI tests for one room (`RoomView`): who is speaking (person vs bot, owner badge, brain pill),
 * the standing security note, the approve/decline card that only the target bot's owner ever
 * sees, "Waiting for <owner>" for everyone else, the live hop counter with Stop chain, the
 * composer's "ask a bot" target, and live `room.*` events.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { RoomMessage } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  bossBot,
  CODER,
  fakeRoomsClient,
  HELPER,
  OWNER,
  PARTNER,
  roomBot,
  roomDetail,
  STRANGER,
  subscriptionBot,
  T0,
  turn,
} from "./fake-rooms-client.ts";
import { RoomView, type RoomViewClient } from "./RoomView.tsx";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const boss = roomBot(f.ids.boss, "Boss", OWNER, "Sarel", "api");
const coder = roomBot(CODER, "Coder", PARTNER, "Partner", "subscription");
const helper = roomBot(HELPER, "Helper", PARTNER, "Partner", "api");

function renderRoom(
  fake: ReturnType<typeof fakeRoomsClient>,
  over: { myBots?: (typeof bossBot)[] } = {},
) {
  const view = rtl.render(
    <RoomView
      client={fake.client as RoomViewClient}
      roomId={f.ids.room}
      currentUserId={fake.client.user?.id}
      myBots={over.myBots ?? []}
      providers={[]}
      directory={undefined}
      onBack={() => {}}
      onLeft={() => {}}
    />,
  );
  return rtl.within(view.container);
}

function messageFrom(
  over: Partial<RoomMessage> & { id: string; text: string },
): RoomMessage {
  return {
    roomId: f.ids.room,
    senderKind: "user",
    senderUserId: OWNER,
    senderName: "Sarel",
    createdAt: T0 + 5000,
    ...over,
    id: over.id as RoomMessage["id"],
  };
}

function botMessage(
  over: Pick<RoomMessage, "text" | "createdAt"> & { id: string },
): RoomMessage {
  return {
    id: over.id as RoomMessage["id"],
    roomId: f.ids.room,
    senderKind: "bot",
    senderBotId: CODER,
    senderName: "Coder",
    ownerDisplayName: "Partner",
    text: over.text,
    createdAt: over.createdAt,
  };
}

async function opened(fake: ReturnType<typeof fakeRoomsClient>) {
  const q = renderRoom(fake);
  await rtl.waitFor(() => expect(q.getByRole("log")).toBeTruthy());
  return q;
}

describe("RoomView attribution and security", () => {
  test("shows the security note, owner badges, brain pills and who is a person or a bot", async () => {
    const detail = roomDetail({
      bots: [boss, coder],
      messages: [
        messageFrom({
          id: "rmm_person001" as never,
          text: "Can the bots draft the plan?",
        }),
        botMessage({
          id: "rmm_bot00001",
          text: "Draft ready.",
          createdAt: T0 + 6000,
        }),
      ],
      turns: [],
    });
    const q = await opened(fakeRoomsClient({ detail }));

    expect(q.getByRole("note", { name: "Room security" }).textContent).toMatch(
      /fenced as untrusted external content/,
    );
    expect(
      q.getByText(/runs strictly on its own owner's account/),
    ).toBeTruthy();

    const person = q.getByRole("listitem", { name: "Person Sarel" });
    expect(person.textContent).toContain("Person");
    const bot = q.getByRole("listitem", { name: "Bot Coder" });
    expect(bot.textContent).toContain("Owned by Partner");
    expect(
      bot.querySelector('[data-brain-kind="subscription"]')?.textContent,
    ).toBe("Subscription");

    // The people-and-bots panel carries the same badges for every attached bot.
    expect(q.getAllByText("Owned by you").length).toBe(1);
    expect(q.getAllByText("Owned by Partner").length).toBeGreaterThanOrEqual(2);
    expect(q.getAllByText("API").length).toBe(1);
    expect(q.getAllByText("Subscription").length).toBeGreaterThanOrEqual(2);
  });

  test("shows the Hub's plain-English governance reason, and the lock for a subscription bot", async () => {
    const detail = roomDetail({
      bots: [boss, coder],
      turnPolicy: "autonomous_api",
      turns: [],
    });
    const q = await opened(fakeRoomsClient({ detail }));
    const reason = q.getByTestId("room-governance-reason").textContent;
    expect(reason).toBe(detail.governance.reason);
    expect(reason).toContain('"Coder" runs on a personal subscription');
    expect(q.getByText("Human-gated")).toBeTruthy();
    expect(q.getByRole("radio", { name: "Autonomous API" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  test("renders message text as plain text, never as markup", async () => {
    const detail = roomDetail({
      messages: [
        messageFrom({
          id: "rmm_xss00001" as never,
          text: '<img src=x onerror="alert(1)"> **bold**',
        }),
      ],
      turns: [],
    });
    const q = await opened(fakeRoomsClient({ detail }));
    const log = q.getByRole("log");
    expect(log.querySelector("img")).toBeNull();
    expect(log.textContent).toContain('<img src=x onerror="alert(1)">');
  });
});

describe("RoomView turn approval", () => {
  test("the target bot's owner gets Run my bot's turn and Decline, and Run calls roomTurnApprove", async () => {
    const fake = fakeRoomsClient({
      userId: OWNER,
      detail: roomDetail({ turns: [turn()] }),
    });
    const q = await opened(fake);

    expect(q.queryByText(/Waiting for/)).toBeNull();
    const card = q.getByRole("article", { name: "Approve Boss's turn" });
    expect(card.textContent).toContain("Partner asked your bot Boss to reply.");
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(card).getByRole("button", { name: "Run my bot's turn" }),
      );
    });

    await rtl.waitFor(() =>
      expect(fake.calls).toContainEqual([
        "room.turn.approve",
        { turnId: f.ids.roomTurn },
      ]),
    );
    await rtl.waitFor(() => {
      expect(
        q.queryByRole("article", { name: "Approve Boss's turn" }),
      ).toBeNull();
      expect(q.getByText("Boss is replying…")).toBeTruthy();
    });
  });

  test("Decline calls roomTurnDecline and clears the card", async () => {
    const fake = fakeRoomsClient({
      userId: OWNER,
      detail: roomDetail({ turns: [turn()] }),
    });
    const q = await opened(fake);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Decline" }));
    });
    await rtl.waitFor(() =>
      expect(fake.calls).toContainEqual([
        "room.turn.decline",
        { turnId: f.ids.roomTurn },
      ]),
    );
    await rtl.waitFor(() =>
      expect(q.queryByRole("button", { name: "Decline" })).toBeNull(),
    );
  });

  test("another user's turn shows who it is waiting for and never an approve or decline button", async () => {
    for (const userId of [PARTNER, STRANGER]) {
      const fake = fakeRoomsClient({
        userId,
        detail: roomDetail({ turns: [turn()] }),
      });
      const q = await opened(fake);
      expect(
        q.getByText("Waiting for Sarel to approve Boss's turn"),
      ).toBeTruthy();
      expect(q.queryByRole("button", { name: "Run my bot's turn" })).toBeNull();
      expect(q.queryByRole("button", { name: "Decline" })).toBeNull();
      expect(fake.calls.some(([name]) => name.startsWith("room.turn"))).toBe(
        false,
      );
      await rtl.act(async () => rtl.cleanup());
    }
  });

  test("with two pending turns only the caller's own gets the card", async () => {
    const theirs = turn({
      id: "rmt_theirs001" as never,
      targetBotId: CODER,
      targetBotName: "Coder",
      targetOwnerUserId: PARTNER,
      targetOwnerDisplayName: "Partner",
      requestedByUserId: OWNER,
    });
    const q = await opened(
      fakeRoomsClient({
        userId: OWNER,
        detail: roomDetail({ bots: [boss, coder], turns: [turn(), theirs] }),
      }),
    );
    expect(q.getAllByRole("button", { name: "Run my bot's turn" }).length).toBe(
      1,
    );
    expect(
      q.getByText("Waiting for Partner to approve Coder's turn"),
    ).toBeTruthy();
  });
});

describe("RoomView autonomous chain", () => {
  const chainTurn = turn({
    id: "rmt_chain0001" as never,
    targetBotId: HELPER,
    targetBotName: "Helper",
    targetOwnerUserId: PARTNER,
    targetOwnerDisplayName: "Partner",
    requestedByUserId: OWNER,
    mode: "autonomous_api",
    hopNumber: 2,
    status: "running",
  });
  const chainDetail = () =>
    roomDetail({
      bots: [boss, helper],
      turnPolicy: "autonomous_api",
      maxAutonomousHops: 4,
      autonomousHopsUsed: 2,
      turns: [chainTurn],
    });

  test("shows Hop 2 of 4 and the room owner's Stop chain calls roomTurnCancel", async () => {
    const fake = fakeRoomsClient({ userId: OWNER, detail: chainDetail() });
    const q = await opened(fake);
    expect(q.getByText("Hop 2 of 4")).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Stop chain" }));
    });
    await rtl.waitFor(() =>
      expect(fake.calls).toContainEqual([
        "room.turn.cancel",
        { turnId: "rmt_chain0001" },
      ]),
    );
    await rtl.waitFor(() => expect(q.queryByText(/Hop 2 of 4/)).toBeNull());
  });

  test("the target bot's owner can stop it too, a bystander cannot", async () => {
    const owner = await opened(
      fakeRoomsClient({ userId: PARTNER, detail: chainDetail() }),
    );
    expect(owner.getByRole("button", { name: "Stop chain" })).toBeTruthy();
    await rtl.act(async () => rtl.cleanup());

    const bystander = await opened(
      fakeRoomsClient({ userId: STRANGER, detail: chainDetail() }),
    );
    expect(bystander.getByText("Hop 2 of 4")).toBeTruthy();
    expect(bystander.queryByRole("button", { name: "Stop chain" })).toBeNull();
  });

  test("a subscription bot locks the room, so no chain bar is drawn", async () => {
    const locked = roomDetail({
      bots: [boss, helper, coder],
      turnPolicy: "autonomous_api",
      turns: [chainTurn],
    });
    const q = await opened(fakeRoomsClient({ userId: OWNER, detail: locked }));
    expect(q.queryByTestId("room-chain")).toBeNull();
    expect(q.queryByRole("button", { name: "Stop chain" })).toBeNull();
  });

  test("the hop counter follows live turn events", async () => {
    const fake = fakeRoomsClient({ userId: OWNER, detail: chainDetail() });
    const q = await opened(fake);
    await rtl.act(async () => {
      fake.emit("room.turn.updated", {
        roomId: f.ids.room,
        turn: {
          ...chainTurn,
          hopNumber: 3,
          updatedAt: chainTurn.updatedAt + 5,
        },
      });
    });
    expect(q.getByText("Hop 3 of 4")).toBeTruthy();
  });
});

describe("RoomView live events", () => {
  test("applies new messages and turn updates, and ignores other rooms", async () => {
    const fake = fakeRoomsClient({
      userId: OWNER,
      detail: roomDetail({ turns: [turn()] }),
    });
    const q = await opened(fake);

    await rtl.act(async () => {
      fake.emit("room.message.created", {
        roomId: f.ids.room,
        message: messageFrom({
          id: "rmm_live0001" as never,
          senderUserId: PARTNER,
          senderName: "Partner",
          text: "Live hello",
          createdAt: T0 + 9000,
        }),
      });
      fake.emit("room.message.created", {
        roomId: "rm_otherroom",
        message: messageFrom({
          id: "rmm_other001" as never,
          roomId: "rm_otherroom" as never,
          text: "Not for this room",
        }),
      });
    });
    expect(q.getByText("Live hello")).toBeTruthy();
    expect(q.queryByText("Not for this room")).toBeNull();

    expect(q.getByRole("button", { name: "Run my bot's turn" })).toBeTruthy();
    await rtl.act(async () => {
      fake.emit("room.turn.updated", {
        roomId: f.ids.room,
        turn: turn({ status: "cancelled", updatedAt: T0 + 9500 }),
      });
    });
    expect(q.queryByRole("button", { name: "Run my bot's turn" })).toBeNull();
  });

  test("a room.updated snapshot refreshes the governance and people", async () => {
    const fake = fakeRoomsClient({ userId: OWNER, detail: roomDetail() });
    const q = await opened(fake);
    expect(q.queryByText(/Coder/)).toBeNull();
    const next = roomDetail({ bots: [boss, coder] });
    await rtl.act(async () => {
      fake.emit("room.updated", {
        roomId: f.ids.room,
        snapshot: {
          room: next.room,
          members: next.members,
          bots: next.bots,
          governance: next.governance,
        },
      });
    });
    expect(q.getByTestId("room-governance-reason").textContent).toContain(
      '"Coder" runs on a personal subscription',
    );
    expect(q.getAllByText("Subscription").length).toBeGreaterThan(0);
  });

  test("losing the room says so", async () => {
    const fake = fakeRoomsClient({ userId: OWNER, detail: roomDetail() });
    const q = await opened(fake);
    await rtl.act(async () => {
      fake.emit("room.updated", { roomId: f.ids.room, snapshot: null });
    });
    expect(q.getByText("You are no longer in this room.")).toBeTruthy();
  });
});

describe("RoomView composer and people", () => {
  test("asks a chosen bot through message.send with its targetBotId", async () => {
    const fake = fakeRoomsClient({
      userId: PARTNER,
      detail: roomDetail({ bots: [boss, coder], turns: [] }),
    });
    const q = await opened(fake);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Message"), {
        target: { value: "Please summarise" },
      });
      rtl.fireEvent.change(q.getByLabelText(/Ask a bot to reply/), {
        target: { value: f.ids.boss },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Send" }));
    });
    await rtl.waitFor(() =>
      expect(fake.calls).toContainEqual([
        "room.message.send",
        {
          roomId: f.ids.room,
          text: "Please summarise",
          targetBotId: f.ids.boss,
        },
      ]),
    );
    await rtl.waitFor(() =>
      expect(q.getByText("Please summarise")).toBeTruthy(),
    );
  });

  test("a plain post carries no targetBotId", async () => {
    const fake = fakeRoomsClient({ userId: OWNER, detail: roomDetail() });
    const q = await opened(fake);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Message"), {
        target: { value: "Just saying hi" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Send" }));
    });
    await rtl.waitFor(() =>
      expect(fake.calls).toContainEqual([
        "room.message.send",
        { roomId: f.ids.room, text: "Just saying hi" },
      ]),
    );
  });

  test("offers only the caller's own unattached bots, and adds one", async () => {
    const fake = fakeRoomsClient({ userId: OWNER, detail: roomDetail() });
    const q = renderRoom(fake, { myBots: [bossBot, subscriptionBot] });
    await rtl.waitFor(() => expect(q.getByRole("log")).toBeTruthy());
    const picker = q.getByLabelText("Add one of my bots") as HTMLSelectElement;
    const labels = [...picker.options].map((o) => o.textContent);
    // Boss is already in the room; Coder is the caller's own and on a subscription.
    expect(labels).toEqual(["Choose a bot…", "Coder (Subscription)"]);
    await rtl.act(async () => {
      rtl.fireEvent.change(picker, { target: { value: CODER } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add my bot" }));
    });
    await rtl.waitFor(() =>
      expect(fake.calls).toContainEqual([
        "room.bot.add",
        { roomId: f.ids.room, botId: CODER },
      ]),
    );
  });

  test("only the room owner sees settings and can invite; a member can leave", async () => {
    const owner = await opened(
      fakeRoomsClient({ userId: OWNER, detail: roomDetail() }),
    );
    expect(owner.getByRole("region", { name: "Room settings" })).toBeTruthy();
    expect(owner.getByLabelText("Invite by Hub user ID")).toBeTruthy();
    expect(owner.queryByRole("button", { name: "Leave room" })).toBeNull();
    await rtl.act(async () => rtl.cleanup());

    const member = await opened(
      fakeRoomsClient({ userId: PARTNER, detail: roomDetail() }),
    );
    expect(member.queryByRole("region", { name: "Room settings" })).toBeNull();
    expect(member.queryByLabelText("Invite by Hub user ID")).toBeNull();
    expect(member.getByRole("button", { name: "Leave room" })).toBeTruthy();
  });

  test("the owner saves a policy and hop cap through roomUpdate", async () => {
    const fake = fakeRoomsClient({ userId: OWNER, detail: roomDetail() });
    const q = await opened(fake);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("radio", { name: "Autonomous API" }));
    });
    const hops = q.getByLabelText(/Max autonomous hops/) as HTMLInputElement;
    await rtl.act(async () => {
      rtl.fireEvent.change(hops, { target: { value: "20" } });
    });
    // The cap is clamped to 1-8.
    expect(hops.value).toBe("8");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save settings" }));
    });
    await rtl.waitFor(() =>
      expect(fake.calls).toContainEqual([
        "room.update",
        {
          roomId: f.ids.room,
          turnPolicy: "autonomous_api",
          maxAutonomousHops: 8,
        },
      ]),
    );
  });
});
