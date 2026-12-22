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
  type ComputerUseDispatchCtx,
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
            claimedAt: null,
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

test("gui_mouse drag/scroll bypasses selectRef, populates x/y and toX/toY, never sets toRef, removes temporary grounding screenshots, and scales downscaled PNGs", async () => {
  const png = makePng(1280, 720);
  const removed: AttachmentId[] = [];
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  let boxCall = 0;
  const decisions = createDecisionsClient({
    baseUrl: "https://openrouter.ai/api/v1",
    fetch: async () => {
      boxCall++;
      // Call 1 (drag start): center (0.25, 0.5) -> logical (480, 540) on 1920x1080
      // Call 2 (drag end): center (0.75, 0.5) -> logical (1440, 540) on 1920x1080
      const box =
        boxCall === 1
          ? { top: 0.4, bottom: 0.6, left: 0.2, right: 0.3 }
          : { top: 0.4, bottom: 0.6, left: 0.7, right: 0.8 };
      return new Response(
        JSON.stringify({
          decisions: {
            present: { type: "noul", noul: 0.95 },
            target_box: { type: "box", box },
          },
        }),
        { status: 200 },
      );
    },
  });
  let attCounter = 0;
  const outcome = await prepareComputerUseArgs(
    {
      userId: "usr_owner" as UserId,
      bot: { id: "bot_1" } as Bot,
      deviceId: "dev_1" as DeviceId,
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
        call: async (req) => {
          calls.push({ tool: req.tool, args: req.args });
          if (req.tool === "gui_windows" && req.args.mode === "list") {
            return {
              callId: "call_w" as ToolCallId,
              deviceId: "dev_1" as DeviceId,
              status: "ok",
              output: "Displays:\n- 0: eDP-1 (primary) 1920×1080\nWindows:",
              truncated: false,
              durationMs: 4,
            };
          }
          const id = `att_tmp_${++attCounter}` as AttachmentId;
          return {
            callId: "call_s" as ToolCallId,
            deviceId: "dev_1" as DeviceId,
            status: "ok",
            output: "screenshot of eDP-1 (1280×720)",
            attachments: [
              {
                id,
                mediaType: "image/png",
                size: png.byteLength,
                name: "shot.png",
              },
            ],
            truncated: false,
            durationMs: 8,
          };
        },
      },
      attachments: {
        read: async (_uid, id) => ({
          row: {
            id,
            userId: "usr_owner" as UserId,
            callId: "call_s" as ToolCallId,
            mediaType: "image/png",
            size: png.byteLength,
            name: "shot.png",
            createdAt: 1,
            claimedAt: null,
          },
          bytes: png,
        }),
        remove: async (_uid, id) => {
          removed.push(id);
          return true;
        },
      },
    },
    "gui_mouse",
    { action: "drag", target: "Slider handle", toTarget: "Track end" },
  );

  // Never queried a11y tree (`mode: "tree"`) for drag!
  expect(
    calls.some((c) => c.tool === "gui_windows" && c.args.mode === "tree"),
  ).toBe(false);
  expect(outcome.ok).toBe(true);
  if (outcome.ok) {
    expect(outcome.args).toEqual({
      action: "drag",
      x: 480,
      y: 540,
      toX: 1440,
      toY: 540,
    });
    expect("toRef" in outcome.args).toBe(false);
    expect("ref" in outcome.args).toBe(false);
  }
  expect(removed).toEqual([
    "att_tmp_1" as AttachmentId,
    "att_tmp_2" as AttachmentId,
  ]);
});

