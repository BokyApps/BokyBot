import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { createRedactor } from "../redact.ts";
import {
  type A11yNode,
  ATSPI_ROLE_PASSWORD_TEXT,
  annotatePng,
  cleanA11yText,
  computeFrameLumaDigest,
  decodePngRgba,
  diffFrameLuma,
  diffSnapshots,
  downscalePng,
  encodePngRgba,
  formatSnapshot,
  InvokeModeSchema,
  isInteractiveRole,
  isPasswordInput,
  isVisibleBounds,
  LUMA_GRID_SIZE,
  MAX_REFS_HARD,
  matchLiveNode,
  normalizeRole,
  RefIdSchema,
  RefStore,
  SnapshotIdSchema,
  sanitizeNode,
} from "./index.ts";

// --- Synthetic PNG test builder (supports color types 0,2,3,4,6 and filters 0..4) ---

const PNG_SIG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const TEST_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function testCrc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c =
      (TEST_CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function u32be(n: number): Uint8Array {
  return new Uint8Array([
    (n >>> 24) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 8) & 0xff,
    n & 0xff,
  ]);
}

function buildChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  out.set(u32be(data.length), 0);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  out.set(u32be(testCrc32(out, 4, 8 + data.length)), 8 + data.length);
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function makeSyntheticPng(opts: {
  width: number;
  height: number;
  colorType: 0 | 2 | 3 | 4 | 6;
  rawPixelBytes: Uint8Array;
  filterMode?: 0 | 1 | 2 | 3 | 4;
  bitDepth?: number;
  interlace?: number;
  plte?: Uint8Array;
  trns?: Uint8Array;
  splitIdat?: boolean;
}): Uint8Array {
  const { width, height, colorType, rawPixelBytes } = opts;
  const bpp =
    colorType === 0 || colorType === 3
      ? 1
      : colorType === 2
        ? 3
        : colorType === 4
          ? 2
          : 4;
  const stride = width * bpp;
  const filterMode = opts.filterMode ?? 0;

  const filtered = new Uint8Array(height * (1 + stride));
  let pos = 0;
  for (let y = 0; y < height; y++) {
    filtered[pos++] = filterMode;
    const row = rawPixelBytes.subarray(y * stride, (y + 1) * stride);
    const prev =
      y > 0
        ? rawPixelBytes.subarray((y - 1) * stride, y * stride)
        : new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const cur = row[x] as number;
      const left = x >= bpp ? (row[x - bpp] as number) : 0;
      const up = prev[x] as number;
      const upLeft = x >= bpp ? (prev[x - bpp] as number) : 0;
      switch (filterMode) {
        case 0:
          filtered[pos++] = cur;
          break;
        case 1:
          filtered[pos++] = (cur - left) & 0xff;
          break;
        case 2:
          filtered[pos++] = (cur - up) & 0xff;
          break;
        case 3:
          filtered[pos++] = (cur - ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          filtered[pos++] = (cur - paeth(left, up, upLeft)) & 0xff;
          break;
      }
    }
  }

  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(width), 0);
  ihdr.set(u32be(height), 4);
  ihdr[8] = opts.bitDepth ?? 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = opts.interlace ?? 0;

  const deflated = deflateSync(filtered);
  const chunks: Uint8Array[] = [PNG_SIG, buildChunk("IHDR", ihdr)];
  if (opts.plte !== undefined) chunks.push(buildChunk("PLTE", opts.plte));
  if (opts.trns !== undefined) chunks.push(buildChunk("tRNS", opts.trns));
  if (opts.splitIdat && deflated.length > 4) {
    const mid = Math.floor(deflated.length / 2);
    chunks.push(buildChunk("IDAT", deflated.subarray(0, mid)));
    chunks.push(buildChunk("IDAT", deflated.subarray(mid)));
  } else {
    chunks.push(buildChunk("IDAT", deflated));
  }
  chunks.push(buildChunk("IEND", new Uint8Array(0)));
  return concatBytes(chunks);
}

function makeSolidRgbaPng(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return encodePngRgba(width, height, rgba);
}

// --- Tests ---

