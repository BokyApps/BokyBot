import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";
import {
  type BrowserContext,
  type BrowserLauncher,
  type BrowserPage,
  browserTool,
  registerBrowserTool,
} from "./browser.ts";

interface Output {
  status: string;
  output: string;
  truncated?: boolean;
  error?: { code: string; message: string };
  images?: { path: string; mediaType: string; name?: string }[];
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

class FakePage implements BrowserPage {
  readonly log: string[] = [];
  constructor(
    readonly shots: { path: string }[],
    readonly text = "Page body text.",
  ) {}
  async goto(url: string): Promise<void> {
    this.log.push(`goto ${url}`);
  }
  async click(selector: string): Promise<void> {
    this.log.push(`click ${selector}`);
  }
  async fill(selector: string, text: string): Promise<void> {
    this.log.push(`fill ${selector} ${text.length}`);
  }
  async press(selector: string, key: string): Promise<void> {
    this.log.push(`press ${selector} ${key}`);
  }
  async innerText(selector: string): Promise<string> {
    this.log.push(`innerText ${selector}`);
    return this.text;
  }
  async title(): Promise<string> {
    return "Fake Page";
  }
  url(): string {
    return "https://example.com/";
  }
  async screenshot(options: { path: string }): Promise<void> {
    this.log.push(`screenshot ${options.path}`);
    this.shots.push({ path: options.path });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(options.path, Buffer.from([137, 80, 78, 71]));
  }
  async close(): Promise<void> {
    this.log.push("close page");
  }
}

class FakeContext implements BrowserContext {
  readonly pages: FakePage[] = [];
  closed = 0;
  constructor(
    readonly launched: { profileDir: string }[],
    readonly profileDir: string,
    readonly shots: { path: string }[],
  ) {
    launched.push({ profileDir });
  }
  async newPage(): Promise<BrowserPage> {
    const page = new FakePage(this.shots);
    this.pages.push(page);
    return page;
  }
  async close(): Promise<void> {
    this.closed++;
  }
}

function harness(opts: { profilesDir?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), "n10-home-"));
  const profilesDir = opts.profilesDir ?? join(home, "profiles");
  const launched: { profileDir: string }[] = [];
  const shots: { path: string }[] = [];
  const contexts: FakeContext[] = [];
  let tool: { def: ToolDef; handler: Handler } | undefined;
  const launch: BrowserLauncher = async (options) => {
    const context = new FakeContext(launched, options.profileDir, shots);
    contexts.push(context);
    return context;
  };
  registerBrowserTool(
    {
      registerTool(def: ToolDef, handler: Handler) {
        tool = { def, handler };
      },
    } as unknown as Parameters<typeof registerBrowserTool>[0],
    { home, profilesDir, launch },
  );
  const run = (
    args: Record<string, unknown>,
    signal = new AbortController().signal,
    bot: BotId | null = "bot_browser0001" as BotId,
  ): Promise<Output> => {
    if (!tool) throw new Error("not registered");
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_browser0001" as ToolCallId,
      deviceId: "dev_browser0001" as DeviceId,
      risk: "exec",
      ...(bot ? { bot } : {}),
      signal,
      progress: () => {},
    });
  };
  return { home, profilesDir, launched, shots, contexts, run };
}

