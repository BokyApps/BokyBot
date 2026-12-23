/**
 * The chat box (U-03, OB-48, OB-63, OB-U4), extracted from `ChatView.tsx` (RF-16):
 * the draft, its files and their uploads, the mention completions, and the key and
 * submit decisions the pure helpers in `composer-helpers.ts` make.
 */
import {
  newClientMessageId,
  readBlobBytes,
  UploadError,
  uploadFile,
} from "@bokybot/client";
import type { Attachment, Device } from "@bokybot/protocol";
import {
  ErrorCode,
  LIMITS,
  MAX_WAITING_MESSAGES,
  RpcError,
} from "@bokybot/protocol";
import {
  type ClipboardEvent,
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useNav } from "../shell/nav-history.ts";
import { type ChatVoice, canRecordNativeAudio } from "./ChatVoice.tsx";
import {
  ComposerAttachments,
  DRAFT_LIMIT,
  type DraftAttachment,
  insertedTokenPositions,
  insertTokensAt,
  movedTokenPosition,
  nextPastedImageName,
  pastedImageNeedsName,
  removeToken,
  type Upload,
  uniqueName,
  uploadErrorText,
} from "./ComposerAttachments.tsx";
import { useChatFontSize } from "./chat-font.ts";
import {
  composerHeight,
  composerSubmit,
  draftAfterSend,
  keyVerdict,
  shouldEnterInsertNewline,
  textToSend,
} from "./composer-helpers.ts";
import {
  DictationNotices,
  DictationSetupPopover,
  DictationStrip,
  MicButton,
  openCapabilitiesSettings,
} from "./DictationControls.tsx";
import { insertDictation, voiceNoteFilename } from "./dictation.ts";
import {
  dictationPreferences,
  useDictationPreferences,
} from "./dictation-preferences.ts";
import { clearDraft, readDraft, writeDraft } from "./drafts.ts";
import { useHistoryLightbox } from "./history-lightbox.ts";
import { ImageLightbox } from "./ImageLightbox.tsx";
import {
  completeMention,
  findMentions,
  mentionCandidates,
  mentionQuery,
  mentionSlug,
} from "./mentions.ts";
import {
  isLikelyImage,
  needsImagePreparation,
  prepareImageUpload,
} from "./prepare-image.ts";
import { type ReplyTarget, replySnippet } from "./reply.ts";
import type { ChatViewProps, ComposerSeed } from "./types.ts";
import {
  type DictationEnv,
  type RecordedAudioClip,
  useDictation,
} from "./useDictation.ts";

const MAX_MATERIALIZE_BYTES = 30 * 1024 * 1024;
const materializedBlobs = new WeakSet<Blob>();

/**
 * On Android WebView/Chrome, dismissing the soft keyboard with Back keeps the textarea as
 * `document.activeElement`, so a blur-then-focus cycle reliably reopens it. On iOS/iPadOS
 * Safari, blurring an already-focused textarea dismisses an open keyboard, so only blur
 * first when not on iOS/iPadOS or when `visualViewport` indicates the keyboard is closed.
 */
function shouldBlurBeforeRefocus(): boolean {
  if (typeof navigator === "undefined" || typeof window === "undefined") {
    return true;
  }
  const ua = navigator.userAgent ?? "";
  const isIos =
    /iPad|iPhone|iPod/.test(ua) ||
    (ua.includes("Macintosh") && (navigator.maxTouchPoints ?? 0) > 1);
  if (!isIos) return true;
  const vvHeight = window.visualViewport?.height;
  if (typeof vvHeight !== "number" || !Number.isFinite(vvHeight)) {
    return false;
  }
  return Math.abs(window.innerHeight - vvHeight) <= 100;
}

function useEnterInsertsNewline(): boolean {
  const [enterInsertsNewline, setEnterInsertsNewline] = useState(() =>
    shouldEnterInsertNewline(),
  );
  useEffect(() => {
    setEnterInsertsNewline(shouldEnterInsertNewline());
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mq = window.matchMedia("(pointer: coarse)");
    const onChange = () => setEnterInsertsNewline(shouldEnterInsertNewline());
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    return undefined;
  }, []);
  return enterInsertsNewline;
}

