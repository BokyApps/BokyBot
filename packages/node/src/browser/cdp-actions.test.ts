import { afterEach, describe, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import type { BotId, DeviceId, ToolCallId } from "@bokybot/protocol";
import { decodePngRgba, encodePngRgba, RefStore } from "../a11y/index.ts";
import { createRedactor } from "../redact.ts";
import type { ToolContext } from "../registry.ts";
import {
  dispatchCdpKey,
  runBrowserBatch,
  runBrowserExtendedAction,
} from "./batch.ts";
import { browserTool } from "./browser.ts";
import { runAnnotatedScreenshot, runGuideOverlay } from "./cdp-actions.ts";
import {
  type BrowserCdpSession,
  captureBrowserSnapshot,
  resolveLiveRef,
  type SnapshotPage,
} from "./snapshot.ts";

const cleanupPaths: string[] = [];
afterEach(async () => {
  for (const p of cleanupPaths.splice(0)) {
    await rm(p, { force: true }).catch(() => {});
  }
});

function makeCtx(): ToolContext {
  return {
    callId: `call_cdp_${Math.random().toString(36).slice(2, 8)}` as ToolCallId,
    deviceId: "dev_cdp" as DeviceId,
    risk: "exec",
    bot: "bot_cdp" as BotId,
    signal: new AbortController().signal,
    progress: () => {},
    registerSecret: () => {},
    registerDigits: () => {},
  };
}

function makeSolidPng(width: number, height: number, shade = 230): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = shade;
    rgba[i * 4 + 1] = shade;
    rgba[i * 4 + 2] = shade;
    rgba[i * 4 + 3] = 255;
  }
  return encodePngRgba(width, height, rgba);
}

