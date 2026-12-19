// SSRF host classification (INV-19, T4.06): provider base URLs vs strict egress.
// 198.18.0.0/15 is "proxy" (fake-IP TUN DNS like Clash/sing-box): allowed for owner providers without confirmation.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export type HostClass = "public" | "private" | "proxy" | "forbidden";

export type Lookup = (hostname: string) => Promise<string[]>;

export const defaultLookup: Lookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map(
    (a) => a.address,
  );

const IPV4_TAIL_RE = /(\d+\.\d+\.\d+\.\d+)$/;

function v4(address: string): [number, number, number, number] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out.push(n);
  }
  return out as [number, number, number, number];
}

function classifyV4([x, y, c, d]: [number, number, number, number]): HostClass {
  // Unspecified, link-local/metadata, multicast, Alibaba metadata, Azure WireServer, OCI Classic metadata.
  if (
    x === 0 ||
    (x === 169 && y === 254) ||
    x >= 224 ||
    (x === 100 && y === 100) ||
    (x === 168 && y === 63 && c === 129 && d === 16) ||
    (x === 192 && y === 0 && c === 0)
  ) {
    return "forbidden";
  }
  if (x === 198 && (y === 18 || y === 19)) return "proxy";
  if (
    x === 127 ||
    x === 10 ||
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && y === 168) ||
    (x === 100 && y >= 64 && y <= 127)
  ) {
    return "private";
  }
  return "public";
}

function v6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const tail = IPV4_TAIL_RE.exec(text);
  if (tail?.[1]) {
    const q = v4(tail[1]);
    if (!q) return null;
    text = `${text.slice(0, -tail[1].length)}${((q[0] << 8) | q[1]).toString(16)}:${((q[2] << 8) | q[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = new Array<number>(8);
  let i = 0;
  for (const h of head) groups[i++] = Number.parseInt(h, 16);
  for (let z = 0; z < missing; z++) groups[i++] = 0;
  for (const r of rest) groups[i++] = Number.parseInt(r, 16);
  return groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

function classifyV6(address: string): HostClass {
  const g = v6Groups(address);
  if (!g) return "forbidden";
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  if ((g0 | g1 | g2 | g3 | g4 | g5 | g6 | g7) === 0) return "forbidden";
  if ((g0 | g1 | g2 | g3 | g4) === 0) {
    if (g5 === 0 && g6 === 0 && g7 === 1) return "private";
    if (g5 === 0xffff)
      return classifyV4([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
    if (g5 === 0) return "forbidden";
  }
  // Translated forms (NAT64, SIIT, 6to4): loopback via translator is forbidden (SEC-28).
  const translated = (a: number, b: number, c: number, d: number): HostClass =>
    a === 127 ? "forbidden" : classifyV4([a, b, c, d]);
  if (g0 === 0x64 && g1 === 0xff9b && (g2 | g3 | g4 | g5) === 0)
    return translated(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return "forbidden";
  if ((g0 | g1 | g2 | g3 | g5) === 0 && g4 === 0xffff)
    return translated(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  if (g0 === 0x2002) return translated(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff);
  if (g0 === 0x2001 && g1 === 0) return "forbidden";
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return "forbidden";
  // AWS (fd00:ec2::254) and GCP (fd20:ce::254) IPv6 metadata endpoints.
  if (
    ((g0 === 0xfd00 && g1 === 0x0ec2) || (g0 === 0xfd20 && g1 === 0x00ce)) &&
    g7 === 0x254 &&
    (g2 | g3 | g4 | g5 | g6) === 0
  ) {
    return "forbidden";
  }
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfec0) return "private";
  return "public";
}

export function addressGroups(address: string): number[] | null {
  const family = isIP(address);
  if (family === 4) {
    const q = v4(address);
    return q
      ? [0, 0, 0, 0, 0, 0xffff, (q[0] << 8) | q[1], (q[2] << 8) | q[3]]
      : null;
  }
  return family === 6 ? v6Groups(address) : null;
}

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

export function classifyAddress(address: string): HostClass {
  const family = isIP(address);
  if (family === 4) {
    const q = v4(address);
    return q ? classifyV4(q) : "forbidden";
  }
  return family === 6 ? classifyV6(address) : "forbidden";
}

const SEVERITY: Readonly<Record<HostClass, number>> = {
  public: 0,
  proxy: 1,
  private: 2,
  forbidden: 3,
};

export async function classifyHost(
  hostname: string,
  lookup: Lookup = defaultLookup,
): Promise<HostClass> {
  const addresses = await resolveHost(hostname, lookup);
  if (addresses === null) return "forbidden";
  let worst: HostClass = "public";
  for (const addr of addresses) {
    const cls = classifyAddress(addr);
    if (cls === "forbidden") return "forbidden";
    if (SEVERITY[cls] > SEVERITY[worst]) worst = cls;
  }
  return worst;
}
