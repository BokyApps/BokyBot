import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBwrap } from "./acp.ts";
import {
  goKeyReadArgs,
  OPENCODE_GO_USAGE_URL,
  opencodeGoKey,
  opencodeGoUsage,
  opencodeGoWindows,
  READ_GO_KEY,
} from "./opencode-usage.ts";

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
});

const KEY = `go-${"k".repeat(40)}`;
/** The host's bubblewrap, if it can sandbox here; the live sandbox test needs it. */
const bwrap = await findBwrap();

async function home() {
  const dir = await mkdtemp(join(tmpdir(), "boky-ocgo-"));
  dirs.push(dir);
  const data = join(dir, ".local", "share", "opencode");
  await mkdir(data, { recursive: true });
  return { dir, data };
}

/** OpenCode 2's credential table, as `opencode.db` had it on 2026-11-06. */
function credentialDb(path: string, rows: [string, string, number][]) {
  const db = new Database(path, { create: true });
  db.exec(`CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT,
    connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)`);
  rows.forEach(([integration, value, active], i) => {
    db.query(
      "INSERT INTO credential VALUES (?, ?, '', ?, NULL, NULL, ?, ?, ?)",
    ).run(`c${i}`, integration, value, active, i, i);
  });
  db.close();
}

describe("OpenCode Go usage bars", () => {
  test("the three windows are read as used percentages, with their reset times", () => {
    // The shape opencode.ai answered on 2026-11-06 (values made up).
    const body = {
      usage: {
        rolling: {
          status: "ok",
          percent: 12,
          resetsAt: "2026-11-06T16:02:35.411Z",
        },
        weekly: { status: "ok", percent: 0, resetsAt: "2026-11-09T00:00:00Z" },
        monthly: {
          status: "ok",
          percent: 97,
          resetsAt: "2026-11-08T14:29:07Z",
        },
      },
    };
    expect(opencodeGoWindows(body)).toEqual([
      {
        name: "5-hour",
        usedPercent: 12,
        resetsAt: Date.parse("2026-11-06T16:02:35.411Z"),
      },
      {
        name: "Weekly",
        usedPercent: 0,
        resetsAt: Date.parse("2026-11-09T00:00:00Z"),
      },
      {
        name: "Monthly",
        usedPercent: 97,
        resetsAt: Date.parse("2026-11-08T14:29:07Z"),
      },
    ]);
  });

  test("a spent window with no number shows as full, and junk is dropped rather than shown", () => {
    expect(
      opencodeGoWindows({
        usage: {
          rolling: { status: "rate-limited" },
          weekly: { percent: "lots", resetsAt: "never" },
          monthly: { status: "ok", percent: 250, resetsAt: 5 },
        },
      }),
    ).toEqual([
      { name: "5-hour", usedPercent: 100 },
      { name: "Monthly", usedPercent: 100 },
    ]);
    expect(opencodeGoWindows("<html>")).toEqual([]);
  });

  /** The read script as the sandbox runs it, pointed at a plain folder. */
  async function script(dir: string) {
    const child = Bun.spawn([process.execPath, "-e", READ_GO_KEY], {
      env: { OC_DIR: dir },
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(child.stdout).text();
    await child.exited;
    return out;
  }
  const direct = (dir: string) =>
    opencodeGoKey(dir, {
      bwrap: "/usr/bin/bwrap",
      run: async () => script(join(dir, ".local", "share", "opencode")),
    });

  test("the Go key is read from OpenCode 2's database, and only the active Go row counts", async () => {
    const { dir, data } = await home();
    credentialDb(join(data, "opencode.db"), [
      [
        "opencode",
        JSON.stringify({ type: "api", key: `zen-${"z".repeat(30)}` }),
        1,
      ],
      ["opencode-go", JSON.stringify({ type: "api", key: KEY }), 1],
      // Signed out of later: newer, but not the one in use.
      [
        "opencode-go",
        JSON.stringify({ type: "api", key: `old-${"o".repeat(30)}` }),
        0,
      ],
    ]);
    expect(await direct(dir)).toBe(KEY);
  });

  test("an OpenCode home with no Go sign-in gives no key, so no bars", async () => {
    const { dir, data } = await home();
    expect(await direct(dir)).toBeNull();
    credentialDb(join(data, "opencode.db"), [
      ["opencode", JSON.stringify({ type: "api", key: KEY }), 1],
    ]);
    expect(await direct(dir)).toBeNull();
  });

  test("OpenCode 1's auth.json still works", async () => {
    const { dir, data } = await home();
    await writeFile(
      join(data, "auth.json"),
      JSON.stringify({ "opencode-go": { type: "api", key: KEY } }),
    );
    expect(await direct(dir)).toBe(KEY);
  });

  test("with no sandbox nothing is read, and a key that could split a header is never used", async () => {
    let ran = false;
    expect(
      await opencodeGoKey("/x", {
        bwrap: undefined,
        run: async () => {
          ran = true;
          return JSON.stringify({ key: KEY });
        },
      }),
    ).toBeNull();
    expect(ran).toBe(false);
    expect(
      await opencodeGoKey("/x", {
        bwrap: "/usr/bin/bwrap",
        run: async () => JSON.stringify({ key: `${KEY}\r\nX-Evil: 1` }),
      }),
    ).toBeNull();
  });

  test("the read's sandbox mounts the account home and system libraries only, with no network", () => {
    const argv = goKeyReadArgs("/usr/bin/bwrap", "/opt/bun", "/data/oc/home");
    expect(argv.slice(0, 5)).toEqual([
      "/usr/bin/bwrap",
      "--unshare-all",
      "--die-with-parent",
      "--new-session",
      "--clearenv",
    ]);
    const sources: string[] = [];
    argv.forEach((a, k) => {
      if (/^--(ro-)?bind(-try)?$/.test(a)) sources.push(argv[k + 1] as string);
    });
    expect(sources).toEqual([
      "/usr",
      "/lib",
      "/lib64",
      "/opt/bun",
      "/data/oc/home",
    ]);
    expect(argv).not.toContain("/");
  });

  test.skipIf(!bwrap)(
    "a bot that links the store's folder at another account's store gets the Hub to read nothing (Sol, #410)",
    async () => {
      const victim = await home();
      credentialDb(join(victim.data, "opencode.db"), [
        ["opencode-go", JSON.stringify({ type: "api", key: KEY }), 1],
      ]);
      // The sandboxed read finds a real store in place.
      expect(await opencodeGoKey(victim.dir, { bwrap })).toBe(KEY);
      // A bot's home whose `.local/share/opencode` is a link to the victim's store.
      const bot = await mkdtemp(join(tmpdir(), "boky-ocgo-bot-"));
      dirs.push(bot);
      await mkdir(join(bot, ".local", "share"), { recursive: true });
      await symlink(victim.data, join(bot, ".local", "share", "opencode"));
      expect(await opencodeGoKey(bot, { bwrap })).toBeNull();
      // And a linked parent higher up.
      const bot2 = await mkdtemp(join(tmpdir(), "boky-ocgo-bot-"));
      dirs.push(bot2);
      await symlink(join(victim.dir, ".local"), join(bot2, ".local"));
      expect(await opencodeGoKey(bot2, { bwrap })).toBeNull();
    },
  );

  test("the key goes only to opencode.ai's usage URL, and a failure names the status, never the key", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const answer = (status: number, body: unknown) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push({
          url: String(url),
          auth: new Headers(init?.headers).get("authorization"),
        });
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch;
    expect(
      await opencodeGoUsage(
        KEY,
        answer(200, { usage: { weekly: { status: "ok", percent: 40 } } }),
      ),
    ).toEqual([{ name: "Weekly", usedPercent: 40 }]);
    expect(seen).toEqual([
      { url: OPENCODE_GO_USAGE_URL, auth: `Bearer ${KEY}` },
    ]);
    const err = await opencodeGoUsage(KEY, answer(403, { key: KEY })).catch(
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("OpenCode Go usage answered 403");
    expect((err as Error).message).not.toContain(KEY);
  });

  test("a garbled success or a dropped connection gives a fixed error, never the reply's text (Sol, #410)", async () => {
    const SENTINEL = "SENTINEL_echoed_secret_123";
    const garbled = (async () =>
      new Response(`{"usage": ${SENTINEL}`, {
        status: 200,
      })) as unknown as typeof fetch;
    const e1 = await opencodeGoUsage(KEY, garbled).catch((e: Error) => e);
    expect((e1 as Error).message).toBe("OpenCode Go usage unreadable");
    const dropped = (async () => {
      throw new Error(`socket closed after ${SENTINEL} ${KEY}`);
    }) as unknown as typeof fetch;
    const e2 = await opencodeGoUsage(KEY, dropped).catch((e: Error) => e);
    expect((e2 as Error).message).toBe("OpenCode Go usage unreachable");
  });
});
