import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Lesson } from "@bokybot/protocol";
import { LessonsPanel } from "./LessonsPanel.tsx";

withDom();

afterEach(() => rtl.cleanup());

const lesson = (over: Partial<Lesson> = {}): Lesson => ({
  id: "lsn_000000000001" as Lesson["id"],
  userId: "usr_owner0001" as Lesson["userId"],
  projectId: "prj_0000000001" as NonNullable<Lesson["projectId"]>,
  whatHappened: "A card sat idle.",
  rootCause: "No run started.",
  structuralFix: "The tick starts a ready card.",
  guardRule: "H-79",
  status: "open",
  createdAt: 1_791_000_000_000,
  ...over,
});

describe("H-90: the lessons list", () => {
  test("shows each incident with its cause, fix and guard", async () => {
    const client = {
      lessonList: async () => ({ lessons: [lesson()] }),
      lessonClose: async () => ({ lesson: lesson({ status: "closed" }) }),
    };
    const view = rtl.render(<LessonsPanel client={client} />);
    expect(await view.findByText("A card sat idle.")).toBeTruthy();
    expect(view.getByText(/Cause: No run started\./)).toBeTruthy();
    expect(view.getByText(/Fix: The tick starts a ready card\./)).toBeTruthy();
    expect(view.getByText(/Guard: H-79/)).toBeTruthy();
  });

  test("a close is sent and the row flips to closed", async () => {
    let closed = false;
    const client = {
      lessonList: async () => ({ lessons: [lesson()] }),
      lessonClose: async () => {
        closed = true;
        return { lesson: lesson({ status: "closed" }) };
      },
    };
    const view = rtl.render(<LessonsPanel client={client} />);
    const button = await view.findByRole("button", { name: "Close lesson" });
    await rtl.act(async () => {
      rtl.fireEvent.click(button);
    });
    await rtl.waitFor(() => expect(closed).toBe(true));
    expect(view.getByText("closed")).toBeTruthy();
  });

  test("an unguarded lesson's refused close says what is missing", async () => {
    const client = {
      lessonList: async () => ({
        lessons: [lesson({ guardRule: undefined })],
      }),
      lessonClose: async () => {
        throw new Error("conflict");
      },
    };
    const view = rtl.render(<LessonsPanel client={client} />);
    const button = await view.findByRole("button", { name: "Close lesson" });
    await rtl.act(async () => {
      rtl.fireEvent.click(button);
    });
    await rtl.waitFor(() =>
      expect(
        view.getByText(
          "A lesson needs a linked rule or card before it can close.",
        ),
      ).toBeTruthy(),
    );
  });
});