describe("browser host-mode about:blank ref recovery", () => {
  test("host-mode snapshot -> click(ref) without url navigates from about:blank to snapshot.url", async () => {
    const refStore = new RefStore();
    const scopeKey = "browser:bot_cdp:default";
    const visited: string[] = [];
    const clicks: Array<{ x: number; y: number }> = [];

    function makeHostCallPage(initialUrl: string, nodeIdBase: number) {
      let currentUrl = initialUrl;
      const cdp: BrowserCdpSession = {
        async send(method, params) {
          if (method === "Page.getLayoutMetrics") {
            return {
              cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 },
            };
          }
          if (method === "Accessibility.getFullAXTree") {
            return {
              nodes: [
                {
                  nodeId: "n1",
                  role: { value: "button" },
                  name: { value: "Checkout" },
                  backendDOMNodeId: nodeIdBase,
                },
              ],
            };
          }
          if (method === "DOMSnapshot.captureSnapshot") {
            return {
              strings: ["BUTTON", "block", "visible", "1"],
              documents: [
                {
                  scrollOffsetX: 0,
                  scrollOffsetY: 0,
                  nodes: {
                    backendNodeId: [nodeIdBase],
                    nodeName: [0],
                    attributes: [[]],
                  },
                  layout: {
                    nodeIndex: [0],
                    bounds: [[40, 60, 120, 40]],
                    styles: [[1, 2, 3]],
                  },
                },
              ],
            };
          }
          if (method === "DOM.describeNode") {
            if (params?.backendNodeId !== nodeIdBase) {
              throw new Error("Node not found");
            }
            return { node: { nodeName: "BUTTON", attributes: [] } };
          }
          if (method === "Accessibility.getPartialAXTree") {
            if (params?.backendNodeId !== nodeIdBase) {
              throw new Error("Node not found");
            }
            return {
              nodes: [
                {
                  nodeId: "n1",
                  role: { value: "button" },
                  name: { value: "Checkout" },
                  backendDOMNodeId: nodeIdBase,
                },
              ],
            };
          }
          if (method === "DOM.getBoxModel") {
            if (params?.backendNodeId !== nodeIdBase) {
              throw new Error("No box");
            }
            return {
              model: { border: [40, 60, 160, 60, 160, 100, 40, 100] },
            };
          }
          if (
            method === "Input.dispatchMouseEvent" &&
            params?.type === "mousePressed"
          ) {
            clicks.push({ x: Number(params.x), y: Number(params.y) });
          }
          return {};
        },
        async detach() {},
      };
      const page: SnapshotPage = {
        goto: async (u) => {
          visited.push(u);
          currentUrl = u;
        },
        click: async () => {},
        fill: async () => {},
        press: async () => {},
        innerText: async () => "",
        title: async () => "Shop",
        url: () => currentUrl,
        screenshot: async () => {},
        cdpSession: async () => cdp,
      };
      return page;
    }

    // Call 1: host mode navigates to https://shop.example/cart and takes snapshot.
    const page1 = makeHostCallPage("about:blank", 101);
    const snapOut = await runBrowserExtendedAction(
      browserTool.params.parse({
        action: "snapshot",
        url: "https://shop.example/cart",
      }),
      {
        page: page1,
        ctx: makeCtx(),
        refStore,
        scopeKey,
        actionTimeoutMs: 5_000,
        url: "https://shop.example/cart",
      },
    );
    expect(snapOut.status).toBe("ok");
    expect(refStore.getLatest(scopeKey)?.url).toBe("https://shop.example/cart");

    // Call 2: host mode opens a FRESH page at about:blank with fresh DOM node IDs (201)
    // and clicks ref e1 WITHOUT passing url.
    const page2 = makeHostCallPage("about:blank", 201);
    const clickOut = await runBrowserExtendedAction(
      browserTool.params.parse({ action: "click", ref: "e1" }),
      {
        page: page2,
        ctx: makeCtx(),
        refStore,
        scopeKey,
        actionTimeoutMs: 5_000,
      },
    );
    expect(clickOut.status).toBe("ok");
    expect(visited).toEqual([
      "https://shop.example/cart",
      "https://shop.example/cart",
    ]);
    expect(clicks).toEqual([{ x: 100, y: 80 }]);

    // Call 3: batch with ref without url on fresh about:blank page also restores snapshot.url.
    const page3 = makeHostCallPage("about:blank", 301);
    const batchOut = await runBrowserBatch({
      page: page3,
      ctx: makeCtx(),
      refStore,
      scopeKey,
      actionTimeoutMs: 5_000,
      steps: [{ action: "click", ref: "e1" }],
    });
    expect(batchOut.status).toBe("ok");
    expect(clicks).toHaveLength(2);
  });
});

