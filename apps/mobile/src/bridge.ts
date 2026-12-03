/**
 * The seam between the mobile shell's logic and the platform (U-21).
 *
 * Everything that needs a real device — the system browser, Keystore/Keychain, the push
 * connector, the share sheet, the microphone — is one method on `NativeBridge`. The logic
 * that decides *what* to do with those capabilities (validate the callback, scope the token,
 * check the subscription) stays pure and is tested without a device.
 *
 * `webBridge` is the fallback: it keeps the module importable in tests and on the web build.
 * It refuses what only a device can do (the system browser, push) rather than pretending it
 * worked; recording works in both, because the WebView has a microphone too.
 */

import { MAX_VOICE_BYTES } from "./voice.ts";

export type Platform = "android" | "ios" | "web";

/** A secret kept in the platform's secure store (Keystore / Keychain), never web storage. */
export interface SecureStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

/** What the OS hands the app from a share sheet. Every field is untrusted text. */
export interface SharedPayload {
  text?: string;
  title?: string;
  url?: string;
}

/** A push subscription as the connector reports it, before it is validated. */
export interface RawPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** A recording from the microphone. */
export interface AudioClip {
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export class NotSupportedError extends Error {
  constructor(what: string) {
    super(`${what} needs the mobile app`);
    this.name = "NotSupportedError";
  }
}

export interface NativeBridge {
  readonly platform: Platform;
  readonly secureStore: SecureStore;
  /** Opens the Hub's login page in the system browser, resolving with the callback URL. */
  openAuthSession(url: string): Promise<string>;
  /** Asks the push connector to subscribe and returns the raw subscription. */
  subscribePush(vapidPublicKey: string): Promise<unknown>;
  unsubscribePush(endpoint: string): Promise<void>;
  /** Registers a share-sheet listener; returns a function that removes it. */
  onShared(handler: (payload: SharedPayload) => void): () => void;
  recordAudio(): Promise<AudioClip>;
}

/**
 * Records a clip with the browser's own `MediaRecorder`. Both the web build and the
 * Capacitor WebView have one, so the voice note works without a native recorder plugin;
 * the Android shell only has to ask for the microphone permission.
 *
 * The recording stops by itself after `maxMs`: the bridge's contract is one call, one
 * clip, so there is no handle to stop it early.
 */
export async function recordWithMediaRecorder(
  maxMs = 30_000,
): Promise<AudioClip> {
  const media = globalThis.navigator?.mediaDevices;
  const Recorder = globalThis.MediaRecorder;
  if (!media || typeof Recorder !== "function")
    throw new NotSupportedError("Voice notes");
  const types = ["audio/webm", "audio/ogg", "audio/mp4"];
  const mimeType =
    types.find((t) => Recorder.isTypeSupported(t)) ?? "audio/webm";
  const stream = await media.getUserMedia({ audio: true });
  let recorder: MediaRecorder;
  try {
    recorder = new Recorder(stream, { mimeType });
  } catch {
    for (const track of stream.getTracks()) track.stop();
    throw new NotSupportedError("Voice notes");
  }
  const chunks: Blob[] = [];
  let size = 0;
  const clip = new Promise<Blob>((resolve, reject) => {
    recorder.ondataavailable = (e) => {
      size += e.data.size;
      if (size > MAX_VOICE_BYTES) {
        reject(new Error("the voice note is too large"));
        if (recorder.state !== "inactive") recorder.stop();
      } else if (e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = () =>
      resolve(new Blob(chunks, { type: recorder.mimeType || mimeType }));
    recorder.onerror = () => reject(new Error("the recording failed"));
  });
  const timer = setTimeout(() => {
    if (recorder.state !== "inactive") recorder.stop();
  }, maxMs);
  try {
    recorder.start(250);
    const blob = await clip;
    return {
      mimeType: blob.type.split(";")[0] ?? mimeType,
      bytes: new Uint8Array(await blob.arrayBuffer()),
    };
  } finally {
    clearTimeout(timer);
    for (const track of stream.getTracks()) track.stop();
  }
}

/** The no-device fallback. A token still lives in memory so the shell can be exercised. */
export function webBridge(): NativeBridge {
  const held = new Map<string, string>();
  return {
    platform: "web",
    secureStore: {
      get: async (key) => held.get(key) ?? null,
      set: async (key, value) => {
        held.set(key, value);
      },
      remove: async (key) => {
        held.delete(key);
      },
    },
    openAuthSession: async () => {
      throw new NotSupportedError("Signing in");
    },
    subscribePush: async () => {
      throw new NotSupportedError("Push notifications");
    },
    unsubscribePush: async () => {
      throw new NotSupportedError("Push notifications");
    },
    onShared: () => () => {},
    recordAudio: () => recordWithMediaRecorder(),
  };
}