describe("a11y/types schemas", () => {
  test("validates RefId, SnapshotId, and InvokeMode schemas", () => {
    expect(RefIdSchema.safeParse("e1").success).toBe(true);
    expect(RefIdSchema.safeParse("e9999").success).toBe(true);
    expect(RefIdSchema.safeParse("e0").success).toBe(false);
    expect(RefIdSchema.safeParse("e10000").success).toBe(false);
    expect(RefIdSchema.safeParse("w1").success).toBe(false);

    expect(SnapshotIdSchema.safeParse("s1").success).toBe(true);
    expect(SnapshotIdSchema.safeParse("s999999").success).toBe(true);
    expect(SnapshotIdSchema.safeParse("s0").success).toBe(false);
    expect(SnapshotIdSchema.safeParse("s1000000").success).toBe(false);

    expect(InvokeModeSchema.parse("auto")).toBe("auto");
    expect(InvokeModeSchema.parse("semantic")).toBe("semantic");
    expect(InvokeModeSchema.parse("pointer")).toBe("pointer");
    expect(InvokeModeSchema.safeParse("invalid").success).toBe(false);
  });
});

describe("a11y/sanitize", () => {
  test("normalizes ARIA, AT-SPI2, and UIA roles", () => {
    expect(normalizeRole("Push Button")).toBe("button");
    expect(normalizeRole("PUSH_BUTTON")).toBe("button");
    expect(normalizeRole("Password Text")).toBe("password_text");
    expect(normalizeRole("check box")).toBe("checkbox");
    expect(normalizeRole("Combo Box")).toBe("combobox");
    expect(normalizeRole("Page Tab")).toBe("tab");
    expect(normalizeRole("Menu Item")).toBe("menuitem");
    expect(normalizeRole("Radio Button")).toBe("radio");
    expect(normalizeRole("entry")).toBe("textbox");
    expect(normalizeRole("Edit")).toBe("textbox");
    expect(normalizeRole("text field")).toBe("textbox");

    expect(isInteractiveRole("Push Button")).toBe(true);
    expect(isInteractiveRole("password_text")).toBe(true);
    expect(isInteractiveRole("heading")).toBe(false);
    expect(isInteractiveRole("text")).toBe(false);
  });

  test("detects password, OTP, and card fields across all signals", () => {
    expect(ATSPI_ROLE_PASSWORD_TEXT).toBe(40);
    expect(isPasswordInput({ isPassword: true })).toBe(true);
    expect(isPasswordInput({ atspiRoleId: ATSPI_ROLE_PASSWORD_TEXT })).toBe(
      true,
    );
    expect(isPasswordInput({ atspiRoleId: 42 })).toBe(false);
    expect(isPasswordInput({ role: "Password Text" })).toBe(true);
    expect(isPasswordInput({ htmlType: "PASSWORD" })).toBe(true);
    expect(isPasswordInput({ autocomplete: "current-password" })).toBe(true);
    expect(isPasswordInput({ autocomplete: "new-password" })).toBe(true);
    expect(isPasswordInput({ autocomplete: "one-time-code" })).toBe(true);
    expect(isPasswordInput({ autocomplete: "section-billing cc-csc" })).toBe(
      true,
    );
    expect(isPasswordInput({ autocomplete: "cc-number" })).toBe(true);
    expect(isPasswordInput({ autocomplete: "cc-exp-month" })).toBe(true);

    expect(
      isPasswordInput({
        role: "textbox",
        htmlType: "email",
        autocomplete: "username",
      }),
    ).toBe(false);
  });

  test("strips bidi overrides, Unicode tags, control chars, and collapses whitespace", () => {
    const spoofed =
      "Sign\u202E In\u{E0041}\u{E0042}\u200B\uFEFF\u0007\n\tNow\u0085!";
    expect(cleanA11yText(spoofed, 100)).toBe("Sign In Now!");

    // Variation selector smuggling is stripped too.
    expect(cleanA11yText("Ok\uFE00\uFE0F\uFE0F", 20)).toBe("Ok");

    // Truncation adds ellipsis cleanly and respects maxChars.
    const truncated = cleanA11yText("abcdefghij", 6);
    expect(truncated).toBe("abcde…");
    expect(truncated.length).toBeLessThanOrEqual(6);

    // Never splits a UTF-16 surrogate pair at the truncation boundary.
    const withEmoji = cleanA11yText("Hi 😀 world", 5);
    expect(withEmoji.endsWith("…")).toBe(true);
    expect(withEmoji.length).toBeLessThanOrEqual(5);
  });

  test("drops hidden, over-depth, zero-area, and off-screen VPI trap nodes", () => {
    const vp = { width: 1280, height: 800 };
    expect(isVisibleBounds(undefined, vp)).toBe(false);
    expect(isVisibleBounds({ x: 0, y: 0, width: 0, height: 20 }, vp)).toBe(
      false,
    );
    expect(
      isVisibleBounds({ x: -9999, y: 10, width: 100, height: 30 }, vp),
    ).toBe(false);
    expect(isVisibleBounds({ x: 1280, y: 10, width: 50, height: 30 }, vp)).toBe(
      false,
    );
    expect(isVisibleBounds({ x: -10, y: 10, width: 50, height: 30 }, vp)).toBe(
      true,
    );
    expect(
      isVisibleBounds({ x: Number.NaN, y: 0, width: 10, height: 10 }, vp),
    ).toBe(false);

    const base: A11yNode = {
      role: "button",
      name: "Submit",
      bounds: { x: 10, y: 10, width: 80, height: 30 },
      source: "ax",
    };

    expect(sanitizeNode({ ...base, hidden: true })).toBeNull();
    expect(sanitizeNode({ ...base, depth: 12 }, { maxDepth: 10 })).toBeNull();
    expect(
      sanitizeNode(
        { ...base, bounds: { x: -9999, y: 0, width: 100, height: 30 } },
        { viewport: vp },
      ),
    ).toBeNull();
    expect(
      sanitizeNode(
        { ...base, role: "heading", name: "Title" },
        { interactiveOnly: true },
      ),
    ).toBeNull();
  });

  test("strips password values completely and applies redactor to non-password text", () => {
    const secret = "s3cr3t-token-987654";
    const redactor = createRedactor([secret]);

    const pw = sanitizeNode(
      {
        role: "Password Text",
        name: "Password",
        value: "Hunter2!",
        source: "atspi",
      },
      { redact: redactor.redact },
    );
    expect(pw).not.toBeNull();
    expect(pw?.isPassword).toBe(true);
    expect(pw?.value).toBeUndefined();
    expect("value" in (pw as A11yNode)).toBe(false);

    const normal = sanitizeNode(
      {
        role: "textbox",
        name: `Token ${secret}`,
        value: `Bearer ${secret}`,
        source: "ax",
      },
      { redact: redactor.redact },
    );
    expect(normal?.name).toBe("Token [redacted]");
    expect(normal?.value).toBe("Bearer [redacted]");
  });
});

