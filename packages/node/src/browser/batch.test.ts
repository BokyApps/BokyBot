import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import type { BotId, DeviceId, ToolCallId } from "@bokybot/protocol";
import { encodePngRgba, RefStore } from "../a11y/index.ts";
import type { ToolContext } from "../registry.ts";
import { runBrowserBatch } from "./batch.ts";
import { BrowserBatchStepSchema, browserTool, MAX_BATCH_STEPS } from "./def.ts";
import type { BrowserCdpSession, SnapshotPage } from "./snapshot.ts";
import { captureBrowserSnapshot } from "./snapshot.ts";

function tinyPng(): Uint8Array {
  const rgba = new Uint8Array(64 * 48 * 4);
  rgba.fill(200);
  return encodePngRgba(64, 48, rgba);
}

function makeBatchEnv(
  opts: {
    initialUrl?: string;
    redirectOnClickTo?: string;
    failClickSelector?: string;
    onStepHook?: (event: string) => void;
  } = {},
) {
  let currentUrl = opts.initialUrl ?? "https://app.example/form";
  const events: string[] = [];
  const createdFiles: string[] = [];
  let nodeBounds = { x: 20, y: 30, width: 120, height: 32 };
  let nodeDisabled = false;

  const cdp: BrowserCdpSession = {
    async send(method, params) {
      if (method === "Page.getLayoutMetrics") {
        return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "n1",
              role: { value: "textbox" },
              name: { value: "Search" },
              backendDOMNodeId: 101,
              properties: nodeDisabled
                ? [{ name: "disabled", value: { value: true } }]
                : [],
            },
            {
              nodeId: "n2",
              role: { value: "button" },
              name: { value: "Go" },
              backendDOMNodeId: 102,
              properties: [],
            },
          ],
        };
      }
      if (method === "DOMSnapshot.captureSnapshot") {
        const strings = ["INPUT", "BUTTON", "block", "visible", "1"];
        return {
          strings,
          documents: [
            {
              scrollOffsetX: 0,
              scrollOffsetY: 0,
              nodes: {
                backendNodeId: [101, 102],
                nodeName: [0, 1],
                attributes: [[], []],
              },
              layout: {
                nodeIndex: [0, 1],
                bounds: [
                  [
                    nodeBounds.x,
                    nodeBounds.y,
                    nodeBounds.width,
                    nodeBounds.height,
                  ],
                  [20, 80, 90, 32],
                ],
                styles: [
                  [2, 3, 4],
                  [2, 3, 4],
                ],
              },
            },
          ],
        };
      }
      if (method === "DOM.describeNode") {
        return { node: { nodeName: "INPUT", attributes: [] } };
      }
      if (method === "Accessibility.getPartialAXTree") {
        const id = params?.backendNodeId as number;
        return {
          nodes: [
            {
              nodeId: id === 101 ? "n1" : "n2",
              role: { value: id === 101 ? "textbox" : "button" },
              name: { value: id === 101 ? "Search" : "Go" },
              backendDOMNodeId: id,
              properties:
                id === 101 && nodeDisabled
                  ? [{ name: "disabled", value: { value: true } }]
                  : [],
            },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        const id = params?.backendNodeId as number;
        const b =
          id === 101 ? nodeBounds : { x: 20, y: 80, width: 90, height: 32 };
        return {
          model: {
            border: [
              b.x,
              b.y,
              b.x + b.width,
              b.y,
              b.x + b.width,
              b.y + b.height,
              b.x,
              b.y + b.height,
            ],
          },
        };
      }
      if (method === "Input.insertText") {
        events.push(`insertText:${String(params?.text ?? "").length}`);
        opts.onStepHook?.("insertText");
      }
      if (
        method === "Input.dispatchMouseEvent" &&
        params?.type === "mousePressed"
      ) {
        events.push(`mouseClick:${params.x},${params.y}`);
        opts.onStepHook?.("mouseClick");
        if (opts.redirectOnClickTo) currentUrl = opts.redirectOnClickTo;
      }
      return {};
    },
    async detach() {},
  };

  const page: SnapshotPage = {
    async goto(url) {
      currentUrl = url;
      events.push(`goto:${url}`);
      opts.onStepHook?.("goto");
    },
    async click(sel) {
      events.push(`click:${sel}`);
      opts.onStepHook?.(`click:${sel}`);
      if (opts.failClickSelector === sel) {
        throw new Error("Timeout 30000ms exceeded");
      }
      if (opts.redirectOnClickTo) currentUrl = opts.redirectOnClickTo;
    },
    async fill(sel, text) {
      events.push(`fill:${sel}:${text.length}`);
      opts.onStepHook?.(`fill:${sel}`);
    },
    async press(sel, key) {
      events.push(`press:${sel}:${key}`);
    },
    async innerText() {
      return "Form";
    },
    async title() {
      return "Form Page";
    },
    url() {
      return currentUrl;
    },
    async screenshot(sOpts) {
      events.push(`screenshot:${sOpts.path}`);
      createdFiles.push(sOpts.path);
      await writeFile(sOpts.path, tinyPng());
    },
    async cdpSession() {
      return cdp;
    },
  };

  const makeCtx = (signal = new AbortController().signal): ToolContext => ({
    callId:
      `call_batch_${Math.random().toString(36).slice(2, 8)}` as ToolCallId,
    deviceId: "dev_batch" as DeviceId,
    risk: "exec",
    bot: "bot_batch" as BotId,
    signal,
    progress: () => {},
    registerSecret: () => {},
    registerDigits: () => {},
  });

  return {
    page,
    events,
    createdFiles,
    makeCtx,
    disableRef1() {
      nodeDisabled = true;
    },
    moveRef1(x: number, y: number) {
      nodeBounds = { ...nodeBounds, x, y };
    },
  };
}

