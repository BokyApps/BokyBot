import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BotId,
  DesktopBoxId,
  DeviceId,
  ToolCallId,
} from "@bokybot/protocol";
import {
  decodePngRgba,
  encodePngRgba,
  RefStore,
  type SnapshotId,
} from "../a11y/index.ts";
import { createRedactor } from "../redact.ts";
import type { ToolContext } from "../registry.ts";
import { runBrowserExtendedAction } from "./batch.ts";
import { adaptPage, type BrowserPage, browserTool } from "./browser.ts";
import {
  type BrowserCdpSession,
  captureBrowserSnapshot,
  resolveLiveRef,
  type SnapshotPage,
} from "./snapshot.ts";

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface FakeNodeSpec {
  nodeId: string;
  backendDOMNodeId: number;
  role: string;
  name: string;
  value?: string;
  bounds?: Bounds;
  display?: string;
  visibility?: string;
  opacity?: string;
  htmlType?: string;
  autocomplete?: string;
  ariaHidden?: string;
  disabled?: boolean;
  focused?: boolean;
  ignored?: boolean;
  detached?: boolean;
  postScrollBounds?: Bounds;
  options?: Array<{ value: string; label: string }>;
  innerText?: string;
}

const SAMPLE_PNG = (() => {
  const rgba = new Uint8Array(320 * 240 * 4);
  rgba.fill(235);
  return encodePngRgba(320, 240, rgba);
})();

const quad = (b: Bounds) => [
  b.x,
  b.y,
  b.x + b.width,
  b.y,
  b.x + b.width,
  b.y + b.height,
  b.x,
  b.y + b.height,
];

