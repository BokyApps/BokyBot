/**
 * Voice dictation (Phase 1) in the chat box, through a DOM: the inline mic, its gestures, the
 * recording strip, the shortcut and Escape, inserting at the cursor, the silence guard, and
 * Retry. The microphone, recorder, analyser, clock and Hub are fakes the test drives, so no
 * device, socket or network is needed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { UploadError } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { type Attachment, AttachmentId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import type { ChatVoice } from "./ChatVoice.tsx";
import { Composer } from "./Composer.tsx";
import type { Upload } from "./ComposerAttachments.tsx";
import { NO_SPEECH_MESSAGE } from "./dictation.ts";
import { resetDictationPreferencesForTests } from "./dictation-preferences.ts";
import type { ReplyTarget } from "./reply.ts";
import type {
  AnalyserLike,
  DictationEnv,
  RecorderLike,
} from "./useDictation.ts";

withDom();

interface FakeTrack {
  readyState: "live" | "ended";
  stop(): void;
}

interface Reply {
  status: number;
  body: unknown;
}

/** A microphone, recorder, analyser, clock and Hub the test drives. */
function fakeEnv(options: { level?: number; replies?: Reply[] } = {}) {
  const tracks: FakeTrack[] = [];
  const recorders: FakeRecorder[] = [];
  const frames: (() => void)[] = [];
  const posts: { url: string; init: RequestInit }[] = [];
  const vibrations: number[] = [];
  const replies = [...(options.replies ?? [])];
  let clock = 10_000;
  let level = options.level ?? 0.3;
  let constraints: MediaStreamConstraints | undefined;

  class FakeRecorder implements RecorderLike {
    state: "inactive" | "recording" | "paused" = "inactive";
    mimeType = "audio/webm;codecs=opus";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    start() {
      this.state = "recording";
    }
    stop() {
      if (this.state !== "recording") return;
      this.state = "inactive";
      queueMicrotask(() => {
        this.ondataavailable?.({
          data: new Blob([new Uint8Array(4000)], { type: this.mimeType }),
        });
        this.onstop?.();
      });
    }
  }

  const analyser: AnalyserLike = {
    fftSize: 32,
    getByteTimeDomainData(array: Uint8Array) {
      for (let i = 0; i < array.length; i++)
        array[i] = 128 + (i % 2 === 0 ? 1 : -1) * Math.round(level * 127);
    },
  };

  const env: DictationEnv = {
    getUserMedia: async (c) => {
      constraints = c;
      const track: FakeTrack = {
        readyState: "live",
        stop() {
          this.readyState = "ended";
        },
      };
      tracks.push(track);
      return { getTracks: () => [track] } as unknown as MediaStream;
    },
    createRecorder: () => {
      const recorder = new FakeRecorder();
      recorders.push(recorder);
      return recorder;
    },
    isTypeSupported: (mime) => mime.startsWith("audio/webm"),
    createAudioGraph: () => ({ analyser, close: () => {} }),
    fetch: async (url, init) => {
      posts.push({ url, init });
      const reply = replies.shift() ?? {
        status: 200,
        body: { text: "hello world" },
      };
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json" },
      });
    },
    now: () => clock,
    vibrate: (ms) => vibrations.push(ms),
    frame: (cb) => {
      frames.push(cb);
      return frames.length;
    },
    cancelFrame: () => {},
  };

  return {
    env,
    tracks,
    recorders,
    posts,
    vibrations,
    replies,
    get constraints() {
      return constraints;
    },
    advance(ms: number) {
      clock += ms;
    },
    setLevel(next: number) {
      level = next;
    },
    /** Runs `n` analyser frames, 40 ms apart. */
    pump(n: number) {
      for (let i = 0; i < n; i++) {
        clock += 40;
        const next = frames.splice(0);
        for (const cb of next) cb();
      }
    },
    allStopped: () => tracks.every((t) => t.readyState === "ended"),
  };
}

type Env = ReturnType<typeof fakeEnv>;

const VOICE: ChatVoice = { botId: f.boss.id, stt: true, tts: false };

