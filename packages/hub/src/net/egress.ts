/**
 * Egress control for fetches the Hub makes on someone else's say-so (SEC-28, INV-19,
 * T4.06): `web_fetch` today, and the Hub browser and push endpoints (H-31) when they land.
 *
 * Two parts, used together:
 * - `egressPolicy` decides from the resolved addresses: public is fine; link-local,
 *   metadata, multicast and unspecified are never fine; private (LAN, unique-local,
 *   loopback) only when the operator allow-listed a range that holds it. Loopback is only
 *   matched by an entry that is itself loopback, so a broad `0.0.0.0/0` can't open the
 *   Hub's own services by accident.
 * - `pinnedFetch` then connects to exactly those addresses. Resolving again to connect
 *   would let a name answer "public" to the check and "private" to the connect (DNS
 *   rebinding); here the socket's lookup is answered from the checked list. TLS still
 *   verifies the certificate against the hostname, and the Host header is the URL's.
 *
 * `pinnedFetch` speaks plain node:http(s), so it ignores HTTP(S)_PROXY. Behind an egress
 * proxy, inject a fetch that uses it: the proxy then does the resolving, and the address
 * check here still refuses names that resolve privately on the Hub's own resolver.
 */
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { addressGroups, classifyAddress } from "../providers/hosts.ts";

/** What the Hub sends; a subset of `RequestInit` so a plain fetch fits too. */
export interface PinnedInit {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  headers: Record<string, string>;
  /** A string body, or raw bytes (H-31 pushes a binary `aes128gcm` ciphertext). */
  body?: string | Uint8Array<ArrayBuffer>;
  redirect: "manual";
  signal: AbortSignal;
}

/** Fetches `url`, connecting only to `addresses` (already checked by `egressPolicy`). */
export type PinnedFetch = (
  url: string,
  init: PinnedInit,
  addresses: readonly string[],
) => Promise<Response>;

interface Range {
  groups: number[];
  bits: number;
  loopback: boolean;
}

function isLoopback(g: readonly number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
  if (g0 !== 0 || g1 !== 0 || g2 !== 0 || g3 !== 0 || g4 !== 0) return false;
  if (g5 === 0 && g6 === 0 && g7 === 1) return true; // ::1
  return g5 === 0xffff && (g6 ?? 0) >> 8 === 127; // 127.0.0.0/8
}

function inRange(g: readonly number[], r: Range): boolean {
  for (let i = 0, left = r.bits; left > 0; i++, left -= 16) {
    const mask = left >= 16 ? 0xffff : (0xffff << (16 - left)) & 0xffff;
    if (((g[i] ?? 0) & mask) !== ((r.groups[i] ?? 0) & mask)) return false;
  }
  return true;
}

/** Parses `10.0.0.0/8`, `fd00::/8` or a bare address. Throws on a bad entry: it's config. */
function parseRange(entry: string): Range {
  const slash = entry.indexOf("/");
  const address = slash === -1 ? entry : entry.slice(0, slash);
  const groups = addressGroups(address);
  const family = isIP(address);
  if (!groups) throw new Error("egress allow-list: an entry is not an address");
  const max = family === 4 ? 32 : 128;
  const raw = slash === -1 ? String(max) : entry.slice(slash + 1);
  const prefix = Number(raw);
  if (!/^\d{1,3}$/.test(raw) || prefix > max) {
    throw new Error("egress allow-list: an entry has a bad prefix length");
  }
  // An IPv4 range sits inside ::ffff:0:0/96, where addressGroups puts IPv4 addresses.
  const bits = family === 4 ? 96 + prefix : prefix;
  return { groups, bits, loopback: isLoopback(groups) && bits >= 104 };
}

export type EgressVerdict = "ok" | "blocked";

export interface EgressPolicy {
  /** "ok" only if every address may be reached. */
  check(addresses: readonly string[]): EgressVerdict;
}

/**
 * The policy for a list of allow-listed ranges (empty by default: public only). Forbidden
 * addresses stay forbidden whatever the list says.
 */
export function egressPolicy(allow: readonly string[] = []): EgressPolicy {
  const ranges = allow.map((e) => parseRange(e.trim()));
  return {
    check(addresses) {
      if (addresses.length === 0) return "blocked";
      for (const address of addresses) {
        const cls = classifyAddress(address);
        if (cls === "public") continue;
        if (cls === "forbidden") return "blocked";
        const g = addressGroups(address);
        if (!g) return "blocked";
        const loop = isLoopback(g);
        if (!ranges.some((r) => (!loop || r.loopback) && inRange(g, r))) {
          return "blocked";
        }
      }
      return "ok";
    },
  };
}

/** Statuses whose response has no body (the Response constructor refuses one). */
const NULL_BODY = new Set([204, 205, 304]);

export const pinnedFetch: PinnedFetch = (url, init, addresses) =>
  new Promise<Response>((resolve, reject) => {
    const target = new URL(url);
    const pinned = addresses.map((address) => ({
      address,
      family: isIP(address),
    }));
    const first = pinned[0];
    if (!first || pinned.some((p) => p.family === 0)) {
      reject(new Error("no address to connect to"));
      return;
    }
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) callback(null, pinned);
      else callback(null, first.address, first.family);
    };
    const host =
      target.hostname.startsWith("[") && target.hostname.endsWith("]")
        ? target.hostname.slice(1, -1)
        : target.hostname;
    const https = target.protocol === "https:";
    const request = https ? httpsRequest : httpRequest;
    const req = request(
      {
        protocol: target.protocol,
        // An IP literal is connected to as is (it is the one address checked).
        host,
        port: target.port || (https ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: init.method,
        // node:http doesn't decompress; asking for identity keeps the byte cap honest.
        headers: { ...init.headers, "accept-encoding": "identity" },
        signal: init.signal,
        lookup,
        ...(https && isIP(host) === 0 ? { servername: host } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 599) {
          res.destroy();
          reject(new Error("unexpected status"));
          return;
        }
        resolve(
          new Response(NULL_BODY.has(status) ? null : toStream(res), {
            status,
            headers: toHeaders(res.rawHeaders),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });

function toHeaders(raw: readonly string[]): Headers {
  const headers = new Headers();
  for (let i = 0; i + 1 < raw.length; i += 2) {
    try {
      headers.append(raw[i] ?? "", raw[i + 1] ?? "");
    } catch {
      // A header the Fetch API won't hold is dropped, not fatal.
    }
  }
  return headers;
}

/** The body as a web stream, with backpressure, that closes the socket when cancelled. */
function toStream(res: IncomingMessage): ReadableStream<Uint8Array> {
  let finished = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      res.on("data", (chunk: Buffer) => {
        if (finished) return;
        controller.enqueue(new Uint8Array(chunk));
        if ((controller.desiredSize ?? 0) <= 0) res.pause();
      });
      res.on("end", () => {
        if (finished) return;
        finished = true;
        controller.close();
      });
      res.on("error", (e) => {
        if (finished) return;
        finished = true;
        controller.error(e);
      });
    },
    pull() {
      res.resume();
    },
    cancel() {
      finished = true;
      res.destroy();
    },
  });
}
