import { isIP } from "node:net";
import { addressGroups } from "../providers/hosts.ts";

/** Entry `hops` from the right of `X-Forwarded-For`, or `peer` when `hops <= 0`. */
export function clientAddress(
  peer: string,
  forwardedFor: string | null | undefined,
  hops: number,
): string {
  if (hops <= 0) return peer;
  const chain = (forwardedFor ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  return chain[chain.length - hops]?.slice(0, 64) ?? peer;
}

/** Canonical per-address throttle bucket: IPv4 as-is (including v4-mapped v6), IPv6 by /64. */
export function addressGroup(address: string): string {
  const bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (isIP(bare) !== 6) return bare;
  const g = addressGroups(bare);
  if (!g) return bare;
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    const hi = g[6] ?? 0;
    const lo = g[7] ?? 0;
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${g
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(":")}::/64`;
}