function renderComposer(
  env: Env,
  over: { voice?: ChatVoice | undefined; initialText?: string } = {},
) {
  const sent: string[] = [];
  const voice = "voice" in over ? over.voice : VOICE;
  const view = rtl.render(
    <Composer
      voice={voice}
      enabled
      onSend={async (text) => {
        sent.push(text);
      }}
      devices={[]}
      onTyping={() => {}}
      share={undefined}
      onShareApplied={undefined}
      dictationEnv={env.env}
      {...(over.initialText !== undefined
        ? { initial: { text: over.initialText } }
        : {})}
    />,
  );
  const q = rtl.within(view.container);
  const box = () =>
    q.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  const mic = () => q.getByTestId("composer-mic") as HTMLButtonElement;
  return { view, q, sent, box, mic };
}

/** Lets awaited fakes (permission, recorder stop, fetch, JSON) settle inside act. */
async function settle() {
  await rtl.act(async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

async function press(
  el: HTMLElement,
  type: "pointerDown" | "pointerMove" | "pointerUp",
  init: Partial<PointerEventInit> = {},
) {
  await rtl.act(async () => {
    rtl.fireEvent[type](el, {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: 0,
      clientY: 0,
      ...init,
    });
  });
}

async function shortcut(init: Partial<KeyboardEventInit> = {}) {
  await rtl.act(async () => {
    rtl.fireEvent.keyDown(window, {
      key: " ",
      code: "Space",
      ctrlKey: true,
      shiftKey: true,
      ...init,
    });
  });
}

beforeEach(() => resetDictationPreferencesForTests());
afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
  window.location.hash = "";
});

describe("the inline mic", () => {
  test("sits in the composer bar with a 44 px target; the old voice bar and Auto-send pill are gone", () => {
    const env = fakeEnv();
    const s = renderComposer(env);
    const mic = s.mic();
    expect(mic.getAttribute("aria-label")).toBe("Record voice message");
    expect(mic.className).toContain("min-h-11");
    expect(mic.className).toContain("min-w-11");
    // Same row as Send.
    const send = s.q.getByRole("button", { name: "Send" });
    expect(mic.parentElement).toBe(send.parentElement);
    expect(s.q.queryByText("Auto-send")).toBeNull();
    expect(s.q.queryByRole("checkbox")).toBeNull();
  });

  test("no voice for this view, no mic", () => {
    const s = renderComposer(fakeEnv(), { voice: undefined });
    expect(s.q.queryByTestId("composer-mic")).toBeNull();
  });

  test("unconfigured: a muted mic opens a setup note that links to Capabilities", async () => {
    const s = renderComposer(fakeEnv(), {
      voice: { ...VOICE, stt: false },
    });
    const mic = s.mic();
    expect(mic.getAttribute("aria-label")).toBe("Set up voice dictation");
    expect(mic.getAttribute("aria-haspopup")).toBe("dialog");
    await rtl.act(async () => {
      rtl.fireEvent.click(mic);
    });
    const dialog = s.q.getByRole("dialog");
    expect(dialog.textContent).toContain("Groq Whisper");
    expect(dialog.textContent).toContain("Local Whisper / Parakeet");
    await rtl.act(async () => {
      rtl.fireEvent.click(
        s.q.getByRole("button", { name: "Open Settings › Capabilities" }),
      );
    });
    expect(window.location.hash).toBe("#settings/brains");
    expect(s.q.queryByRole("dialog")).toBeNull();
  });

  test("unconfigured: the shortcut opens the same note, and Escape closes it", async () => {
    const s = renderComposer(fakeEnv(), {
      voice: { ...VOICE, stt: false },
    });
    await shortcut();
    expect(s.q.getByRole("dialog")).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(s.q.queryByRole("dialog")).toBeNull();
  });
});

