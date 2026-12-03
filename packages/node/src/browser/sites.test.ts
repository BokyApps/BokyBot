/**
 * SV-06's origin rule, as a pure function: where a login may be filled, and every look-alike
 * it must refuse. The Playwright fixture tests are `login.test.ts`; this file pins the rule
 * itself, so a matching bug is found without a browser.
 */
import { describe, expect, test } from "bun:test";
import type { VaultSite } from "@bokybot/protocol";
import { isLoopbackHost, isUsableSiteHost, matchPageSite } from "./sites.ts";

const domain = (host: string): VaultSite => ({ host, match: "domain" });
const host = (h: string): VaultSite => ({ host: h, match: "host" });

describe("SV-06 site matching", () => {
  test("a domain site matches its host and its subdomains, on a label boundary", () => {
    const sites = [domain("facebook.com")];
    expect(matchPageSite("https://facebook.com/login", sites)).toEqual({
      ok: true,
      origin: "https://facebook.com",
    });
    expect(matchPageSite("https://www.facebook.com/login", sites).ok).toBe(
      true,
    );
    expect(matchPageSite("https://a.b.facebook.com/", sites).ok).toBe(true);
    // Not a subdomain: the label does not end at a dot.
    expect(matchPageSite("https://evil-facebook.com/", sites)).toEqual({
      ok: false,
      code: "site_mismatch",
      message: "the page is not one of this login's sites",
    });
    expect(matchPageSite("https://facebook.com.evil.test/", sites).ok).toBe(
      false,
    );
    expect(matchPageSite("https://notfacebook.com/", sites).ok).toBe(false);
    expect(matchPageSite("https://facebook.co/", sites).ok).toBe(false);
  });

  test("a host site matches the host alone, never a subdomain", () => {
    const sites = [host("facebook.com")];
    expect(matchPageSite("https://facebook.com/", sites).ok).toBe(true);
    expect(matchPageSite("https://www.facebook.com/", sites)).toEqual({
      ok: false,
      code: "site_mismatch",
      message: "the page is not one of this login's sites",
    });
    // The scheme's default port is not part of the host rule.
    expect(matchPageSite("https://facebook.com:443/", sites).ok).toBe(true);
  });

  test("the default rule is domain, as Bitwarden's is", () => {
    expect(
      matchPageSite("https://www.example.com/", [
        { host: "example.com", match: "domain" },
      ]).ok,
    ).toBe(true);
  });

  test("a single-label site and a public suffix are refused", () => {
    for (const name of ["localhost", "intranet", "co.uk", "github.io"]) {
      expect(isUsableSiteHost(name)).toBe(false);
      expect(matchPageSite("https://co.uk.example/", [domain(name)])).toEqual({
        ok: false,
        code: "bad_site",
        message:
          "no site of this login can be filled: a site needs a domain, and not a public suffix",
      });
    }
    // A port does not hide the suffix.
    expect(isUsableSiteHost("co.uk:443")).toBe(false);
    // A host under a public suffix is a real site; only the suffix itself is refused.
    expect(isUsableSiteHost("alice.github.io")).toBe(true);
    expect(
      matchPageSite("https://alice.github.io/", [domain("alice.github.io")]).ok,
    ).toBe(true);
  });

  test("the public suffix list keeps every suffix out, including wildcard and private ones", () => {
    // The old hand-written list missed `co.kr` and `com.ar`, so a `domain` login for one
    // would have filled on every site under it.
    for (const name of ["co.kr", "com.ar", "github.io", "co.uk", "com"]) {
      expect(isUsableSiteHost(name)).toBe(false);
    }
    // A host under a suffix is a real site.
    for (const name of ["example.co.kr", "foo.github.io"]) {
      expect(isUsableSiteHost(name)).toBe(true);
    }
    expect(
      matchPageSite("https://example.co.kr/", [domain("example.co.kr")]).ok,
    ).toBe(true);
    expect(
      matchPageSite("https://foo.github.io/", [domain("foo.github.io")]).ok,
    ).toBe(true);
  });

  test("http is allowed on loopback only", () => {
    expect(
      matchPageSite("http://127.0.0.1:8080/", [domain("127.0.0.1")]),
    ).toEqual({ ok: true, origin: "http://127.0.0.1:8080" });
    expect(matchPageSite("http://127.1.2.3/", [domain("127.1.2.3")]).ok).toBe(
      true,
    );
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("128.0.0.1")).toBe(false);
    expect(
      matchPageSite("http://facebook.com/", [domain("facebook.com")]),
    ).toEqual({
      ok: false,
      code: "insecure",
      message: "http is allowed only on localhost; this page needs https",
    });
  });

  test("an unusable page URL, a missing site and a non-http page are refused", () => {
    expect(matchPageSite("not a url", [domain("facebook.com")]).ok).toBe(false);
    expect(matchPageSite("file:///etc/passwd", [domain("x.test")])).toEqual({
      ok: false,
      code: "bad_url",
      message: "the page is not http(s)",
    });
    expect(matchPageSite("https://facebook.com/", [])).toEqual({
      ok: false,
      code: "bad_site",
      message:
        "no site of this login can be filled: a site needs a domain, and not a public suffix",
    });
  });

  test("one usable site is enough when another is invalid", () => {
    expect(
      matchPageSite("https://facebook.com/", [
        domain("co.uk"),
        domain("facebook.com"),
      ]).ok,
    ).toBe(true);
  });
});
