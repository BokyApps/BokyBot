/**
 * The per-address throttles' key (H-12 M1, Sol's reviews of #418): every spelling of one
 * address is one bucket, an IPv4-mapped address is its IPv4 address, and IPv6 counts by /64.
 */
import { expect, test } from "bun:test";
import { addressGroup } from "./client-address.ts";

test("every spelling of an IPv4-mapped address is that IPv4 address, and different ones stay apart", () => {
  for (const a of [
    "192.0.2.42",
    "::ffff:192.0.2.42",
    "::ffff:c000:22a",
    "0:0:0:0:0:ffff:192.0.2.42",
    "0000:0000:0000:0000:0000:ffff:c000:022a",
    "[::FFFF:C000:022A]",
  ]) {
    expect(addressGroup(a)).toBe("192.0.2.42");
  }
  expect(addressGroup("::ffff:cb00:7107")).toBe("203.0.113.7");
});

test("IPv6 counts by its /64 whatever the spelling, and another /64 is another bucket", () => {
  const one = addressGroup("2001:db8::42");
  expect(addressGroup("2001:0db8:0000:0000:0000:0000:0000:0043")).toBe(one);
  expect(addressGroup("[2001:DB8::ffff]")).toBe(one);
  expect(addressGroup("2001:db8:1::42")).not.toBe(one);
});

test("something that isn't an IP address is kept as it is", () => {
  expect(addressGroup("not-an-ip")).toBe("not-an-ip");
});