describe("CDP click occlusion guard (DOM.getNodeForLocation)", () => {
  test("refuses click with occluded_target when overlay covers target, allows descendant hit", async () => {
    let hitBackendId = 999; // unrelated transparent overlay
    let descendantHit = false;
    let mouseDispatched = false;

    const cdp: BrowserCdpSession = {
      async send(method, params) {
        if (method === "Page.getLayoutMetrics") {
          return {
            cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 },
          };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "n1",
                role: { value: "button" },
                name: { value: "Pay" },
                backendDOMNodeId: 50,
              },
            ],
          };
        }
        if (method === "DOMSnapshot.captureSnapshot") {
          return {
            strings: ["BUTTON", "block", "visible", "1"],
            documents: [
              {
                nodes: {
                  backendNodeId: [50],
                  nodeName: [0],
                  attributes: [[]],
                },
                layout: {
                  nodeIndex: [0],
                  bounds: [[100, 100, 100, 40]],
                  styles: [[1, 2, 3]],
                },
              },
            ],
          };
        }
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 50, attributes: [] } };
        }
        if (method === "Accessibility.getPartialAXTree") {
          return {
            nodes: [
              {
                nodeId: "n1",
                role: { value: "button" },
                name: { value: "Pay" },
                backendDOMNodeId: 50,
              },
            ],
          };
        }
        if (method === "DOM.getBoxModel") {
          return {
            model: { border: [100, 100, 200, 100, 200, 140, 100, 140] },
          };
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: hitBackendId };
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${params?.backendNodeId}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: descendantHit } };
        }
        if (method === "Input.dispatchMouseEvent") {
          mouseDispatched = true;
        }
        return {};
      },
      async detach() {},
    };
    const page: SnapshotPage = {
      goto: async () => {},
      click: async () => {},
      fill: async () => {},
      press: async () => {},
      innerText: async () => "",
      title: async () => "Pay",
      url: () => "https://pay.example/",
      screenshot: async () => {},
      cdpSession: async () => cdp,
    };

    const refStore = new RefStore();
    await captureBrowserSnapshot({ page, refStore, scopeKey: "s" });

    // Occluded by transparent overlay (999) -> MUST fail closed, ZERO mouse events.
    const occluded = await runBrowserExtendedAction(
      browserTool.params.parse({ action: "click", ref: "e1" }),
      { page, ctx: makeCtx(), refStore, scopeKey: "s", actionTimeoutMs: 5_000 },
    );
    expect(occluded.status).toBe("error");
    expect(occluded.error?.code).toBe("occluded_target");
    expect(mouseDispatched).toBe(false);

    // Descendant hit (e.g. <span> inside <button>) -> succeeds.
    hitBackendId = 51;
    descendantHit = true;
    const allowed = await runBrowserExtendedAction(
      browserTool.params.parse({ action: "click", ref: "e1" }),
      { page, ctx: makeCtx(), refStore, scopeKey: "s", actionTimeoutMs: 5_000 },
    );
    expect(allowed.status).toBe("ok");
    expect(mouseDispatched).toBe(true);
  });
});

