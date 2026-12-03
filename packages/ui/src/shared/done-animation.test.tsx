import { afterEach, describe, expect, jest, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { BotAvatar } from "../bots/BotAvatar.tsx";

withDom();

afterEach(() => {
  rtl.cleanup();
  jest.useRealTimers();
});

describe("a completed run's avatar animation (OB-U3)", () => {
  test("the open chat plays one done cycle and then returns to idle", async () => {
    jest.useFakeTimers();
    const completed: string[] = [];
    const view = rtl.render(
      <BotAvatar
        avatar="preset:boss"
        state="done"
        doneRunId="run_0000000000001"
        onDone={(runId) => completed.push(runId)}
      />,
    );
    const sprite = () => view.container.querySelector("[data-avatar]");

    expect(sprite()?.getAttribute("data-state")).toBe("done");
    await rtl.act(async () => jest.advanceTimersByTime(2_875));
    expect(sprite()?.getAttribute("data-state")).toBe("done");
    await rtl.act(async () => jest.advanceTimersByTime(125));
    expect(sprite()?.getAttribute("data-state")).toBe("idle");
    expect(completed).toEqual(["run_0000000000001"]);
  });

  test("a re-render does not restart the done cycle for the same run", async () => {
    jest.useFakeTimers();
    const completed: string[] = [];
    const props = {
      avatar: "preset:boss",
      state: "done" as const,
      doneRunId: "run_0000000000002",
      onDone: (runId: string) => completed.push(runId),
    };
    const view = rtl.render(<BotAvatar {...props} />);

    await rtl.act(async () => jest.advanceTimersByTime(1_500));
    view.rerender(<BotAvatar {...props} />);
    await rtl.act(async () => jest.advanceTimersByTime(1_500));

    expect(
      view.container.querySelector("[data-avatar]")?.getAttribute("data-state"),
    ).toBe("idle");
    expect(completed).toEqual(["run_0000000000002"]);
  });

  test("an avatar outside the open chat keeps its done state until it is opened", () => {
    const view = rtl.render(<BotAvatar avatar="preset:boss" state="done" />);
    expect(
      view.container.querySelector("[data-avatar]")?.getAttribute("data-state"),
    ).toBe("done");
  });

  test("under reduced motion nothing plays, and the open chat's run is seen at once rather than stuck on done (Sol)", async () => {
    const real = globalThis.matchMedia;
    globalThis.matchMedia = ((query: string) => ({
      matches: query.includes("reduce"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof matchMedia;
    try {
      const completed: string[] = [];
      const view = rtl.render(
        <BotAvatar
          avatar="preset:boss"
          state="done"
          doneRunId="run_0000000000003"
          onDone={(runId) => completed.push(runId)}
        />,
      );
      await rtl.act(async () => {});
      expect(
        view.container
          .querySelector("[data-avatar]")
          ?.getAttribute("data-state"),
      ).toBe("idle");
      expect(completed).toEqual(["run_0000000000003"]);
    } finally {
      globalThis.matchMedia = real;
    }
  });
});