export function Composer({
  voice,
  enabled,
  onSend,
  upload = uploadFile,
  prepareImage = prepareImageUpload,
  initial,
  draftKey,
  clock,
  devices,
  onTyping,
  share,
  onShareApplied,
  steering = false,
  steerTo,
  onStop,
  stopping = false,
  composerModelSwitcher,
  composerAccessory,
  dictationEnv,
  replyTo,
  onClearReply,
  replyFocusNonce,
}: {
  voice: ChatVoice | undefined;
  enabled: boolean;
  onSend: ChatViewProps["onSend"];
  upload?: Upload | undefined;
  /** Injectable image downscale/transcode helper for tests; defaults to `prepareImageUpload`. */
  prepareImage?: typeof prepareImageUpload | undefined;
  initial?: ComposerSeed | undefined;
  /** Storage key for unsent text (conversation id or `new:<botId>`). */
  draftKey?: string | undefined;
  /** Injected clock for the 10-minute draft TTL; defaults to `Date.now`. */
  clock?: (() => number) | undefined;
  devices: readonly Device[];
  onTyping: (typing: boolean) => void;
  share: ChatViewProps["share"];
  onShareApplied: ChatViewProps["onShareApplied"];
  /** OB-63: a run is going in this conversation, so Send steers it. */
  steering?: boolean;
  /** OB-63: whose name the placeholder and tooltip use while steering. */
  steerTo?: string | undefined;
  /** Cancels the active run when clicked or when Escape is pressed. */
  onStop?: (() => void) | undefined;
  /** True while a stop request is in flight. */
  stopping?: boolean | undefined;
  /** Inline model & reasoning effort switcher pill rendered inside the bottom toolbar. */
  composerModelSwitcher?: ReactNode | undefined;
  /** Optional accessory slot in the composer toolbar (used by Branch 3). */
  composerAccessory?: ReactNode | undefined;
  /** Injectable microphone, recorder and fetch for the dictation tests. */
  dictationEnv?: DictationEnv | undefined;
  /** Active message being replied to (shown in the preview bar above the input). */
  replyTo?: ReplyTarget | undefined;
  /** Clears the active reply target (dismiss button, Escape key, or successful send). */
  onClearReply?: (() => void) | undefined;
  /** Incremented whenever a reply target is picked so the textarea focuses even on re-select. */
  replyFocusNonce?: number | undefined;
}) {
  const getNow = clock ?? Date.now;
  const { size: chatFontSize } = useChatFontSize();
  const enterInsertsNewline = useEnterInsertsNewline();
  const [draft, setDraft] = useState(() => {
    if (initial?.text !== undefined) return initial.text;
    if (draftKey === undefined) return "";
    return readDraft(draftKey, getNow()) ?? "";
  });
  // Persist edits for 10 minutes without bumping `updatedAt` on a plain view/mount.
  const initialDraft = useRef(draft);
  const draftDirty = useRef(false);
  const clockRef = useRef(clock);
  clockRef.current = clock;
  const activeKey = useRef(draftKey);
  const initialTextRef = useRef(initial?.text);
  initialTextRef.current = initial?.text;
  useEffect(() => {
    if (activeKey.current !== draftKey) {
      activeKey.current = draftKey;
      const loaded =
        initialTextRef.current !== undefined
          ? initialTextRef.current
          : draftKey === undefined
            ? ""
            : (readDraft(draftKey, (clockRef.current ?? Date.now)()) ?? "");
      initialDraft.current = loaded;
      draftDirty.current = false;
      setDraft(loaded);
      return;
    }
    if (draftKey === undefined) return;
    if (!draftDirty.current) {
      if (draft === initialDraft.current) return;
      draftDirty.current = true;
    }
    writeDraft(draftKey, draft, (clockRef.current ?? Date.now)());
  }, [draft, draftKey]);
  // AA-06: an Android share's own refusal (too many files), shown until the next share.
  const [fileError, setFileError] = useState<string>();
  const appliedShare = useRef<number | undefined>(undefined);

  const typing = draft.trim() !== "";
  useEffect(() => {
    onTyping(typing);
    return () => onTyping(false);
  }, [typing, onTyping]);
  const [failed, setFailed] = useState<"not-sent" | "too-many" | false>(false);
  const [cursor, setCursor] = useState(0);
  const [dismissed, setDismissed] = useState<string | undefined>(undefined);
  const box = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // OB-48: the files in this draft, the Hub's upload promise for each, and the ids that came
  // back. The maps are refs because Send reads them after awaiting uploads, when the render
  // that started it is long gone.
  const [items, setItems] = useState<DraftAttachment[]>(() =>
    (initial?.files ?? []).map((file, i) => ({
      key: `seed-${i}`,
      name: file.name,
      file: new Blob([], { type: file.mediaType }),
      mediaType: file.mediaType,
      status: "done" as const,
      sent: file.size,
      total: file.size,
      previewUrl: file.url,
    })),
  );
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [sending, setSending] = useState(false);
  // OB-48/OB-81: a draft's image, opened full size. It is a history entry, so Back closes
  // the preview and keeps the draft's text where it was.
  const {
    shown: lightbox,
    open: openLightbox,
    close: closeLightbox,
  } = useHistoryLightbox("draft");
  // A draft file's preview is keyed by its name: names are unique within a draft.
  const openPreview = (item: { name: string }, src: string) =>
    openLightbox(item.name, { src, name: item.name });
  const sequence = useRef(0);
  // The next `image-N.png`. It only grows, so a removed preview's number is never reused in
  // the same draft (a second `[image-1.png]` would point at nothing).
  const nextImage = useRef(1);
  const controllers = useRef(new Map<string, AbortController>());
  const pending = useRef(new Map<string, Promise<unknown>>());
  const ids = useRef(new Map<string, Attachment>());
  // OB-48 (Sol, #461): the box stays editable while a send runs, so success has to know what
  // was actually sent. `draftNow` is the latest text, and the retry record keeps one
  // idempotency key for a logical send until it succeeds or the text/files change.
  const draftNow = useRef(draft);
  draftNow.current = draft;
  const itemsNow = useRef(items);
  itemsNow.current = items;
  const replyToNow = useRef(replyTo);
  replyToNow.current = replyTo;
  const uploadedVoiceClip = useRef<
    { blob: Blob; attachment: Attachment } | undefined
  >(undefined);
  const lastReplyFocus = useRef<{
    id: string | undefined;
    nonce: number | undefined;
  }>({ id: undefined, nonce: undefined });
  const retryKey = useRef<{ signature: string; key: string } | undefined>(
    undefined,
  );
  // OB-U4: the box follows its text, shrinking back as it is deleted or sent.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measured whenever the text changes
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    const css = getComputedStyle(el);
    const px = (v: string) => Number.parseFloat(v) || 0;
    // The box holds scrollHeight (content + padding) plus its border.
    const border = px(css.borderTopWidth) + px(css.borderBottomWidth);
    const fit = composerHeight(
      el.scrollHeight + border,
      Number.parseFloat(css.lineHeight),
      px(css.paddingTop) + px(css.paddingBottom) + border,
    );
    el.style.height = `${fit.height}px`;
    el.style.overflowY = fit.scroll ? "auto" : "hidden";
  }, [draft, chatFontSize]);

  /**
   * OB-48: upload one draft file at once. The promise never rejects: a failure is the tile's
   * "Couldn't upload", and Send checks the ids rather than catching an upload error.
   */
  const startUpload = (item: DraftAttachment) => {
    const controller = new AbortController();
    controllers.current.set(item.key, controller);
    setItems((prev) =>
      prev.map((one) =>
        one.key === item.key
          ? { ...one, status: "uploading", sent: 0, error: undefined }
          : one,
      ),
    );
    const promise = (async (): Promise<Attachment | undefined> => {
      let uploadBlob = item.file;
      let uploadName = item.name;
      let uploadMediaType = item.mediaType;
      try {
        if (
          !materializedBlobs.has(uploadBlob) &&
          uploadBlob.size <= MAX_MATERIALIZE_BYTES
        ) {
          let bytes: ArrayBuffer;
          try {
            bytes = await readBlobBytes(uploadBlob);
          } catch {
            if (controller.signal.aborted) return undefined;
            throw new UploadError(
              0,
              "unreadable",
              "couldn't read the selected file",
            );
          }
          if (controller.signal.aborted) return undefined;
          const lastModified =
            "lastModified" in uploadBlob &&
            typeof uploadBlob.lastModified === "number"
              ? uploadBlob.lastModified
              : undefined;
          const detached: Blob =
            typeof File === "function"
              ? new File([bytes], uploadName, {
                  type: uploadBlob.type,
                  ...(lastModified !== undefined ? { lastModified } : {}),
                })
              : new Blob([bytes], { type: uploadBlob.type });
          materializedBlobs.add(detached);
          uploadBlob = detached;
          setItems((prev) =>
            prev.map((one) =>
              one.key === item.key
                ? { ...one, file: detached, total: detached.size }
                : one,
            ),
          );
        }
        const needsPrep = needsImagePreparation(uploadBlob, uploadName);
        if (needsPrep) {
          const prepared = await prepareImage(uploadBlob, uploadName, {
            signal: controller.signal,
          });
          if (controller.signal.aborted) return undefined;
          if (prepared.converted) {
            materializedBlobs.add(prepared.file);
            uploadBlob = prepared.file;
            uploadName = item.token === undefined ? prepared.name : item.name;
            uploadMediaType = prepared.mediaType;
            setItems((prev) =>
              prev.map((one) =>
                one.key === item.key
                  ? {
                      ...one,
                      file: prepared.file,
                      mediaType: prepared.mediaType,
                      total: prepared.file.size,
                    }
                  : one,
              ),
            );
          }
        }
        const attachment = await upload(uploadBlob, uploadName, {
          signal: controller.signal,
          onProgress: (sent, total) => {
            setItems((prev) =>
              prev.map((one) =>
                one.key === item.key ? { ...one, sent, total } : one,
              ),
            );
          },
        });
        ids.current.set(item.key, attachment);
        setItems((prev) =>
          prev.map((one) =>
            one.key === item.key
              ? {
                  ...one,
                  status: "done",
                  attachmentId: attachment.id,
                  sent: attachment.size,
                  total: attachment.size,
                }
              : one,
          ),
        );
        return attachment;
      } catch (err) {
        if (controller.signal.aborted) return undefined;
        const message = uploadErrorText(
          err,
          uploadMediaType.startsWith("image/") ||
            isLikelyImage(uploadBlob, uploadName),
        );
        setItems((prev) =>
          prev.map((one) =>
            one.key === item.key
              ? { ...one, status: "failed", error: message }
              : one,
          ),
        );
        return undefined;
      } finally {
        controllers.current.delete(item.key);
      }
    })();
    pending.current.set(item.key, promise);
    void promise.then(() => {
      if (pending.current.get(item.key) === promise)
        pending.current.delete(item.key);
    });
  };

  /**
   * OB-48: add the files a person picked, dropped or pasted. `pasted` names a nameless image
   * `image-N.png` and marks each added file with the `[name]` the caller will write into the
   * text; a picked or dropped file has no token. At most `DRAFT_LIMIT`; the rest are refused
   * with a notice, never silently dropped.
   */
  const addFiles = (
    files: readonly File[],
    pasted: boolean,
  ): DraftAttachment[] => {
    if (sending) return [];
    const accepted: { file: File; name: string }[] = [];
    let full = false;
    for (const file of files) {
      if (items.length + accepted.length >= DRAFT_LIMIT) {
        full = true;
        break;
      }
      const used = [
        ...items.map((one) => one.name),
        ...accepted.map((one) => one.name),
      ];
      let name: string;
      if (pasted && pastedImageNeedsName(file)) {
        const next = nextPastedImageName(used, nextImage.current);
        nextImage.current = next.next;
        name = next.name;
      } else {
        name = uniqueName(
          file.name.trim() ||
            (file.type.startsWith("image/") ? "image.png" : "file"),
          used,
        );
      }
      accepted.push({ file, name });
    }
    if (full) {
      setNotice(`You can attach up to ${DRAFT_LIMIT} files at a time.`);
    } else {
      setNotice(undefined);
    }
    if (accepted.length === 0) return [];
    const added: DraftAttachment[] = accepted.map(({ file, name }) => ({
      key: `f${++sequence.current}`,
      name,
      file,
      mediaType: file.type || "application/octet-stream",
      status: "uploading" as const,
      sent: 0,
      total: file.size,
      ...(pasted ? { token: `[${name}]` } : {}),
    }));
    setItems((prev) => [...prev, ...added]);
    for (const item of added) startUpload(item);
    return added;
  };

  // AA-02/AA-06: a share waits until a chat is open (`enabled`), then fills the draft and
  // adds its files once, as attachments like any picked file (OB-48), so they upload
  // and go with the message. The person still presses Send; nothing is sent from here.
  // A share that arrives while a send runs waits too (Sol, #461): `addFiles` refuses new
  // files then, so applying it early would mark it done and lose its files. `sending` in the
  // conditions runs this again when the send finishes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: applied once per share nonce; addFiles is re-made every render
  useEffect(() => {
    if (!share || !enabled || sending || appliedShare.current === share.nonce)
      return;
    appliedShare.current = share.nonce;
    const text = share.text;
    if (text !== undefined) {
      setDraft((current) => {
        if (current === "") return text.slice(0, LIMITS.messageText);
        const room = LIMITS.messageText - current.length - 1;
        return room <= 0 ? current : `${current}\n${text.slice(0, room)}`;
      });
    }
    if (share.files.length > 0) addFiles(share.files, false);
    setFileError(share.error);
    onShareApplied?.(share.nonce);
  }, [enabled, onShareApplied, sending, share]);

  /** OB-48: the ✕ takes the file out of the draft; a pasted file also takes its token. */
  const remove = (item: DraftAttachment) => {
    controllers.current.get(item.key)?.abort();
    controllers.current.delete(item.key);
    pending.current.delete(item.key);
    ids.current.delete(item.key);
    setItems((prev) => prev.filter((one) => one.key !== item.key));
    const token = item.token;
    if (token !== undefined)
      setDraft((current) => removeToken(current, token, item.tokenAt));
    setNotice(undefined);
  };

  /** Moves every token after an edit, so its ✕ still finds the composer's own occurrence. */
  const shiftTokens = (from: string, to: string) => {
    if (from === to) return;
    setItems((prev) =>
      prev.map((one) => {
        if (one.tokenAt === undefined) return one;
        const at = movedTokenPosition(one.tokenAt, from, to);
        return at === one.tokenAt ? one : { ...one, tokenAt: at };
      }),
    );
  };

  // Voice mic: when the active bot/model supports native audio (for a format this browser
  // records), the mic records and sends raw audio straight through like a voice note with
  // zero Whisper call. When the model does not support native audio, it uses Whisper
  // speech-to-text dictation (or opens the setup note if Whisper isn't configured).
  const nav = useNav();
  const dictationPrefs = useDictationPreferences();
  const [setupOpen, setSetupOpen] = useState(false);
  const setupId = useId();
  const browserIsTypeSupported =
    dictationEnv?.isTypeSupported ??
    (typeof MediaRecorder !== "undefined" &&
    typeof MediaRecorder.isTypeSupported === "function"
      ? (t: string) => MediaRecorder.isTypeSupported(t)
      : undefined);
  const nativeAudioReady = canRecordNativeAudio(voice, browserIsTypeSupported);
  const sttConfigured = voice?.stt === true;
  const micConfigured = nativeAudioReady || sttConfigured;
  const micMode = nativeAudioReady ? "audio" : "dictation";
  useEffect(() => {
    if (micConfigured) setSetupOpen(false);
  }, [micConfigured]);
  // Where the cursor goes once a Whisper transcript is in and the box is back.
  const dictatedCursor = useRef<number | undefined>(undefined);
  const sendVoiceNote = async (clip: RecordedAudioClip) => {
    if (!enabled) throw new Error("Choose a conversation first.");
    const sentItems = itemsNow.current;
    if (sentItems.some((one) => one.status === "failed")) {
      throw new Error(
        "Remove or retry failed attachments before sending a voice note.",
      );
    }
    if (sentItems.length >= DRAFT_LIMIT) {
      throw new Error(
        `You can attach up to ${DRAFT_LIMIT} files at a time. Remove one before sending a voice note.`,
      );
    }
    setSending(true);
    setFailed(false);
    try {
      let audioAttachment =
        uploadedVoiceClip.current?.blob === clip.blob
          ? uploadedVoiceClip.current.attachment
          : undefined;
      if (!audioAttachment) {
        const usedNames = sentItems.map((one) => one.name);
        const filename = uniqueName(
          voiceNoteFilename(clip.extension, getNow()),
          usedNames,
        );
        const audioFile: Blob =
          typeof File === "function"
            ? new File([clip.blob], filename, { type: clip.contentType })
            : clip.blob;
        audioAttachment = await upload(audioFile, filename, {
          signal: clip.signal,
        });
        uploadedVoiceClip.current = {
          blob: clip.blob,
          attachment: audioAttachment,
        };
      }
      if (clip.signal.aborted) return;
      await Promise.all([...pending.current.values()]);
      if (clip.signal.aborted) return;
      const attached: Attachment[] = [];
      for (const item of sentItems) {
        const uploaded = ids.current.get(item.key);
        if (uploaded) attached.push(uploaded);
      }
      if (attached.length !== sentItems.length) {
        const err = new Error(
          "One of your attached files failed to upload. Retry or remove it before sending.",
        );
        err.name = "VoiceNoteValidationError";
        throw err;
      }
      const sentDraft = draftNow.current;
      const caption = textToSend(sentDraft) ?? "";
      const attachedIds = [
        ...attached.map((one) => one.id),
        audioAttachment.id,
      ];
      const sentReplyToId = replyToNow.current?.messageId;
      const signature = `${caption}\u0000${attachedIds.join(",")}\u0000${sentReplyToId ?? ""}`;
      const key =
        retryKey.current?.signature === signature
          ? retryKey.current.key
          : newClientMessageId();
      retryKey.current = { signature, key };
      if (sentReplyToId !== undefined) {
        await onSend(caption, attachedIds, key, sentReplyToId);
      } else {
        await onSend(caption, attachedIds, key);
      }
      retryKey.current = undefined;
      uploadedVoiceClip.current = undefined;
      if (
        sentReplyToId !== undefined &&
        replyToNow.current?.messageId === sentReplyToId
      ) {
        onClearReply?.();
      }
      const settled = draftAfterSend(draftNow.current, sentDraft);
      if (draftKey !== undefined) {
        const nowMs = (clockRef.current ?? Date.now)();
        if (settled === "") clearDraft(draftKey, nowMs);
        else writeDraft(draftKey, settled, nowMs);
      }
      setDraft((current) => draftAfterSend(current, sentDraft));
      if (settled === "") {
        setCursor(0);
        nextImage.current = 1;
      }
      setNotice(undefined);
      setDismissed(undefined);
      if (sentItems.length > 0) {
        const sentKeys = new Set(sentItems.map((one) => one.key));
        setItems((prev) =>
          prev
            .filter((one) => !sentKeys.has(one.key))
            .map((one) => {
              if (one.tokenAt === undefined) return one;
              const at = movedTokenPosition(one.tokenAt, sentDraft, settled);
              return at === one.tokenAt ? one : { ...one, tokenAt: at };
            }),
        );
        for (const sent of sentKeys) {
          ids.current.delete(sent);
          pending.current.delete(sent);
        }
      }
    } catch (err) {
      if (
        clip.signal.aborted ||
        (err instanceof UploadError && err.code === "aborted")
      ) {
        return;
      }
      if (err instanceof UploadError) {
        if (err.status === 413 || err.code === "too_large") {
          throw new Error(
            "This voice note is too large to send. Try a shorter one.",
          );
        }
        if (err.status === 401) {
          throw new Error(
            "You were signed out. Sign in again and retry sending your voice note.",
          );
        }
        if (err.status === 0 || err.code === "disconnected") {
          throw new Error(
            "Couldn't reach the Hub to send your voice note. Your recording is kept.",
          );
        }
        throw new Error(
          "Couldn't upload your voice note. It's kept, so you can retry.",
        );
      }
      if (
        err instanceof RpcError &&
        err.code === ErrorCode.RateLimited &&
        typeof err.data === "object" &&
        err.data !== null &&
        (err.data as { reason?: unknown }).reason === "waiting_cap"
      ) {
        throw new Error(
          `${MAX_WAITING_MESSAGES} messages are already waiting for this bot. Your recording is kept.`,
        );
      }
      if (err instanceof Error && err.name === "VoiceNoteValidationError") {
        throw err;
      }
      throw new Error(
        "Couldn't send your voice note. It's kept, so you can retry.",
      );
    } finally {
      setSending(false);
    }
  };
  const dictation = useDictation({
    botId: voice?.botId,
    available: micConfigured && enabled,
    micMode,
    acceptedAudioMediaTypes: voice?.nativeAudioMediaTypes,
    maxAudioBytes: voice?.nativeAudioMaxBytes,
    shortcut: voice !== undefined ? dictationPrefs.dictationShortcut : "",
    onUnavailableShortcut: () => {
      if (!micConfigured) setSetupOpen(true);
    },
    onAudioClip: sendVoiceNote,
    onTranscript: (text) => {
      const current = draftNow.current;
      const el = box.current;
      const inserted = insertDictation(
        current,
        el?.selectionStart,
        el?.selectionEnd,
        text,
        LIMITS.messageText,
      );
      if (!inserted) throw new Error("message too long");
      shiftTokens(current, inserted.text);
      setDraft(inserted.text);
      draftNow.current = inserted.text;
      setDismissed(undefined);
      // Never sends on its own unless the person chose Auto-send in Settings.
      if (dictationPreferences().dictationAutoSend) {
        void submit(inserted.text);
        return;
      }
      dictatedCursor.current = inserted.cursor;
      setCursor(inserted.cursor);
    },
    env: dictationEnv,
  });
  const dictating = dictation.phase !== "idle";
  // Defer reply focus while dictating so focus isn't consumed on a hidden textarea.
  useEffect(() => {
    if (!replyTo) {
      lastReplyFocus.current = { id: undefined, nonce: replyFocusNonce };
      return;
    }
    if (dictating) return;
    if (
      lastReplyFocus.current.id !== replyTo.messageId ||
      lastReplyFocus.current.nonce !== replyFocusNonce
    ) {
      lastReplyFocus.current = {
        id: replyTo.messageId,
        nonce: replyFocusNonce,
      };
      const el = box.current;
      if (!el) return;
      // On Android WebView/Chrome, dismissing the soft keyboard with Back keeps
      // the textarea focused as document.activeElement; blur first so focus()
      // reliably reopens the keyboard on consecutive swipes.
      if (document.activeElement === el && shouldBlurBeforeRefocus()) {
        el.blur();
      }
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
      const len = el.value.length;
      if (typeof el.setSelectionRange === "function") {
        try {
          el.setSelectionRange(len, len);
        } catch {
          // Ignore environments where setSelectionRange is unavailable.
        }
      }
    }
  }, [replyTo, replyFocusNonce, dictating]);
  // The box is visible again once dictation ends: focus it with the cursor after the words.
  useEffect(() => {
    if (dictating) return;
    const at = dictatedCursor.current;
    if (at === undefined) return;
    dictatedCursor.current = undefined;
    const el = box.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(at, at);
  }, [dictating]);

  const uploading = items.some((one) => one.status === "uploading");
  const blocked = items.some((one) => one.status === "failed");
  const canSend =
    enabled &&
    !dictating &&
    !sending &&
    !blocked &&
    (textToSend(draft) !== undefined || items.length > 0);

  const submit = async (overrideDraft?: string) => {
    const candidateDraft = overrideDraft ?? draft;
    const candidateCanSend =
      overrideDraft !== undefined
        ? enabled &&
          !sending &&
          !blocked &&
          (textToSend(candidateDraft) !== undefined || items.length > 0)
        : canSend;
    const next = composerSubmit(candidateDraft, candidateCanSend, items.length);
    if (!next) return;
    const sentDraft = candidateDraft;
    const sentItems = items;
    const sentReplyToId = replyTo?.messageId;
    setSending(true);
    setFailed(false);
    try {
      // Send waits for uploads that started before it, so a quick Enter can never post a
      // message without the picture it just pasted.
      await Promise.all([...pending.current.values()]);
      const attached: Attachment[] = [];
      for (const item of sentItems) {
        const uploaded = ids.current.get(item.key);
        if (uploaded) attached.push(uploaded);
      }
      // One failed upload means the message would lose a file: keep the draft and let the
      // tile's Retry fix it instead.
      if (attached.length !== sentItems.length) return;
      const attachedIds =
        attached.length > 0 ? attached.map((one) => one.id) : undefined;
      // Sol, #461: a manual retry of the same text and files must carry the same idempotency
      // key, or a send the Hub accepted with a lost answer posts twice. The draft still
      // holding this text is what makes it the same logical send.
      const signature = `${next.text}\u0000${(attachedIds ?? []).join(",")}\u0000${sentReplyToId ?? ""}`;
      const key =
        retryKey.current?.signature === signature
          ? retryKey.current.key
          : newClientMessageId();
      retryKey.current = { signature, key };
      if (sentReplyToId !== undefined) {
        await onSend(next.text, attachedIds, key, sentReplyToId);
      } else {
        await onSend(next.text, attachedIds, key);
      }
      retryKey.current = undefined;
      if (
        sentReplyToId !== undefined &&
        replyToNow.current?.messageId === sentReplyToId
      ) {
        onClearReply?.();
      }
      // Only what was sent goes: text typed during the send stays, and so do files added
      // after it (Sol, #461).
      const settled = draftAfterSend(draftNow.current, sentDraft);
      if (draftKey !== undefined) {
        const nowMs = (clockRef.current ?? Date.now)();
        if (settled === "") clearDraft(draftKey, nowMs);
        else writeDraft(draftKey, settled, nowMs);
      }
      setDraft((current) => draftAfterSend(current, sentDraft));
      if (settled === "") {
        setCursor(0);
        // A fresh draft numbers its pasted screenshots from image-1.png again.
        nextImage.current = 1;
      }
      setNotice(undefined);
      setDismissed(undefined);
      const sentKeys = new Set(sentItems.map((one) => one.key));
      setItems((prev) =>
        prev
          .filter((one) => !sentKeys.has(one.key))
          .map((one) => {
            if (one.tokenAt === undefined) return one;
            const at = movedTokenPosition(one.tokenAt, sentDraft, settled);
            return at === one.tokenAt ? one : { ...one, tokenAt: at };
          }),
      );
      for (const sent of sentKeys) {
        ids.current.delete(sent);
        pending.current.delete(sent);
      }
    } catch (e) {
      // A failed send gives the text back, unless the box has been typed in since. The retry
      // key stays: pressing Send again with the same text and files reuses it.
      setDraft((current) => (current === "" ? next.text : current));
      // OB-63: a full waiting list has its own short message; every other failure is the
      // ordinary "Not sent" (the Hub may still be at its run cap, and retrying may work).
      setFailed(
        e instanceof RpcError &&
          e.code === ErrorCode.RateLimited &&
          typeof e.data === "object" &&
          e.data !== null &&
          (e.data as { reason?: unknown }).reason === "waiting_cap"
          ? "too-many"
          : "not-sent",
      );
    } finally {
      setSending(false);
    }
  };

  const onFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit();
  };

  const readCursor = (target: HTMLTextAreaElement) => {
    setCursor(target.selectionStart ?? target.value.length);
  };

  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData;
    if (!data) return;
    const files = Array.from(data.files);
    if (files.length === 0) {
      for (const item of Array.from(data.items)) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    // A plain-text paste is the browser's job; only a file takes over the event.
    if (files.length === 0) return;
    event.preventDefault();
    const added = addFiles(files, true);
    if (added.length === 0) return;
    const at = event.currentTarget.selectionStart ?? draft.length;
    const inserted = insertTokensAt(
      draft,
      at,
      added.map((one) => one.name),
    );
    shiftTokens(draft, inserted.text);
    setDraft(inserted.text);
    setCursor(inserted.cursor);
    setDismissed(undefined);
    // Sol, #461: remember where each pasted token went, so its ✕ removes that occurrence and
    // not an identical `[name]` the person typed somewhere themselves.
    const tokens = added.map((one) => one.token ?? "");
    const positions = insertedTokenPositions(inserted.text, at, tokens);
    setItems((prev) =>
      prev.map((one) => {
        const index = added.findIndex((item) => item.key === one.key);
        if (index < 0) return one;
        return { ...one, tokenAt: positions[index] };
      }),
    );
    // The cursor only follows when the box keeps focus.
    requestAnimationFrame(() => {
      const el = box.current;
      if (el) {
        el.focus();
        el.setSelectionRange(inserted.cursor, inserted.cursor);
      }
    });
  };

  // The mention being completed, if any. Dismissed with Escape until the query changes.
  const query = enabled ? mentionQuery(draft, cursor) : undefined;
  const candidates =
    query !== undefined && query !== dismissed
      ? mentionCandidates(query, devices)
      : [];
  const mentioned = findMentions(draft, devices);

  const accept = (device: Device) => {
    const done = completeMention(draft, cursor, device);
    if (!done) return;
    shiftTokens(draft, done.draft);
    setDraft(done.draft);
    setCursor(done.cursor);
    setDismissed(undefined);
    // The cursor only follows when the box keeps focus.
    requestAnimationFrame(() => {
      const el = box.current;
      if (el) {
        el.focus();
        el.setSelectionRange(done.cursor, done.cursor);
      }
    });
  };

  return (
    <form
      onSubmit={onFormSubmit}
      onDragOver={(event) => {
        if (!enabled) return;
        event.preventDefault();
      }}
      onDrop={(event) => {
        if (!enabled) return;
        event.preventDefault();
        addFiles(Array.from(event.dataTransfer.files), false);
      }}
      className="chat-composer-form relative min-w-0 shrink-0 border-t border-border bg-surface px-2.5 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:px-3.5 md:pt-2 md:pb-[max(0.75rem,env(safe-area-inset-bottom))]"
    >
      {fileError !== undefined ? (
        <p role="alert" className="mb-2 text-sm text-danger">
          {fileError}
        </p>
      ) : null}
      {failed !== false ? (
        <p role="alert" className="mb-2 text-sm text-danger">
          {failed === "too-many"
            ? `${MAX_WAITING_MESSAGES} messages are already waiting for this bot. Wait for it to catch up, then send again.`
            : "Not sent. Your message is still in the box; try again."}
        </p>
      ) : null}
      {notice !== undefined ? (
        <p role="status" className="mb-2 text-sm text-muted">
          {notice}
        </p>
      ) : null}
      <input
        ref={fileInput}
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(event) => {
          const picked = Array.from(event.currentTarget.files ?? []);
          if (picked.length === 0) return;
          addFiles(picked, false);
        }}
      />
      {voice !== undefined ? <DictationNotices dictation={dictation} /> : null}
      {setupOpen && voice !== undefined && !micConfigured ? (
        <DictationSetupPopover
          id={setupId}
          onClose={() => setSetupOpen(false)}
          onOpenSettings={() => {
            setSetupOpen(false);
            openCapabilitiesSettings(nav?.push);
          }}
        />
      ) : null}
      <div
        data-testid="composer-card"
        className={`chat-composer-card flex min-w-0 flex-col rounded-[calc(var(--radius)+6px)] border border-border bg-bg p-1.5 transition-colors has-[textarea:focus-visible]:border-accent has-[textarea:focus-visible]:ring-2 has-[textarea:focus-visible]:ring-accent/25 ${
          !enabled ? "opacity-75" : ""
        }`}
      >
        {replyTo ? (
          <div
            data-testid="composer-reply-bar"
            className="mb-1 flex min-w-0 items-center gap-2 rounded-card border border-border/80 bg-surface px-2.5 py-1.5"
          >
            <span
              aria-hidden="true"
              className="icon-mask icon-reply size-4 shrink-0 text-accent"
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold text-accent">
                Replying to{" "}
                <span dir="auto" className="[unicode-bidi:isolate]">
                  {replyTo.senderLabel}
                </span>
              </p>
              <p
                dir="auto"
                className="truncate text-xs text-muted [unicode-bidi:isolate]"
              >
                {replySnippet(replyTo.text, replyTo.hasAttachments)}
              </p>
            </div>
            {onClearReply ? (
              <button
                type="button"
                aria-label="Cancel reply"
                title="Cancel reply (Esc)"
                onClick={onClearReply}
                className="-my-1.5 inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-sm text-muted hover:bg-surface-2 hover:text-fg md:my-0 md:size-7"
              >
                ✕
              </button>
            ) : null}
          </div>
        ) : null}
        {items.length > 0 ? (
          <div className="px-2">
            <ComposerAttachments
              items={items}
              onRemove={remove}
              onRetry={startUpload}
              onPreview={(item, src) => openPreview(item, src)}
            />
          </div>
        ) : null}
        {/* Tier 1: Full-width textarea. While dictating, the draft stays readable above
            the strip (or out of the way when there is none yet). */}
        <div
          className={
            dictating
              ? draft === ""
                ? "hidden"
                : "min-w-0 basis-full"
              : "w-full min-w-0 basis-full"
          }
        >
          <textarea
            ref={box}
            aria-label="Message"
            rows={1}
            maxLength={LIMITS.messageText}
            enterKeyHint={enterInsertsNewline ? "enter" : "send"}
            disabled={!enabled}
            value={draft}
            onChange={(event) => {
              shiftTokens(draft, event.target.value);
              setDraft(event.target.value);
              readCursor(event.target);
              setDismissed(undefined);
            }}
            onSelect={(event) =>
              readCursor(event.target as HTMLTextAreaElement)
            }
            onPaste={paste}
            onKeyDown={(event) => {
              if (event.key === "Tab" && candidates.length > 0) {
                event.preventDefault();
                const first = candidates[0];
                if (first) accept(first);
                return;
              }
              if (event.key === "Escape") {
                if (candidates.length > 0 && query !== undefined) {
                  event.preventDefault();
                  setDismissed(query);
                  return;
                }
                if (replyTo && onClearReply) {
                  event.preventDefault();
                  onClearReply();
                  return;
                }
                if (steering && onStop && !stopping) {
                  event.preventDefault();
                  onStop();
                  return;
                }
              }
              const verdict = keyVerdict({
                key: event.key,
                shiftKey: event.shiftKey,
                isComposing: event.nativeEvent.isComposing,
                enterInsertsNewline,
              });
              if (verdict === "send") {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder={
              enabled
                ? steering
                  ? `Add to what ${steerTo ?? "the bot"} is doing…`
                  : enterInsertsNewline
                    ? "Message (@device targets one)"
                    : "Message (Enter sends, @device targets one)"
                : "Choose a conversation first"
            }
            className="chat-composer-input block min-h-10 md:min-h-9 w-full min-w-0 resize-none border-0 bg-transparent px-2.5 pt-1.5 pb-1.5 text-fg placeholder:text-muted outline-none disabled:opacity-60"
          />
          {candidates.length > 0 ? (
            <ul
              aria-label="Mention a device"
              className="mt-1 flex flex-wrap gap-1 px-2 pb-1"
            >
              {candidates.map((device) => (
                <li key={device.id}>
                  <button
                    type="button"
                    onClick={() => accept(device)}
                    className="min-h-11 rounded-card border border-border bg-surface px-2 text-xs text-fg hover:bg-surface-2"
                  >
                    @{mentionSlug(device)} ·{" "}
                    <span className="[unicode-bidi:isolate]" dir="auto">
                      {device.name}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : mentioned.length > 0 ? (
            <p className="mt-1 px-2 pb-1 text-xs text-muted">
              To:{" "}
              {mentioned.map((d, i) => (
                <span key={d.id}>
                  {i > 0 ? ", " : ""}
                  <span className="[unicode-bidi:isolate]" dir="auto">
                    {d.name}
                  </span>
                </span>
              ))}
            </p>
          ) : null}
        </div>
        {/* Tier 2: Optically aligned bottom action toolbar. */}
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            aria-label="Attach files"
            title="Attach files"
            disabled={!enabled || sending}
            onClick={() => {
              const input = fileInput.current;
              if (!input) return;
              // Reset before opening the picker rather than inside `onChange`: clearing it
              // synchronously after `onChange` can invalidate Android Chrome `content://` handles.
              input.value = "";
              input.click();
            }}
            className={`chat-composer-btn inline-flex size-11 md:size-9 shrink-0 items-center justify-center rounded-card text-muted transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-40 ${dictating ? "hidden" : ""}`}
          >
            {/* The house icons are inline SVG (HeaderButton), but the XSS corpus test rejects
                every `<svg>` in the chat view, so this one is a CSS mask (styles.css). */}
            <span
              aria-hidden="true"
              className="icon-mask icon-paperclip size-5 md:size-4"
            />
          </button>
          {dictating ? (
            <DictationStrip dictation={dictation} />
          ) : composerModelSwitcher ? (
            <div className="flex min-w-0 flex-1 items-center">
              {composerModelSwitcher}
            </div>
          ) : (
            <span aria-hidden="true" className="min-w-0 flex-1" />
          )}
          {voice !== undefined ? (
            <MicButton
              dictation={dictation}
              configured={micConfigured}
              disabled={!enabled}
              setupOpen={setupOpen}
              onOpenSetup={() => setSetupOpen((open) => !open)}
              setupId={setupId}
              shortcut={dictationPrefs.dictationShortcut}
            />
          ) : null}
          {steering && onStop ? (
            <button
              type="button"
              data-testid="composer-stop"
              aria-label={stopping ? "Stopping" : "Stop"}
              title="Stop this reply (Esc)"
              disabled={stopping}
              onClick={onStop}
              className="chat-composer-stop inline-flex h-11 min-w-11 md:h-9 md:min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-card border border-danger/50 bg-danger/10 px-0 text-sm font-medium text-fg transition-colors hover:bg-danger/18 disabled:opacity-50 md:px-3"
            >
              {stopping ? (
                <span
                  aria-hidden="true"
                  className="icon-mask icon-spinner dictation-spin size-4 text-danger"
                />
              ) : (
                <span
                  aria-hidden="true"
                  className="inline-block size-3 rounded-[3px] bg-current text-danger"
                />
              )}
              <span className="hidden text-fg md:inline">
                {stopping ? "Stopping…" : "Stop"}
              </span>
            </button>
          ) : null}
          <button
            type="submit"
            disabled={!canSend}
            title={steering ? `Send now to ${steerTo ?? "the bot"}` : undefined}
            className={`chat-composer-send inline-flex h-11 min-w-11 md:h-9 md:min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-card bg-accent px-0 text-sm font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-40 md:px-3.5 ${dictating ? "hidden" : ""}`}
          >
            <span
              aria-hidden="true"
              className={`icon-mask size-5 md:hidden ${
                sending ? "icon-spinner dictation-spin" : "icon-send"
              }`}
            />
            <span className="sr-only md:not-sr-only">
              {sending
                ? uploading
                  ? "Uploading…"
                  : "Sending…"
                : steering
                  ? "Send now"
                  : "Send"}
            </span>
          </button>
        </div>
      </div>
      {composerAccessory ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          {composerAccessory}
        </div>
      ) : null}
      {lightbox ? (
        <ImageLightbox
          src={lightbox.src}
          name={lightbox.name}
          onClose={closeLightbox}
        />
      ) : null}
    </form>
  );
}