describe("a11y/ref-store", () => {
  test("assigns monotonic snapshotIds, sequential refs, nthOfRoleName, and strips password values", () => {
    let clock = 1000;
    const store = new RefStore({ now: () => clock });
    const nodes: A11yNode[] = [
      {
        role: "push button",
        name: "Delete",
        bounds: { x: 10, y: 10, width: 60, height: 24 },
        source: "ax",
      },
      {
        role: "button",
        name: "Delete",
        bounds: { x: 10, y: 50, width: 60, height: 24 },
        source: "ax",
      },
      {
        role: "password_text",
        name: "Secret",
        value: "NeverStoreThis!",
        source: "ax",
      },
    ];

    const s1 = store.putSnapshot({
      scopeKey: "tab-1",
      scopeOrigin: "https://example.com",
      nodes,
    });
    expect(s1.snapshotId).toBe("s1");
    expect(s1.entries.map((e) => e.ref)).toEqual(["e1", "e2", "e3"]);
    expect(s1.entries[0]?.nthOfRoleName).toBe(0);
    expect(s1.entries[1]?.nthOfRoleName).toBe(1);
    expect(s1.entries[2]?.isPassword).toBe(true);
    expect(s1.entries[2]?.displayValue).toBeUndefined();
    expect(JSON.stringify(s1)).not.toContain("NeverStoreThis!");

    clock += 500;
    const s2 = store.putSnapshot({
      scopeKey: "tab-1",
      scopeOrigin: "https://example.com",
      nodes: [nodes[0] as A11yNode],
    });
    expect(s2.snapshotId).toBe("s2");
    expect(store.getLatest("tab-1")?.snapshotId).toBe("s2");
    expect(store.getPrevious("tab-1")?.snapshotId).toBe("s1");
  });

  test("enforces maxRefs cap and records truncatedCount", () => {
    const store = new RefStore();
    const many: A11yNode[] = Array.from(
      { length: MAX_REFS_HARD + 20 },
      (_, i) => ({
        role: "button",
        name: `Btn ${i}`,
        source: "ax" as const,
      }),
    );
    const rec = store.putSnapshot({
      scopeKey: "big",
      nodes: many,
      maxRefs: 9999,
    });
    expect(rec.entries.length).toBe(MAX_REFS_HARD);
    expect(rec.truncatedCount).toBe(20);
  });

  test("enforces LRU eviction, TTL expiration, snapshotId pinning, and origin_mismatch", () => {
    let clock = 10_000;
    const store = new RefStore({ maxScopes: 2, ttlMs: 5000, now: () => clock });
    const node: A11yNode = { role: "button", name: "Go", source: "ax" };

    store.putSnapshot({
      scopeKey: "a",
      scopeOrigin: "https://a.example",
      nodes: [node],
    });
    store.putSnapshot({
      scopeKey: "b",
      scopeOrigin: "https://b.example",
      nodes: [node],
    });
    // Touch scope "a" so "b" becomes least recently used.
    expect(
      store.resolveRef("a", "e1", {
        snapshotId: "s1",
        currentOrigin: "https://a.example",
      }).ok,
    ).toBe(true);

    // Adding "c" evicts "b", keeping "a" and "c".
    store.putSnapshot({
      scopeKey: "c",
      scopeOrigin: "https://c.example",
      nodes: [node],
    });
    expect(store.getLatest("b")).toBeUndefined();
    expect(store.getLatest("a")).toBeDefined();
    expect(store.getLatest("c")).toBeDefined();

    // Cross-origin redirect must fail closed.
    const badOrigin = store.resolveRef("a", "e1", {
      currentOrigin: "https://evil.example",
    });
    expect(badOrigin.ok).toBe(false);
    if (!badOrigin.ok) expect(badOrigin.code).toBe("origin_mismatch");

    // Stale snapshotId pinning.
    store.putSnapshot({
      scopeKey: "a",
      scopeOrigin: "https://a.example",
      nodes: [node],
    });
    const stale = store.resolveRef("a", "e1", { snapshotId: "s1" });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe("stale_snapshot");

    // TTL expiry returns expired_ref.
    clock += 6000;
    const expired = store.resolveRef("a", "e1");
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe("expired_ref");

    store.clear();
    expect(store.getLatest("c")).toBeUndefined();
  });

  test("matchLiveNode recovers SPA re-renders within 160px and fails closed otherwise", () => {
    const store = new RefStore();
    const rec = store.putSnapshot({
      scopeKey: "spa",
      nodes: [
        {
          role: "button",
          name: "Save",
          bounds: { x: 100, y: 100, width: 80, height: 30 },
          backendHandle: { kind: "cdp", backendDOMNodeId: 42 },
          windowApp: "Browser",
          source: "ax",
        },
      ],
    });
    const entry = rec.entries[0];
    expect(entry).toBeDefined();
    if (entry === undefined) return;

    // 1. Exact backendHandle match succeeds even if moved.
    const exact = matchLiveNode(entry, [
      {
        role: "button",
        name: "Save",
        bounds: { x: 400, y: 400, width: 80, height: 30 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 42 },
        source: "ax",
      },
    ]);
    expect(exact.ok).toBe(true);

    // 2. SPA re-render (new DOM node ID) within 160px center drift recovers cleanly.
    const recovered = store.matchLiveNode(entry, [
      {
        role: "button",
        name: "Save",
        bounds: { x: 180, y: 160, width: 80, height: 30 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 99 },
        windowApp: "Browser",
        source: "ax",
      },
    ]);
    expect(recovered.ok).toBe(true);

    // 3. Drifted > 160px fails closed with stale_ref.
    const tooFar = matchLiveNode(entry, [
      {
        role: "button",
        name: "Save",
        bounds: { x: 350, y: 100, width: 80, height: 30 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 100 },
        windowApp: "Browser",
        source: "ax",
      },
    ]);
    expect(tooFar.ok).toBe(false);
    if (!tooFar.ok) expect(tooFar.code).toBe("stale_ref");

    // 4. Role/name changed or disabled fails closed.
    const changed = matchLiveNode(entry, [
      {
        role: "button",
        name: "Delete",
        bounds: { x: 100, y: 100, width: 80, height: 30 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 42 },
        source: "ax",
      },
    ]);
    expect(changed.ok).toBe(false);

    const disabled = matchLiveNode(entry, [
      {
        role: "button",
        name: "Save",
        disabled: true,
        bounds: { x: 100, y: 100, width: 80, height: 30 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 42 },
        source: "ax",
      },
    ]);
    expect(disabled.ok).toBe(false);
  });
});

