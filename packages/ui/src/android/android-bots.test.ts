/**
 * AA-02: the `bots` message native caches. The caps are native's (`Bridge.kt`), so
 * a test at the edge is what keeps the whole cache from being dropped.
 */
import { describe, expect, test } from "bun:test";
import {
  type Bot,
  BotId,
  type Conversation,
  ConversationId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  buildBotsMessage,
  MAX_BOTS_MESSAGE_BYTES,
  orderBotsForNative,
  renderAvatarPng,
  scheduleBotsToNative,
  utf8Bytes,
} from "./android-bots.ts";
import type { AndroidOutbound, BridgeTimer } from "./android-bridge.ts";

/** A data URL's base64 half starts with the PNG magic. */
const PNG = "iVBORw0KGgoAAAAA";

function bot(id: string, name = "Boss"): Bot {
  return { ...f.boss, id: BotId.parse(id), name };
}

function conversation(
  id: string,
  botId: string,
  updatedAt: number,
): Conversation {
  return {
    ...f.conversation,
    id: ConversationId.parse(id),
    botId: BotId.parse(botId),
    updatedAt,
  };
}

const renderer = (png: string | null) => async () => png;

describe("the bots cached by native (AA-02)", () => {
  test("the message has exactly the shape Bridge.kt accepts", async () => {
    const message = await buildBotsMessage([bot("bot_boss0001", "Boss")], [], {
      renderAvatar: renderer(PNG),
    });
    expect(message).toEqual({
      type: "bots",
      bots: [{ id: "bot_boss0001", name: "Boss", avatarPng: PNG }],
    });
  });

  test("the most recently used bot comes first, and the list order breaks ties", async () => {
    const bots = [
      bot("bot_aaa00001", "A"),
      bot("bot_bbb00001", "B"),
      bot("bot_ccc00001", "C"),
    ];
    const conversations = [
      conversation("cnv_one00001", "bot_bbb00001", 300),
      conversation("cnv_two00001", "bot_ccc00001", 200),
    ];
    expect(orderBotsForNative(bots, conversations).map((b) => b.name)).toEqual([
      "B",
      "C",
      "A",
    ]);
    expect(orderBotsForNative(bots, []).map((b) => b.name)).toEqual([
      "A",
      "B",
      "C",
    ]);
  });

  test("a duplicate id is kept once, so native does not drop the whole cache", async () => {
    const message = await buildBotsMessage(
      [
        bot("bot_aaa00001", "First"),
        bot("bot_aaa00001", "Second"),
        bot("bot_bbb00001", "Third"),
      ],
      [],
      { renderAvatar: renderer(null) },
    );
    expect(message.bots.map((b) => b.name)).toEqual(["First", "Third"]);
  });

  test("only the first 64 bots are sent", async () => {
    const bots = Array.from({ length: 70 }, (_, i) =>
      bot(`bot_b${String(i).padStart(5, "0")}`, `Bot ${i}`),
    );
    const message = await buildBotsMessage(bots, [], {
      renderAvatar: renderer(null),
    });
    expect(message.bots).toHaveLength(64);
    expect(message.bots[0]?.id).toBe("bot_b00000");
    expect(message.bots.at(-1)?.id).toBe("bot_b00063");
  });

  test("a name is cut to 80 and a control character never reaches native", async () => {
    const message = await buildBotsMessage(
      [bot("bot_boss0001", `${"A".repeat(100)}\u0000\u0091`)],
      [],
      { renderAvatar: renderer(null) },
    );
    expect(message.bots[0]?.name).toBe("A".repeat(80));
    expect(message.bots[0]?.name).not.toContain("\u0000");
  });

  test("an empty or control-only name falls back to Bot", async () => {
    const message = await buildBotsMessage(
      [bot("bot_boss0001", "\u0000\u0091  ")],
      [],
      { renderAvatar: renderer(null) },
    );
    expect(message.bots[0]?.name).toBe("Bot");
  });

  test("an avatar over 48 KiB, or not a PNG, is skipped and the next bot still gets one", async () => {
    const huge = `iVBORw0KGgo${"A".repeat(70_000)}`;
    const messages = await buildBotsMessage(
      [bot("bot_aaa00001", "A"), bot("bot_bbb00001", "B")],
      [],
      {
        renderAvatar: async (b) => (b.name === "A" ? huge : PNG),
      },
    );
    expect(messages.bots[0]?.avatarPng).toBeUndefined();
    expect(messages.bots[1]?.avatarPng).toBe(PNG);

    const notPng = await buildBotsMessage([bot("bot_aaa00001", "A")], [], {
      renderAvatar: renderer("bm90IGEgcG5n"),
    });
    expect(notPng.bots[0]?.avatarPng).toBeUndefined();
  });

  test("avatars stop as soon as the encoded message would pass 60 KiB", async () => {
    const big = `iVBORw0KGgo${"A".repeat(30_000)}`;
    const bots = Array.from({ length: 6 }, (_, i) =>
      bot(`bot_c${String(i).padStart(5, "0")}`, `Bot ${i}`),
    );
    const message = await buildBotsMessage(bots, [], {
      renderAvatar: renderer(big),
    });
    const withAvatar = message.bots.filter(
      (entry) => entry.avatarPng !== undefined,
    );
    expect(withAvatar).toHaveLength(2);
    expect(message.bots.slice(2).every((b) => b.avatarPng === undefined)).toBe(
      true,
    );
    expect(utf8Bytes(JSON.stringify(message))).toBeLessThanOrEqual(
      MAX_BOTS_MESSAGE_BYTES,
    );
  });

  test("the whole message stays under 60 KiB with names and avatars together", async () => {
    const bots = Array.from({ length: 64 }, (_, i) =>
      bot(`bot_d${String(i).padStart(5, "0")}`, "N".repeat(80)),
    );
    const message = await buildBotsMessage(bots, [], {
      renderAvatar: renderer(`iVBORw0KGgo${"A".repeat(2_000)}`),
    });
    expect(utf8Bytes(JSON.stringify(message))).toBeLessThanOrEqual(
      MAX_BOTS_MESSAGE_BYTES,
    );
  });

  test("the cache is posted once after the one-second debounce, and only after hello", async () => {
    let now = 0;
    let next = 0;
    const jobs = new Map<number, { at: number; run: () => void }>();
    const timer: BridgeTimer = {
      setTimeout(callback, ms) {
        const key = ++next;
        jobs.set(key, { at: now + ms, run: callback });
        return key;
      },
      clearTimeout(key) {
        jobs.delete(key as number);
      },
    };
    const posted: AndroidOutbound[] = [];
    const bridge = {
      helloed: true,
      post: (message: AndroidOutbound) => {
        posted.push(message);
        return true;
      },
    };
    const bots = [bot("bot_boss0001", "Boss")];
    const cancel = scheduleBotsToNative(bridge, bots, [], {
      timer,
      renderAvatar: async () => null,
    });
    now += 999;
    for (const [key, job] of [...jobs]) {
      if (job.at <= now) {
        jobs.delete(key);
        job.run();
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posted).toEqual([]);

    now += 1;
    for (const [key, job] of [...jobs]) {
      if (job.at <= now) {
        jobs.delete(key);
        job.run();
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posted).toEqual([
      { type: "bots", bots: [{ id: "bot_boss0001", name: "Boss" }] },
    ]);

    cancel();
    const cold = scheduleBotsToNative(
      { helloed: false, post: () => true },
      bots,
      [],
      { timer, renderAvatar: async () => null, delayMs: 0 },
    );
    cold();
    expect(jobs.size).toBe(0);
  });
});

describe("the avatar PNG (AA-02)", () => {
  test("the idle key frame is drawn at 96 px with smoothing off", async () => {
    const drawn: unknown[][] = [];
    const context = {
      imageSmoothingEnabled: true,
      drawImage: (...args: unknown[]) => drawn.push(args),
    };
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => context,
      toDataURL: () => `data:image/png;base64,${PNG}`,
    };
    const image = {
      onload: null as null | (() => void),
      onerror: null as null | (() => void),
      decode: async () => {},
      src: "",
    };
    const doc = {
      createElement: (tag: string) => (tag === "canvas" ? canvas : image),
    } as unknown as Document;

    expect(await renderAvatarPng("preset:boss", doc)).toBe(PNG);
    expect(canvas.width).toBe(96);
    expect(canvas.height).toBe(96);
    expect(context.imageSmoothingEnabled).toBe(false);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]?.slice(1)).toEqual([0, 0, 96, 96]);
  });

  test("no canvas means no avatar, not a failed bots message", async () => {
    expect(await renderAvatarPng("preset:boss", undefined)).toBeNull();
  });
});
