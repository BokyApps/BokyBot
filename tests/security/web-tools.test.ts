/**
 * Abuse cases for H-22's `web_fetch` (INV-19, T4.06): the URL comes from the model, which
 * can be steered by anything it read, so it must never reach the Hub's own network. These
 * run against a real server on loopback with the real resolver where they can: the server
 * must see no request at all.
 *
 * SEC-28 adds the rest: the connection is pinned to the checked address (DNS rebinding
 * between the check and the connect), and private ranges open only through an explicit
 * operator allow-list that can never open metadata or link-local ranges.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  egressPolicy,
  type FetchLike,
  htmlToMarkdown,
  type Lookup,
  type PinnedFetch,
  webFetchTool,
} from "@bokybot/hub";
import type { Bot, UserId } from "@bokybot/protocol";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function localServer() {
  const hits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      hits.push(new URL(req.url).pathname);
      return new Response("<p>internal admin panel</p>", {
        headers: { "content-type": "text/html" },
      });
    },
  });
  cleanups.push(() => server.stop(true));
  return { port: server.port, hits };
}

const ctx = () => ({
  userId: "user_sec000" as UserId,
  // web tools don't read the bot.
  bot: { skills: [] } as unknown as Bot,
  signal: new AbortController().signal,
  tainted: false,
});

describe("SEC H-22: web_fetch never reaches the Hub's own network", () => {
  test("loopback in every spelling is refused and the local server sees nothing", async () => {
    const { port, hits } = localServer();
    const tool = webFetchTool();
    for (const url of [
      `http://127.0.0.1:${port}/admin`,
      `http://localhost:${port}/admin`,
      `http://2130706433:${port}/admin`,
      `http://0x7f.1:${port}/admin`,
      `http://[::ffff:127.0.0.1]:${port}/admin`,
      `http://[::1]:${port}/admin`,
    ]) {
      const result = await tool.run({ url }, ctx());
      expect(result.error?.code).toBe("blocked_address");
      expect(result.output).not.toContain("internal");
    }
    expect(hits).toEqual([]);
  });

  test("a public-looking name that resolves to a metadata or private address is refused", async () => {
    const sent: string[] = [];
    const fetch: FetchLike = async (url) => {
      sent.push(String(url));
      return new Response("secret");
    };
    for (const addresses of [
      ["169.254.169.254"],
      ["93.184.216.34", "10.0.0.1"],
      ["fd00:ec2::254"],
      ["64:ff9b::a9fe:a9fe"],
    ]) {
      const lookup: Lookup = async () => addresses;
      const result = await webFetchTool({ fetch, lookup }).run(
        { url: "https://totally-public.example/" },
        ctx(),
      );
      expect(result.error?.code).toBe("blocked_address");
    }
    expect(sent).toEqual([]);
  });

  test("a public page that redirects to the metadata service or loopback is stopped at that hop", async () => {
    const { port, hits } = localServer();
    for (const target of [
      "http://169.254.169.254/latest/meta-data/iam/",
      `http://127.0.0.1:${port}/admin`,
      `http://localhost:${port}/admin`,
    ]) {
      const sent: string[] = [];
      const fetch: FetchLike = async (url) => {
        sent.push(String(url));
        return new Response(null, {
          status: 302,
          headers: { location: target },
        });
      };
      const lookup: Lookup = async (host) =>
        host === "evil.example" ? ["93.184.216.34"] : ["127.0.0.1"];
      const result = await webFetchTool({ fetch, lookup }).run(
        { url: "https://evil.example/r" },
        ctx(),
      );
      expect(result.error?.code).toBe("blocked_address");
      expect(sent).toEqual(["https://evil.example/r"]);
    }
    expect(hits).toEqual([]);
  });

  test("non-http schemes are refused, including through a redirect", async () => {
    const fetch: FetchLike = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "file:///etc/passwd" },
      });
    const lookup: Lookup = async () => ["93.184.216.34"];
    const result = await webFetchTool({ fetch, lookup }).run(
      { url: "https://evil.example/" },
      ctx(),
    );
    expect(result.error?.code).toBe("invalid_url");
    expect(result.output).not.toContain("passwd");
  });

  test("a page that never ends is cut at the byte cap, and one that never answers times out", async () => {
    const lookup: Lookup = async () => ["93.184.216.34"];
    const endless: FetchLike = async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new TextEncoder().encode("<p>more</p>".repeat(1000)));
          },
        }),
        { headers: { "content-type": "text/html" } },
      );
    const cut = await webFetchTool({
      fetch: endless,
      lookup,
      maxBytes: 64 * 1024,
    }).run({ url: "https://endless.example/" }, ctx());
    expect(cut).toMatchObject({ status: "ok", truncated: true });

    const silent: FetchLike = (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        );
      });
    const started = Date.now();
    const slow = await webFetchTool({
      fetch: silent,
      lookup,
      timeoutMs: 100,
    }).run({ url: "https://slow.example/" }, ctx());
    expect(slow.error?.code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("SEC-28: a page that stalls part way is reported as cut", () => {
  test("a body that stops sending until the timeout comes back truncated, not as a whole page", async () => {
    const fetch: FetchLike = async (_url, init) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("<p>abc</p>"));
            init?.signal?.addEventListener("abort", () =>
              c.error(new Error("aborted")),
            );
          },
        }),
        { headers: { "content-type": "text/html" } },
      );
    const result = await webFetchTool({
      fetch,
      lookup: async () => ["93.184.216.34"],
      timeoutMs: 100,
    }).run({ url: "https://stall.example/" }, ctx());
    expect(result).toMatchObject({ status: "ok", truncated: true });
  });
});

describe("SEC H-22: a hostile page can't stall the Hub in the HTML converter (review HIGH-1)", () => {
  // Each of these took seconds to minutes (or ran out of memory) before the fix, at a
  // fraction of the 2 MiB a page may be. The converter runs on the Hub's only event loop.
  const TWO_MIB = 2 * 1024 * 1024;
  const cases: [string, string][] = [
    [
      "a long run of spaces inside <pre>",
      `<pre>${" ".repeat(TWO_MIB - 20)}x</pre>`,
    ],
    [
      "thousands of nested lists",
      `${"<ul>".repeat(150_000)}${"<li>x".repeat(150_000)}`,
    ],
    [
      "thousands of nested links around many chunks",
      `${"<a href=x>".repeat(60_000)}${"y<b>".repeat(120_000)}${"</a>".repeat(60_000)}`,
    ],
  ];
  for (const [name, html] of cases) {
    test(`${name}: converted in well under a second, with bounded output`, () => {
      const started = performance.now();
      const { markdown } = htmlToMarkdown(html, "https://e.com/", {
        maxChars: 120_000,
      });
      expect(performance.now() - started).toBeLessThan(1500);
      expect(markdown.length).toBeLessThan(200_000);
    });
  }

  test("through web_fetch, such a page comes back cut rather than hanging", async () => {
    const lookup: Lookup = async () => ["93.184.216.34"];
    const fetch: FetchLike = async () =>
      new Response(`${"<ul>".repeat(100_000)}${"<li>x".repeat(100_000)}`, {
        headers: { "content-type": "" },
      });
    const started = performance.now();
    const result = await webFetchTool({ fetch, lookup }).run(
      { url: "https://evil.example/" },
      ctx(),
    );
    expect(result.status).toBe("ok");
    expect(performance.now() - started).toBeLessThan(2000);
    expect(result.output.length).toBeLessThanOrEqual(60_000);
  });
});

describe("SEC-28: DNS rebinding and the allow-list", () => {
  test("a name that answers public to the check and loopback afterwards is still fetched from the checked address", async () => {
    let lookups = 0;
    const lookup: Lookup = async () =>
      lookups++ === 0 ? ["93.184.216.34"] : ["127.0.0.1"];
    const pinnedTo: (readonly string[])[] = [];
    const fetch: PinnedFetch = async (_url, _init, addresses) => {
      pinnedTo.push(addresses);
      return new Response("ok", { headers: { "content-type": "text/plain" } });
    };
    const result = await webFetchTool({ fetch, lookup }).run(
      { url: "https://rebind.example/" },
      ctx(),
    );
    expect(result.status).toBe("ok");
    expect(lookups).toBe(1);
    expect(pinnedTo).toEqual([["93.184.216.34"]]);
  });

  test("the real connector never re-resolves: a rebinding name can't reach a loopback server", async () => {
    const { port, hits } = localServer();
    // The check sees loopback, so it is refused before any connection is made...
    const refused = await webFetchTool({
      lookup: async () => ["127.0.0.1"],
    }).run({ url: `http://rebind.invalid:${port}/admin` }, ctx());
    expect(refused.error?.code).toBe("blocked_address");
    // ...and broad allow-list entries don't open loopback either.
    const broad = await webFetchTool({
      lookup: async () => ["127.0.0.1"],
      allow: ["0.0.0.0/0", "::/0"],
    }).run({ url: `http://rebind.invalid:${port}/admin` }, ctx());
    expect(broad.error?.code).toBe("blocked_address");
    expect(hits).toEqual([]);
  });

  test("a private range opens only when the operator lists it, and only that range", async () => {
    const sent: string[] = [];
    const fetch: FetchLike = async (url) => {
      sent.push(String(url));
      return new Response("wiki", {
        headers: { "content-type": "text/plain" },
      });
    };
    const lookup: Lookup = async (host) =>
      host === "wiki.home.example" ? ["192.168.1.20"] : ["192.168.7.1"];
    const closed = await webFetchTool({ fetch, lookup }).run(
      { url: "http://wiki.home.example/" },
      ctx(),
    );
    expect(closed.error?.code).toBe("blocked_address");
    const open = webFetchTool({ fetch, lookup, allow: ["192.168.1.0/24"] });
    expect(
      (await open.run({ url: "http://wiki.home.example/" }, ctx())).status,
    ).toBe("ok");
    const other = await open.run({ url: "http://router.home.example/" }, ctx());
    expect(other.error?.code).toBe("blocked_address");
    expect(sent).toEqual(["http://wiki.home.example/"]);
  });

  test("an allow-listed address that is really a loopback server is reached, proving the pin, only when loopback itself is listed", async () => {
    const { port, hits } = localServer();
    const result = await webFetchTool({
      lookup: async () => ["127.0.0.1"],
      allow: ["127.0.0.1"],
    }).run({ url: `http://intranet.invalid:${port}/page` }, ctx());
    expect(result.status).toBe("ok");
    expect(result.output).toContain("internal admin panel");
    expect(hits).toEqual(["/page"]);
  });

  test("the fake-IP proxy range is not a special case for the strict egress policy (BUG-03)", async () => {
    // The provider path allows `198.18.0.0/15` for the owner; every other egress path must
    // keep treating it as private (decisions.md, 2026-10-12). Pinned so a later change to
    // the class check can't quietly open it.
    const policy = egressPolicy();
    expect(policy.check(["198.18.0.1"])).toBe("blocked");
    expect(policy.check(["::ffff:198.18.0.1"])).toBe("blocked");
    expect(egressPolicy(["198.18.0.0/15"]).check(["198.18.0.1"])).toBe("ok");

    // ...and the tool that uses the policy refuses it end to end.
    const sent: string[] = [];
    const fetch: FetchLike = async (url) => {
      sent.push(String(url));
      return new Response("ok");
    };
    const closed = await webFetchTool({
      fetch,
      lookup: async () => ["198.18.0.1"],
    }).run({ url: "http://proxy.example/" }, ctx());
    expect(closed.error?.code).toBe("blocked_address");
    expect(sent).toEqual([]);
  });

  test("metadata and link-local addresses stay blocked whatever the allow-list says", async () => {
    const sent: string[] = [];
    const fetch: FetchLike = async (url) => {
      sent.push(String(url));
      return new Response("creds");
    };
    const allow = [
      "0.0.0.0/0",
      "::/0",
      "169.254.169.254",
      "fd00:ec2::254",
      "fc00::/7",
    ];
    for (const addresses of [
      ["169.254.169.254"],
      ["fd00:ec2::254"],
      ["fd20:ce::254"],
      // Loopback and metadata behind translated IPv6 forms (SEC-28 review L-2, L-3).
      ["64:ff9b::7f00:1"],
      ["::ffff:0:7f00:1"],
      ["2002:7f00:1::1"],
      ["64:ff9b:1:a9fe:a9:fe00:808:808"],
      ["100.100.100.200"],
      ["fe80::1"],
    ]) {
      const result = await webFetchTool({
        fetch,
        lookup: async () => addresses,
        allow,
      }).run({ url: "http://meta.example/" }, ctx());
      expect(result.error?.code).toBe("blocked_address");
    }
    expect(sent).toEqual([]);
  });
});