test("gui_keyboard refuses unapproved visual focus click without active screen_session, and allows it when screen_session is active", async () => {
  const png = makePng(640, 480);
  const decisions = createDecisionsClient({
    baseUrl: "https://openrouter.ai/api/v1",
    fetch: async () =>
      new Response(
        JSON.stringify({
          decisions: {
            present: { type: "noul", noul: 0.92 },
            target_box: {
              type: "box",
              box: { top: 0.4, bottom: 0.6, left: 0.4, right: 0.6 },
            },
          },
        }),
        { status: 200 },
      ),
  });
  const baseCtx = (active: boolean) => ({
    userId: "usr_owner" as UserId,
    bot: { id: "bot_1" } as Bot,
    deviceId: "dev_1" as DeviceId,
    allowedDevices: "all" as const,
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
        kind: "decisions" as const,
        model: "~typesafe/jev-latest",
        providerId: "prv_or",
        client: decisions,
        fromDedicatedSlot: true,
      }),
      clearCache: () => {},
    },
    router: {
      call: async (req: { tool: string }) => {
        if (req.tool === "gui_windows") {
          return {
            callId: "call_1" as ToolCallId,
            deviceId: "dev_1" as DeviceId,
            status: "ok" as const,
            output: "",
            truncated: false,
            durationMs: 4,
          };
        }
        return {
          callId: "call_2" as ToolCallId,
          deviceId: "dev_1" as DeviceId,
          status: "ok" as const,
          output: "screenshot of primary (640×480)",
          attachments: [
            {
              id: "att_kb" as AttachmentId,
              mediaType: "image/png" as const,
              size: png.byteLength,
              name: "shot.png",
            },
          ],
          truncated: false,
          durationMs: 6,
        };
      },
    },
    attachments: {
      read: async () => ({
        row: {
          id: "att_kb" as AttachmentId,
          userId: "usr_owner" as UserId,
          callId: "call_2" as ToolCallId,
          mediaType: "image/png" as const,
          size: png.byteLength,
          name: "shot.png",
          createdAt: 1,
          claimedAt: null,
        },
        bytes: png,
      }),
      remove: async () => true,
    },
    hasActiveScreenSession: active,
  });

  const refused = await prepareComputerUseArgs(baseCtx(false), "gui_keyboard", {
    action: "type",
    text: "hello",
    target: "Search box",
  });
  expect(refused.ok).toBe(false);

  const allowed = await prepareComputerUseArgs(baseCtx(true), "gui_keyboard", {
    action: "type",
    text: "hello",
    target: "Search box",
  });
  expect(allowed.ok).toBe(true);
  if (allowed.ok) {
    expect(allowed.focusPoint).toEqual({ x: 320, y: 240 });
    expect(allowed.args).toEqual({ action: "type", text: "hello" });
  }
});

test("runPostCaptureGrounding surfaces Decisions API / Grounding errors clearly instead of returning silent empty or false NO", async () => {
  const png = encodePngRgba({
    width: 320,
    height: 240,
    data: new Uint8Array(320 * 240 * 4).fill(200),
  });
  const failingClient = createDecisionsClient({
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    fetch: async () =>
      new Response(
        JSON.stringify({
          error: { code: 401, message: "Invalid API key header" },
        }),
        { status: 401 },
      ),
  });
  const ctx: ComputerUseDispatchCtx = {
    userId: "usr_owner" as UserId,
    bot: { id: "bot_1" as Bot["id"], allowedDevices: "all" } as Bot,
    allowedDevices: "all",
    signal: new AbortController().signal,
    state: new TurnState({
      provenance: {
        trigger: "user",
        unattended: false,
        emailRun: false,
        fromRoutine: false,
        delegated: false,
        fromHandoff: false,
      },
    }),
    router: {
      call: async () => ({
        callId: "call_x" as ToolCallId,
        deviceId: "dev_1" as DeviceId,
        status: "ok",
        output: "",
        truncated: false,
        durationMs: 1,
      }),
    },
    resolver: {
      resolve: () => ({
        kind: "decisions",
        model: "models/gemini-decision-2",
        providerId: "prv_google",
        client: failingClient,
        fromDedicatedSlot: true,
      }),
      clearCache() {},
    },
    attachments: {
      read: async () => ({
        row: {
          id: "att_err" as AttachmentId,
          userId: "usr_owner" as UserId,
          callId: "call_err" as ToolCallId,
          mediaType: "image/png" as const,
          size: png.byteLength,
          name: "screenshot.png",
          createdAt: 1,
          claimedAt: null,
        },
        bytes: png,
      }),
    },
  };

  const note = await runPostCaptureGrounding(
    ctx,
    {
      output: "screenshot of the primary display (320×240)",
      attachments: [
        {
          id: "att_err" as AttachmentId,
          mediaType: "image/png",
          size: png.byteLength,
          name: "screenshot.png",
        },
      ],
    },
    { locate: "Search bar", verify: "Is Stremio open?" },
  );
  expect(note).toContain(
    '[grounding locate="Search bar"]: error (Decisions API HTTP 401: Invalid API key header)',
  );
  expect(note).toContain(
    '[grounding verify="Is Stremio open?"]: error (Decisions API HTTP 401: Invalid API key header)',
  );
});