function createFakeEnv(initial: {
  url?: string;
  title?: string;
  nodes: FakeNodeSpec[];
  omitDomSnapshot?: boolean;
}) {
  let currentUrl = initial.url ?? "https://app.example/checkout";
  const currentTitle = initial.title ?? "Checkout";
  const viewport = { width: 1280, height: 800 };
  let nodes = initial.nodes;
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> =
    [];
  const scrolled = new Set<number>();

  const toAx = (n: FakeNodeSpec) => ({
    nodeId: n.nodeId,
    ignored: n.ignored ?? false,
    role: { value: n.role },
    name: { value: n.name },
    ...(n.value !== undefined ? { value: { value: n.value } } : {}),
    properties: [
      ...(n.disabled ? [{ name: "disabled", value: { value: true } }] : []),
      ...(n.focused ? [{ name: "focused", value: { value: true } }] : []),
    ],
    backendDOMNodeId: n.backendDOMNodeId,
  });

  const buildDomSnap = () => {
    const strings: string[] = [];
    const intern = (s: string) => {
      const i = strings.indexOf(s);
      return i >= 0 ? i : strings.push(s) - 1;
    };
    const backendNodeId: number[] = [];
    const nodeName: number[] = [];
    const attributes: number[][] = [];
    const nodeIndex: number[] = [];
    const bounds: number[][] = [];
    const styles: number[][] = [];
    nodes.forEach((n, idx) => {
      backendNodeId.push(n.backendDOMNodeId);
      nodeName.push(intern(n.role === "textbox" ? "INPUT" : "BUTTON"));
      const a: number[] = [];
      if (n.htmlType) a.push(intern("type"), intern(n.htmlType));
      if (n.autocomplete)
        a.push(intern("autocomplete"), intern(n.autocomplete));
      if (n.ariaHidden) a.push(intern("aria-hidden"), intern(n.ariaHidden));
      if (n.disabled) a.push(intern("disabled"), intern(""));
      attributes.push(a);
      if (n.bounds) {
        nodeIndex.push(idx);
        bounds.push([n.bounds.x, n.bounds.y, n.bounds.width, n.bounds.height]);
        styles.push([
          intern(n.display ?? "block"),
          intern(n.visibility ?? "visible"),
          intern(n.opacity ?? "1"),
        ]);
      }
    });
    return {
      strings,
      documents: [
        {
          scrollOffsetX: 0,
          scrollOffsetY: 0,
          nodes: { backendNodeId, nodeName, attributes },
          layout: { nodeIndex, bounds, styles },
        },
      ],
    };
  };

  const find = (id: unknown) =>
    nodes.find((n) => n.backendDOMNodeId === Number(id));

  const cdp: BrowserCdpSession = {
    async send(method, params) {
      cdpCalls.push({ method, ...(params ? { params } : {}) });
      if (method === "Page.getLayoutMetrics") {
        return {
          cssLayoutViewport: {
            clientWidth: viewport.width,
            clientHeight: viewport.height,
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "root",
              role: { value: "RootWebArea" },
              name: { value: currentTitle },
              childIds: nodes.map((n) => n.nodeId),
            },
            ...nodes.map(toAx),
          ],
        };
      }
      if (method === "DOMSnapshot.captureSnapshot") {
        if (initial.omitDomSnapshot) throw new Error("unsupported");
        return buildDomSnap();
      }
      if (method === "DOM.describeNode") {
        const f = find(params?.backendNodeId);
        if (!f || f.detached) throw new Error("Node not found");
        const attrs: string[] = [];
        if (f.htmlType) attrs.push("type", f.htmlType);
        if (f.autocomplete) attrs.push("autocomplete", f.autocomplete);
        if (f.ariaHidden) attrs.push("aria-hidden", f.ariaHidden);
        if (f.disabled) attrs.push("disabled", "");
        return { node: { nodeName: "INPUT", attributes: attrs } };
      }
      if (method === "Accessibility.getPartialAXTree") {
        const f = find(params?.backendNodeId);
        if (!f || f.detached) throw new Error("Node not found");
        return { nodes: [toAx(f)] };
      }
      if (method === "DOM.getBoxModel") {
        const f = find(params?.backendNodeId);
        if (!f || f.detached || !f.bounds) throw new Error("No box model");
        const b =
          scrolled.has(f.backendDOMNodeId) && f.postScrollBounds
            ? f.postScrollBounds
            : f.bounds;
        return { model: { border: quad(b) } };
      }
      if (method === "DOM.scrollIntoViewIfNeeded") {
        scrolled.add(Number(params?.backendNodeId));
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: `obj-${params?.backendNodeId}` } };
      }
      if (method === "Runtime.callFunctionOn") {
        const id = Number(String(params?.objectId ?? "").replace("obj-", ""));
        const f = find(id);
        if (
          String(params?.functionDeclaration ?? "").includes(
            "HTMLSelectElement",
          )
        ) {
          const t = (
            params?.arguments as Array<{ value: string }> | undefined
          )?.[0]?.value;
          return {
            result: {
              value: Boolean(
                f?.options?.some((o) => o.value === t || o.label === t),
              ),
            },
          };
        }
        return { result: { value: f?.innerText ?? f?.name ?? "" } };
      }
      return {};
    },
    async detach() {},
  };

  const page: SnapshotPage = {
    goto: async (u) => {
      currentUrl = u;
    },
    click: async () => {},
    fill: async () => {},
    press: async () => {},
    innerText: async () => "Body",
    title: async () => currentTitle,
    url: () => currentUrl,
    screenshot: async (o) => {
      await writeFile(o.path, SAMPLE_PNG);
    },
    cdpSession: async () => cdp,
    selectOption: async () => {},
    hover: async () => {},
    focus: async () => {},
    keyboardPress: async () => {},
    mouseWheel: async () => {},
    boundingBox: async () => ({ x: 40, y: 50, width: 120, height: 30 }),
    viewportSize: () => viewport,
  };

  const makeCtx = (signal = new AbortController().signal): ToolContext => ({
    callId: `call_s_${Math.random().toString(36).slice(2, 8)}` as ToolCallId,
    deviceId: "dev_test0001" as DeviceId,
    risk: "exec",
    bot: "bot_test0001" as BotId,
    signal,
    progress: () => {},
    registerSecret: () => {},
    registerDigits: () => {},
  });

  return {
    page,
    cdp,
    cdpCalls,
    makeCtx,
    setUrl: (u: string) => {
      currentUrl = u;
    },
    setNodes: (next: FakeNodeSpec[]) => {
      nodes = next;
    },
  };
}

