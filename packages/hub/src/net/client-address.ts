/**
 * The client's address for throttling (H-10, H-12). Behind `hops` trusted reverse proxies it
 * is the entry `hops` from the right of `X-Forwarded-For`: each proxy appends the address it
 * got the request from, so that one was written by our outermost proxy and the client can't
 * forge it. With 0 hops the header is ignored, since anyone can send it.
 */
import { isIP } from "node:net";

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

/** An IPv6 address as its eight 16-bit groups, dotted IPv4 tail included; null if malformed. */
function ipv6Groups(bare: string): number[] | null {
  let text = bare.toLowerCase();
  let tail: number[] = [];
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const q = (dotted[2] ?? "").split(".").map(Number);
    if (q.length !== 4 || q.some((n) => !(n >= 0 && n <= 255))) return null;
    const [a = 0, b = 0, c = 0, d = 0] = q;
    tail = [(a << 8) | b, (c << 8) | d];
    // What came before the IPv4 part ends in ":" (drop it) or "::" (keep it, it expands).
    const before = dotted[1] ?? "";
    text = before.endsWith("::") ? before : before.slice(0, -1);
  }
  const parse = (part: string) =>
    part === "" ? [] : part.split(":").map((g) => Number.parseInt(g, 16));
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = parse(halves[0] ?? "");
  const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
  const known = head.length + rest.length + tail.length;
  const groups =
    halves.length === 2
      ? [...head, ...Array(8 - known).fill(0), ...rest, ...tail]
      : [...head, ...tail];
  if (groups.length !== 8 || groups.some((g) => !(g >= 0 && g <= 0xffff)))
    return null;
  return groups;
}

/**
 * What a per-address limit counts by: IPv4 as is, IPv6 by its /64, since one host can hand
 * out addresses from a whole /64 for free (review of H-12, M1). Every spelling of one
 * address lands in one bucket (Sol's reviews of #418): IPv6 groups are compared as numbers
 * (`0db8` is `db8`), and an IPv4-mapped address (`::ffff:192.0.2.42`, `::ffff:c000:22a`,
 * `0:0:0:0:0:ffff:192.0.2.42`) counts as the IPv4 address it is.
 */
export function addressGroup(address: string): string {
  const bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (isIP(bare) !== 6) return bare;
  const g = ipv6Groups(bare);
  if (!g) return bare;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    const hi = g[6] ?? 0;
    const lo = g[7] ?? 0;
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${g
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(":")}::/64`;
}