const filesToClean: string[] = [];
afterEach(async () => {
  for (const f of filesToClean.splice(0)) {
    await rm(f, { force: true }).catch(() => {});
  }
});

describe("batch schema safety", () => {
  test("rejects Vault fill_*, passkey_*, ask_person, and nested batch at parse time", () => {
    for (const forbidden of [
      "fill_login",
      "fill_totp",
      "fill_card",
      "passkey_register",
      "passkey_sign_in",
      "ask_person",
      "batch",
      "guide",
    ]) {
      expect(
        BrowserBatchStepSchema.safeParse({ action: forbidden }).success,
      ).toBe(false);
      expect(
        browserTool.params.safeParse({
          action: "batch",
          steps: [{ action: forbidden }],
        }).success,
      ).toBe(false);
    }
  });

  test("enforces 1..8 step cap at schema parse time and runtime", async () => {
    const nineSteps = Array.from({ length: MAX_BATCH_STEPS + 1 }, () => ({
      action: "wait" as const,
      waitMs: 50,
    }));
    expect(
      browserTool.params.safeParse({ action: "batch", steps: [] }).success,
    ).toBe(false);
    expect(
      browserTool.params.safeParse({ action: "batch", steps: nineSteps })
        .success,
    ).toBe(false);
    expect(
      browserTool.params.safeParse({
        action: "batch",
        steps: nineSteps.slice(0, MAX_BATCH_STEPS),
      }).success,
    ).toBe(true);

    const env = makeBatchEnv();
    const out = await runBrowserBatch({
      page: env.page,
      ctx: env.makeCtx(),
      refStore: new RefStore(),
      scopeKey: "browser:bot_batch:default",
      steps: nineSteps,
      actionTimeoutMs: 5_000,
    });
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("invalid_batch");
  });
});

