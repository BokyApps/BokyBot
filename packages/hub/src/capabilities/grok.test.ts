import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GROK_NO_CREDITS } from "../runtimes/grok.ts";
import type { run } from "../runtimes/scan.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import {
  GROK_MEDIA_TOOLS,
  grokCapabilityRun,
  grokMediaRun,
  grokRateLimited,
  parseGrokAnswer,
} from "./grok.ts";
import { CapabilitySourceError } from "./sources.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});
const install: RuntimeInstall = {
  status: "managed",
  path: "/usr/bin/grok",
  version: "1.0.77",
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
  "base64",
);
const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "boky-grok-cap-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const arg = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

test("an X search runs the CLI in the Grok account's home with only the X tool allowed", async () => {
  const dir = dataDir();
  const calls: {
    argv: string[];
    env: Record<string, string>;
    timeoutMs: number;
    options?: { cwd?: string; signal?: AbortSignal };
  }[] = [];
  const fake: typeof run = async (argv, env, timeoutMs, options) => {
    calls.push({
      argv,
      env,
      timeoutMs,
      ...(options ? { options } : {}),
    });
    return {
      code: 0,
      stdout: JSON.stringify({ type: "result", result: "Grok answer" }),
    };
  };
  const runner = grokCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    run: fake,
  });
  const signal = AbortSignal.timeout(1000);
  await expect(
    runner({ accountId: "work", query: "the news", slot: "x_search", signal }),
  ).resolves.toBe("Grok answer");
  const call = calls[0];
  if (!call) throw new Error("the CLI was not run");
  expect(call.argv[0]).toBe("/usr/bin/grok");
  expect(arg(call.argv, "-p")).toContain("the news");
  expect(arg(call.argv, "--tools")).toBe("x_search,XSearch");
  expect(arg(call.argv, "--disallowed-tools")).toContain("web_search");
  expect(arg(call.argv, "--disallowed-tools")).toContain("run_terminal_cmd");
  expect(arg(call.argv, "--permission-mode")).toBe("dontAsk");
  expect(arg(call.argv, "--cwd")).toBe(call.options?.cwd);
  expect(arg(call.argv, "--leader-socket")).toBe(
    join(call.options?.cwd ?? "", "leader.sock"),
  );
  expect(call.options?.signal).toBe(signal);
  expect(call.env.HOME).toEndWith("runtimes/grok/accounts/work/home");
  expect(call.env.GROK_HOME).toEndWith(
    "runtimes/grok/accounts/work/home/.grok",
  );
  expect(existsSync(call.options?.cwd ?? "")).toBe(false);
});

test("a web search allows only the web tool and says what to search", async () => {
  const dir = dataDir();
  let seen: string[] = [];
  const fake: typeof run = async (argv) => {
    seen = argv;
    return {
      code: 0,
      stdout: JSON.stringify({ type: "result", result: "Answer" }),
    };
  };
  await grokCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    run: fake,
  })({
    accountId: "default",
    query: "weather",
    slot: "web_search",
    signal: AbortSignal.timeout(1000),
  });
  expect(arg(seen, "--tools")).toBe("web_search");
  expect(arg(seen, "--disallowed-tools")).not.toContain("web_search");
  expect(arg(seen, "-p")).toContain("Search the web");
});

