/**
 * OB-48: files in the chat box, clicked and pasted through a DOM. The Hub is not involved:
 * `upload` is a promise the test settles, so no socket, no bytes and no network are needed.
 *
 * What TASKS.md lists: the paperclip, a paste (and a drop), the `[image-1.png]` written at
 * the cursor, the preview strip and its ✕, the popout, a failed upload and Retry, sending
 * with only an image, and a sent message's image opening the same popout.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { UploadError, type UploadFileOptions } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { type Attachment, AttachmentId, LIMITS } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { Composer } from "./Composer.tsx";
import {
  insertTokensAt,
  nextPastedImageName,
  pastedImageNeedsName,
  removeToken,
  type Upload,
  uniqueName,
  uploadErrorText,
} from "./ComposerAttachments.tsx";
import { ChatView, type ChatViewProps } from "./index.ts";

withDom();
afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
});

const png = (name = "image.png", type = "image/png") =>
  new File(["png-bytes"], name, { type });

const uploaded = (
  name: string,
  n = 1,
  mediaType = "image/png",
): Attachment => ({
  id: AttachmentId.parse(`att_upload${n}`),
  mediaType: mediaType as Attachment["mediaType"],
  size: 9,
  name,
});

interface Sent {
  text: string;
  ids: readonly Attachment["id"][] | undefined;
}

interface UploadCall {
  file: Blob;
  name: string;
  options: UploadFileOptions | undefined;
  resolve: (attachment: Attachment) => void;
  reject: (error: unknown) => void;
}

/** An upload that only answers when the test says so: that is how a slow one is tested. */
function fakeUpload() {
  const calls: UploadCall[] = [];
  const upload: Upload = (file, name, options) =>
    new Promise<Attachment>((resolve, reject) => {
      calls.push({ file, name, options, resolve, reject });
    });
  return { calls, upload };
}

/** ChatView on its own, with an open conversation, nothing sent yet and an injectable upload. */
function screen(over: Partial<ChatViewProps> = {}) {
  const sent: Sent[] = [];
  const up = fakeUpload();
  const view = rtl.render(
    <ChatView
      conversations={[f.conversation]}
      selected={f.conversation}
      messages={[]}
      onSelect={() => {}}
      onSend={async (text, ids) => {
        sent.push({ text, ids });
      }}
      upload={up.upload}
      {...over}
    />,
  );
  const q = rtl.within(view.container);
  const form = () => view.container.querySelector("form") as HTMLFormElement;
  const input = () =>
    view.container.querySelector('input[type="file"]') as HTMLInputElement;
  const box = () =>
    q.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  const choose = (...files: File[]) => {
    Object.defineProperty(input(), "files", {
      value: files,
      configurable: true,
    });
    rtl.fireEvent.change(input());
  };
  const drop = (...files: File[]) =>
    rtl.fireEvent.drop(form(), { dataTransfer: { files } });
  const paste = (...files: File[]) =>
    rtl.fireEvent.paste(box(), {
      clipboardData: {
        files,
        items: files.map((file) => ({
          kind: "file",
          getAsFile: () => file,
        })),
      },
    });
  const sendButton = () =>
    q.getByRole("button", { name: /^(Send|Uploading…|Sending…)$/ });
  return { view, q, sent, upload: up, choose, drop, paste, box, sendButton };
}

/** Settles a fake upload inside React's act, so its state update is applied. */
async function settle(
  call: UploadCall | undefined,
  answer: Attachment | undefined,
) {
  if (!call) throw new Error("no upload was started");
  await rtl.act(async () => {
    if (answer) call.resolve(answer);
    else call.reject(new Error("the Hub refused it"));
  });
}

describe("OB-48 the paperclip and a drop", () => {
  test("the paperclip's file input adds the file and uploads it straight away", async () => {
    const s = screen();
    rtl.fireEvent.click(s.q.getByRole("button", { name: "Attach files" }));
    s.choose(png("screenshot.png"));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(1));
    expect(s.upload.calls[0]?.name).toBe("screenshot.png");
    expect(
      s.q.getByRole("button", { name: "Remove screenshot.png" }),
    ).toBeTruthy();
    // A file alone is something to send: no textbox typing needed.
    expect((s.sendButton() as HTMLButtonElement).disabled).toBe(false);
  });

  test("a dropped file takes its own name and is uploaded too", async () => {
    const s = screen();
    s.drop(png("dropped.png"));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(1));
    expect(s.upload.calls[0]?.name).toBe("dropped.png");
    expect(
      s.q.getByRole("button", { name: "Remove dropped.png" }),
    ).toBeTruthy();
  });

  test("a picked file whose name is already in the draft becomes ' (2)'", async () => {
    const s = screen();
    s.choose(png("notes.txt", "text/plain"));
    s.choose(png("notes.txt", "text/plain"));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(2));
    expect(s.upload.calls.map((c) => c.name)).toEqual([
      "notes.txt",
      "notes (2).txt",
    ]);
  });
});