describe("Redacted live refs, Space key, type clearing, HiDPI overlays, and sub-frame bounds", () => {
  test("resolveLiveRef applies redact to partialNode.name before comparing to entry.name", async () => {
    const secret = "tok_live_secret_999";
    const redactor = createRedactor([secret]);
    const redact = (s: string) => redactor.redact(s);
    const cdp: BrowserCdpSession = {
      async send(method) {
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
        }
        if (
          method === "Accessibility.getFullAXTree" ||
          method === "Accessibility.getPartialAXTree"
        ) {
          return {
            nodes: [
              {
                nodeId: "n1",
                role: { value: "button" },
                name: { value: `Copy ${secret}` },
                backendDOMNodeId: 77,
              },
            ],
          };
        }
        if (method === "DOM.describeNode") {
          return { node: { attributes: [] } };
        }
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 110, 10, 110, 40, 10, 40] } };
        }
        return {};
      },
    };
    const page: SnapshotPage = {
      goto: async () => {},
      click: async () => {},
      fill: async () => {},
      press: async () => {},
      innerText: async () => "",
      title: async () => "Keys",
      url: () => "https://keys.example/",
      screenshot: async () => {},
      cdpSession: async () => cdp,
    };
    const refStore = new RefStore();
    const snap = await captureBrowserSnapshot({
      page,
      refStore,
      scopeKey: "s",
      redact,
    });
    expect(snap.record.entries[0]?.name).toBe("Copy [redacted]");

    const live = await resolveLiveRef({
      page,
      cdp,
      refStore,
      scopeKey: "s",
      ref: "e1",
      redact,
    });
    expect(live.ok).toBe(true);
    if (live.ok) expect(live.name).toBe("Copy [redacted]");
  });

  test("Space key uses W3C key ' ', press prefers page.keyboardPress, type clears existing input", async () => {
    const keyEvents: Array<Record<string, unknown>> = [];
    const pressedKeys: string[] = [];
    const callOrder: string[] = [];

    const cdp: BrowserCdpSession = {
      async send(method, params) {
        if (method === "Input.dispatchKeyEvent") {
          keyEvents.push(params ?? {});
        }
        if (method === "DOM.describeNode") return { node: { attributes: [] } };
        if (method === "Accessibility.getPartialAXTree") {
          return {
            nodes: [
              {
                nodeId: "n1",
                role: { value: "textbox" },
                name: { value: "Name" },
                backendDOMNodeId: 12,
              },
            ],
          };
        }
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 110, 10, 110, 40, 10, 40] } };
        }
        if (method === "DOM.focus") callOrder.push("focus");
        if (method === "DOM.resolveNode") {
          return { object: { objectId: "obj-12" } };
        }
        if (method === "Runtime.callFunctionOn") {
          callOrder.push("clear");
          return { result: { value: true } };
        }
        if (method === "Input.insertText") callOrder.push("insertText");
        return {};
      },
    };

    await dispatchCdpKey(cdp, "Space");
    expect(keyEvents[0]).toMatchObject({
      type: "keyDown",
      key: " ",
      code: "Space",
      windowsVirtualKeyCode: 32,
      text: " ",
    });

    const refStore = new RefStore();
    refStore.putSnapshot({
      scopeKey: "s",
      scopeOrigin: "https://app.example",
      url: "https://app.example/",
      nodes: [
        {
          role: "textbox",
          name: "Name",
          bounds: { x: 10, y: 10, width: 100, height: 30 },
          backendHandle: { kind: "cdp", backendDOMNodeId: 12 },
          source: "ax",
        },
      ],
    });
    const page: SnapshotPage = {
      goto: async () => {},
      click: async () => {},
      fill: async () => {},
      press: async () => {},
      innerText: async () => "",
      title: async () => "Form",
      url: () => "https://app.example/",
      screenshot: async () => {},
      cdpSession: async () => cdp,
      keyboardPress: async (k) => {
        pressedKeys.push(k);
      },
    };

    // press with ref prefers page.keyboardPress after DOM.focus
    const pressOut = await runBrowserExtendedAction(
      browserTool.params.parse({ action: "press", ref: "e1", key: "Space" }),
      { page, ctx: makeCtx(), refStore, scopeKey: "s", actionTimeoutMs: 5_000 },
    );
    expect(pressOut.status).toBe("ok");
    expect(pressedKeys).toEqual(["Space"]);

    // type with ref focuses, clears existing input, then calls Input.insertText
    callOrder.length = 0;
    const typeOut = await runBrowserExtendedAction(
      browserTool.params.parse({ action: "type", ref: "e1", text: "Alice" }),
      { page, ctx: makeCtx(), refStore, scopeKey: "s", actionTimeoutMs: 5_000 },
    );
    expect(typeOut.status).toBe("ok");
    expect(callOrder).toEqual(["focus", "clear", "insertText"]);
  });

  test("HiDPI 2x screenshots scale SoM and Guide overlay bounds by png / viewport", async () => {
    const hiDpiPng = makeSolidPng(200, 160, 240); // 2x of 100x80 CSS viewport
    const cdp: BrowserCdpSession = {
      async send(method) {
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 100, clientHeight: 80 } };
        }
        if (
          method === "Accessibility.getFullAXTree" ||
          method === "Accessibility.getPartialAXTree"
        ) {
          return {
            nodes: [
              {
                nodeId: "n1",
                role: { value: "button" },
                name: { value: "Go" },
                backendDOMNodeId: 88,
              },
            ],
          };
        }
        if (method === "DOM.describeNode") return { node: { attributes: [] } };
        if (method === "DOM.getBoxModel") {
          return { model: { border: [20, 15, 50, 15, 50, 35, 20, 35] } };
        }
        return {};
      },
    };
    const page: SnapshotPage = {
      goto: async () => {},
      click: async () => {},
      fill: async () => {},
      press: async () => {},
      innerText: async () => "",
      title: async () => "HiDPI",
      url: () => "https://hidpi.example/",
      screenshot: async (o) => {
        await writeFile(o.path, hiDpiPng);
      },
      cdpSession: async () => cdp,
      viewportSize: () => ({ width: 100, height: 80 }),
    };

    const refStore = new RefStore();
    const som = await runAnnotatedScreenshot({
      page,
      callId: "hidpi_som",
      refStore,
      scopeKey: "hidpi",
      actionTimeoutMs: 5_000,
    });
    expect(som.status).toBe("ok");
    const somPath = som.images?.[0]?.path ?? "";
    cleanupPaths.push(somPath);
    const decSom = decodePngRgba(new Uint8Array(await readFile(somPath)));
    expect(decSom.ok).toBe(true);
    if (decSom.ok) {
      // CSS (20,15) scaled 2x -> device pixel (40,30) should carry SoM orange #FF4500.
      const idx = (30 * 200 + 40) * 4;
      expect([
        decSom.rgba[idx],
        decSom.rgba[idx + 1],
        decSom.rgba[idx + 2],
      ]).toEqual([255, 69, 0]);
    }

    const guide = await runGuideOverlay({
      page,
      callId: "hidpi_guide",
      refStore,
      scopeKey: "hidpi",
      actionTimeoutMs: 5_000,
      ref: "e1",
    });
    expect(guide.status).toBe("ok");
    const guidePath = guide.images?.[0]?.path ?? "";
    cleanupPaths.push(guidePath);
    const decGuide = decodePngRgba(new Uint8Array(await readFile(guidePath)));
    expect(decGuide.ok).toBe(true);
    if (decGuide.ok) {
      // CSS (20,15) scaled 2x -> device pixel (40,30) should carry Guide cyan #00D4FF.
      const idx = (30 * 200 + 40) * 4;
      expect([
        decGuide.rgba[idx],
        decGuide.rgba[idx + 1],
        decGuide.rgba[idx + 2],
      ]).toEqual([0, 212, 255]);
    }
  });

  test("sub-frame AX nodes fetch viewport bounds via DOM.getBoxModel instead of iframe (0,0)", async () => {
    const cdp: BrowserCdpSession = {
      async send(method, params) {
        if (method === "Page.getLayoutMetrics") {
          return {
            cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 },
          };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "root",
                role: { value: "RootWebArea" },
                name: { value: "Main" },
                frameId: "frame-main",
                childIds: ["sub-btn"],
              },
              {
                nodeId: "sub-btn",
                role: { value: "button" },
                name: { value: "Iframe Button" },
                backendDOMNodeId: 601,
                frameId: "frame-child",
              },
            ],
          };
        }
        if (method === "DOMSnapshot.captureSnapshot") {
          const strings = [
            "frame-main",
            "frame-child",
            "BUTTON",
            "block",
            "visible",
            "1",
          ];
          return {
            strings,
            documents: [
              {
                frameId: 0,
                nodes: { backendNodeId: [], nodeName: [], attributes: [] },
                layout: { nodeIndex: [], bounds: [], styles: [] },
              },
              {
                frameId: 1,
                nodes: {
                  backendNodeId: [601],
                  nodeName: [2],
                  attributes: [[]],
                },
                layout: {
                  nodeIndex: [0],
                  bounds: [[0, 0, 90, 30]], // iframe-local (0,0)
                  styles: [[3, 4, 5]],
                },
              },
            ],
          };
        }
        if (method === "DOM.getBoxModel" && params?.backendNodeId === 601) {
          // Real top-level viewport coordinates inside the page!
          return {
            model: { border: [320, 240, 410, 240, 410, 270, 320, 270] },
          };
        }
        return {};
      },
    };
    const page: SnapshotPage = {
      goto: async () => {},
      click: async () => {},
      fill: async () => {},
      press: async () => {},
      innerText: async () => "",
      title: async () => "Iframe Test",
      url: () => "https://iframe.example/",
      screenshot: async () => {},
      cdpSession: async () => cdp,
    };

    const snap = await captureBrowserSnapshot({
      page,
      refStore: new RefStore(),
      scopeKey: "iframe",
    });
    expect(snap.record.entries).toHaveLength(1);
    expect(snap.record.entries[0]?.bounds).toEqual({
      x: 320,
      y: 240,
      width: 90,
      height: 30,
    });
  });
});
