// Codex app-server headless image-generation capability runner and adapter.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { LIMITS } from "@bokybot/protocol";
import { z } from "zod";
import { attachmentMediaType } from "../attachments/store.ts";
import { hubChildEnv } from "../child-env.ts";
import { accountDirs, checkedAccountHome } from "../runtimes/account-home.ts";
import {
  type CodexAuthMode,
  type CodexSpawn,
  codexSpawn,
  codexSupported,
  generatedImage,
} from "../runtimes/codex.ts";
import { createJsonRpcPeer } from "../runtimes/stdio-rpc.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import { CapabilitySourceError, checkMediaKind } from "./http.ts";
import {
  brainSourceAdapter,
  type CapabilitySourceAdapter,
  CODEX_MEDIA_MODEL,
  type CodexMedia,
  type CodexMediaRunInput,
} from "./sources.ts";

const REQUEST_MS = 30_000;
const MEDIA_TIMEOUT_MS = 180_000;

const Message = z.object({
  id: z.union([z.number(), z.string().max(256)]).optional(),
  method: z.string().max(200).optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

const Account = z.object({
  account: z
    .object({ type: z.string(), email: z.string().max(320).nullish() })
    .nullable(),
});

const ThreadResult = z.object({
  thread: z.object({ id: z.string().max(256) }),
});

const ImageGenerationItem = z.object({
  threadId: z.string(),
  item: z.object({
    type: z.literal("imageGeneration"),
    status: z.string().optional(),
    savedPath: z.string().max(4096).nullish(),
    result: z
      .string()
      .max(LIMITS.attachmentBytes * 2)
      .optional(),
    failure: z
      .object({
        type: z.string(),
      })
      .nullish(),
  }),
});

const TurnCompleted = z.object({
  threadId: z.string(),
  turn: z.object({
    status: z.string(),
    error: z
      .object({
        message: z.string().optional(),
      })
      .nullish(),
  }),
});

const ErrorNotification = z.object({
  threadId: z.string().optional(),
  willRetry: z.boolean().optional(),
  error: z
    .object({
      message: z.string().optional(),
    })
    .nullish(),
});

const RATE_LIMIT_RE = /usage.?limit|rate[ _-]?limit|too many requests|\b429\b/i;
const AUTH_ERROR_RE =
  /unauthorized|token_expired|sign in|authentication|\b401\b/i;

export interface CodexMediaOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  detect(): Promise<RuntimeInstall>;
  auth?: () => CodexAuthMode;
  spawn?: CodexSpawn;
  timeoutMs?: number;
}

function codexCapabilityEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  home: string,
  auth: CodexAuthMode,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(hubChildEnv(baseEnv))) {
    const upper = k.toUpperCase();
    if (upper.startsWith("OPENAI_") || upper.startsWith("CODEX_")) continue;
    clean[k] = v;
  }
  return {
    ...clean,
    CODEX_HOME: home,
    ...(auth.mode === "api-key" && auth.apiKey
      ? { OPENAI_API_KEY: auth.apiKey }
      : {}),
  };
}

