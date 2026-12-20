/**
 * AA-02: the chat's Android affordances. The header pins a bot for the widget,
 * and a share waits for a chat and then fills the composer without sending.
 */
import { describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { fixtures as f } from "@bokybot/protocol/testing";
import { ChatView } from "../chat/index.ts";
import {
  AndroidBridgeProvider,
  type AndroidNative,
  detectAndroidBridge,
} from "./android-bridge.ts";

withDom();

function android(features: readonly string[]) {
  const posted: Record<string, unknown>[] = [];
  const native: AndroidNative = {
    postMessage(message) {
      posted.push(JSON.parse(message) as Record<string, unknown>);
    },
    onmessage: null,
  };
  const bridge = detectAndroidBridge({ BokyAndroid: native });
  if (!bridge) throw new Error("bridge missing");
  native.onmessage?.({
    data: JSON.stringify({ type: "hello", version: 1, features }),
  });
  return {
    bridge,
    posted,
    reply: (message: unknown) =>
      native.onmessage?.({ data: JSON.stringify(message) }),
  };
}

const settle = () => rtl.act(async () => {});

function chat(props: Partial<Parameters<typeof ChatView>[0]> = {}) {
  return (
    <ChatView
      conversations={[f.conversation]}
      selected={f.conversation}
      messages={[f.userMessage, f.answer]}
      bots={[f.boss]}
      onSelect={() => {}}
      onSend={async () => {}}
      {...props}
    />
  );
}

describe("the chat's Android affordances (AA-02)", () => {
  test("Add to home screen pins the bot through native", async () => {
    const a = android(["widget"]);
    const view = rtl.render(
      <AndroidBridgeProvider value={a.bridge}>{chat()}</AndroidBridgeProvider>,
    );
    const q = rtl.within(view.container);

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Add to home screen" }),
      );
    });
    expect(a.posted).toContainEqual({
      type: "widget.pin",
      botId: f.boss.id,
    });

    a.reply({ type: "widget.result", ok: false });
    await settle();
    expect(view.container.textContent).toContain(
      "Your launcher doesn't support adding widgets from apps",
    );
  });

  test("without the widget feature there is no Add to home screen", () => {
    const a = android(["push"]);
    const view = rtl.render(
      <AndroidBridgeProvider value={a.bridge}>{chat()}</AndroidBridgeProvider>,
    );
    const q = rtl.within(view.container);
    expect(q.queryByRole("button", { name: "Add to home screen" })).toBeNull();
  });

  test("Add to home screen is reachable in the More overflow menu even when no conversation is selected yet", async () => {
    const a = android(["widget"]);
    const view = rtl.render(
      <AndroidBridgeProvider value={a.bridge}>
        {chat({
          conversations: [],
          selected: undefined,
          starting: f.boss,
          activeBotId: f.boss.id,
          messages: [],
        })}
      </AndroidBridgeProvider>,
    );
    const q = rtl.within(view.container);
    const more = q.getByRole("button", { name: "More" });
    await rtl.act(async () => {
      rtl.fireEvent.click(more);
    });
    const pinItem = q.getByRole("menuitem", { name: "Add to home screen" });
    await rtl.act(async () => {
      rtl.fireEvent.click(pinItem);
    });
    expect(a.posted).toContainEqual({
      type: "widget.pin",
      botId: f.boss.id,
    });
  });

  test("a share with no chat open asks which chat, and applies nothing yet", async () => {
    const a = android(["share"]);
    const view = rtl.render(
      <AndroidBridgeProvider value={a.bridge}>
        {chat({
          selected: undefined,
          messages: [],
          share: {
            text: "look at this",
            files: [new File(["x"], "photo.png", { type: "image/png" })],
            nonce: 1,
          },
        })}
      </AndroidBridgeProvider>,
    );
    const q = rtl.within(view.container);
    await settle();
    expect(view.container.textContent).toContain("Pick a chat to share into");
    expect((q.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("");
    expect(view.container.textContent).not.toContain("photo.png");
  });

  test("a share into the open chat fills the draft, attaches its files, and never sends", async () => {
    const a = android(["share"]);
    const sent: string[] = [];
    const applied: number[] = [];
    const view = rtl.render(
      <AndroidBridgeProvider value={a.bridge}>
        {chat({
          share: {
            text: "look at this",
            files: [new File(["x"], "photo.png", { type: "image/png" })],
            nonce: 7,
          },
          onShareApplied: (nonce) => applied.push(nonce),
          onSend: async (text) => {
            sent.push(text);
          },
          // OB-48: a shared file uploads like a picked one; no network in a test.
          upload: async (file, name) => ({
            id: "att_0123456789abcdefghijklmnop" as never,
            mediaType: "image/png",
            size: file.size,
            name,
          }),
        })}
      </AndroidBridgeProvider>,
    );
    await settle();
    const q = rtl.within(view.container);
    expect((q.getByLabelText("Message") as HTMLTextAreaElement).value).toBe(
      "look at this",
    );
    // OB-48: the shared file is an attachment preview, like a picked one.
    expect(q.getByRole("button", { name: "Remove photo.png" })).toBeTruthy();
    expect(applied).toEqual([7]);
    expect(sent).toEqual([]);
  });

  test("a share that arrives during a send waits, then applies with its files", async () => {
    const a = android(["share"]);
    const applied: number[] = [];
    const uploads: string[] = [];
    let release: (() => void) | undefined;
    const base: Partial<Parameters<typeof ChatView>[0]> = {
      onShareApplied: (nonce) => applied.push(nonce),
      onSend: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      upload: async (file, name) => {
        uploads.push(name);
        return {
          id: "att_0123456789abcdefghijklmnop" as never,
          mediaType: "image/png",
          size: file.size,
          name,
        };
      },
    };
    const view = rtl.render(
      <AndroidBridgeProvider value={a.bridge}>
        {chat(base)}
      </AndroidBridgeProvider>,
    );
    const q = rtl.within(view.container);
    const box = () => q.getByLabelText("Message") as HTMLTextAreaElement;
    rtl.fireEvent.change(box(), { target: { value: "first" } });
    rtl.fireEvent.click(q.getByRole("button", { name: "Send" }));
    await rtl.waitFor(() => expect(release).toBeDefined());
    // AA-06/Sol, #461: the share lands mid-send, when the draft refuses new files.
    view.rerender(
      <AndroidBridgeProvider value={a.bridge}>
        {chat({
          ...base,
          share: {
            text: "look at this",
            files: [new File(["x"], "photo.png", { type: "image/png" })],
            nonce: 9,
          },
        })}
      </AndroidBridgeProvider>,
    );
    await settle();
    expect(applied).toEqual([]);
    expect(box().value).toBe("first");
    expect(q.queryByRole("button", { name: "Remove photo.png" })).toBeNull();
    await rtl.act(async () => {
      release?.();
    });
    await rtl.waitFor(() => expect(applied).toEqual([9]));
    // The share's text survives the send and its file uploads like a picked one.
    expect(box().value).toBe("look at this");
    await rtl.waitFor(() => expect(uploads).toEqual(["photo.png"]));
    expect(q.getByRole("button", { name: "Remove photo.png" })).toBeTruthy();
  });

  test("a share error shows without pretending a file was added", async () => {
    const a = android(["share"]);
    const view = rtl.render(
      <AndroidBridgeProvider value={a.bridge}>
        {chat({
          share: {
            text: "text only",
            files: [],
            error:
              "Some files weren't added: a chat takes up to 8 files of 5 MB each.",
            nonce: 2,
          },
        })}
      </AndroidBridgeProvider>,
    );
    await settle();
    expect(view.container.textContent).toContain("Some files weren't added");
  });
});