test("a missing Grok reports it plainly and never starts a child", async () => {
  const dir = dataDir();
  let started = false;
  const fake: typeof run = async () => {
    started = true;
    return null;
  };
  const runner = grokCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => ({ status: "missing" }),
    run: fake,
  });
  await expect(
    runner({
      accountId: "default",
      query: "q",
      slot: "x_search",
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toThrow("not installed");
  expect(started).toBe(false);
});

test("a cancellation, a failed CLI and unreadable output each become a fixed error", async () => {
  const dir = dataDir();
  const runner = (out: Awaited<ReturnType<typeof run>>) =>
    grokCapabilityRun({
      dataDir: dir,
      env: {},
      detect: async () => install,
      run: async () => out,
    });
  const controller = new AbortController();
  controller.abort();
  await expect(
    runner(null)({
      accountId: "default",
      query: "q",
      slot: "x_search",
      signal: controller.signal,
    }),
  ).rejects.toThrow("cancelled");
  await expect(
    runner({ code: 1, stdout: "" })({
      accountId: "default",
      query: "q",
      slot: "x_search",
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toThrow("sign in");
  await expect(
    runner({ code: 0, stdout: "not json" })({
      accountId: "default",
      query: "q",
      slot: "x_search",
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toBeInstanceOf(CapabilitySourceError);
});

test("the answer parser takes the result text and never an error object", () => {
  expect(
    parseGrokAnswer(JSON.stringify({ type: "result", result: "hello" })),
  ).toBe("hello");
  expect(parseGrokAnswer('{"type":"result","text":"hi there"}')).toBe(
    "hi there",
  );
  expect(
    parseGrokAnswer(
      'warning\n{"type":"result","is_error":true,"result":"bad"}',
    ),
  ).toBeNull();
  expect(parseGrokAnswer("not json")).toBeNull();
});

test("OB-73: a CLI that answers 402 becomes the fixed out-of-credits sentence, with none of its text", async () => {
  const dir = dataDir();
  const stdout = JSON.stringify({
    type: "error",
    message:
      'Internal error: {\n  "message": "API error (status 402 Payment Required): personal-team-blocked:spending-limit: You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok.",\n  "http_status": 402\n}',
    cwd: "/tmp/x",
  });
  const runner = grokCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    run: async () => ({ code: 1, stdout }),
  });
  const failure = await runner({
    accountId: "default",
    query: "q",
    slot: "x_search",
    signal: AbortSignal.timeout(1000),
  }).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(CapabilitySourceError);
  expect((failure as CapabilitySourceError).code).toBe("grok_no_credits");
  expect((failure as CapabilitySourceError).message).toBe(GROK_NO_CREDITS);
  // The far-end text names the plan and two URLs; none of it may be echoed.
  expect((failure as CapabilitySourceError).message).not.toContain(
    "personal-team-blocked",
  );
  expect((failure as CapabilitySourceError).message).not.toContain(
    "grok.com/?",
  );
});

test("OB-73: a failed call without a 402 still says to sign in", async () => {
  const dir = dataDir();
  const runner = grokCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    run: async () => ({ code: 1, stdout: '{"type":"error","message":"500"}' }),
  });
  await expect(
    runner({
      accountId: "default",
      query: "q",
      slot: "web_search",
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toThrow("sign in");
});

/** The saved file's directory, created under the path the fake names. */
function save(path: string, bytes: Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

test("OB-69c: an image run passes only the image tool, always-approves, and reads the private cwd", async () => {
  const dir = dataDir();
  const calls: {
    argv: string[];
    env: Record<string, string>;
    options?: { cwd?: string; signal?: AbortSignal };
  }[] = [];
  const fake: typeof run = async (argv, env, _timeout, options) => {
    calls.push({ argv, env, ...(options ? { options } : {}) });
    save(join(options?.cwd ?? "", "images", "1.png"), png);
    return {
      code: 0,
      stdout: JSON.stringify({ text: "images/1.png" }),
    };
  };
  const runner = grokMediaRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    run: fake,
    sessionId: () => "session-1",
  });
  const media = await runner({
    accountId: "work",
    prompt: "a red fox",
    slot: "image",
    signal: AbortSignal.timeout(5000),
  });
  expect(media.mediaType).toBe("image/png");
  expect(Buffer.from(media.bytes)).toEqual(png);
  const call = calls[0];
  if (!call) throw new Error("the CLI was not run");
  expect(call.argv[0]).toBe("/usr/bin/grok");
  expect(arg(call.argv, "-p")).toContain("a red fox");
  // The one tool the session may use; no other name is in the allowlist.
  expect(arg(call.argv, "--tools")).toBe(GROK_MEDIA_TOOLS.image);
  expect(arg(call.argv, "--tools")).not.toContain(",");
  expect(call.argv.filter((value) => value === "--tools")).toHaveLength(1);
  // `dontAsk` refuses a headless approval; single-tool `--always-approve` is the only way.
  expect(call.argv).toContain("--always-approve");
  expect(call.argv).not.toContain("--permission-mode");
  // Sol's review of #495: the deny list goes along, so shell and file tools stay removed
  // even if `--tools` ever stopped narrowing the session; the image tool itself is not denied.
  const denied = arg(call.argv, "--disallowed-tools")?.split(",") ?? [];
  expect(denied).toContain("run_terminal_cmd");
  expect(denied).toContain("write");
  expect(denied).toContain("read_file");
  expect(denied).not.toContain(GROK_MEDIA_TOOLS.image);
  expect(arg(call.argv, "--session-id")).toBe("session-1");
  expect(arg(call.argv, "--cwd")).toBe(call.options?.cwd);
  expect(arg(call.argv, "--leader-socket")).toBe(
    join(call.options?.cwd ?? "", "leader.sock"),
  );
  expect(call.env.HOME).toEndWith("runtimes/grok/accounts/work/home");
  // The private cwd is gone, and with it the tool's save.
  expect(existsSync(call.options?.cwd ?? "")).toBe(false);
});

test("OB-69c: an image saved in the run's own session folder is found by its magic numbers", async () => {
  const dir = dataDir();
  const fake: typeof run = async (argv, env) => {
    const id = arg(argv, "--session-id") ?? "";
    save(
      join(
        env.HOME ?? "",
        ".grok",
        "sessions",
        "workspace",
        id,
        "images",
        "1.png",
      ),
      png,
    );
    // The model's own answer is the short path the CLI shows a person.
    return { code: 0, stdout: JSON.stringify({ text: "images/1.png" }) };
  };
  const media = await grokMediaRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    run: fake,
    sessionId: () => "session-2",
  })({
    accountId: "default",
    prompt: "a red fox",
    slot: "image",
    signal: AbortSignal.timeout(5000),
  });
  expect(media.mediaType).toBe("image/png");
  expect(Buffer.from(media.bytes)).toEqual(png);
});

test("OB-69c: only a tool name Grok 1.0.77 knows is ever in the allowlist", () => {
  // `--tools` with an unknown name leaves every other tool available; the single-tool
  // guarantee (and so `--always-approve`) depends on this exact set.
  expect(Object.values(GROK_MEDIA_TOOLS)).toEqual(["image_gen"]);
});

test("OB-69c: a model-written path outside the private cwd or session is refused", async () => {
  const dir = dataDir();
  const outside = join(dir, "outside");
  const foreign = join(outside, "secret.png");
  save(foreign, png);
  const runner = (answer: string) =>
    grokMediaRun({
      dataDir: dir,
      env: {},
      detect: async () => install,
      run: async () => ({ code: 0, stdout: JSON.stringify({ text: answer }) }),
      sessionId: () => "session-3",
    })({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    });
  // An absolute path outside the run's roots: never read, even though it is a PNG.
  const escaped = await runner(foreign).catch((e: unknown) => e);
  expect(escaped).toBeInstanceOf(CapabilitySourceError);
  expect((escaped as CapabilitySourceError).message).toContain(
    "did not save the image",
  );
  // A relative path that climbs out of the cwd is refused the same way.
  await expect(runner("../../../../../../etc/passwd.png")).rejects.toThrow(
    "did not save the image",
  );
});

test("OB-69c: a symlink or a non-image file named .png is never stored", async () => {
  const dir = dataDir();
  const outside = join(dir, "outside");
  const foreign = join(outside, "secret.png");
  save(foreign, png);
  const fakeLink: typeof run = async (_argv, _env, _timeout, options) => {
    const images = join(options?.cwd ?? "", "images");
    mkdirSync(images, { recursive: true });
    symlinkSync(foreign, join(images, "1.png"));
    return { code: 0, stdout: JSON.stringify({ text: "images/1.png" }) };
  };
  await expect(
    grokMediaRun({
      dataDir: dir,
      env: {},
      detect: async () => install,
      run: fakeLink,
      sessionId: () => "session-4",
    })({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    }),
  ).rejects.toThrow("did not save the image");

  const fakeText: typeof run = async (_argv, _env, _timeout, options) => {
    save(
      join(options?.cwd ?? "", "images", "1.png"),
      Buffer.from("not an image"),
    );
    return { code: 0, stdout: JSON.stringify({ text: "images/1.png" }) };
  };
  await expect(
    grokMediaRun({
      dataDir: dir,
      env: {},
      detect: async () => install,
      run: fakeText,
      sessionId: () => "session-5",
    })({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    }),
  ).rejects.toThrow("was not an image");
});

test("OB-69c: a 402 is the OB-73 sentence, a 429 is the image-limit sentence, and no far-end text is echoed", async () => {
  const dir = dataDir();
  const stdout = (status: number, text: string) =>
    JSON.stringify({
      type: "error",
      message: `API error (status ${status}): ${text}`,
      http_status: status,
    });
  const runner = (out: { code: number; stdout: string }) =>
    grokMediaRun({
      dataDir: dir,
      env: {},
      detect: async () => install,
      run: async () => out,
      sessionId: () => "session-6",
    })({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    });
  const noCredits = await runner({
    code: 1,
    stdout: stdout(
      402,
      "personal-team-blocked:spending-limit at https://grok.com",
    ),
  }).catch((e: unknown) => e);
  expect((noCredits as CapabilitySourceError).code).toBe("grok_no_credits");
  expect((noCredits as CapabilitySourceError).message).toBe(GROK_NO_CREDITS);
  expect((noCredits as CapabilitySourceError).message).not.toContain(
    "spending-limit",
  );
  // A media tool can fail with exit code 0 after the turn; the answer still says 429.
  const limited = await runner({
    code: 0,
    stdout: stdout(429, "rate_limit_exceeded"),
  }).catch((e: unknown) => e);
  expect((limited as CapabilitySourceError).code).toBe("rate_limited");
  expect((limited as CapabilitySourceError).message).toBe(
    "Grok's image limit was reached; try again later.",
  );
  expect((limited as CapabilitySourceError).message).not.toContain(
    "rate_limit_exceeded",
  );
  // The live answer shape: the tool failed inside a successful turn, exit 0.
  const live = await runner({
    code: 0,
    stdout: JSON.stringify({
      text: "I'll generate the image now.Image generation failed: the image service returned HTTP 429 (rate limit exceeded), so no file was saved.",
    }),
  }).catch((e: unknown) => e);
  expect((live as CapabilitySourceError).code).toBe("rate_limited");
  expect((live as CapabilitySourceError).message).toBe(
    "Grok's image limit was reached; try again later.",
  );
  expect((live as CapabilitySourceError).message).not.toContain("HTTP 429");
});

test("OB-69c: a media run that saved nothing, timed out or was cancelled says so plainly", async () => {
  const dir = dataDir();
  const runner = (out: Awaited<ReturnType<typeof run>>) =>
    grokMediaRun({
      dataDir: dir,
      env: {},
      detect: async () => install,
      run: async () => out,
      sessionId: () => "session-7",
    })({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: AbortSignal.timeout(5000),
    });
  await expect(
    runner({ code: 0, stdout: JSON.stringify({ text: "no file here" }) }),
  ).rejects.toThrow("did not save the image");
  await expect(runner(null)).rejects.toThrow("did not make the image in time");
  const controller = new AbortController();
  controller.abort();
  await expect(
    grokMediaRun({
      dataDir: dir,
      env: {},
      detect: async () => install,
      run: async () => null,
      sessionId: () => "session-8",
    })({
      accountId: "default",
      prompt: "a fox",
      slot: "image",
      signal: controller.signal,
    }),
  ).rejects.toThrow("cancelled");
});

test("the rate-limit parser reads both Grok shapes and never the far-end text", () => {
  expect(grokRateLimited('{"http_status":429}')).toBe(true);
  expect(grokRateLimited("API error (status 429 Too Many Requests)")).toBe(
    true,
  );
  // The live shape from 1.0.77's final answer after the tool was rate-limited.
  expect(
    grokRateLimited(
      "Image generation failed: the image service returned HTTP 429 (rate limit exceeded), so no file was saved.",
    ),
  ).toBe(true);
  expect(grokRateLimited('{"type":"result","text":"all good"}')).toBe(false);
  expect(grokRateLimited('{"http_status":402}')).toBe(false);
});

test("OB-69c: a Grok version the image run wasn't checked against never starts the CLI (Sol #495)", async () => {
  for (const version of [undefined, "1.1.0", "2.0.3", "garbage"]) {
    let started = false;
    const runner = grokMediaRun({
      dataDir: dataDir(),
      env: {},
      detect: async () => ({
        status: "managed" as const,
        path: "/usr/bin/grok",
        ...(version === undefined ? {} : { version }),
      }),
      run: async () => {
        started = true;
        return { code: 0, stdout: "{}" };
      },
    });
    await expect(
      runner({
        accountId: "work",
        prompt: "a red fox",
        slot: "image",
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow("hasn't been checked");
    expect(started).toBe(false);
  }
});

/* ---------------------------------------------------------------------------------------
 * OB-69d: Grok sources through the pool, with a pin
 * ------------------------------------------------------------------------------------- */

const poolRoute = {
  url: "http://127.0.0.1:40123",
  accessKey: "a".repeat(64),
  prefix: "g-abc123def456",
};
const MODELS = "  * grok-4.7 (default)\n  - grok-4.6\n";

test("a pinned pooled Grok search runs through the proxy with the account's model prefix, in that account's home", async () => {
  const dir = dataDir();
  const calls: { argv: string[]; env: Record<string, string> }[] = [];
  const fake: typeof run = async (argv, env) => {
    calls.push({ argv, env });
    return argv[1] === "models"
      ? { code: 0, stdout: MODELS }
      : {
          code: 0,
          stdout: JSON.stringify({ type: "result", result: "Grok answer" }),
        };
  };
  const runner = grokCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    pool: async () => poolRoute,
    pin: async () => poolRoute.prefix,
    run: fake,
  });
  await expect(
    runner({
      accountId: "default",
      pinAccountId: "a-0123456789abcdef01234567",
      query: "the news",
      slot: "x_search",
      signal: AbortSignal.timeout(1000),
    }),
  ).resolves.toBe("Grok answer");
  const search = calls.find((c) => c.argv[1] !== "models");
  if (!search) throw new Error("the search did not run");
  expect(search.argv).toContain("-m");
  expect(arg(search.argv, "-m")).toBe("g-abc123def456/grok-4.7");
  expect(search.env.XAI_API_KEY).toBe(poolRoute.accessKey);
  expect(search.env.GROK_XAI_API_BASE_URL).toBe("http://127.0.0.1:40123/v1");
  expect(search.env.HOME).toEndWith(
    "runtimes/grok/accounts/a-0123456789abcdef01234567/home",
  );
  // OB-69c: the search policy is unchanged by the pool.
  expect(arg(search.argv, "--tools")).toBe("x_search,XSearch");
  expect(arg(search.argv, "--permission-mode")).toBe("dontAsk");
});

test("the pool's own choice sends a plain model, and a pin that is not pooled is refused before the CLI runs", async () => {
  const dir = dataDir();
  const calls: string[][] = [];
  const fake: typeof run = async (argv) => {
    calls.push(argv);
    return {
      code: 0,
      stdout: JSON.stringify({ type: "result", result: "ok" }),
    };
  };
  const runner = grokCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    pool: async () => ({ ...poolRoute, prefix: null }),
    pin: async () => poolRoute.prefix,
    run: fake,
  });
  await runner({
    accountId: "a-0123456789abcdef01234567",
    query: "the news",
    slot: "web_search",
    signal: AbortSignal.timeout(1000),
  });
  expect(calls[0]).not.toContain("-m");

  const lost = grokCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    pool: async () => poolRoute,
    pin: async () => null,
    run: fake,
  });
  await expect(
    lost({
      accountId: "default",
      pinAccountId: "a-aaaaaaaaaaaaaaaaaaaaaaaa",
      query: "the news",
      slot: "web_search",
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toThrow("not available");
  expect(calls).toHaveLength(1);
});

test("OB-73 through the pool: a 402 in a search answer is the fixed sentence, never the far-end text", async () => {
  const dir = dataDir();
  const fake: typeof run = async (argv) =>
    argv[1] === "models"
      ? { code: 0, stdout: MODELS }
      : {
          code: 1,
          stdout: JSON.stringify({
            type: "error",
            message:
              '{"http_status":402,"error":"personal-team-blocked:spending-limit"}',
          }),
        };
  const runner = grokCapabilityRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    pool: async () => poolRoute,
    pin: async () => poolRoute.prefix,
    run: fake,
  });
  const error = await runner({
    accountId: "default",
    pinAccountId: "a-0123456789abcdef01234567",
    query: "the news",
    slot: "x_search",
    signal: AbortSignal.timeout(1000),
  }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(CapabilitySourceError);
  expect((error as CapabilitySourceError).message).toBe(GROK_NO_CREDITS);
  expect((error as CapabilitySourceError).message).not.toContain(
    "spending-limit",
  );
});

test("a pinned pooled image run keeps the single-tool allowlist and `--always-approve`, and names the account", async () => {
  const dir = dataDir();
  const calls: string[][] = [];
  const fake: typeof run = async (argv, _env, _timeout, options) => {
    calls.push(argv);
    if (argv[1] === "models") return { code: 0, stdout: MODELS };
    writeFileSync(join(options?.cwd ?? "", "image.png"), png);
    return {
      code: 0,
      stdout: JSON.stringify({ type: "result", result: "image.png" }),
    };
  };
  const runner = grokMediaRun({
    dataDir: dir,
    env: {},
    detect: async () => install,
    pool: async () => poolRoute,
    pin: async () => poolRoute.prefix,
    run: fake,
    sessionId: () => "11111111-1111-4111-8111-111111111111",
  });
  const media = await runner({
    accountId: "default",
    pinAccountId: "a-0123456789abcdef01234567",
    prompt: "a red apple",
    slot: "image",
    signal: AbortSignal.timeout(2000),
  });
  expect(media.bytes.byteLength).toBeGreaterThan(0);
  const image = calls.find((argv) => argv[1] !== "models");
  if (!image) throw new Error("the image run did not start");
  expect(arg(image, "-m")).toBe("g-abc123def456/grok-4.7");
  expect(arg(image, "--tools")).toBe(GROK_MEDIA_TOOLS.image);
  expect(image).toContain("--always-approve");
  expect(arg(image, "--disallowed-tools")).toContain("run_terminal_cmd");
  expect(arg(image, "--disallowed-tools")).not.toContain(
    GROK_MEDIA_TOOLS.image,
  );
});