describe("tap to dictate (hands-free)", () => {
  test("records with the speech constraints, shows the strip, and inserts at the cursor without sending", async () => {
    const env = fakeEnv();
    const s = renderComposer(env, { initialText: "Ask about tomorrow" });
    s.box().setSelectionRange(9, 9);
    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();
    expect(env.constraints).toEqual({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    expect(s.q.getByTestId("dictation-strip")).toBeTruthy();
    expect(s.mic().getAttribute("aria-label")).toBe("Stop recording");
    expect(s.q.getByRole("button", { name: "Cancel recording" })).toBeTruthy();
    expect(s.q.getByTestId("dictation-waveform").children.length).toBe(28);
    // The draft stays readable above the strip; Send and the paperclip step aside.
    expect(s.box().parentElement?.className).toContain("basis-full");
    expect(s.q.getByRole("button", { name: "Send" }).className).toContain(
      "hidden",
    );
    env.pump(10);
    env.advance(1500);
    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();
    expect(env.posts).toHaveLength(1);
    const post = env.posts[0];
    // No query string: the Hub uses the person's synced language and vocabulary.
    expect(post?.url).toBe(`/api/chat/voice/${f.boss.id}/transcribe`);
    expect(post?.init.method).toBe("POST");
    expect(
      (post?.init.headers as Record<string, string> | undefined)?.[
        "content-type"
      ],
    ).toBe("audio/webm");
    expect(s.box().value).toBe("Ask about hello world tomorrow");
    expect(s.box().selectionStart).toBe(21);
    expect(s.sent).toEqual([]);
    expect(env.allStopped()).toBe(true);
    expect(s.q.queryByTestId("dictation-strip")).toBeNull();
  });

  test("Auto-send, when chosen in Settings, sends the transcript", async () => {
    resetDictationPreferencesForTests({ dictationAutoSend: true });
    const env = fakeEnv();
    const s = renderComposer(env);
    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();
    env.advance(1000);
    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();
    expect(s.sent).toEqual(["hello world"]);
  });

  test("the timer counts up and the five-minute limit stops by itself", async () => {
    const env = fakeEnv();
    const s = renderComposer(env);
    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();
    const timer = s.q.getByTestId("dictation-timer");
    expect(timer.textContent).toBe("0:00");
    expect(timer.className).toContain("tabular-nums");
    env.advance(275_000);
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(timer.textContent).toBe("4:35");
    expect(timer.className).toContain("text-warning");
  });
});

describe("press and hold", () => {
  test("holding records from pointer-down; releasing after 300 ms stops and transcribes", async () => {
    const env = fakeEnv();
    const s = renderComposer(env);
    await press(s.mic(), "pointerDown");
    await settle();
    expect(env.recorders[0]?.state).toBe("recording");
    expect(s.q.getByText("← cancel · ↑ lock")).toBeTruthy();
    env.advance(900);
    await press(s.mic(), "pointerUp");
    await settle();
    expect(env.posts).toHaveLength(1);
    expect(s.box().value).toBe("hello world");
    expect(env.allStopped()).toBe(true);
  });

  test("a quick tap of the pointer keeps recording hands-free", async () => {
    const env = fakeEnv();
    const s = renderComposer(env);
    await press(s.mic(), "pointerDown");
    await settle();
    env.advance(120);
    await press(s.mic(), "pointerUp");
    // The click that follows the pointer is not a second toggle.
    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();
    expect(env.recorders[0]?.state).toBe("recording");
    expect(env.posts).toHaveLength(0);
    expect(s.q.queryByText("← cancel · ↑ lock")).toBeNull();
  });

  test("sliding left shows cancel feedback and releasing throws the clip away", async () => {
    const env = fakeEnv();
    const s = renderComposer(env, { initialText: "keep me" });
    await press(s.mic(), "pointerDown");
    await settle();
    env.advance(900);
    await press(s.mic(), "pointerMove", { clientX: -70 });
    expect(s.q.getAllByText("Release to cancel").length).toBeGreaterThan(0);
    expect(s.q.getByTestId("dictation-strip").className).toContain(
      "border-danger",
    );
    // Sliding back disarms it.
    await press(s.mic(), "pointerMove", { clientX: -10 });
    expect(s.q.queryAllByText("Release to cancel")).toHaveLength(0);
    await press(s.mic(), "pointerMove", { clientX: -90 });
    await press(s.mic(), "pointerUp", { clientX: -90 });
    await settle();
    expect(env.posts).toHaveLength(0);
    expect(env.allStopped()).toBe(true);
    expect(s.box().value).toBe("keep me");
    expect(s.q.queryByTestId("dictation-strip")).toBeNull();
  });

  test("sliding up locks hands-free with a haptic tick; releasing keeps recording", async () => {
    const env = fakeEnv();
    const s = renderComposer(env);
    await press(s.mic(), "pointerDown");
    await settle();
    env.advance(900);
    await press(s.mic(), "pointerMove", { clientY: -60 });
    expect(s.q.getByTestId("dictation-locked")).toBeTruthy();
    expect(env.vibrations).toEqual([15]);
    // Sliding left after locking does not arm cancel.
    await press(s.mic(), "pointerMove", { clientX: -90, clientY: -60 });
    expect(s.q.queryAllByText("Release to cancel")).toHaveLength(0);
    await press(s.mic(), "pointerUp", { clientX: -90, clientY: -60 });
    await settle();
    expect(env.recorders[0]?.state).toBe("recording");
    expect(env.posts).toHaveLength(0);
    // The shortcut (or the mic) finishes it.
    env.advance(500);
    await shortcut();
    await settle();
    expect(env.posts).toHaveLength(1);
    expect(s.box().value).toBe("hello world");
  });

  test("a touch waits 150 ms before starting, so a brushing finger records nothing", async () => {
    const env = fakeEnv();
    const s = renderComposer(env);
    await press(s.mic(), "pointerDown", { pointerType: "touch" });
    expect(env.recorders).toHaveLength(0);
    // Moved away before the delay: a scroll, not a press.
    await press(s.mic(), "pointerMove", { pointerType: "touch", clientY: 30 });
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(env.recorders).toHaveLength(0);
  });
});

describe("the keyboard", () => {
  test("Ctrl+Shift+Space toggles, and Escape cancels without sending or transcribing", async () => {
    const env = fakeEnv();
    const s = renderComposer(env, { initialText: "draft" });
    await shortcut();
    await settle();
    expect(env.recorders[0]?.state).toBe("recording");
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(window, { key: "Escape" });
    });
    await settle();
    expect(env.allStopped()).toBe(true);
    expect(env.posts).toHaveLength(0);
    expect(s.box().value).toBe("draft");
    expect(s.q.queryByTestId("dictation-strip")).toBeNull();
  });

  test("the synced shortcut is honoured, and an empty one turns it off", async () => {
    resetDictationPreferencesForTests({ dictationShortcut: "Alt+D" });
    const env = fakeEnv();
    renderComposer(env);
    await shortcut();
    await settle();
    expect(env.recorders).toHaveLength(0);
    await shortcut({
      key: "d",
      code: "KeyD",
      altKey: true,
      ctrlKey: false,
      shiftKey: false,
    });
    await settle();
    expect(env.recorders).toHaveLength(1);
    rtl.cleanup();

    resetDictationPreferencesForTests({ dictationShortcut: "" });
    const off = fakeEnv();
    renderComposer(off);
    await shortcut();
    await settle();
    expect(off.recorders).toHaveLength(0);
  });

  test("Escape during transcription cancels it and inserts nothing", async () => {
    const env = fakeEnv();
    let release: (() => void) | undefined;
    const slow = env.env.fetch;
    env.env.fetch = async (url, init) => {
      await new Promise<void>((r) => {
        release = r;
      });
      return slow?.(url, init) as Promise<Response>;
    };
    const s = renderComposer(env);
    await shortcut();
    await settle();
    env.advance(1000);
    await shortcut();
    await settle();
    expect(s.mic().getAttribute("aria-label")).toBe("Transcribing");
    expect(
      s.q.getByRole("button", { name: "Cancel transcription" }),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(window, { key: "Escape" });
    });
    release?.();
    await settle();
    expect(s.box().value).toBe("");
    expect(s.q.queryByTestId("dictation-strip")).toBeNull();
  });
});