const mkNode = (
  backendDOMNodeId: number,
  role: string,
  name: string,
  extra: Partial<FakeNodeSpec> = {},
): FakeNodeSpec => ({
  nodeId: `n${backendDOMNodeId}`,
  backendDOMNodeId,
  role,
  name,
  bounds: { x: 20, y: 20, width: 100, height: 32 },
  ...extra,
});

const cleanupPaths: string[] = [];
afterEach(async () => {
  for (const p of cleanupPaths.splice(0)) {
    await rm(p, { force: true }).catch(() => {});
  }
});

describe("CDP AXTree snapshots & sanitization", () => {
  test("extracts numbered refs out-of-page without Runtime.evaluate", async () => {
    const env = createFakeEnv({
      nodes: [
        {
          nodeId: "n1",
          backendDOMNodeId: 101,
          role: "textbox",
          name: "Email",
          value: "alice@example.com",
          bounds: { x: 20, y: 30, width: 200, height: 32 },
        },
        {
          nodeId: "n2",
          backendDOMNodeId: 102,
          role: "button",
          name: "Continue",
          bounds: { x: 20, y: 80, width: 100, height: 36 },
        },
      ],
    });
    const res = await captureBrowserSnapshot({
      page: env.page,
      refStore: new RefStore(),
      scopeKey: "browser:bot_1:default",
    });

    expect(res.record.snapshotId).toBe("s1");
    expect(res.record.entries).toHaveLength(2);
    expect(res.text).toContain(
      '[e1] textbox "Email" value="alice@example.com"',
    );
    expect(res.text).toContain('[e2] button "Continue"');
    expect(
      env.cdpCalls.some((c) => c.method === "Accessibility.getFullAXTree"),
    ).toBe(true);
    expect(
      env.cdpCalls.some((c) => c.method === "DOMSnapshot.captureSnapshot"),
    ).toBe(true);
    expect(env.cdpCalls.some((c) => c.method === "Runtime.evaluate")).toBe(
      false,
    );
  });

  test("redacts password, OTP, and CC input values before RefStore and formatting", async () => {
    const env = createFakeEnv({
      nodes: [
        mkNode(201, "textbox", "Password", {
          htmlType: "password",
          value: "SuperSecretPass!99",
        }),
        mkNode(202, "password text", "Confirm", { value: "SecondSecret!88" }),
        mkNode(203, "textbox", "Card", {
          autocomplete: "cc-number",
          value: "4111-1111-1111-4242",
        }),
        mkNode(204, "textbox", "CVC", { autocomplete: "cc-csc", value: "987" }),
        mkNode(205, "textbox", "OTP", {
          autocomplete: "one-time-code",
          value: "654321",
        }),
      ],
    });
    const res = await captureBrowserSnapshot({
      page: env.page,
      refStore: new RefStore(),
      scopeKey: "browser:bot_1:default",
    });

    for (const secret of [
      "SuperSecretPass!99",
      "SecondSecret!88",
      "4111-1111-1111-4242",
      "987",
      "654321",
    ]) {
      expect(res.text).not.toContain(secret);
      expect(JSON.stringify(res.record)).not.toContain(secret);
    }
    expect(
      res.record.entries.every(
        (e) => e.isPassword && e.displayValue === undefined,
      ),
    ).toBe(true);
    expect(res.text).toContain("password, value redacted");
  });

  test("applies node Redactor to non-password text and page title", async () => {
    const token = "tok_secret_value_123456";
    const redactor = createRedactor([token]);
    const env = createFakeEnv({
      title: `Dashboard ${token}`,
      nodes: [
        {
          nodeId: "n1",
          backendDOMNodeId: 210,
          role: "textbox",
          name: `API Key ${token}`,
          value: `Bearer ${token}`,
          bounds: { x: 10, y: 10, width: 200, height: 30 },
        },
      ],
    });
    const res = await captureBrowserSnapshot({
      page: env.page,
      refStore: new RefStore(),
      scopeKey: "browser:bot_1:default",
      redact: (s) => redactor.redact(s),
    });

    expect(res.text).not.toContain(token);
    expect(JSON.stringify(res.record)).not.toContain(token);
    expect(res.text).toContain("[redacted]");
  });

  test("filters CSS-hidden, aria-hidden, zero-area, and off-viewport VPI traps", async () => {
    const b = (y: number, x = 50, width = 100) => ({ x, y, width, height: 36 });
    const env = createFakeEnv({
      nodes: [
        mkNode(301, "button", "Real Button", { bounds: b(50) }),
        mkNode(302, "button", "DispNone", { display: "none", bounds: b(100) }),
        mkNode(303, "button", "VisHid", {
          visibility: "hidden",
          bounds: b(150),
        }),
        mkNode(304, "button", "Opacity0", { opacity: "0", bounds: b(200) }),
        mkNode(305, "button", "AriaHid", {
          ariaHidden: "true",
          bounds: b(250),
        }),
        mkNode(306, "button", "ZeroArea", { bounds: b(300, 50, 0) }),
        mkNode(307, "button", "Offscreen", { bounds: b(10, -500) }),
      ],
    });
    const res = await captureBrowserSnapshot({
      page: env.page,
      refStore: new RefStore(),
      scopeKey: "browser:bot_1:default",
    });

    expect(res.record.entries).toHaveLength(1);
    expect(res.record.entries[0]?.name).toBe("Real Button");
  });

  test("falls back to DOM.describeNode and DOM.getBoxModel when DOMSnapshot is absent", async () => {
    const env = createFakeEnv({
      omitDomSnapshot: true,
      nodes: [
        {
          nodeId: "n1",
          backendDOMNodeId: 401,
          role: "button",
          name: "Save",
          bounds: { x: 10, y: 20, width: 80, height: 30 },
        },
      ],
    });
    const res = await captureBrowserSnapshot({
      page: env.page,
      refStore: new RefStore(),
      scopeKey: "browser:bot_1:default",
    });
    expect(res.record.entries[0]?.bounds).toEqual({
      x: 10,
      y: 20,
      width: 80,
      height: 30,
    });
  });
});

