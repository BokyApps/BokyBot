import { describe, expect, test } from "bun:test";
import { classifyAddress, classifyHost, type HostClass } from "./hosts.ts";

const cases: [string, HostClass][] = [
  // Public.
  ["93.184.216.34", "public"],
  ["8.8.8.8", "public"],
  ["2606:4700::1111", "public"],
  ["172.32.0.1", "public"],
  ["100.128.0.1", "public"],
  // The user's own network: allowed once confirmed.
  ["127.0.0.1", "private"],
  ["127.8.9.10", "private"],
  ["10.1.2.3", "private"],
  ["172.16.0.1", "private"],
  ["172.31.255.255", "private"],
  ["192.168.1.20", "private"],
  ["100.64.0.1", "private"],
  ["100.101.102.103", "private"],
  ["::1", "private"],
  ["fd12:3456::1", "private"],
  ["::ffff:192.168.1.1", "private"],
  ["::ffff:c0a8:0101", "private"],
  // Never a provider: metadata, link-local, unspecified, multicast, broadcast.
  ["169.254.169.254", "forbidden"],
  ["169.254.0.1", "forbidden"],
  ["100.100.100.200", "forbidden"],
  ["0.0.0.0", "forbidden"],
  ["224.0.0.1", "forbidden"],
  ["255.255.255.255", "forbidden"],
  ["::", "forbidden"],
  ["fe80::1", "forbidden"],
  ["fe80::1%eth0", "forbidden"],
  ["ff02::1", "forbidden"],
  ["fd00:ec2::254", "forbidden"],
  ["::ffff:169.254.169.254", "forbidden"],
  ["::ffff:a9fe:a9fe", "forbidden"],
  ["::169.254.169.254", "forbidden"],
  ["64:ff9b::169.254.169.254", "forbidden"],
  ["64:ff9b::a9fe:a9fe", "forbidden"],
  ["64:ff9b::10.0.0.1", "private"],
  ["64:ff9b::8.8.8.8", "public"],
  ["64:ff9b:1::a9fe:a9fe", "forbidden"],
  ["::ffff:0:a9fe:a9fe", "forbidden"],
  ["2002:a9fe:a9fe::", "forbidden"],
  ["2002:0a00:0001::", "private"],
  ["2002:0808:0808::", "public"],
  ["2001:0:4136:e378:8000:63bf:3fff:fdd2", "forbidden"],
  ["fec0::1", "private"],
  ["168.63.129.16", "forbidden"],
  ["168.63.129.17", "public"],
  ["192.0.0.192", "forbidden"],
  // The fake-IP pool a proxy (Clash, sing-box TUN DNS) hands out: allowed for provider hosts.
  ["198.18.0.0", "proxy"],
  ["198.18.0.1", "proxy"],
  ["198.18.255.255", "proxy"],
  ["198.19.0.0", "proxy"],
  ["198.19.255.254", "proxy"],
  ["::ffff:198.18.0.1", "proxy"],
  ["::ffff:198.19.255.254", "proxy"],
  // Just outside the range: an ordinary public address.
  ["198.17.255.255", "public"],
  ["198.20.0.0", "public"],
  ["::ffff:198.20.0.0", "public"],
  // Not an address at all: fail closed.
  ["not-an-ip", "forbidden"],
  ["", "forbidden"],
];

describe("H-16 classifyAddress", () => {
  test.each(cases)("%s is %s", (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });
});

describe("H-16 classifyHost", () => {
  test("an IP literal is classified without a lookup, bracketed IPv6 included", async () => {
    const lookup = async (): Promise<string[]> => {
      throw new Error("no lookup expected");
    };
    expect(await classifyHost("10.0.0.1", lookup)).toBe("private");
    expect(await classifyHost("[fe80::1]", lookup)).toBe("forbidden");
    expect(await classifyHost("[2606:4700::1111]", lookup)).toBe("public");
  });

  test("a name takes the most restrictive class of all its addresses", async () => {
    const answers: Record<string, string[]> = {
      public: ["93.184.216.34", "2606:4700::1111"],
      mixed: ["93.184.216.34", "10.0.0.5"],
      rebind: ["93.184.216.34", "169.254.169.254"],
    };
    const lookup = async (name: string) => answers[name] ?? [];
    expect(await classifyHost("public", lookup)).toBe("public");
    expect(await classifyHost("mixed", lookup)).toBe("private");
    expect(await classifyHost("rebind", lookup)).toBe("forbidden");
  });

  test("a fake-IP name is proxy, but a private or metadata answer still wins", async () => {
    const answers: Record<string, string[]> = {
      fake: ["198.18.0.1"],
      mixed: ["198.18.0.1", "10.0.0.5"],
      rebind: ["198.18.0.1", "169.254.169.254"],
    };
    const lookup = async (name: string) => answers[name] ?? [];
    expect(await classifyHost("fake", lookup)).toBe("proxy");
    expect(await classifyHost("mixed", lookup)).toBe("private");
    expect(await classifyHost("rebind", lookup)).toBe("forbidden");
  });

  test("a name that doesn't resolve, or resolves to nothing, is forbidden", async () => {
    expect(
      await classifyHost("nx.example", async () => {
        throw new Error("ENOTFOUND");
      }),
    ).toBe("forbidden");
    expect(await classifyHost("empty.example", async () => [])).toBe(
      "forbidden",
    );
  });
});