describe("OB-48 pasting a screenshot", () => {
  test("a pasted image is named image-1.png, inserted at the cursor and shown as a preview", async () => {
    const s = screen();
    rtl.fireEvent.change(s.box(), { target: { value: "In this screenshot " } });
    s.box().setSelectionRange(19, 19);
    s.paste(png("", "image/png"));
    await rtl.waitFor(() =>
      expect(s.box().value).toBe("In this screenshot [image-1.png]"),
    );
    // The cursor sits after the token, ready for "the app works fine".
    expect(s.box().selectionStart).toBe(32);
    await rtl.waitFor(() =>
      expect(s.upload.calls[0]?.name).toBe("image-1.png"),
    );
    expect(
      s.q.getByRole("button", { name: "Preview image-1.png" }),
    ).toBeTruthy();
  });

  test("a second paste is image-2.png, and it spaces itself after the first token", async () => {
    const s = screen();
    s.paste(png("image.png"));
    await rtl.waitFor(() => expect(s.box().value).toBe("[image-1.png]"));
    s.box().setSelectionRange(s.box().value.length, s.box().value.length);
    s.paste(png("image.png"));
    await rtl.waitFor(() =>
      expect(s.box().value).toBe("[image-1.png] [image-2.png]"),
    );
    await rtl.waitFor(() =>
      expect(s.upload.calls.map((c) => c.name)).toEqual([
        "image-1.png",
        "image-2.png",
      ]),
    );
  });

  test("a pasted file with a real name keeps it, and plain-text paste is untouched", async () => {
    const s = screen();
    rtl.fireEvent.change(s.box(), { target: { value: "notes " } });
    s.paste(png("report.pdf", "application/pdf"));
    await rtl.waitFor(() => expect(s.box().value).toBe("notes [report.pdf]"));
    const before = s.box().value;
    s.paste();
    expect(s.box().value).toBe(before);
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(1));
  });
});

describe("OB-48 the preview strip", () => {
  test("a file chip shows its name and size, and an image a thumbnail", async () => {
    const s = screen();
    s.choose(png("image-1.png"), png("notes.txt", "text/plain"));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(2));
    expect(s.q.getByText("notes.txt")).toBeTruthy();
    expect(s.q.getByText("9 B")).toBeTruthy();
    expect(s.q.getByRole("img", { name: "image-1.png" })).toBeTruthy();
  });

  test("a remove ✕ drops the preview and its [name] from the text", async () => {
    const s = screen();
    s.paste(png("image.png"));
    await rtl.waitFor(() => expect(s.box().value).toBe("[image-1.png]"));
    s.box().setSelectionRange(s.box().value.length, s.box().value.length);
    s.paste(png("image.png"));
    await rtl.waitFor(() =>
      expect(
        s.q.getByRole("button", { name: "Remove image-2.png" }),
      ).toBeTruthy(),
    );
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(2));
    rtl.fireEvent.click(
      s.q.getByRole("button", { name: "Remove image-1.png" }),
    );
    await rtl.waitFor(() => expect(s.box().value).toBe("[image-2.png]"));
    expect(
      s.q.queryByRole("button", { name: "Remove image-1.png" }),
    ).toBeNull();
    expect(s.upload.calls).toHaveLength(2);
    // The removed number is not handed out again: a third paste is image-3.png.
    s.box().setSelectionRange(s.box().value.length, s.box().value.length);
    s.paste(png("image.png"));
    await rtl.waitFor(() =>
      expect(s.box().value).toBe("[image-2.png] [image-3.png]"),
    );
  });

  test("a picked file's ✕ leaves an identical [name] typed in the text alone", async () => {
    const s = screen();
    rtl.fireEvent.change(s.box(), { target: { value: "see [report.pdf]" } });
    s.choose(png("report.pdf", "application/pdf"));
    await rtl.waitFor(() =>
      expect(
        s.q.getByRole("button", { name: "Remove report.pdf" }),
      ).toBeTruthy(),
    );
    rtl.fireEvent.click(s.q.getByRole("button", { name: "Remove report.pdf" }));
    await rtl.waitFor(() =>
      expect(
        s.q.queryByRole("button", { name: "Remove report.pdf" }),
      ).toBeNull(),
    );
    // Sol, #461: a picked file inserted no token, so removing it never edits the words.
    expect(s.box().value).toBe("see [report.pdf]");
  });

  test("a pasted image's ✕ removes its own token, not a copy typed after it", async () => {
    const s = screen();
    rtl.fireEvent.change(s.box(), { target: { value: "before " } });
    s.box().setSelectionRange(7, 7);
    s.paste(png("image.png"));
    await rtl.waitFor(() => expect(s.box().value).toBe("before [image-1.png]"));
    // The person types the same reference again: the composer's own one is first.
    rtl.fireEvent.change(s.box(), {
      target: { value: "before [image-1.png] and [image-1.png]" },
    });
    rtl.fireEvent.click(
      s.q.getByRole("button", { name: "Remove image-1.png" }),
    );
    await rtl.waitFor(() =>
      expect(s.box().value).toBe("before and [image-1.png]"),
    );
  });

  test("a ninth file is refused with a plain notice, and the first eight stay", async () => {
    const s = screen();
    s.choose(...Array.from({ length: 8 }, (_, i) => png(`shot-${i + 1}.png`)));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(8));
    s.choose(png("shot-9.png"));
    await rtl.waitFor(() =>
      expect(s.q.getByText(/up to 8 files/)).toBeTruthy(),
    );
    expect(s.q.getAllByRole("button", { name: /^Remove / })).toHaveLength(8);
    expect(s.upload.calls).toHaveLength(8);
  });
});