describe("a11y/format & diff", () => {
  test("formats browser snapshot compactly and never leaks password values", () => {
    const store = new RefStore();
    const rec = store.putSnapshot({
      scopeKey: "browser-1",
      url: "https://shop.example.com/login",
      title: "Sign In",
      viewport: { width: 1280, height: 800 },
      nodes: [
        {
          role: "link",
          name: "Home",
          bounds: { x: 24, y: 16, width: 58, height: 24 },
          source: "ax",
        },
        {
          role: "textbox",
          name: "Email",
          value: "alice@example.com",
          focused: true,
          bounds: { x: 440, y: 210, width: 400, height: 38 },
          source: "ax",
        },
        {
          role: "textbox",
          name: "Password",
          value: "TopSecretPassword123",
          isPassword: true,
          bounds: { x: 440, y: 264, width: 400, height: 38 },
          source: "ax",
        },
      ],
    });

    const text = formatSnapshot(rec);
    expect(text).toContain(
      "Snapshot s1 · https://shop.example.com/login — Sign In (1280×800, 3 refs)",
    );
    expect(text).toContain('[e1] link "Home" (24,16 58x24)');
    expect(text).toContain(
      '[e2] textbox "Email" value="alice@example.com" [focused] (440,210 400x38)',
    );
    expect(text).toContain(
      '[e3] textbox "Password" [password, value redacted] (440,264 400x38)',
    );
    expect(text).not.toContain("TopSecretPassword123");
  });

  test("formats windowed desktop snapshot with protected app redaction and truncation footer", () => {
    const store = new RefStore();
    const rec = store.putSnapshot({
      scopeKey: "desktop",
      viewport: { width: 1920, height: 1080 },
      windows: [
        {
          id: "w1",
          app: "Thunar",
          title: "Downloads",
          focused: true,
          bounds: { x: 80, y: 60, width: 960, height: 640 },
        },
        {
          id: "w2",
          app: "Bitwarden",
          title: "Master Vault Secret",
          protected: true,
          bounds: { x: 1100, y: 80, width: 500, height: 600 },
        },
      ],
      nodes: [
        {
          role: "textbox",
          name: "Location",
          value: "/config/Downloads",
          windowId: "w1",
          bounds: { x: 180, y: 98, width: 620, height: 30 },
          source: "atspi",
        },
        {
          role: "button",
          name: "Should Be Hidden",
          windowId: "w2",
          source: "atspi",
        },
        {
          role: "button",
          name: "Extra",
          windowId: "w1",
          source: "atspi",
        },
      ],
      maxRefs: 2,
    });

    const text = formatSnapshot(rec);
    expect(text).toContain(
      "Snapshot s1 · Desktop 1920×1080 (2 windows, 2 refs)",
    );
    expect(text).toContain(
      'Window [w1] Thunar — "Downloads" [focused] (80,60 960x640)',
    );
    expect(text).toContain(
      '  [e1] textbox "Location" value="/config/Downloads" (180,98 620x30)',
    );
    expect(text).toContain(
      "Window [w2] Bitwarden — (protected app: title & controls hidden) (1100,80 500x600)",
    );
    expect(text).not.toContain("Master Vault Secret");
    expect(text).not.toContain("Should Be Hidden");
    expect(text).toContain(
      "… and 1 more element omitted (pass maxRefs or narrow scope)",
    );
  });

  test("diffs snapshots for URL, title, focus, interactive counts, and visual diff", () => {
    const store = new RefStore();
    const s1 = store.putSnapshot({
      scopeKey: "p",
      url: "https://example.com/a",
      title: "Step 1",
      nodes: [
        { role: "textbox", name: "Email", focused: true, source: "ax" },
        { role: "button", name: "Next", source: "ax" },
      ],
    });
    const s2 = store.putSnapshot({
      scopeKey: "p",
      url: "https://example.com/b",
      title: "Step 2",
      nodes: [
        { role: "button", name: "Confirm", focused: true, source: "ax" },
        { role: "button", name: "Cancel", source: "ax" },
        { role: "link", name: "Help", source: "ax" },
      ],
    });

    const unchanged = diffSnapshots(s1, s1, 0);
    expect(unchanged.summary).toBe("no visible change");
    expect(unchanged.addedInteractiveCount).toBe(0);
    expect(unchanged.removedInteractiveCount).toBe(0);

    const changed = diffSnapshots(s1, s2, 14.5);
    expect(changed.urlChanged).toBe(true);
    expect(changed.titleChanged).toBe(true);
    expect(changed.focusChanged).toBe(true);
    expect(changed.addedInteractiveCount).toBe(3);
    expect(changed.removedInteractiveCount).toBe(2);
    expect(changed.visualDiffPercent).toBe(14.5);
    expect(changed.summary).toBe(
      "url changed; title changed; focus changed; +3 interactive elements; -2 interactive elements; visual diff 14.5%",
    );
  });
});