describe("Live pre-action ref re-verification", () => {
  test("blocks cross-origin redirect with origin_mismatch", async () => {
    const env = createFakeEnv({
      url: "https://shop.example/cart",
      nodes: [
        {
          nodeId: "n1",
          backendDOMNodeId: 501,
          role: "button",
          name: "Pay",
          bounds: { x: 100, y: 100, width: 80, height: 32 },
        },
      ],
    });
    const refStore = new RefStore();
    await captureBrowserSnapshot({
      page: env.page,
      refStore,
      scopeKey: "browser:bot_1:default",
    });

    env.setUrl("https://evil.attacker/phish");
    const live = await resolveLiveRef({
      page: env.page,
      cdp: env.cdp,
      refStore,
      scopeKey: "browser:bot_1:default",
      ref: "e1",
    });
    expect(live.ok).toBe(false);
    if (!live.ok) expect(live.code).toBe("origin_mismatch");
  });

  test("scrolls into view and clicks fresh post-scroll live bounds, never stale cached coords", async () => {
    const env = createFakeEnv({
      nodes: [
        {
          nodeId: "n1",
          backendDOMNodeId: 502,
          role: "button",
          name: "Submit",
          bounds: { x: 10, y: 10, width: 80, height: 20 },
          postScrollBounds: { x: 200, y: 300, width: 80, height: 40 },
        },
      ],
    });
    const refStore = new RefStore();
    await captureBrowserSnapshot({
      page: env.page,
      refStore,
      scopeKey: "browser:bot_1:default",
    });

    const out = await runBrowserExtendedAction(
      browserTool.params.parse({ action: "click", ref: "e1" }),
      {
        page: env.page,
        ctx: env.makeCtx(),
        refStore,
        scopeKey: "browser:bot_1:default",
        actionTimeoutMs: 5_000,
      },
    );
    expect(out.status).toBe("ok");
    expect(
      env.cdpCalls.find((c) => c.method === "DOM.scrollIntoViewIfNeeded")
        ?.params,
    ).toEqual({ backendNodeId: 502 });
    const press = env.cdpCalls.find(
      (c) =>
        c.method === "Input.dispatchMouseEvent" &&
        c.params?.type === "mousePressed",
    );
    expect(press?.params?.x).toBe(240);
    expect(press?.params?.y).toBe(320);
  });

  test("fails closed with stale_ref when live node becomes disabled or renamed", async () => {
    const env = createFakeEnv({
      nodes: [
        {
          nodeId: "n1",
          backendDOMNodeId: 503,
          role: "button",
          name: "Confirm",
          bounds: { x: 100, y: 100, width: 80, height: 32 },
        },
      ],
    });
    const refStore = new RefStore();
    await captureBrowserSnapshot({
      page: env.page,
      refStore,
      scopeKey: "browser:bot_1:default",
    });

    env.setNodes([
      {
        nodeId: "n1",
        backendDOMNodeId: 503,
        role: "button",
        name: "Delete Account",
        bounds: { x: 100, y: 100, width: 80, height: 32 },
      },
    ]);
    const r1 = await resolveLiveRef({
      page: env.page,
      cdp: env.cdp,
      refStore,
      scopeKey: "browser:bot_1:default",
      ref: "e1",
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.code).toBe("stale_ref");
      expect(r1.message).toContain("take a fresh snapshot");
    }

    env.setNodes([
      {
        nodeId: "n1",
        backendDOMNodeId: 503,
        role: "button",
        name: "Confirm",
        disabled: true,
        bounds: { x: 100, y: 100, width: 80, height: 32 },
      },
    ]);
    const r2 = await resolveLiveRef({
      page: env.page,
      cdp: env.cdp,
      refStore,
      scopeKey: "browser:bot_1:default",
      ref: "e1",
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe("stale_ref");
  });

  test("recovers from same-origin SPA re-render within 160px drift, fails closed beyond 160px", async () => {
    const env = createFakeEnv({
      nodes: [
        {
          nodeId: "n1",
          backendDOMNodeId: 601,
          role: "button",
          name: "Save Changes",
          bounds: { x: 100, y: 100, width: 100, height: 36 },
        },
      ],
    });
    const refStore = new RefStore();
    await captureBrowserSnapshot({
      page: env.page,
      refStore,
      scopeKey: "browser:bot_1:default",
    });

    env.setNodes([
      {
        nodeId: "n1-re",
        backendDOMNodeId: 699,
        role: "button",
        name: "Save Changes",
        bounds: { x: 140, y: 100, width: 100, height: 36 },
      },
    ]);
    const okRes = await resolveLiveRef({
      page: env.page,
      cdp: env.cdp,
      refStore,
      scopeKey: "browser:bot_1:default",
      ref: "e1",
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.backendDOMNodeId).toBe(699);

    env.setNodes([
      {
        nodeId: "n1-far",
        backendDOMNodeId: 799,
        role: "button",
        name: "Save Changes",
        bounds: { x: 400, y: 100, width: 100, height: 36 },
      },
    ]);
    const badRes = await resolveLiveRef({
      page: env.page,
      cdp: env.cdp,
      refStore,
      scopeKey: "browser:bot_1:default",
      ref: "e1",
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.code).toBe("stale_ref");
      expect(badRes.message).toBe(
        "that element changed or is no longer visible; take a fresh snapshot",
      );
    }
  });

  test("rejects mismatched snapshotId epoch pin with stale_snapshot", async () => {
    const env = createFakeEnv({
      nodes: [
        {
          nodeId: "n1",
          backendDOMNodeId: 701,
          role: "button",
          name: "Next",
          bounds: { x: 10, y: 10, width: 80, height: 30 },
        },
      ],
    });
    const refStore = new RefStore();
    const s1 = await captureBrowserSnapshot({
      page: env.page,
      refStore,
      scopeKey: "browser:bot_1:default",
    });
    await captureBrowserSnapshot({
      page: env.page,
      refStore,
      scopeKey: "browser:bot_1:default",
    });

    const stale = await resolveLiveRef({
      page: env.page,
      cdp: env.cdp,
      refStore,
      scopeKey: "browser:bot_1:default",
      ref: "e1",
      snapshotId: s1.record.snapshotId as SnapshotId,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe("stale_snapshot");
  });
});

describe("Guide, annotated screenshots, and semantic actions", () => {
  test("guide verifies target read-only with 0600 PNG and ZERO input events", async () => {
    const env = createFakeEnv({
      nodes: [
        {
          nodeId: "n1",
          backendDOMNodeId: 801,
          role: "button",
          name: "Place Order",
          bounds: { x: 60, y: 80, width: 120, height: 36 },
        },
      ],
    });
    const refStore = new RefStore();
    await captureBrowserSnapshot({
      page: env.page,
      refStore,
      scopeKey: "browser:bot_1:default",
    });
    env.cdpCalls.length = 0;

    const out = await runBrowserExtendedAction(
      browserTool.params.parse({ action: "guide", ref: "e1" }),
      {
        page: env.page,
        ctx: env.makeCtx(),
        refStore,
        scopeKey: "browser:bot_1:default",
        actionTimeoutMs: 5_000,
      },
    );
    expect(out.status).toBe("ok");
    expect(out.output).toContain('[e1] button "Place Order"');
    const file = out.images?.[0]?.path ?? "";
    cleanupPaths.push(file);

    expect(decodePngRgba(new Uint8Array(await readFile(file))).ok).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(
      env.cdpCalls.some(
        (c) => c.method.startsWith("Input.") || c.method === "DOM.focus",
      ),
    ).toBe(false);
  });

  test("screenshot with annotate:true overlays SoM badges and 200px grid fallback on 0 refs", async () => {
    const env = createFakeEnv({
      nodes: [
        {
          nodeId: "n1",
          backendDOMNodeId: 810,
          role: "button",
          name: "Search",
          bounds: { x: 40, y: 40, width: 90, height: 32 },
        },
      ],
    });
    const refStore = new RefStore();
    const ext = {
      page: env.page,
      ctx: env.makeCtx(),
      refStore,
      scopeKey: "browser:bot_1:default",
      actionTimeoutMs: 5_000,
    };

    const somOut = await runBrowserExtendedAction(
      browserTool.params.parse({ action: "screenshot", annotate: true }),
      ext,
    );
    expect(somOut.status).toBe("ok");
    expect(somOut.output).toContain("1 SoM badges");
    const somFile = somOut.images?.[0]?.path ?? "";
    cleanupPaths.push(somFile);
    expect(statSync(somFile).mode & 0o777).toBe(0o600);
    expect(decodePngRgba(new Uint8Array(await readFile(somFile))).ok).toBe(
      true,
    );

    env.setNodes([]);
    const gridOut = await runBrowserExtendedAction(
      browserTool.params.parse({ action: "screenshot", annotate: true }),
      { ...ext, ctx: env.makeCtx() },
    );
    expect(gridOut.status).toBe("ok");
    expect(gridOut.output).toContain("200px coordinate grid fallback");
    const gridFile = gridOut.images?.[0]?.path ?? "";
    cleanupPaths.push(gridFile);
    expect(statSync(gridFile).mode & 0o777).toBe(0o600);
  });

  test("semantic actions select, hover, focus, press, scroll, wait, and extract work on refs", async () => {
    const env = createFakeEnv({
      nodes: [
        {
          nodeId: "sel",
          backendDOMNodeId: 901,
          role: "combobox",
          name: "Country",
          bounds: { x: 20, y: 20, width: 120, height: 30 },
          options: [{ value: "US", label: "United States" }],
        },
        {
          nodeId: "btn",
          backendDOMNodeId: 902,
          role: "button",
          name: "Help",
          innerText: "Help text here",
          bounds: { x: 20, y: 70, width: 80, height: 30 },
        },
        {
          nodeId: "pw",
          backendDOMNodeId: 903,
          role: "textbox",
          name: "Secret",
          htmlType: "password",
          innerText: "never-leak",
          bounds: { x: 20, y: 120, width: 120, height: 30 },
        },
      ],
    });
    const refStore = new RefStore();
    const scopeKey = "browser-box:dsb_1" as `browser-box:${DesktopBoxId}`;
    await captureBrowserSnapshot({ page: env.page, refStore, scopeKey });
    const ext = {
      page: env.page,
      ctx: env.makeCtx(),
      refStore,
      scopeKey,
      actionTimeoutMs: 5_000,
    };

    for (const args of [
      { action: "select", ref: "e1", value: "United States" },
      { action: "hover", ref: "e2" },
      { action: "focus", ref: "e2" },
      { action: "press", ref: "e2", key: "Control+a" },
      { action: "scroll", ref: "e2", direction: "down", amount: 2 },
      { action: "wait", waitMs: 50 },
    ]) {
      expect(
        (await runBrowserExtendedAction(browserTool.params.parse(args), ext))
          .status,
      ).toBe("ok");
    }
    expect(
      (
        await runBrowserExtendedAction(
          browserTool.params.parse({ action: "extract", ref: "e2" }),
          ext,
        )
      ).output,
    ).toBe("Help text here");
    const pwOut = await runBrowserExtendedAction(
      browserTool.params.parse({ action: "extract", ref: "e3" }),
      ext,
    );
    expect(pwOut.output).toBe("[password value redacted]");
    expect(pwOut.output).not.toContain("never-leak");
  });
});

// Fast loopback Chromium smoke test (gracefully skipped when no Chromium binary exists).
const browserAvailable = await (async () => {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true });
    await browser.close();
    return true;
  } catch {
    return false;
  }
})();

const smokeDir = mkdtempSync(join(tmpdir(), "boky-cu-smoke-"));
afterAll(() => rmSync(smokeDir, { recursive: true, force: true }));

describe.skipIf(!browserAvailable)(
  "Loopback headless Chromium CDP smoke test",
  () => {
    test("real CDP snapshot, ref click/select, password redaction, and read-only guide", async () => {
      const html = `<!doctype html><html><head><title>Smoke</title></head><body>
      <label for="user">Username</label><input id="user" value="bob">
      <label for="pw">Password</label><input id="pw" type="password" value="TOP_SECRET_999">
      <label for="role">Role</label><select id="role"><option value="a">Alpha</option><option value="b">Beta</option></select>
      <button id="go" type="button" onclick="document.getElementById('res').textContent = document.getElementById('user').value + ':' + document.getElementById('role').value">Go</button>
      <button style="opacity:0">Hidden Trap</button>
      <output id="res">idle</output>
    </body></html>`;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          new Response(html, { headers: { "content-type": "text/html" } }),
      });
      const { chromium } = await import("playwright");
      const browser = await chromium.launch({ headless: true });
      try {
        const rawPage = await (
          await browser.newContext({ viewport: { width: 800, height: 600 } })
        ).newPage();
        await rawPage.goto(`http://127.0.0.1:${server.port}/`);
        const page: BrowserPage = adaptPage(rawPage);
        const refStore = new RefStore();
        const scopeKey = "browser:bot_smoke:default";
        const snap = await captureBrowserSnapshot({ page, refStore, scopeKey });
        expect(snap.text).not.toContain("TOP_SECRET_999");
        expect(snap.text).not.toContain("Hidden Trap");
        expect(snap.text).toContain("password, value redacted");

        const selectRef = snap.record.entries.find(
          (e) => e.role === "combobox",
        )?.ref;
        const goRef = snap.record.entries.find((e) => e.name === "Go")?.ref;
        const ext = {
          page,
          ctx: {
            callId: "call_smoke_1" as ToolCallId,
            deviceId: "dev_smoke" as DeviceId,
            risk: "exec" as const,
            bot: "bot_smoke" as BotId,
            signal: new AbortController().signal,
            progress: () => {},
            registerSecret: () => {},
            registerDigits: () => {},
          },
          refStore,
          scopeKey,
          actionTimeoutMs: 10_000,
        };
        const guideRes = await runBrowserExtendedAction(
          browserTool.params.parse({ action: "guide", ref: goRef }),
          ext,
        );
        expect(guideRes.status).toBe("ok");
        if (guideRes.images?.[0]?.path)
          cleanupPaths.push(guideRes.images[0].path);
        expect(await rawPage.locator("#res").innerText()).toBe("idle");

        expect(
          (
            await runBrowserExtendedAction(
              browserTool.params.parse({
                action: "select",
                ref: selectRef,
                value: "Beta",
              }),
              ext,
            )
          ).status,
        ).toBe("ok");
        expect(
          (
            await runBrowserExtendedAction(
              browserTool.params.parse({ action: "click", ref: goRef }),
              ext,
            )
          ).status,
        ).toBe("ok");
        expect(await rawPage.locator("#res").innerText()).toBe("bob:b");
      } finally {
        await browser.close();
        server.stop(true);
      }
    }, 30_000);
  },
);