const ownedHomes: string[] = [];
afterEach(() => {
  for (const home of ownedHomes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

function tracked() {
  const home = mkdtempSync(join(tmpdir(), "n10-home-"));
  ownedHomes.push(home);
  return harness({ profilesDir: join(home, "profiles") });
}

describe("N-10 actions", () => {
  test("navigate opens the page and names it", async () => {
    const h = tracked();
    const out = await h.run({ action: "navigate", url: "https://example.com" });
    expect(out).toMatchObject({
      status: "ok",
      output: "opened https://example.com/ — Fake Page",
    });
    expect(h.launched).toHaveLength(1);
    expect(h.contexts[0]?.closed).toBe(1);
  });

  test("click, type and submit run against the selector", async () => {
    const h = tracked();
    expect(
      await h.run({
        action: "click",
        selector: "#go",
        url: "https://example.com",
      }),
    ).toMatchObject({ status: "ok", output: "clicked #go" });
    expect(
      await h.run({ action: "type", selector: "#q", text: "hi", submit: true }),
    ).toMatchObject({ status: "ok", output: "typed into #q" });
  });

  test("extract returns the rendered text", async () => {
    const h = tracked();
    expect(
      await h.run({ action: "extract", url: "https://example.com" }),
    ).toMatchObject({ status: "ok", output: "Page body text." });
  });

  test("screenshot saves a file and reports its path", async () => {
    const h = tracked();
    const out = await h.run({
      action: "screenshot",
      url: "https://example.com",
    });
    expect(out.status).toBe("ok");
    expect(out.output).toMatch(/^screenshot saved to .+\.png \(\d+ bytes\)$/);
    expect(h.shots).toHaveLength(1);
    const { rm } = await import("node:fs/promises");
    await rm(h.shots[0]?.path ?? "", { force: true });
  });

  test("the screenshot is an image reference, so the node can upload it (U-23)", async () => {
    const h = tracked();
    const out = await h.run({
      action: "screenshot",
      url: "https://example.com",
    });
    // The file is the node's to read; the result carries the path, never the bytes.
    expect(out.images?.length).toBe(1);
    expect(out.images?.[0]?.path).toBe(h.shots[0]?.path);
    expect(out.images?.[0]?.mediaType).toBe("image/png");
    expect(out.images?.[0]?.name).toBe("screenshot.png");
    const { rm } = await import("node:fs/promises");
    await rm(h.shots[0]?.path ?? "", { force: true });
  });

  test("profiles isolate storage per name and default to default", async () => {
    const h = tracked();
    await h.run({
      action: "navigate",
      url: "https://example.com",
      profile: "boss",
    });
    await h.run({ action: "navigate", url: "https://example.com" });
    expect(h.launched.map((l) => l.profileDir)).toEqual([
      join(h.profilesDir, "bot_browser0001", "boss"),
      join(h.profilesDir, "bot_browser0001", "default"),
    ]);
  });

  test("each bot gets its own profiles, so two never share a login", async () => {
    const h = tracked();
    await h.run(
      { action: "navigate", url: "https://example.com" },
      new AbortController().signal,
      "bot_browser0001" as BotId,
    );
    await h.run(
      { action: "navigate", url: "https://example.com" },
      new AbortController().signal,
      "bot_browser0002" as BotId,
    );
    expect(h.launched.map((l) => l.profileDir)).toEqual([
      join(h.profilesDir, "bot_browser0001", "default"),
      join(h.profilesDir, "bot_browser0002", "default"),
    ]);
  });

  test("a call that names no bot gets no profile", async () => {
    const h = tracked();
    const out = await h.run(
      { action: "navigate", url: "https://example.com" },
      new AbortController().signal,
      null,
    );
    expect(out).toMatchObject({
      status: "error",
      error: { code: "no_bot" },
    });
    expect(h.launched).toHaveLength(0);
  });
});

describe("N-10 refusals", () => {
  test("non-http URLs never reach the browser", async () => {
    const h = tracked();
    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/plain,hi",
    ]) {
      expect(await h.run({ action: "navigate", url })).toMatchObject({
        status: "error",
        error: { code: "bad_url" },
      });
    }
    expect(h.launched).toHaveLength(0);
  });

  test("a missing url, selector or text fails closed", async () => {
    const h = tracked();
    expect(await h.run({ action: "navigate" })).toMatchObject({
      status: "error",
      error: { code: "missing_url" },
    });
    expect(await h.run({ action: "click" })).toMatchObject({
      status: "error",
      error: { code: "missing_selector" },
    });
    expect(await h.run({ action: "type", selector: "#q" })).toMatchObject({
      status: "error",
      error: { code: "missing_text" },
    });
    expect(h.launched).toHaveLength(0);
  });

  test("a hostile profile name is refused", async () => {
    const h = tracked();
    for (const profile of ["../evil", "/abs", "A B"]) {
      expect(
        await h.run({
          action: "navigate",
          url: "https://example.com",
          profile,
        }),
      ).toMatchObject({
        status: "error",
        error: { code: "bad_profile" },
      });
    }
    expect(() =>
      h.run({ action: "navigate", url: "https://example.com", profile: "" }),
    ).toThrow();
    expect(h.launched).toHaveLength(0);
  });

  test("an aborted call ends cancelled", async () => {
    const h = tracked();
    const controller = new AbortController();
    controller.abort();
    const out = await h.run(
      { action: "navigate", url: "https://example.com" },
      controller.signal,
    );
    expect(out.status).toBe("cancelled");
  });
});

describe("N-10 tool definition", () => {
  test("the tool is exec-risk and targetable", () => {
    expect(browserTool.spec.name).toBe("browser");
    expect(browserTool.spec.risk).toBe("exec");
    expect(browserTool.spec.targetable).toBe(true);
  });

  test("refuses extended actions with missing required args before launching", async () => {
    const h = tracked();
    expect(await h.run({ action: "select" })).toMatchObject({
      status: "error",
      error: { code: "missing_selector" },
    });
    expect(
      await h.run({ action: "select", selector: "#country" }),
    ).toMatchObject({
      status: "error",
      error: { code: "missing_value" },
    });
    expect(await h.run({ action: "hover" })).toMatchObject({
      status: "error",
      error: { code: "missing_selector" },
    });
    expect(await h.run({ action: "focus" })).toMatchObject({
      status: "error",
      error: { code: "missing_selector" },
    });
    expect(await h.run({ action: "press" })).toMatchObject({
      status: "error",
      error: { code: "missing_key" },
    });
    expect(await h.run({ action: "guide" })).toMatchObject({
      status: "error",
      error: { code: "missing_selector" },
    });
    expect(await h.run({ action: "batch" })).toMatchObject({
      status: "error",
      error: { code: "missing_steps" },
    });
    expect(h.launched).toHaveLength(0);
  });

  test("supports wait and selector batch end-to-end through registerBrowserTool", async () => {
    const h = tracked();
    const waitOut = await h.run({ action: "wait", waitMs: 50 });
    expect(waitOut).toMatchObject({ status: "ok", output: "waited 50ms" });

    const batchOut = await h.run({
      action: "batch",
      steps: [
        { action: "navigate", url: "https://example.com" },
        { action: "click", selector: "#go" },
        { action: "type", selector: "#q", text: "super-secret-val" },
      ],
    });
    expect(batchOut.status).toBe("ok");
    expect(batchOut.output).toContain("typed 16 chars into #q");
    expect(batchOut.output).not.toContain("super-secret-val");
  });
});