describe("OB-48 the image popout", () => {
  test("a preview opens the full-size image, and Esc closes it back onto the thumbnail", async () => {
    const s = screen();
    s.choose(png("image-1.png"));
    await rtl.waitFor(() =>
      expect(
        s.q.getByRole("button", { name: "Preview image-1.png" }),
      ).toBeTruthy(),
    );
    const thumb = s.q.getByRole("button", { name: "Preview image-1.png" });
    thumb.focus();
    rtl.fireEvent.click(thumb);
    const dialog = s.q.getByRole("dialog", { name: "image-1.png" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const image = dialog.querySelector("img");
    expect(image?.getAttribute("src")).toStartWith("blob:");
    expect(image?.getAttribute("alt")).toBe("image-1.png");
    rtl.fireEvent.keyDown(window, { key: "Escape" });
    await rtl.waitFor(() => expect(s.q.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(thumb);
  });

  test("the Close button and a backdrop click close it too", async () => {
    const s = screen();
    s.paste(png("image.png"));
    await rtl.waitFor(() =>
      expect(
        s.q.getByRole("button", { name: "Preview image-1.png" }),
      ).toBeTruthy(),
    );
    const thumb = s.q.getByRole("button", { name: "Preview image-1.png" });
    rtl.fireEvent.click(thumb);
    rtl.fireEvent.click(s.q.getByRole("button", { name: "Close" }));
    await rtl.waitFor(() => expect(s.q.queryByRole("dialog")).toBeNull());
    rtl.fireEvent.click(thumb);
    rtl.fireEvent.click(
      s.q.getByRole("button", { name: "Close image preview" }),
    );
    await rtl.waitFor(() => expect(s.q.queryByRole("dialog")).toBeNull());
  });

  test("Tab from the last control wraps to the first inside the popout", async () => {
    const s = screen();
    s.choose(png("image-1.png"));
    await rtl.waitFor(() =>
      expect(
        s.q.getByRole("button", { name: "Preview image-1.png" }),
      ).toBeTruthy(),
    );
    rtl.fireEvent.click(
      s.q.getByRole("button", { name: "Preview image-1.png" }),
    );
    const close = s.q.getByRole("button", { name: "Close" });
    expect(document.activeElement).toBe(close);
    // Close is the dialog's only control, so it is both last and first: a Tab that would
    // leave the dialog is intercepted and stays on it (Sol, #461).
    const tab = new window.KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    const back = new window.KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(back);
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
  });
});

describe("OB-48 uploads and Send", () => {
  test("a failed upload says so and blocks Send until Retry succeeds", async () => {
    const s = screen();
    s.choose(png("image-1.png"));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(1));
    await settle(s.upload.calls[0], undefined);
    await rtl.waitFor(() =>
      expect(s.q.getByText(/Couldn't upload/)).toBeTruthy(),
    );
    expect((s.sendButton() as HTMLButtonElement).disabled).toBe(true);
    rtl.fireEvent.click(s.sendButton());
    expect(s.sent).toHaveLength(0);

    rtl.fireEvent.click(s.q.getByRole("button", { name: "Retry" }));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(2));
    await settle(s.upload.calls[1], uploaded("image-1.png"));
    await rtl.waitFor(() =>
      expect((s.sendButton() as HTMLButtonElement).disabled).toBe(false),
    );
    expect(s.q.queryByText(/Couldn't upload/)).toBeNull();
  });

  test("Send waits for a slow upload, then names its id and clears the draft", async () => {
    const s = screen();
    s.choose(png("image-1.png"));
    rtl.fireEvent.change(s.box(), { target: { value: "look at this" } });
    rtl.fireEvent.click(s.sendButton());
    // The send was asked for while the upload was still running: it waits.
    expect(s.sent).toHaveLength(0);
    expect(s.sendButton().textContent).toBe("Uploading…");
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(1));
    await settle(s.upload.calls[0], uploaded("image-1.png"));
    await rtl.waitFor(() => expect(s.sent).toHaveLength(1));
    expect(s.sent[0]).toEqual({
      text: "look at this",
      ids: [uploaded("image-1.png").id],
    });
    await rtl.waitFor(() => expect(s.box().value).toBe(""));
    expect(s.q.queryByRole("button", { name: /^Remove / })).toBeNull();
  });

  test("a successful Send keeps text typed while it was in flight", async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    const s = screen({
      onSend: () => {
        calls++;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    rtl.fireEvent.change(s.box(), { target: { value: "first" } });
    rtl.fireEvent.click(s.sendButton());
    await rtl.waitFor(() => expect(calls).toBe(1));
    // The box stays editable while the send runs: this belongs to the next message.
    rtl.fireEvent.change(s.box(), { target: { value: "first more" } });
    await rtl.act(async () => {
      release?.();
    });
    // Sol, #461: only the sent text goes; what was added after it is kept exactly.
    await rtl.waitFor(() => expect(s.box().value).toBe(" more"));
  });

  test("a retry after a lost answer reuses the client message id and attachment ids", async () => {
    const attempts: {
      text: string;
      ids: readonly Attachment["id"][] | undefined;
      clientMessageId: string | undefined;
    }[] = [];
    let release: ((failed: boolean) => void) | undefined;
    const s = screen({
      onSend: (text, ids, clientMessageId) =>
        new Promise<void>((resolve, reject) => {
          attempts.push({ text, ids, clientMessageId });
          release = (failed) =>
            failed ? reject(new Error("the answer was lost")) : resolve();
        }),
    });
    s.choose(png("report.pdf", "application/pdf"));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(1));
    const attachment = uploaded("report.pdf", 1, "application/pdf");
    await settle(s.upload.calls[0], attachment);
    rtl.fireEvent.change(s.box(), {
      target: { value: "send the report" },
    });
    rtl.fireEvent.click(s.sendButton());
    await rtl.waitFor(() => expect(attempts).toHaveLength(1));
    // The Hub accepted it but the answer never arrived: the client gives up.
    await rtl.act(async () => {
      release?.(true);
    });
    await rtl.waitFor(() => expect(s.q.getByText(/Not sent/)).toBeTruthy());
    rtl.fireEvent.click(s.sendButton());
    await rtl.waitFor(() => expect(attempts).toHaveLength(2));
    expect(attempts[1]?.clientMessageId).toBe(attempts[0]?.clientMessageId);
    expect(attempts[1]?.ids).toEqual(attempts[0]?.ids);
    expect(attempts[1]?.ids).toEqual([attachment.id]);
    expect(attempts[1]?.clientMessageId).toBeTruthy();
    await rtl.act(async () => {
      release?.(false);
    });
    await rtl.waitFor(() => expect(s.box().value).toBe(""));
  });

  test("a send with only an image is allowed, and sends an empty text", async () => {
    const s = screen();
    s.choose(png("image-1.png"));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(1));
    await settle(s.upload.calls[0], uploaded("image-1.png"));
    rtl.fireEvent.click(s.sendButton());
    await rtl.waitFor(() => expect(s.sent).toHaveLength(1));
    expect(s.sent[0]).toEqual({
      text: "",
      ids: [uploaded("image-1.png").id],
    });
  });

  test("Enter sends as before, and /new and /restart are still commands, not messages", async () => {
    const sent: Sent[] = [];
    let restarts = 0;
    let created = 0;
    const s = screen({
      bots: [f.boss],
      activeBotId: f.boss.id,
      // `/new` creates a new chat directly without sending a message.
      onCreateTopic: async () => {
        created++;
      },
      onRestart: async () => {
        restarts++;
        return { stopped: 0, cleared: 0 };
      },
      onSend: async (text, ids) => {
        sent.push({ text, ids });
      },
    });
    rtl.fireEvent.change(s.box(), { target: { value: "/new" } });
    rtl.fireEvent.keyDown(s.box(), { key: "Enter" });
    await rtl.waitFor(() => expect(created).toBe(1));
    expect(sent).toHaveLength(0);
    rtl.fireEvent.change(s.box(), { target: { value: "/restart" } });
    rtl.fireEvent.keyDown(s.box(), { key: "Enter" });
    await rtl.waitFor(() => expect(restarts).toBe(1));
    rtl.fireEvent.change(s.box(), { target: { value: "hello" } });
    rtl.fireEvent.keyDown(s.box(), { key: "Enter" });
    await rtl.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ text: "hello", ids: undefined });
  });
});

describe("OB-48 a sent message's attachments", () => {
  test("an image on a sent user message is a thumbnail that opens the same popout", async () => {
    const attachment = uploaded("pasted.png");
    const s = screen({
      messages: [{ ...f.userMessage, attachments: [attachment] }],
    });
    const thumb = s.q.getByRole("button", {
      name: "Open pasted.png full size",
    });
    rtl.fireEvent.click(thumb);
    const dialog = s.q.getByRole("dialog", { name: "pasted.png" });
    expect(dialog.querySelector("img")?.getAttribute("src")).toBe(
      `/api/attachments/${attachment.id}`,
    );
    rtl.fireEvent.keyDown(window, { key: "Escape" });
    await rtl.waitFor(() => expect(s.q.queryByRole("dialog")).toBeNull());
  });

  test("a non-image upload is a file card with its name and a Download", () => {
    const attachment = {
      id: AttachmentId.parse("att_notes1"),
      mediaType: "application/octet-stream" as const,
      size: 2048,
      name: "notes.txt",
    };
    const s = screen({
      messages: [{ ...f.userMessage, attachments: [attachment] }],
    });
    expect(s.q.getByText("notes.txt")).toBeTruthy();
    expect(s.q.getByRole("link", { name: "Download notes.txt" })).toBeTruthy();
  });
});

describe("OB-48 the choices behind the composer", () => {
  test("a nameless or generic pasted image gets the next image-N.png, and numbers are not reused", () => {
    expect(pastedImageNeedsName({ name: "", type: "image/png" })).toBe(true);
    expect(pastedImageNeedsName({ name: "image.png", type: "image/png" })).toBe(
      true,
    );
    expect(pastedImageNeedsName({ name: "chart.png", type: "image/png" })).toBe(
      false,
    );
    expect(
      pastedImageNeedsName({ name: "notes.txt", type: "text/plain" }),
    ).toBe(false);
    expect(nextPastedImageName([], 1)).toEqual({
      name: "image-1.png",
      next: 2,
    });
    expect(nextPastedImageName(["image-1.png"], 2)).toEqual({
      name: "image-2.png",
      next: 3,
    });
    // image-2.png is already taken by a picked file: skip it.
    expect(nextPastedImageName(["image-2.png"], 2)).toEqual({
      name: "image-3.png",
      next: 4,
    });
  });

  test("a duplicate picked name gains (2), then (3), keeping its extension", () => {
    expect(uniqueName("notes.txt", [])).toBe("notes.txt");
    expect(uniqueName("notes.txt", ["notes.txt"])).toBe("notes (2).txt");
    expect(uniqueName("notes.txt", ["notes.txt", "notes (2).txt"])).toBe(
      "notes (3).txt",
    );
    expect(uniqueName("README", ["README"])).toBe("README (2)");
  });

  test("a token gets a space where the text would run into it", () => {
    expect(insertTokensAt("", 0, ["image-1.png"])).toEqual({
      text: "[image-1.png]",
      cursor: 13,
    });
    expect(insertTokensAt("lookhere", 4, ["image-1.png"])).toEqual({
      text: "look [image-1.png] here",
      cursor: 18,
    });
    expect(insertTokensAt("two ", 4, ["a.png", "b.png"])).toEqual({
      text: "two [a.png] [b.png]",
      cursor: 19,
    });
  });

  test("removing a token tidies the space it leaves", () => {
    expect(removeToken("in [image-1.png] it works", "[image-1.png]")).toBe(
      "in it works",
    );
    expect(removeToken("[image-1.png] starts", "[image-1.png]")).toBe("starts");
    expect(removeToken("ends [image-1.png]", "[image-1.png]")).toBe("ends");
    expect(removeToken("no token here", "[image-1.png]")).toBe("no token here");
  });

  test("removing a token takes one occurrence, the one the composer wrote", () => {
    // Sol, #461: a copy the person typed elsewhere is not the composer's to delete.
    const text = "a [image-1.png] b [image-1.png]";
    expect(removeToken(text, "[image-1.png]", 18)).toBe("a [image-1.png] b");
    expect(removeToken(text, "[image-1.png]", 2)).toBe("a b [image-1.png]");
    expect(removeToken("only [image-1.png]", "[image-1.png]")).toBe("only");
  });
});

describe("mobile screenshot picking, preparation and error states", () => {
  test("file input uses sr-only without capture, and resets on attach click rather than in onChange", async () => {
    const s = screen();
    const input = s.view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(input.className).toContain("sr-only");
    expect(input.className).not.toContain("hidden");
    expect(input.hasAttribute("capture")).toBe(false);

    // Track value writes and click order: Android Chrome content:// handles can break if
    // value is cleared synchronously in onChange before upload reads the File.
    const events: string[] = [];
    let currentValue = "C:\\fakepath\\shot.png";
    Object.defineProperty(input, "value", {
      configurable: true,
      get: () => currentValue,
      set: (next: string) => {
        events.push(`set:${next}`);
        currentValue = next;
      },
    });
    input.click = () => {
      events.push("click");
    };

    s.choose(png("shot.png"));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(1));
    expect(events).toEqual([]);
    expect(currentValue).toBe("C:\\fakepath\\shot.png");

    rtl.fireEvent.click(s.q.getByRole("button", { name: "Attach files" }));
    expect(events).toEqual(["set:", "click"]);
  });

  test("oversized or HEIC screenshot passes through prepareImage and uploads converted JPEG", async () => {
    const up = fakeUpload();
    const preparedCalls: string[] = [];
    const view = rtl.render(
      <Composer
        voice={undefined}
        enabled={true}
        onSend={async () => {}}
        upload={up.upload}
        prepareImage={async (file, name) => {
          preparedCalls.push(`${name}:${file.type}:${file.size}`);
          const out = new File(["compressed-jpeg"], "Screenshot_mobile.jpg", {
            type: "image/jpeg",
          });
          return {
            file: out,
            name: "Screenshot_mobile.jpg",
            mediaType: "image/jpeg",
            converted: true,
          };
        }}
        devices={[]}
        onTyping={() => {}}
        share={undefined}
        onShareApplied={undefined}
      />,
    );
    const input = view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const bigScreenshot = new File(
      [new Uint8Array(LIMITS.attachmentBytes + 1)],
      "Screenshot_mobile.png",
      { type: "image/png" },
    );
    Object.defineProperty(input, "files", {
      value: [bigScreenshot],
      configurable: true,
    });
    rtl.fireEvent.change(input);

    await rtl.waitFor(() => expect(up.calls).toHaveLength(1));
    expect(preparedCalls).toHaveLength(1);
    expect(up.calls[0]?.name).toBe("Screenshot_mobile.jpg");
    expect(up.calls[0]?.file.type).toBe("image/jpeg");
    expect(up.calls[0]?.file.size).toBe(15);
  });

  test("upload failures show actionable error messages for too_large, signed_out and disconnected", async () => {
    const s = screen();
    s.choose(
      png("huge-shot.png"),
      png("notes.bin", "application/octet-stream"),
      png("auth-shot.png"),
      png("offline-shot.png"),
    );
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(4));

    await rtl.act(async () => {
      s.upload.calls[0]?.reject(
        new UploadError(413, "too_large", "the upload was refused (413)"),
      );
      s.upload.calls[1]?.reject(
        new UploadError(413, "too_large", "the upload was refused (413)"),
      );
      s.upload.calls[2]?.reject(
        new UploadError(401, "signed_out", "the upload was refused (401)"),
      );
      s.upload.calls[3]?.reject(
        new UploadError(0, "disconnected", "the upload did not reach the Hub"),
      );
    });

    await rtl.waitFor(() => {
      expect(s.q.getByText("Image is too large (max 5 MB)")).toBeTruthy();
      expect(s.q.getByText("File is too large")).toBeTruthy();
      expect(s.q.getByText("Sign in again to upload")).toBeTruthy();
      expect(s.q.getByText("Upload failed — check connection")).toBeTruthy();
    });

    expect(s.q.getAllByRole("button", { name: "Retry" })).toHaveLength(4);
    expect(s.q.getAllByRole("button", { name: /^Remove / })).toHaveLength(4);

    // Retry clears the error and succeeds once upload resolves.
    const firstRetry = s.q.getAllByRole("button", { name: "Retry" })[0];
    expect(firstRetry).toBeDefined();
    if (!firstRetry) throw new Error("expected Retry button");
    rtl.fireEvent.click(firstRetry);
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(5));
    await settle(s.upload.calls[4], uploaded("huge-shot.png"));
    await rtl.waitFor(() =>
      expect(s.q.queryByText("Image is too large (max 5 MB)")).toBeNull(),
    );

    // Remove drops the remaining failed tiles cleanly.
    for (const btn of s.q.getAllByRole("button", { name: /^Remove / })) {
      rtl.fireEvent.click(btn);
    }
    await rtl.waitFor(() =>
      expect(s.q.queryAllByRole("button", { name: /^Remove / })).toHaveLength(
        0,
      ),
    );
  });

  test("composer form uses relative positioning and ignores empty file selections", async () => {
    const s = screen();
    const form = s.view.container.querySelector("form") as HTMLFormElement;
    expect(form.className).toContain("relative");

    const input = s.view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    Object.defineProperty(input, "files", {
      value: [],
      configurable: true,
    });
    rtl.fireEvent.change(input);
    await rtl.act(async () => {});
    expect(s.upload.calls).toHaveLength(0);
    expect(s.q.queryAllByRole("button", { name: /^Remove / })).toHaveLength(0);
  });

  test("volatile picked file is materialized once before upload and Retry reuses the decoupled file", async () => {
    const s = screen();
    const volatile = png("camera.png");
    let reads = 0;
    Object.defineProperty(volatile, "arrayBuffer", {
      configurable: true,
      value: async () => {
        reads += 1;
        if (reads > 1) {
          throw new DOMException("File changed", "NotReadableError");
        }
        return new Uint8Array([137, 80, 78, 71]).buffer;
      },
    });

    s.choose(volatile);
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(1));
    expect(reads).toBe(1);
    const detachedFile = s.upload.calls[0]?.file;
    expect(detachedFile).toBeDefined();
    if (!detachedFile) throw new Error("expected detached file");
    expect(detachedFile).not.toBe(volatile);
    expect(new Uint8Array(await detachedFile.arrayBuffer())).toEqual(
      new Uint8Array([137, 80, 78, 71]),
    );

    await rtl.act(async () => {
      s.upload.calls[0]?.reject(
        new UploadError(0, "disconnected", "the upload did not reach the Hub"),
      );
    });
    await rtl.waitFor(() =>
      expect(s.q.getByText("Upload failed — check connection")).toBeTruthy(),
    );

    rtl.fireEvent.click(s.q.getByRole("button", { name: "Retry" }));
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(2));
    expect(reads).toBe(1);
    expect(s.upload.calls[1]?.file).toBe(detachedFile);

    await settle(s.upload.calls[1], uploaded("camera.png"));
    await rtl.waitFor(() =>
      expect(s.q.queryByText("Upload failed — check connection")).toBeNull(),
    );
  });

  test("volatile oversized image is materialized before prepareImage receives it", async () => {
    const up = fakeUpload();
    const seenFiles: Blob[] = [];
    const view = rtl.render(
      <Composer
        voice={undefined}
        enabled={true}
        onSend={async () => {}}
        upload={up.upload}
        prepareImage={async (file) => {
          seenFiles.push(file);
          return {
            file: new File(["converted-jpeg"], "Screenshot_mobile.jpg", {
              type: "image/jpeg",
            }),
            name: "Screenshot_mobile.jpg",
            mediaType: "image/jpeg",
            converted: true,
          };
        }}
        devices={[]}
        onTyping={() => {}}
        share={undefined}
        onShareApplied={undefined}
      />,
    );
    const input = view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const rawBytes = new Uint8Array(LIMITS.attachmentBytes + 1);
    const bigVolatile = new File([rawBytes], "Screenshot_mobile.png", {
      type: "image/png",
    });
    let reads = 0;
    Object.defineProperty(bigVolatile, "arrayBuffer", {
      configurable: true,
      value: async () => {
        reads += 1;
        if (reads > 1) throw new Error("handle expired");
        return rawBytes.buffer.slice(0);
      },
    });
    Object.defineProperty(input, "files", {
      value: [bigVolatile],
      configurable: true,
    });
    rtl.fireEvent.change(input);

    await rtl.waitFor(() => expect(up.calls).toHaveLength(1));
    expect(reads).toBe(1);
    expect(seenFiles).toHaveLength(1);
    expect(seenFiles[0]).not.toBe(bigVolatile);
    expect(up.calls[0]?.name).toBe("Screenshot_mobile.jpg");
    expect(up.calls[0]?.file.type).toBe("image/jpeg");
  });

  test("unreadable picked file shows actionable error, blocks Send, and never starts upload", async () => {
    const s = screen();
    const broken = png("broken-shot.png");
    Object.defineProperty(broken, "arrayBuffer", {
      configurable: true,
      value: async () => {
        throw new DOMException("Permission denied", "NotReadableError");
      },
    });

    s.choose(broken);
    await rtl.waitFor(() =>
      expect(
        s.q.getByText("Couldn't read file — try selecting it again"),
      ).toBeTruthy(),
    );
    expect(s.upload.calls).toHaveLength(0);
    expect((s.sendButton() as HTMLButtonElement).disabled).toBe(true);
  });

  test("uploadErrorText and draft tiles map 403 origin, 400 invalid, unreadable, and 5xx errors", async () => {
    expect(
      uploadErrorText(new UploadError(0, "unreadable", "unreadable"), true),
    ).toBe("Couldn't read file — try selecting it again");
    expect(
      uploadErrorText(new UploadError(403, "origin", "forbidden"), true),
    ).toBe("Upload blocked — reload and try again");
    expect(
      uploadErrorText(
        new UploadError(403, "upload_failed", "forbidden"),
        false,
      ),
    ).toBe("Upload blocked — reload and try again");
    expect(
      uploadErrorText(new UploadError(400, "invalid", "bad request"), false),
    ).toBe("File was empty or unreadable");
    expect(
      uploadErrorText(new UploadError(400, "upload_failed", "bad"), true),
    ).toBe("File was empty or unreadable");
    expect(
      uploadErrorText(
        new UploadError(502, "upload_failed", "bad gateway"),
        true,
      ),
    ).toBe("Server error while uploading — try again");
    expect(
      uploadErrorText(new UploadError(413, "too_large", "too large"), true),
    ).toBe("Image is too large (max 5 MB)");
    expect(
      uploadErrorText(new UploadError(413, "too_large", "too large"), false),
    ).toBe("File is too large");
    expect(
      uploadErrorText(new UploadError(401, "signed_out", "unauth"), true),
    ).toBe("Sign in again to upload");
    expect(
      uploadErrorText(new UploadError(0, "disconnected", "offline"), true),
    ).toBe("Upload failed — check connection");
    expect(uploadErrorText(new Error("boom"), true)).toBe("Couldn't upload");

    const s = screen();
    s.choose(
      png("origin.png"),
      png("empty.bin", "application/octet-stream"),
      png("server.png"),
    );
    await rtl.waitFor(() => expect(s.upload.calls).toHaveLength(3));

    await rtl.act(async () => {
      s.upload.calls[0]?.reject(new UploadError(403, "origin", "refused"));
      s.upload.calls[1]?.reject(new UploadError(400, "invalid", "refused"));
      s.upload.calls[2]?.reject(
        new UploadError(503, "upload_failed", "refused"),
      );
    });

    await rtl.waitFor(() => {
      expect(
        s.q.getByText("Upload blocked — reload and try again"),
      ).toBeTruthy();
      expect(s.q.getByText("File was empty or unreadable")).toBeTruthy();
      expect(
        s.q.getByText("Server error while uploading — try again"),
      ).toBeTruthy();
    });
  });
});
