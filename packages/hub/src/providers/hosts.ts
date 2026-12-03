/**
 * Where a provider's base URL points, for the address rule in `decisions.md` (2026-10-08):
 * a provider may live on the user's own network (a local Ollama) once the user confirms it,
 * but never on a link-local, metadata, multicast or unspecified address, which no model
 * server lives on and which are the classic SSRF targets (INV-19, T4.06).
 *
 * This guards provider base URLs only. `web_fetch` and the browser get SEC-28's stricter
 * egress control, which also pins the resolved address against DNS rebinding.
 *
 * `198.18.0.0/15` gets its own class: a fake-IP proxy (Clash, sing-box TUN DNS) answers
 * public provider names with an address from it, so for provider hosts it is allowed without
 * the owner's private-host confirmation (decisions.md, 2026-10-12). The strict egress path
 * still refuses it like any other private range.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export type HostClass = "public" | "private" | "proxy" | "forbidden";

/** Resolves a hostname to every address it has. Injected in tests. */
export type Lookup = (hostname: string) => Promise<string[]>;

export const defaultLookup: Lookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map(
    (a) => a.address,
  );

function v4(address: string): number[] | null {
  const parts = address.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => n >= 0 && n <= 255)
    ? parts
    : null;
}

function classifyV4([a, b, cc, dd]: number[]): HostClass {
  const x = a ?? 0;
  const y = b ?? 0;
  const c = cc ?? 0;
  const d = dd ?? 0;
  if (x === 0 || (x === 169 && y === 254) || x >= 224) return "forbidden";
  // Alibaba Cloud's metadata service sits outside link-local.
  if (x === 100 && y === 100) return "forbidden";
  // Azure's WireServer (168.63.129.16) and the IETF protocol block, home of OCI Classic's
  // metadata (192.0.0.192): no model server lives on either.
  if (x === 168 && y === 63 && c === 129 && d === 16) return "forbidden";
  if (x === 192 && y === 0 && c === 0) return "forbidden";
  // The benchmarking range doubles as a fake-IP proxy's pool for forwarded names: allowed
  // for provider hosts without confirmation (decisions.md, 2026-10-12).
  if (x === 198 && (y === 18 || y === 19)) return "proxy";
  if (x === 127 || x === 10) return "private";
  if (x === 172 && y >= 16 && y <= 31) return "private";
  if (x === 192 && y === 168) return "private";
  // CGNAT, which is also where Tailscale puts its addresses: the user's own network.
  if (x === 100 && y >= 64 && y <= 127) return "private";
  return "public";
}