describe("a11y/overlay", () => {
  test("decodes color types 0, 2, 3, 4, 6 and all 5 filter modes accurately", () => {
    const w = 6;
    const h = 5;

    // Color type 6 (RGBA) across all 5 filter modes + split IDAT chunks.
    const rgbaPixels = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgbaPixels[i * 4] = (i * 17) & 0xff;
      rgbaPixels[i * 4 + 1] = (i * 31 + 10) & 0xff;
      rgbaPixels[i * 4 + 2] = (i * 47 + 20) & 0xff;
      rgbaPixels[i * 4 + 3] = i % 3 === 0 ? 128 : 255;
    }
    for (const filterMode of [0, 1, 2, 3, 4] as const) {
      const png = makeSyntheticPng({
        width: w,
        height: h,
        colorType: 6,
        rawPixelBytes: rgbaPixels,
        filterMode,
        splitIdat: filterMode === 4,
      });
      const dec = decodePngRgba(png);
      expect(dec.ok).toBe(true);
      if (dec.ok) {
        expect(dec.width).toBe(w);
        expect(dec.height).toBe(h);
        expect(dec.rgba).toEqual(rgbaPixels);
      }
    }

    // Color type 0 (grayscale) with tRNS.
    const gray = new Uint8Array([0, 64, 128, 255]);
    const png0 = makeSyntheticPng({
      width: 2,
      height: 2,
      colorType: 0,
      rawPixelBytes: gray,
      filterMode: 1,
      trns: new Uint8Array([0, 64]),
    });
    const dec0 = decodePngRgba(png0);
    expect(dec0.ok).toBe(true);
    if (dec0.ok) {
      expect(Array.from(dec0.rgba.subarray(0, 8))).toEqual([
        0, 0, 0, 255, 64, 64, 64, 0,
      ]);
    }

    // Color type 2 (RGB).
    const rgb = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const png2 = makeSyntheticPng({
      width: 2,
      height: 1,
      colorType: 2,
      rawPixelBytes: rgb,
      filterMode: 3,
    });
    const dec2 = decodePngRgba(png2);
    expect(dec2.ok).toBe(true);
    if (dec2.ok) {
      expect(Array.from(dec2.rgba)).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);
    }

    // Color type 3 (indexed PLTE + tRNS).
    const plte = new Uint8Array([255, 0, 0, 0, 255, 0]);
    const trns = new Uint8Array([255, 100]);
    const png3 = makeSyntheticPng({
      width: 2,
      height: 1,
      colorType: 3,
      rawPixelBytes: new Uint8Array([0, 1]),
      plte,
      trns,
    });
    const dec3 = decodePngRgba(png3);
    expect(dec3.ok).toBe(true);
    if (dec3.ok) {
      expect(Array.from(dec3.rgba)).toEqual([255, 0, 0, 255, 0, 255, 0, 100]);
    }

    // Color type 4 (gray+alpha).
    const ga = new Uint8Array([200, 150, 50, 255]);
    const png4 = makeSyntheticPng({
      width: 2,
      height: 1,
      colorType: 4,
      rawPixelBytes: ga,
      filterMode: 2,
    });
    const dec4 = decodePngRgba(png4);
    expect(dec4.ok).toBe(true);
    if (dec4.ok) {
      expect(Array.from(dec4.rgba)).toEqual([
        200, 200, 200, 150, 50, 50, 50, 255,
      ]);
    }
  });

  test("annotates PNG in SoM mode with boxes, edge-clamped badges, and 0-ref ruler grid", () => {
    const base = makeSolidRgbaPng(450, 300, 240, 240, 240);

    const som = annotatePng(base, {
      mode: "som",
      boxes: [
        { ref: "e1", bounds: { x: 0, y: 0, width: 60, height: 30 } },
        { ref: "e2", bounds: { x: 100, y: 80, width: 120, height: 40 } },
      ],
    });
    expect(som.annotated).toBe(true);
    expect(som.width).toBe(450);
    expect(som.height).toBe(300);
    // Opaque screenshots re-encode as 24-bit RGB (IHDR colour type 2), not RGBA.
    expect(som.png[25]).toBe(2);

    const decoded = decodePngRgba(som.png);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      // Top-left outline pixel of box e2 at (100, 80) must be #FF4500.
      const idx = (80 * 450 + 100) * 4;
      expect([
        decoded.rgba[idx],
        decoded.rgba[idx + 1],
        decoded.rgba[idx + 2],
      ]).toEqual([255, 69, 0]);
    }

    // 0-ref fallback draws 200px coordinate ruler ticks & labels.
    const ruler = annotatePng(base, { mode: "som", boxes: [] });
    expect(ruler.annotated).toBe(true);
    const decodedRuler = decodePngRgba(ruler.png);
    expect(decodedRuler.ok).toBe(true);
    if (decodedRuler.ok) {
      // Ruler tick at x=200, y=2 should differ from background (240,240,240).
      const tickIdx = (2 * 450 + 200) * 4;
      expect(decodedRuler.rgba[tickIdx + 2]).toBeLessThan(200);
    }
  });

  test("annotates PNG in guide mode for both box and point crosshair", () => {
    const base = makeSolidRgbaPng(200, 150, 30, 30, 30);

    const boxGuide = annotatePng(base, {
      mode: "guide",
      box: { ref: "e3", bounds: { x: 40, y: 40, width: 80, height: 40 } },
    });
    expect(boxGuide.annotated).toBe(true);
    const decBox = decodePngRgba(boxGuide.png);
    expect(decBox.ok).toBe(true);
    if (decBox.ok) {
      const idx = (40 * 200 + 40) * 4;
      expect([
        decBox.rgba[idx],
        decBox.rgba[idx + 1],
        decBox.rgba[idx + 2],
      ]).toEqual([0, 212, 255]);
    }

    const ptGuide = annotatePng(base, {
      mode: "guide",
      point: { x: 100, y: 75 },
      label: "CLICK",
    });
    expect(ptGuide.annotated).toBe(true);
    const decPt = decodePngRgba(ptGuide.png);
    expect(decPt.ok).toBe(true);
    if (decPt.ok) {
      const centerIdx = (75 * 200 + 100) * 4;
      expect([
        decPt.rgba[centerIdx],
        decPt.rgba[centerIdx + 1],
        decPt.rgba[centerIdx + 2],
      ]).toEqual([0, 212, 255]);
    }
  });

  test("computes 16×16 luma digests and accurate visual diff percentages", () => {
    const black = makeSolidRgbaPng(64, 64, 0, 0, 0);
    const white = makeSolidRgbaPng(64, 64, 255, 255, 255);
    const dBlack = computeFrameLumaDigest(black);
    const dWhite = computeFrameLumaDigest(white);

    expect(dBlack?.length).toBe(LUMA_GRID_SIZE * LUMA_GRID_SIZE);
    expect(diffFrameLuma(dBlack, dBlack)).toBe(0);
    expect(diffFrameLuma(dBlack, dWhite)).toBe(100);
    expect(diffFrameLuma(undefined, dWhite)).toBeUndefined();
    expect(computeFrameLumaDigest(new Uint8Array([1, 2, 3]))).toBeUndefined();
  });

  test("fails safely without throwing on malformed, interlaced, 16-bit, or oversized PNGs", () => {
    const garbage = new Uint8Array([0, 1, 2, 3, 4, 5]);
    const rGarbage = annotatePng(garbage, { mode: "som", boxes: [] });
    expect(rGarbage.annotated).toBe(false);
    expect(rGarbage.png).toBe(garbage);

    // Interlaced PNG (interlace = 1).
    const interlaced = makeSyntheticPng({
      width: 2,
      height: 2,
      colorType: 6,
      rawPixelBytes: new Uint8Array(2 * 2 * 4),
      interlace: 1,
    });
    const rInterlaced = annotatePng(interlaced, { mode: "som", boxes: [] });
    expect(rInterlaced.annotated).toBe(false);
    expect(rInterlaced.reason).toContain("interlaced");

    // 16-bit PNG.
    const sixteenBit = makeSyntheticPng({
      width: 2,
      height: 2,
      colorType: 6,
      rawPixelBytes: new Uint8Array(2 * 2 * 4),
      bitDepth: 16,
    });
    const r16 = annotatePng(sixteenBit, { mode: "som", boxes: [] });
    expect(r16.annotated).toBe(false);
    expect(r16.reason).toContain("bit depth");

    // Oversized dimensions (> MAX_PNG_PIXELS) forged in IHDR.
    const oversizedIhdr = new Uint8Array(13);
    oversizedIhdr.set(u32be(5000), 0);
    oversizedIhdr.set(u32be(5000), 4);
    oversizedIhdr[8] = 8;
    oversizedIhdr[9] = 6;
    const oversized = concatBytes([
      PNG_SIG,
      buildChunk("IHDR", oversizedIhdr),
      buildChunk("IDAT", deflateSync(new Uint8Array(10))),
      buildChunk("IEND", new Uint8Array(0)),
    ]);
    const rOversized = annotatePng(oversized, { mode: "som", boxes: [] });
    expect(rOversized.annotated).toBe(false);
    expect(rOversized.reason).toContain("cap");

    // Corrupted CRC32 fails safely.
    const valid = makeSolidRgbaPng(4, 4, 10, 20, 30);
    const corrupted = new Uint8Array(valid);
    corrupted[corrupted.length - 15] =
      (corrupted[corrupted.length - 15] as number) ^ 0xff;
    const rCorrupt = annotatePng(corrupted, { mode: "som", boxes: [] });
    expect(rCorrupt.annotated).toBe(false);
    expect(rCorrupt.reason).toContain("crc");
  });

  test("downscalePng resamples HiDPI captures to logical dimensions cleanly and fast", () => {
    const srcW = 288;
    const srcH = 180;
    const rgba = new Uint8Array(srcW * srcH * 4);
    for (let y = 0; y < srcH; y++) {
      for (let x = 0; x < srcW; x++) {
        const i = (y * srcW + x) * 4;
        rgba[i] = x < srcW / 2 ? 220 : 20;
        rgba[i + 1] = y < srcH / 2 ? 180 : 40;
        rgba[i + 2] = 90;
        rgba[i + 3] = 255;
      }
    }
    const big = encodePngRgba(srcW, srcH, rgba);
    const res = downscalePng(big, 173, 108);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.width).toBe(173);
      expect(res.height).toBe(108);
      const decoded = decodePngRgba(res.png);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) {
        expect(decoded.width).toBe(173);
        expect(decoded.height).toBe(108);
        // Top-left quadrant should retain bright red/green color.
        const tl = (10 * 173 + 10) * 4;
        expect(decoded.rgba[tl]).toBeGreaterThan(200);
        expect(decoded.rgba[tl + 1]).toBeGreaterThan(160);
        // Bottom-right quadrant should retain dark red/green color.
        const br = (95 * 173 + 150) * 4;
        expect(decoded.rgba[br]).toBeLessThan(40);
        expect(decoded.rgba[br + 1]).toBeLessThan(60);
      }
    }
    expect(downscalePng(big, 0, 100).ok).toBe(false);
  });
});
