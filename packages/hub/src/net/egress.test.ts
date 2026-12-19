import { afterEach, describe, expect, test } from "bun:test";
import { egressPolicy, type PinnedInit, pinnedFetch } from "./egress.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

describe("egressPolicy", () => {
  test("public addresses pass and an empty answer is blocked", () => {
    const p = egressPolicy();
    expect(p.check(["93.184.216.34", "2606:2800:220:1::1"])).toBe("ok");
    expect(p.check([])).toBe("blocked");
  });

  test("private and loopback addresses are blocked unless allow-listed", () => {
    const p = egressPolicy();
    for (const a of [
      "10.0.0.1",
      "192.168.1.5",
      "fd12::1",
      "127.0.0.1",
      "::1",
    ]) {
      expect(p.check([a])).toBe("blocked");
    }
    const lan = egressPolicy(["192.168.1.0/24", "fd12::/16"]);
    expect(lan.check(["192.168.1.5"])).toBe("ok");
    expect(lan.check(["::ffff:192.168.1.5"])).toBe("ok");
    expect(lan.check(["fd12:3::9"])).toBe("ok");
    expect(lan.check(["192.168.2.5"])).toBe("blocked");
  });

  test("one unlisted private address among public ones blocks the whole name", () => {
    expect(egressPolicy().check(["93.184.216.34", "10.0.0.1"])).toBe("blocked");
  });

  test("metadata and link-local addresses can't be allow-listed", () => {
    const p = egressPolicy([
      "0.0.0.0/0",
      "::/0",
      "fd00::/8",
      "fd00:ec2::254/128",
      "169.254.0.0/16",
    ]);
    for (const a of [
      "169.254.169.254",
      "fd00:ec2::254",
      "FD00:0EC2:0000:0000:0000:0000:0000:0254",
      "fd00:ec2::254%eth0",
      "fd20:ce::254",
      "fe80::1",
      "0.0.0.0",
    ]) {
      expect(p.check([a])).toBe("blocked");
    }
  });

  test("loopback is only opened by an entry that is itself loopback", () => {
    const broad = egressPolicy(["0.0.0.0/0", "::/0", "120.0.0.0/4"]);
    expect(broad.check(["127.0.0.1"])).toBe("blocked");
    expect(broad.check(["::1"])).toBe("blocked");
    expect(broad.check(["10.0.0.1"])).toBe("ok");
    expect(egressPolicy(["127.0.0.1"]).check(["127.0.0.1"])).toBe("ok");
    expect(egressPolicy(["::1"]).check(["::1"])).toBe("ok");
  });

  test("a malformed allow-list entry is a configuration error", () => {
    for (const bad of [
      "nope",
      "10.0.0.0/",
      "10.0.0.0/33",
      "10.0.0.0/-1",
      "10.0.0.0/8x",
      "fd00::/129",
      "wiki.home.lan",
    ]) {
      expect(() => egressPolicy([bad])).toThrow(/egress allow-list/);
    }
  });
});

describe("pinnedFetch", () => {
  function server(handler: (req: Request) => Response) {
    const seen: { host: string | null; path: string }[] = [];
    const s = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        seen.push({
          host: req.headers.get("host"),
          path: u.pathname + u.search,
        });
        return handler(req);
      },
    });
    cleanups.push(() => s.stop(true));
    return { port: s.port, seen };
  }

  const init = (): PinnedInit => ({
    method: "GET",
    headers: { "user-agent": "test" },
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });

  test("connects to the pinned address, never resolving the name, and keeps the Host header", async () => {
    const { port, seen } = server(
      () =>
        new Response("hello", {
          headers: { "content-type": "text/plain", "x-a": "1" },
        }),
    );
    // `.invalid` never resolves (RFC 6761): reaching the server proves the pin was used.
    const res = await pinnedFetch(
      `http://pinned.invalid:${port}/p?q=1`,
      init(),
      ["127.0.0.1"],
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-a")).toBe("1");
    expect(await res.text()).toBe("hello");
    expect(seen).toEqual([{ host: `pinned.invalid:${port}`, path: "/p?q=1" }]);
  });

  test("redirects come back to the caller unfollowed", async () => {
    const { port, seen } = server(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/" },
        }),
    );
    const res = await pinnedFetch(`http://r.invalid:${port}/`, init(), [
      "127.0.0.1",
    ]);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://169.254.169.254/");
    expect(seen).toHaveLength(1);
  });

  test("a no-content answer has no body, and an empty address list never connects", async () => {
    const { port, seen } = server(() => new Response(null, { status: 204 }));
    const res = await pinnedFetch(`http://n.invalid:${port}/`, init(), [
      "127.0.0.1",
    ]);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    await expect(
      pinnedFetch(`http://n.invalid:${port}/`, init(), []),
    ).rejects.toThrow();
    await expect(
      pinnedFetch(`http://n.invalid:${port}/`, init(), ["not-an-ip"]),
    ).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });

  test("cancelling the body stops the download", async () => {
    let sent = 0;
    const { port } = server(
      () =>
        new Response(
          new ReadableStream({
            pull(c) {
              sent += 1;
              c.enqueue(new Uint8Array(64 * 1024));
              if (sent > 10_000) c.close();
            },
          }),
        ),
    );
    const res = await pinnedFetch(`http://c.invalid:${port}/`, init(), [
      "127.0.0.1",
    ]);
    const reader = res.body?.getReader();
    await reader?.read();
    await reader?.cancel();
    await Bun.sleep(50);
    expect(sent).toBeLessThan(10_000);
  });
});