export function codexMediaRun(options: CodexMediaOptions) {
  const spawn = options.spawn ?? codexSpawn;
  return async (input: CodexMediaRunInput): Promise<CodexMedia> => {
    const install = await options.detect();
    if (!install.path || install.status === "missing") {
      throw new CapabilitySourceError(
        "capability_unavailable",
        "Codex is not installed on this Hub",
      );
    }
    if (!codexSupported(install.version)) {
      throw new CapabilitySourceError(
        "capability_unavailable",
        "this Codex version is too old; update it in Settings",
      );
    }
    if (input.accountId !== "default") {
      await checkedAccountHome(options.dataDir, "codex", input.accountId).catch(
        () => {
          throw new CapabilitySourceError(
            "capability_unavailable",
            "the selected Codex account is unavailable",
          );
        },
      );
    }
    const { home } = accountDirs(options.dataDir, "codex", input.accountId);
    const auth: CodexAuthMode =
      input.accountId !== "default"
        ? { mode: "subscription" }
        : (options.auth?.() ?? { mode: "subscription" });
    if (auth.mode === "api-key" && !auth.apiKey) {
      throw new CapabilitySourceError(
        "capability_unavailable",
        "Codex has no OpenAI API key configured",
      );
    }

    await mkdir(home, { recursive: true, mode: 0o700 });
    const runsRoot = join(options.dataDir, "capability-runs");
    await mkdir(runsRoot, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(runsRoot, "codex-image-"));
    const forced = auth.mode === "api-key" ? "api" : "chatgpt";
    const timeoutMs = options.timeoutMs ?? MEDIA_TIMEOUT_MS;
    const deadline = AbortSignal.any([
      input.signal,
      AbortSignal.timeout(timeoutMs),
    ]);

    let threadId: string | undefined;
    let imageBytes: Uint8Array | null = null;
    let rateLimited = false;
    let authFailed = false;
    let turnError = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const proc = spawn(
      [
        install.path,
        "-c",
        `forced_login_method=${JSON.stringify(forced)}`,
        "-c",
        "features.image_generation=true",
        "-c",
        "features.shell_snapshot=false",
        "app-server",
      ],
      {
        env: codexCapabilityEnv(options.env, home, auth),
        cwd,
      },
    );

    const onAbort = () => {
      proc.kill();
      resolveDone();
    };
    deadline.addEventListener("abort", onAbort, { once: true });

    const rpc = createJsonRpcPeer(
      proc,
      {
        // Refuse all command/file/tool execution during headless image generation.
        request: async (method) => {
          if (
            method === "item/commandExecution/requestApproval" ||
            method === "item/fileChange/requestApproval"
          ) {
            return { decision: "decline" };
          }
          throw new Error("declined");
        },
        notify: (method, params) => {
          if (method === "item/completed") {
            const parsed = ImageGenerationItem.safeParse(params);
            if (!parsed.success || parsed.data.threadId !== threadId) return;
            if (parsed.data.item.failure?.type === "usageLimitExceeded") {
              rateLimited = true;
              return;
            }
            const bytes = generatedImage(home, parsed.data.item);
            if (bytes) imageBytes = bytes;
            return;
          }
          if (method === "error") {
            const parsed = ErrorNotification.safeParse(params);
            if (
              !parsed.success ||
              (parsed.data.threadId && parsed.data.threadId !== threadId)
            )
              return;
            const msg = parsed.data.error?.message ?? "";
            if (RATE_LIMIT_RE.test(msg)) rateLimited = true;
            if (AUTH_ERROR_RE.test(msg)) authFailed = true;
            if (parsed.data.willRetry === false) {
              turnError = true;
              resolveDone();
            }
            return;
          }
          if (method === "turn/completed") {
            const parsed = TurnCompleted.safeParse(params);
            if (!parsed.success || parsed.data.threadId !== threadId) return;
            const msg = parsed.data.turn.error?.message ?? "";
            if (RATE_LIMIT_RE.test(msg)) rateLimited = true;
            if (AUTH_ERROR_RE.test(msg)) authFailed = true;
            if (parsed.data.turn.status === "failed") turnError = true;
            resolveDone();
          }
        },
      },
      {
        exitedMessage: "codex_exited",
        abortedMessage: "codex_timeout",
        declinedMessage: "declined",
        parseFrame: (raw) => Message.parse(raw),
        makeError: () => new Error("codex_error"),
      },
    );
    rpc.onClose(() => resolveDone());

    try {
      await rpc.request(
        "initialize",
        {
          clientInfo: { name: "bokybot", title: "BokyBot Hub", version: "1" },
          capabilities: { experimentalApi: true },
        },
        REQUEST_MS,
      );
      rpc.notify("initialized");

      const found = Account.parse(
        await rpc.request("account/read", {}, REQUEST_MS),
      ).account;
      if (
        !found ||
        (auth.mode === "subscription" && found.type !== "chatgpt")
      ) {
        throw new CapabilitySourceError(
          "capability_unavailable",
          "Codex is not signed in; sign in again",
        );
      }
      if (auth.mode === "api-key" && found.type === "chatgpt") {
        throw new CapabilitySourceError(
          "capability_unavailable",
          "Codex is signed in with ChatGPT while API-key mode is active; sign out in Settings",
        );
      }

      const started = ThreadResult.parse(
        await rpc.request(
          "thread/start",
          {
            ephemeral: true,
            approvalPolicy: "on-request",
            sandbox: "read-only",
            cwd,
            config: {
              web_search: "disabled",
              mcp_servers: {},
            },
          },
          REQUEST_MS,
        ),
      );
      threadId = started.thread.id;

      await rpc.request(
        "turn/start",
        {
          threadId,
          input: [
            {
              type: "text",
              text:
                "Generate one image from the description below using your built-in image generation tool.\n" +
                "Do not run commands, read or write files, or use any other tool.\n\n" +
                input.prompt,
            },
          ],
        },
        REQUEST_MS,
      );

      await donePromise;

      if (input.signal.aborted) {
        throw new CapabilitySourceError(
          "cancelled",
          "The Codex image was cancelled.",
        );
      }
      if (deadline.aborted) {
        throw new CapabilitySourceError(
          "timeout",
          "Codex did not finish the image in time.",
        );
      }
      if (rateLimited) {
        throw new CapabilitySourceError(
          "rate_limited",
          "Codex's image limit was reached; try again later.",
        );
      }
      if (authFailed) {
        throw new CapabilitySourceError(
          "capability_unavailable",
          "Codex is not signed in; sign in again",
        );
      }
      if (!imageBytes) {
        throw new CapabilitySourceError(
          "capability_failed",
          turnError
            ? "Codex could not finish the image; sign in to Codex again or try later."
            : "Codex did not return an image.",
        );
      }
      const mediaType = attachmentMediaType(imageBytes);
      if (!mediaType?.startsWith("image/")) {
        throw new CapabilitySourceError(
          "capability_failed",
          "Codex's answer was not an image.",
        );
      }
      return { bytes: imageBytes, mediaType };
    } catch (err) {
      if (err instanceof CapabilitySourceError) throw err;
      if (input.signal.aborted) {
        throw new CapabilitySourceError(
          "cancelled",
          "The Codex image was cancelled.",
        );
      }
      if (deadline.aborted) {
        throw new CapabilitySourceError(
          "timeout",
          "Codex did not finish the image in time.",
        );
      }
      throw new CapabilitySourceError(
        "capability_failed",
        "Codex could not start or finish the image; sign in to Codex again.",
      );
    } finally {
      deadline.removeEventListener("abort", onAbort);
      proc.kill();
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  };
}

export function codexMediaAdapter(options: {
  slot: "image";
  run: (input: CodexMediaRunInput) => Promise<CodexMedia>;
  timeoutMs?: number;
}): CapabilitySourceAdapter {
  return brainSourceAdapter({
    slot: options.slot,
    model: CODEX_MEDIA_MODEL,
    timeoutMs: options.timeoutMs ?? 200_000,
    runtimeId: "codex",
    skipOnAbort: true,
    cancelMsg: "The Codex image was cancelled.",
    timeoutMsg: "The Codex image timed out.",
    failMsg: "the Codex image request failed",
    async execute(prompt, accountId, signal) {
      const media = await options.run({
        accountId,
        prompt,
        slot: options.slot,
        signal,
      });
      if (
        media.bytes.byteLength === 0 ||
        media.bytes.byteLength > LIMITS.attachmentBytes
      ) {
        throw new CapabilitySourceError(
          "capability_failed",
          "Codex's image could not be stored",
        );
      }
      if (
        !checkMediaKind(media.bytes, "image") ||
        !media.mediaType.startsWith("image/")
      ) {
        throw new CapabilitySourceError(
          "capability_failed",
          "Codex's answer was not an image",
        );
      }
      return {
        status: "ok",
        output: "Image generated.",
        truncated: false,
        media: { bytes: media.bytes, mediaType: media.mediaType },
      };
    },
  });
}