describe("runBrowserBatch execution & guards", () => {
  test("never echoes typed text and returns post-batch structural diff + final screenshot", async () => {
    const secretQuery = "very-private-search-query-999";
    const env = makeBatchEnv();
    const refStore = new RefStore();
    await captureBrowserSnapshot({
      page: env.page,
      refStore,
      scopeKey: "browser:bot_batch:default",
    });

    const out = await runBrowserBatch({
      page: env.page,
      ctx: env.makeCtx(),
      refStore,
      scopeKey: "browser:bot_batch:default",
      actionTimeoutMs: 5_000,
      steps: [
        { action: "type", ref: "e1", text: secretQuery, submit: true },
        { action: "click", ref: "e2" },
        { action: "screenshot" },
      ],
    });
    for (const f of env.createdFiles) filesToClean.push(f);

    expect(out.status).toBe("ok");
    expect(out.output).not.toContain(secretQuery);
    expect(out.output).toContain(
      `typed ${secretQuery.length} chars into [e1] and submitted`,
    );
    expect(out.output).toContain("batch diff (");
    expect(out.images).toHaveLength(1);
    expect(out.images?.[0]?.mediaType).toBe("image/png");
  });

  test("stops immediately on unexpected cross-origin redirect after non-navigate step", async () => {
    const env = makeBatchEnv({
      initialUrl: "https://trusted.example/start",
      redirectOnClickTo: "https://evil.example/steal",
    });
    const out = await runBrowserBatch({
      page: env.page,
      ctx: env.makeCtx(),
      refStore: new RefStore(),
      scopeKey: "browser:bot_batch:default",
      actionTimeoutMs: 5_000,
      steps: [
        { action: "click", selector: "#link" },
        { action: "type", selector: "#secret", text: "do-not-type-here" },
      ],
    });

    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("origin_mismatch");
    // Step 2 MUST NOT have executed after the cross-origin redirect!
    expect(env.events).toEqual(["click:#link"]);
  });

  test("catches late-committing cross-origin navigation BEFORE the next step runs", async () => {
    let url = "https://trusted.example/start";
    let urlCalls = 0;
    const events: string[] = [];
    const page: SnapshotPage = {
      goto: async (u) => {
        url = u;
        events.push(`goto:${u}`);
      },
      click: async (sel) => {
        events.push(`click:${sel}`);
      },
      fill: async (sel, text) => {
        events.push(`fill:${sel}:${text.length}`);
      },
      press: async () => {},
      innerText: async () => "",
      title: async () => "Start",
      url: () => {
        urlCalls++;
        // Call 1: initial expectedOrigin; Call 2: pre-step 1; Call 3: post-step 1 (still trusted);
        // Call 4: pre-step 2 (late-committing navigation landed on evil.example!)
        if (urlCalls >= 4) url = "https://evil.example/phish";
        return url;
      },
      screenshot: async () => {},
    };
    const env = makeBatchEnv();
    const out = await runBrowserBatch({
      page,
      ctx: env.makeCtx(),
      refStore: new RefStore(),
      scopeKey: "browser:bot_batch:default",
      actionTimeoutMs: 5_000,
      steps: [
        { action: "click", selector: "#btn" },
        { action: "type", selector: "#secret", text: "must-not-leak" },
      ],
    });
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("origin_mismatch");
    expect(events).toEqual(["click:#btn"]);
  });

  test("allows explicit navigate step to change origin", async () => {
    const env = makeBatchEnv({ initialUrl: "https://first.example/" });
    const out = await runBrowserBatch({
      page: env.page,
      ctx: env.makeCtx(),
      refStore: new RefStore(),
      scopeKey: "browser:bot_batch:default",
      actionTimeoutMs: 5_000,
      steps: [
        { action: "navigate", url: "https://second.example/page" },
        { action: "click", selector: "#ok" },
      ],
    });
    expect(out.status).toBe("ok");
    expect(env.events).toEqual([
      "goto:https://second.example/page",
      "click:#ok",
    ]);
  });

  test("stops immediately on stale_ref or action error without running later steps", async () => {
    const env = makeBatchEnv();
    const refStore = new RefStore();
    await captureBrowserSnapshot({
      page: env.page,
      refStore,
      scopeKey: "browser:bot_batch:default",
    });
    env.disableRef1();

    const out = await runBrowserBatch({
      page: env.page,
      ctx: env.makeCtx(),
      refStore,
      scopeKey: "browser:bot_batch:default",
      actionTimeoutMs: 5_000,
      steps: [
        { action: "type", ref: "e1", text: "hello" },
        { action: "click", ref: "e2" },
      ],
    });
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("stale_ref");
    expect(env.events).toHaveLength(0);
  });

  test("checks ctx.signal.aborted before every step and stops mid-batch", async () => {
    const controller = new AbortController();
    const env = makeBatchEnv({
      onStepHook: (ev) => {
        if (ev === "click:#one") controller.abort();
      },
    });
    const out = await runBrowserBatch({
      page: env.page,
      ctx: env.makeCtx(controller.signal),
      refStore: new RefStore(),
      scopeKey: "browser:bot_batch:default",
      actionTimeoutMs: 5_000,
      steps: [
        { action: "click", selector: "#one" },
        { action: "click", selector: "#two" },
      ],
    });
    expect(out.status).toBe("cancelled");
    expect(env.events).toEqual(["click:#one"]);
    expect(out.output).toContain("aborted before step 2");
  });
});