describe("never losing (or inventing) a dictation", () => {
  test("a clip under 400 ms says no speech and never reaches the Hub", async () => {
    const env = fakeEnv();
    const s = renderComposer(env);
    await shortcut();
    await settle();
    env.advance(200);
    await shortcut();
    await settle();
    expect(env.posts).toHaveLength(0);
    expect(s.q.getByRole("alert").textContent).toContain(NO_SPEECH_MESSAGE);
    expect(env.allStopped()).toBe(true);
  });

  test("near-silent audio says no speech and never reaches the Hub", async () => {
    const env = fakeEnv({ level: 0 });
    const s = renderComposer(env);
    await shortcut();
    await settle();
    env.pump(20);
    env.advance(2000);
    await shortcut();
    await settle();
    expect(env.posts).toHaveLength(0);
    expect(s.q.getByRole("alert").textContent).toContain(NO_SPEECH_MESSAGE);
  });

  test("the Hub's no_speech (422) shows the same notice", async () => {
    const env = fakeEnv({
      replies: [{ status: 422, body: { error: "no_speech" } }],
    });
    const s = renderComposer(env);
    await shortcut();
    await settle();
    env.advance(1000);
    await shortcut();
    await settle();
    expect(env.posts).toHaveLength(1);
    expect(s.q.getByRole("alert").textContent).toContain(NO_SPEECH_MESSAGE);
    expect(s.q.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  test("a failed transcription keeps the clip: Retry sends the same audio again", async () => {
    const env = fakeEnv({
      replies: [
        { status: 502, body: { error: "rate_limited" } },
        { status: 200, body: { text: "second time lucky" } },
      ],
    });
    const s = renderComposer(env);
    await shortcut();
    await settle();
    env.advance(1000);
    await shortcut();
    await settle();
    const banner = s.q.getByTestId("dictation-failure");
    expect(banner.textContent).toContain("rate limited");
    expect(banner.textContent).toContain("kept");
    await rtl.act(async () => {
      rtl.fireEvent.click(s.q.getByRole("button", { name: "Retry" }));
    });
    await settle();
    expect(env.posts).toHaveLength(2);
    expect(env.posts[1]?.init.body).toBe(env.posts[0]?.init.body);
    expect(s.box().value).toBe("second time lucky");
    expect(s.q.queryByTestId("dictation-failure")).toBeNull();
  });

  test("Dismiss drops a kept clip", async () => {
    const env = fakeEnv({
      replies: [{ status: 500, body: { error: "transcription_failed" } }],
    });
    const s = renderComposer(env);
    await shortcut();
    await settle();
    env.advance(1000);
    await shortcut();
    await settle();
    await rtl.act(async () => {
      rtl.fireEvent.click(s.q.getByRole("button", { name: "Dismiss" }));
    });
    expect(s.q.queryByTestId("dictation-failure")).toBeNull();
  });

  test("hiding the page finalizes the clip instead of losing it", async () => {
    const env = fakeEnv();
    const s = renderComposer(env);
    await shortcut();
    await settle();
    env.advance(1000);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    try {
      await rtl.act(async () => {
        rtl.fireEvent(document, new window.Event("visibilitychange"));
      });
      await settle();
    } finally {
      // biome-ignore lint/performance/noDelete: the own getter shadows the DOM's; remove it
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    expect(env.posts).toHaveLength(1);
    expect(s.box().value).toBe("hello world");
    expect(env.allStopped()).toBe(true);
  });

  test("leaving the chat while recording frees the microphone and sends nothing", async () => {
    const env = fakeEnv();
    const s = renderComposer(env);
    await shortcut();
    await settle();
    s.view.unmount();
    await settle();
    expect(env.allStopped()).toBe(true);
    expect(env.posts).toHaveLength(0);
  });

  test("a suspended AudioContext does not trigger a false silence verdict", async () => {
    const env = fakeEnv({ level: 0 });
    const baseGraph = env.env.createAudioGraph;
    env.env.createAudioGraph = (stream) => {
      const g = baseGraph?.(stream);
      return g ? { ...g, isRunning: () => false } : undefined;
    };
    const s = renderComposer(env);
    await shortcut();
    await settle();
    env.advance(900);
    await shortcut();
    await settle();
    expect(env.posts).toHaveLength(1);
    expect(s.box().value).toBe("hello world");
  });

  test("the dictation shortcut is ignored while a modal dialog (e.g. Settings) is open", async () => {
    const env = fakeEnv();
    const s = renderComposer(env);
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    try {
      await shortcut();
      await settle();
      expect(s.q.queryByTestId("dictation-strip")).toBeNull();
    } finally {
      modal.remove();
    }
  });

  test("starting a new recording clears a stale failed clip banner", async () => {
    const env = fakeEnv({
      replies: [{ status: 502, body: { error: "rate_limited" } }],
    });
    const s = renderComposer(env);
    await shortcut();
    await settle();
    env.advance(900);
    await shortcut();
    await settle();
    expect(s.q.getByTestId("dictation-failure")).toBeTruthy();

    await shortcut();
    await settle();
    expect(s.q.queryByTestId("dictation-failure")).toBeNull();
    env.advance(100);
    await shortcut();
    await settle();
    // Recording #2 was too short: its error is shown, not masked by #1's failure.
    expect(s.q.queryByTestId("dictation-failure")).toBeNull();
    expect(s.q.getByTestId("dictation-error").textContent).toContain(
      "No speech",
    );
  });

  test("a refused microphone explains itself and keeps the draft", async () => {
    const env = fakeEnv();
    env.env.getUserMedia = async () => {
      throw new DOMException("denied", "NotAllowedError");
    };
    const s = renderComposer(env, { initialText: "still here" });
    await shortcut();
    await settle();
    expect(s.q.getByRole("alert").textContent).toContain("permission");
    expect(s.box().value).toBe("still here");
    expect(s.q.queryByTestId("dictation-strip")).toBeNull();
  });
});

describe("native-audio direct voice notes (zero Whisper call)", () => {
  const NATIVE_VOICE: ChatVoice = {
    botId: f.boss.id,
    stt: false,
    tts: false,
    nativeAudio: true,
    nativeAudioMediaTypes: ["audio/webm", "audio/ogg", "audio/mp4"],
    nativeAudioMaxBytes: 5 * 1024 * 1024,
  };

  function renderNativeComposer(
    env: Env,
    opts: {
      voice?: ChatVoice | undefined;
      initialText?: string;
      upload?: Upload;
      onSend?: (
        text: string,
        attachments?: readonly Attachment["id"][],
        clientMessageId?: string,
        replyToMessageId?: typeof f.userMessage.id,
      ) => Promise<void>;
      replyTo?: ReplyTarget;
    } = {},
  ) {
    const sentMessages: {
      text: string;
      attachments: readonly Attachment["id"][] | undefined;
      clientMessageId: string | undefined;
      replyToMessageId: typeof f.userMessage.id | undefined;
    }[] = [];
    const uploads: {
      file: Blob;
      name: string;
      signal?: AbortSignal | undefined;
    }[] = [];
    let uploadSeq = 0;
    const defaultUpload: Upload = async (file, name, uploadOpts) => {
      uploads.push({ file, name, signal: uploadOpts?.signal });
      uploadSeq += 1;
      return {
        id: AttachmentId.parse(`att_voice0000${uploadSeq}`),
        mediaType:
          file.type === "audio/mp4"
            ? "audio/mp4"
            : file.type === "audio/ogg"
              ? "audio/ogg"
              : "audio/webm",
        size: file.size,
        name,
      };
    };
    const voice = "voice" in opts ? opts.voice : NATIVE_VOICE;
    const uploadFn = opts.upload ?? defaultUpload;
    const sendFn =
      opts.onSend ??
      (async (text, attachments, clientMessageId, replyToMessageId) => {
        sentMessages.push({
          text,
          attachments,
          clientMessageId,
          replyToMessageId,
        });
      });
    let clearedReply = 0;
    const makeEl = (nextVoice: ChatVoice | undefined) => (
      <Composer
        voice={nextVoice}
        enabled
        onSend={sendFn}
        upload={uploadFn}
        clock={() => Date.UTC(2026, 11, 23, 11, 42, 5)}
        devices={[]}
        onTyping={() => {}}
        share={undefined}
        onShareApplied={undefined}
        dictationEnv={env.env}
        replyTo={opts.replyTo}
        onClearReply={() => {
          clearedReply += 1;
        }}
        {...(opts.initialText !== undefined
          ? { initial: { text: opts.initialText } }
          : {})}
      />
    );
    const view = rtl.render(makeEl(voice));
    const q = rtl.within(view.container);
    const box = () =>
      q.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    const mic = () => q.getByTestId("composer-mic") as HTMLButtonElement;
    return {
      view,
      q,
      box,
      mic,
      uploads,
      sentMessages,
      get clearedReply() {
        return clearedReply;
      },
      setVoice(nextVoice: ChatVoice | undefined) {
        view.rerender(makeEl(nextVoice));
      },
    };
  }

  test("records and sends raw audio directly with ZERO Whisper call even when STT is unconfigured", async () => {
    const env = fakeEnv();
    const s = renderNativeComposer(env);
    expect(s.mic().getAttribute("data-mic-mode")).toBe("audio");
    expect(s.mic().getAttribute("aria-label")).toBe("Record voice message");

    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();
    expect(s.q.getByTestId("dictation-strip")).toBeTruthy();
    expect(s.mic().getAttribute("aria-label")).toBe("Send voice note");
    expect(s.mic().querySelector(".icon-send")).toBeTruthy();

    env.advance(1400);
    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();

    // ZERO Whisper calls; audio uploaded directly and sent as an attachment.
    expect(env.posts).toHaveLength(0);
    expect(s.uploads).toHaveLength(1);
    expect(s.uploads[0]?.name).toBe("voice-note-20261223-114205.webm");
    expect(s.uploads[0]?.file.type).toBe("audio/webm");
    expect(s.sentMessages).toHaveLength(1);
    expect(s.sentMessages[0]?.text).toBe("");
    expect(s.sentMessages[0]?.attachments).toEqual([
      AttachmentId.parse("att_voice00001"),
    ]);
    expect(env.allStopped()).toBe(true);
    expect(s.q.queryByTestId("dictation-strip")).toBeNull();
  });

  test("preserves typed caption text and reply target when sending a native voice note", async () => {
    const env = fakeEnv();
    const s = renderNativeComposer(env, {
      initialText: "Listen to this bug report",
      replyTo: {
        messageId: f.userMessage.id,
        role: "assistant",
        senderLabel: "Boss",
        text: "Send details",
        hasAttachments: false,
      },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();
    env.advance(1100);
    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();

    expect(env.posts).toHaveLength(0);
    expect(s.uploads).toHaveLength(1);
    expect(s.sentMessages).toHaveLength(1);
    expect(s.sentMessages[0]?.text).toBe("Listen to this bug report");
    expect(s.sentMessages[0]?.attachments).toEqual([
      AttachmentId.parse("att_voice00001"),
    ]);
    expect(s.sentMessages[0]?.replyToMessageId).toBe(f.userMessage.id);
    expect(s.clearedReply).toBe(1);
    expect(s.box().value).toBe("");
  });

  test("cancelling a native voice note discards audio, sends nothing, and keeps caption text", async () => {
    const env = fakeEnv();
    const s = renderNativeComposer(env, { initialText: "Keep my caption" });
    await rtl.act(async () => {
      rtl.fireEvent.click(s.mic());
    });
    await settle();
    env.advance(1500);
    await rtl.act(async () => {
      rtl.fireEvent.click(
        s.q.getByRole("button", { name: "Cancel recording" }),
      );
    });
    await settle();

    expect(env.posts).toHaveLength(0);
    expect(s.uploads).toHaveLength(0);
    expect(s.sentMessages).toHaveLength(0);
    expect(s.box().value).toBe("Keep my caption");
    expect(env.allStopped()).toBe(true);
  });

  test("too-short native recording shows an error and never uploads or calls Whisper", async () => {
    const env = fakeEnv();
    const s = renderNativeComposer(env);
    await shortcut();
    await settle();
    env.advance(150);
    await shortcut();
    await settle();

    expect(env.posts).toHaveLength(0);
    expect(s.uploads).toHaveLength(0);
    expect(s.sentMessages).toHaveLength(0);
    expect(s.q.getByRole("alert").textContent).toContain(NO_SPEECH_MESSAGE);
  });

  test("upload failure keeps the clip behind Retry; send failure reuses the uploaded attachment without re-uploading", async () => {
    const env = fakeEnv();
    let uploadAttempts = 0;
    let sendAttempts = 0;
    const sent: {
      attachments: readonly Attachment["id"][] | undefined;
      clientMessageId: string | undefined;
    }[] = [];
    const s = renderNativeComposer(env, {
      upload: async (file, name) => {
        uploadAttempts += 1;
        if (uploadAttempts === 1) {
          throw new UploadError(0, "disconnected", "offline");
        }
        return {
          id: AttachmentId.parse("att_retry00001"),
          mediaType: "audio/webm",
          size: file.size,
          name,
        };
      },
      onSend: async (_text, attachments, clientMessageId) => {
        sendAttempts += 1;
        if (sendAttempts === 1) throw new Error("network drop");
        sent.push({ attachments, clientMessageId });
      },
    });

    await shortcut();
    await settle();
    env.advance(1000);
    await shortcut();
    await settle();

    // First attempt failed during upload.
    expect(uploadAttempts).toBe(1);
    expect(sendAttempts).toBe(0);
    expect(s.q.getByTestId("dictation-failure").textContent).toContain(
      "Couldn't reach the Hub",
    );

    // Retry #1 succeeds at upload, then fails at onSend.
    await rtl.act(async () => {
      rtl.fireEvent.click(s.q.getByRole("button", { name: "Retry" }));
    });
    await settle();
    expect(uploadAttempts).toBe(2);
    expect(sendAttempts).toBe(1);
    expect(s.q.getByTestId("dictation-failure").textContent).toContain(
      "Couldn't send your voice note",
    );

    // Retry #2 reuses the already-uploaded attachment (still 2 uploads total!) and succeeds.
    await rtl.act(async () => {
      rtl.fireEvent.click(s.q.getByRole("button", { name: "Retry" }));
    });
    await settle();
    expect(uploadAttempts).toBe(2);
    expect(sendAttempts).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.attachments).toEqual([
      AttachmentId.parse("att_retry00001"),
    ]);
    expect(env.posts).toHaveLength(0);
    expect(s.q.queryByTestId("dictation-failure")).toBeNull();
  });

  test("switching models dynamically switches between native audio, Whisper dictation, and setup prompt", async () => {
    const env = fakeEnv();
    const s = renderNativeComposer(env, {
      voice: { ...NATIVE_VOICE, stt: true },
    });
    expect(s.mic().getAttribute("data-mic-mode")).toBe("audio");

    // Switch to a text-only model with Whisper configured -> falls back to Whisper dictation.
    s.setVoice({
      botId: f.boss.id,
      stt: true,
      tts: false,
      nativeAudio: false,
      nativeAudioMediaTypes: [],
      nativeAudioMaxBytes: 0,
    });
    expect(s.mic().getAttribute("data-mic-mode")).toBe("dictation");

    await shortcut();
    await settle();
    env.advance(900);
    await shortcut();
    await settle();
    expect(env.posts).toHaveLength(1);
    expect(s.uploads).toHaveLength(0);
    expect(s.box().value).toBe("hello world");

    // Switch to OpenAI /chat/completions wav/mp3-only audio on a WebM browser -> still Whisper.
    s.setVoice({
      botId: f.boss.id,
      stt: true,
      tts: false,
      nativeAudio: true,
      nativeAudioMediaTypes: ["audio/wav", "audio/mpeg"],
      nativeAudioMaxBytes: 10 * 1024 * 1024,
    });
    expect(s.mic().getAttribute("data-mic-mode")).toBe("dictation");

    // Switch to a text-only model with Whisper unconfigured -> opens setup popover.
    s.setVoice({
      botId: f.boss.id,
      stt: false,
      tts: false,
      nativeAudio: false,
      nativeAudioMediaTypes: [],
      nativeAudioMaxBytes: 0,
    });
    expect(s.mic().getAttribute("data-mic-mode")).toBe("unconfigured");
    expect(s.mic().getAttribute("aria-label")).toBe("Set up voice dictation");
  });

  test("Safari/iOS audio/mp4 recording uploads as .m4a with audio/mp4 MIME type", async () => {
    const env = fakeEnv();
    env.env.isTypeSupported = (m) => m === "audio/mp4;codecs=mp4a.40.2";
    const baseCreate = env.env.createRecorder;
    env.env.createRecorder = (stream, mime) => {
      const rec = baseCreate?.(stream, mime);
      if (rec) (rec as { mimeType: string }).mimeType = "audio/mp4";
      return rec as RecorderLike;
    };
    const s = renderNativeComposer(env);
    await shortcut();
    await settle();
    env.advance(900);
    await shortcut();
    await settle();

    expect(env.posts).toHaveLength(0);
    expect(s.uploads).toHaveLength(1);
    expect(s.uploads[0]?.name).toBe("voice-note-20261223-114205.m4a");
    expect(s.uploads[0]?.file.type).toBe("audio/mp4");
  });
});
