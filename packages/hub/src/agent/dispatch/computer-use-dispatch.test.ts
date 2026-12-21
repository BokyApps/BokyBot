import { expect, test } from "bun:test";
import type {
  AttachmentId,
  Bot,
  DeviceId,
  ToolCallId,
  UserId,
} from "@bokybot/protocol";
import {
  createDecisionsClient,
  encodePngRgba,
} from "../../computer-use/index.ts";
import {
  prepareComputerUseArgs,
  runPostCaptureGrounding,
} from "./computer-use-dispatch.ts";
import { TurnState } from "./turn-state.ts";

function makePng(w: number, h: number): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  data.fill(120);
  return encodePngRgba({ width: w, height: h, data }, { level: 1, rgb: true });
}

test("prepareComputerUseArgs taints screen unconditionally, resolves target via a11y ref, and strips Hub-only fields", async () => {
  const state = new TurnState({
    provenance: {
      origin: "user",
      unattended: false,
      senderKind: "owner",
    } as never,
    taintSources: [],
  });
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const decisions = createDecisionsClient({
    baseUrl: "https://openrouter.ai/api/v1",
    fetch: async () =>
      new Response(
        JSON.stringify({
          decisions: {
            element: { type: "choice", choice: "e2", confidence: 0.94 },
          },
        }),
        { status: 200 },
      ),
  });
  const outcome = await prepareComputerUseArgs(
    {
      userId: "usr_owner" as UserId,
      bot: { id: "bot_1" } as Bot,
      deviceId: "dev_1" as DeviceId,
      allowedDevices: "all",
      signal: new AbortController().signal,
      state,
      resolver: {
        resolve: () => ({
          kind: "decisions",
          model: "~google/gemini-decision-latest",
          providerId: "prv_or",
          client: decisions,
          fromDedicatedSlot: true,
        }),
        clearCache: () => {},
      },
      router: {
        call: async (req) => {
          calls.push({ tool: req.tool, args: req.args });
          return {
            callId: "call_1" as ToolCallId,
            deviceId: "dev_1" as DeviceId,
            status: "ok",
            output: '[e1] button "Cancel"\n[e2] button "Save"',
            truncated: false,
            durationMs: 12,
          };
        },
      },
    },
    "gui_mouse",
    { action: "click", target: "Save button", verify: "ignored-here" },
  );

  expect(state.taintSources).toContain("screen");
  expect(outcome.ok).toBe(true);
  if (outcome.ok) {
    expect(outcome.args).toEqual({ action: "click", ref: "e2" });
    expect("target" in outcome.args).toBe(false);
    expect("verify" in outcome.args).toBe(false);
  }
  expect(calls).toEqual([{ tool: "gui_windows", args: { mode: "tree" } }]);
});

test("prepareComputerUseArgs returns not_found and still taints screen when target is absent", async () => {
  const state = new TurnState({
    provenance: {
      origin: "user",
      unattended: false,
      senderKind: "owner",
    } as never,
    taintSources: [],
  });
  const outcome = await prepareComputerUseArgs(
    {
      userId: "usr_owner" as UserId,
      bot: { id: "bot_1" } as Bot,
      allowedDevices: "all",
      signal: new AbortController().signal,
      state,
      resolver: { resolve: () => null, clearCache: () => {} },
      router: {
        call: async () => ({
          callId: "call_1" as ToolCallId,
          deviceId: "dev_1" as DeviceId,
          status: "ok",
          output: "",
          truncated: false,
          durationMs: 5,
        }),
      },
    },
    "gui_mouse",
    { action: "click", target: "Missing button" },
  );

  expect(state.taintSources).toContain("screen");
  expect(outcome.ok).toBe(false);
});

test("runPostCaptureGrounding appends noul verification summary from screenshot attachment", async () => {
  const png = makePng(640, 480);
  const decisions = createDecisionsClient({
    baseUrl: "https://openrouter.ai/api/v1",
    fetch: async () =>
      new Response(
        JSON.stringify({
          decisions: {
            verified: { type: "noul", noul: 0.91 },
          },
        }),
        { status: 200 },
      ),
  });
  const note = await runPostCaptureGrounding(
    {
      userId: "usr_owner" as UserId,
      bot: { id: "bot_1" } as Bot,
      allowedDevices: "all",
      signal: new AbortController().signal,
      state: new TurnState({
        provenance: {
          origin: "user",
          unattended: false,
          senderKind: "owner",
        } as never,
        taintSources: [],
      }),
      resolver: {
        resolve: () => ({
          kind: "decisions",
          model: "~typesafe/jev-latest",
          providerId: "prv_or",
          client: decisions,
          fromDedicatedSlot: true,
        }),
        clearCache: () => {},
      },
      router: {
        call: async () => {
          throw new Error("unused");
        },
      },
      attachments: {
        read: async () => ({
          row: {
            id: "att_1" as AttachmentId,
            userId: "usr_owner" as UserId,
            callId: "call_1" as ToolCallId,
            mediaType: "image/png",
            size: png.byteLength,
            name: "shot.png",
            createdAt: 1,
          },
          bytes: png,
        }),
      },
    },
    {
      attachments: [
        {
          id: "att_1" as AttachmentId,
          mediaType: "image/png",
          size: png.byteLength,
          name: "shot.png",
        },
      ],
    },
    { verify: "Is the Settings modal open?" },
  );
  expect(note).toContain("YES");
  expect(note).toContain("decisions_noul");
});
