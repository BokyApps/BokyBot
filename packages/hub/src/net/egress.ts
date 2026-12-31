/**
 * Egress control (SEC-28, INV-19): `egressPolicy` classifies resolved addresses
 * (forbidden stays forbidden regardless of allow-list; loopback requires a loopback entry),
 * and `pinnedFetch` connects exclusively to the already-checked addresses to block DNS rebinding.
 */
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { addressGroups, classifyAddress } from "../providers/hosts.ts";

export interface PinnedInit {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  headers: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  redirect: "manual";
  signal: AbortSignal;
}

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
  return (
    (g5 === 0 && g6 === 0 && g7 === 1) ||
    (g5 === 0xffff && (g6 ?? 0) >> 8 === 127)
  );
}

function inRange(g: readonly number[], r: Range): boolean {
  for (let i = 0, left = r.bits; left > 0; i++, left -= 16) {
    const mask = left >= 16 ? 0xffff : (0xffff << (16 - left)) & 0xffff;
    if (((g[i] ?? 0) & mask) !== ((r.groups[i] ?? 0) & mask)) return false;
  }
  return true;
}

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
  const bits = family === 4 ? 96 + prefix : prefix;
  return { groups, bits, loopback: isLoopback(groups) && bits >= 104 };
}

export type EgressVerdict = "ok" | "blocked";

export interface EgressPolicy {
  check(addresses: readonly string[]): EgressVerdict;
}

function isAwsIpv6Imds(g: readonly number[]): boolean {
  return (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  );
}

export function egressPolicy(allow: readonly string[] = []): EgressPolicy {
  const ranges = allow.map((e) => parseRange(e.trim()));
  return {
    check(addresses) {
      if (addresses.length === 0) return "blocked";
      for (const address of addresses) {
        const cls = classifyAddress(address);
        if (cls === "forbidden") return "blocked";
        const g = addressGroups(address);
        if (g && isAwsIpv6Imds(g)) return "blocked";
        if (cls === "public") continue;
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
    const req = (https ? httpsRequest : httpRequest)(
      {
        protocol: target.protocol,
        host,
        port: target.port || (https ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: init.method,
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
          new Response(
            init.method === "HEAD" || NULL_BODY.has(status)
              ? null
              : toStream(res),
            {
              status,
              headers: toHeaders(res.rawHeaders),
            },
          ),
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
      // Drop headers rejected by Fetch API.
    }
  }
  return headers;
}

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