test("multi-target locate array, turn-cached logical display dimensions, parallel a11y+screenshot probe cleanup, and TurnState CU usage accumulation", async () => {
  const png = makePng(1280, 720);
  const removed: AttachmentId[] = [];
  let listCalls = 0;
  let decisionsCalls = 0;

  const decisions = createDecisionsClient({
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    fetch: async (_url, init) => {
      decisionsCalls++;
      const body = JSON.parse(String(init.body)) as {
        questions: Record<string, { type: string }>;
      };
      if ("element" in body.questions) {
        return new Response(
          JSON.stringify({
            answers: {
              element: { type: "choice", choice: "e1", confidence: 0.96 },
            },
            usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 6 },
          }),
          { status: 200 },
        );
      }
      if ("q_0" in body.questions) {
        return new Response(
          JSON.stringify({
            answers: {
              q_0: { type: "choice", choice: "B2", confidence: 0.92 },
              q_1: { type: "choice", choice: "NONE", confidence: 0.94 },
            },
            usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 16 },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          answers: {
            subcell: { type: "choice", choice: "R3C3", confidence: 0.9 },
          },
          usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 8 },
        }),
        { status: 200 },
      );
    },
  });

  const state = new TurnState({
    provenance: {
      trigger: "user",
      unattended: false,
      emailRun: false,
      fromRoutine: false,
      delegated: false,
      fromHandoff: false,
    },
  });

  let tempShotCounter = 0;
  const ctx: ComputerUseDispatchCtx = {
    userId: "usr_owner" as UserId,
    bot: { id: "bot_1" as Bot["id"], allowedDevices: "all" } as Bot,
    deviceId: "dev_1" as DeviceId,
    allowedDevices: "all",
    signal: new AbortController().signal,
    state,
    resolver: {
      resolve: () => ({
        kind: "decisions",
        model: "models/gemini-decision-2",
        providerId: "prv_google",
        client: decisions,
        fromDedicatedSlot: true,
      }),
      clearCache() {},
    },
    router: {
      call: async (req) => {
        if (req.tool === "gui_windows" && req.args.mode === "list") {
          listCalls++;
          return {
            callId: "call_list" as ToolCallId,
            deviceId: "dev_1" as DeviceId,
            status: "ok",
            output: "Displays:\n- 0: eDP-1 (primary) 1920×1080\nWindows:",
            truncated: false,
            durationMs: 2,
          };
        }
        if (req.tool === "gui_windows" && req.args.mode === "tree") {
          return {
            callId: "call_tree" as ToolCallId,
            deviceId: "dev_1" as DeviceId,
            status: "ok",
            output: '[e1] button "Confirm"',
            truncated: false,
            durationMs: 2,
          };
        }
        const attId = `att_parallel_${++tempShotCounter}` as AttachmentId;
        return {
          callId: "call_shot" as ToolCallId,
          deviceId: "dev_1" as DeviceId,
          status: "ok",
          output: "screenshot of eDP-1 (1280×720)",
          attachments: [
            {
              id: attId,
              mediaType: "image/png",
              size: png.byteLength,
              name: "shot.png",
            },
          ],
          truncated: false,
          durationMs: 4,
        };
      },
    },
    attachments: {
      read: async (_uid, id) => ({
        row: {
          id,
          userId: "usr_owner" as UserId,
          callId: "call_shot" as ToolCallId,
          mediaType: "image/png",
          size: png.byteLength,
          name: "shot.png",
          createdAt: 1,
          claimedAt: null,
        },
        bytes: png,
      }),
      remove: async (_uid, id) => {
        removed.push(id);
        return true;
      },
    },
  };

  // 1) Parallel a11y + screenshot probe removes temporary screenshot attachment cleanly even when selectRef hits!
  const prep = await prepareComputerUseArgs(ctx, "gui_mouse", {
    action: "click",
    target: "Confirm",
  });
  expect(prep.ok).toBe(true);
  if (prep.ok) {
    expect(prep.args).toEqual({ action: "click", ref: "e1" });
  }
  expect(removed).toEqual(["att_parallel_1" as AttachmentId]);

  // 2) Two post-capture multi-target locate calls reuse turn-cached display dimensions (listCalls === 1, not 2!).
  const note1 = await runPostCaptureGrounding(
    ctx,
    {
      output: "screenshot of eDP-1 (1280×720)",
      attachments: [
        {
          id: "att_keep_1" as AttachmentId,
          mediaType: "image/png",
          size: png.byteLength,
          name: "keep1.png",
        },
      ],
    },
    { locate: ["Search bar", "Missing badge"] },
  );
  const note2 = await runPostCaptureGrounding(
    ctx,
    {
      output: "screenshot of eDP-1 (1280×720)",
      attachments: [
        {
          id: "att_keep_2" as AttachmentId,
          mediaType: "image/png",
          size: png.byteLength,
          name: "keep2.png",
        },
      ],
    },
    { locate: ["Search bar", "Missing badge"] },
  );

  expect(listCalls).toBe(1);
  expect(note1.split("\n")).toHaveLength(2);
  expect(note1).toContain('[grounding locate="Search bar"]: point (');
  expect(note1).toContain('[grounding locate="Missing badge"]: not_found');
  expect(note2).toBe(note1);

  // Total CU calls: 1 (selectRef) + 2 * (1 coarse batch + 1 fine crop) = 5 calls
  expect(decisionsCalls).toBe(5);
  expect(state.computerUseUsage?.calls).toBe(5);
  expect(state.computerUseUsage?.inputTokens).toBe(250 + 2 * (900 + 400));
  expect(state.computerUseUsage?.outputTokens).toBe(6 + 2 * (16 + 8));
  expect(state.computerUseUsage?.costUsd).toBeGreaterThan(0);
});