/** Expands an IPv6 address to its 8 groups. */
function v6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  // An embedded IPv4 tail (::ffff:1.2.3.4) becomes two groups.
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail?.[1]) {
    const q = v4(tail[1]);
    if (!q) return null;
    const [a = 0, b = 0, c = 0, d = 0] = q;
    text = `${text.slice(0, -tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [
    ...head,
    ...Array(Math.max(0, missing)).fill("0"),
    ...rest,
  ].map((g) => Number.parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

function classifyV6(address: string): HostClass {
  const g = v6Groups(address);
  if (!g) return "forbidden";
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  if (g.every((x) => x === 0)) return "forbidden"; // ::
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
    if (g5 === 0 && g6 === 0 && g7 === 1) return "private"; // ::1
    if (g5 === 0xffff)
      return classifyV4([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]); // ::ffff:a.b.c.d
    // The deprecated IPv4-compatible form (::a.b.c.d): no model server uses it.
    if (g5 === 0) return "forbidden";
  }
  // Translated forms reach the IPv4 address they embed: NAT64 (64:ff9b::/96) and SIIT
  // (::ffff:0:a.b.c.d). Loopback reached through a translator is someone else's loopback at
  // best and a way around the "loopback only by a loopback entry" rule at worst: forbidden
  // (SEC-28 review L-3).
  const translated = (a: number, b: number, c: number, d: number): HostClass =>
    a === 127 ? "forbidden" : classifyV4([a, b, c, d]);
  const tail = (): HostClass =>
    translated(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  if (g0 === 0x64 && g1 === 0xff9b && g2 + g3 + g4 + g5 === 0) return tail();
  // Local-use NAT64 (64:ff9b:1::/48, RFC 8215) may carry its IPv4 address at any RFC 6052
  // offset, so where it points can't be read reliably: no provider or page needs it.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return "forbidden";
  if (g0 + g1 + g2 + g3 === 0 && g4 === 0xffff && g5 === 0) return tail();
  // 6to4 (2002:a.b.c.d::/48) carries its IPv4 address in groups 1 and 2.
  if (g0 === 0x2002) return translated(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff);
  // Teredo (2001:0::/32) tunnels to an obfuscated IPv4 address; no provider lives there.
  if (g0 === 0x2001 && g1 === 0) return "forbidden";
  if ((g0 & 0xffc0) === 0xfe80) return "forbidden"; // link-local
  if ((g0 & 0xff00) === 0xff00) return "forbidden"; // multicast
  // AWS's IPv6 metadata endpoint, fd00:ec2::254, sits inside the private range.
  if (
    g0 === 0xfd00 &&
    g1 === 0x0ec2 &&
    g7 === 0x254 &&
    g2 + g3 + g4 + g5 + g6 === 0
  ) {
    return "forbidden";
  }
  // GCP's IPv6 metadata endpoint, fd20:ce::254, likewise (SEC-28 review L-1).
  if (
    g0 === 0xfd20 &&
    g1 === 0x00ce &&
    g7 === 0x254 &&
    g2 + g3 + g4 + g5 + g6 === 0
  ) {
    return "forbidden";
  }
  if ((g0 & 0xfe00) === 0xfc00) return "private"; // unique local
  if ((g0 & 0xffc0) === 0xfec0) return "private"; // site-local (deprecated)
  return "public";
}

/**
 * An address as its 8 IPv6 groups, IPv4 mapped to `::ffff:a.b.c.d`, or null when it isn't
 * an IP address. Used to match allow-list ranges (SEC-28).
 */
export function addressGroups(address: string): number[] | null {
  const family = isIP(address);
  if (family === 4) {
    const q = v4(address);
    if (!q) return null;
    const [a = 0, b = 0, c = 0, d = 0] = q;
    return [0, 0, 0, 0, 0, 0xffff, (a << 8) | b, (c << 8) | d];
  }
  return family === 6 ? v6Groups(address) : null;
}

/**
 * Every address a hostname resolves to (an IP literal, bracketed or not, is its own), or
 * null when it doesn't resolve. Callers that connect afterwards must connect to these and
 * nothing else, or a second lookup can answer differently (DNS rebinding, SEC-28).
 */
export async function resolveHost(
  hostname: string,
  lookup: Lookup = defaultLookup,
): Promise<string[] | null> {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  if (isIP(bare)) return [bare];
  try {
    const addresses = await lookup(bare);
    return addresses.length > 0 ? addresses : null;
  } catch {
    return null;
  }
}

/** One address's class. Anything unparsable is forbidden: fail closed. */
export function classifyAddress(address: string): HostClass {
  const family = isIP(address);
  if (family === 4) {
    const q = v4(address);
    return q ? classifyV4(q) : "forbidden";
  }
  if (family === 6) return classifyV6(address);
  return "forbidden";
}

/**
 * The class of a hostname: the most restrictive over every address it resolves to, so a
 * name with one public and one metadata address is forbidden. A name that doesn't resolve
 * is forbidden too.
 */
export async function classifyHost(
  hostname: string,
  lookup: Lookup = defaultLookup,
): Promise<HostClass> {
  const addresses = await resolveHost(hostname, lookup);
  if (addresses === null) return "forbidden";
  const classes = addresses.map(classifyAddress);
  if (classes.includes("forbidden")) return "forbidden";
  if (classes.includes("private")) return "private";
  if (classes.includes("proxy")) return "proxy";
  return "public";
}
