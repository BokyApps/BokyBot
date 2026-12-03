/**
 * `createRedactor` treats a registered secret as a literal, never as a pattern.
 *
 * A proxy token is minted as `bkp1.<device>.<expiry>.<sig>`; nothing stops a device id or
 * signature from containing regex metacharacters, and the redactor is the only thing keeping
 * the token out of tool output (INV-24). If a token were ever fed to `new RegExp` unescaped,
 * a `.` or `*` in it would over-match and redact innocent text. The token is matched with
 * `indexOf`, so these cases guard that choice (review #111 finding 3).
 */
import { describe, expect, test } from "bun:test";
import { cardNumberGroupings, shortCardValues } from "./browser/card.ts";
import { createRedactor, REDACTED } from "./redact.ts";

const SECRET = "bkp1.dev1.1700000000000.sig-a.*b+[c]$(x)^d$";

describe("createRedactor matches a secret literally, never as a regex", () => {
  test("the exact secret is redacted", () => {
    const r = createRedactor([SECRET]);
    expect(r.redact(`token=${SECRET} end`)).toBe(`token=${REDACTED} end`);
  });

  test("metacharacters in the secret do not redact text only a pattern would match", () => {
    const r = createRedactor([SECRET]);
    const innocent = "sig-aZZZZZb[c]$(x)^d$ is not the secret";
    expect(r.redact(innocent)).toBe(innocent);
  });

  test("a metacharacter token split across streams is still caught", () => {
    const m = createRedactor([SECRET]).merged();
    const out = [
      ...m.push([{ stream: "stdout", text: SECRET.slice(0, 7) }]),
      ...m.push([{ stream: "stderr", text: SECRET.slice(7) }]),
      ...m.end(),
    ];
    const joined = out.map((p) => p.text).join("");
    expect(joined).not.toContain(SECRET);
    expect(joined).toContain(REDACTED);
  });

  test("a value registered later (SV-06's login fill) is redacted from then on", () => {
    const r = createRedactor([]);
    expect(r.active).toBe(false);
    r.register(["correct horse battery staple"]);
    expect(r.active).toBe(true);
    expect(r.redact("pw=correct horse battery staple")).toBe(`pw=${REDACTED}`);
    // The merged release order sees the new value too, encoded as well.
    const merged = r.merged();
    const b64 = Buffer.from("correct horse battery staple").toString("base64");
    expect(
      merged
        .push([{ stream: "stdout", text: `x ${b64}` }])
        .map((p) => p.text)
        .join(""),
    ).not.toContain(b64);
    // A short value is ignored, as at start: it would redact innocent text.
    r.register(["pw"]);
    expect(r.redact("pw")).toBe("pw");
  });

  test("a short registered credential is redacted too, encoded forms included", () => {
    // SV-06 registers the login it is about to fill: a user name, a password and an MFA
    // code below the 8-character floor were printed in the clear before this rule.
    const r = createRedactor([]);
    r.register(["alice", "pass123", "123456"]);
    expect(r.redact("user=alice")).toBe(`user=${REDACTED}`);
    expect(r.redact("password=pass123")).toBe(`password=${REDACTED}`);
    expect(r.redact("code=123456")).toBe(`code=${REDACTED}`);
    const b64 = Buffer.from("pass123").toString("base64");
    expect(r.redact(`encoded=${b64}`)).toBe(`encoded=${REDACTED}`);
    // Mid-stream, as `echo user=alice | base64` prints it: the edges mix in the
    // neighbours' bits, and the core in between must still go (Sol, #464).
    const mid = Buffer.from("user=alice\n").toString("base64");
    expect(r.redact(mid)).not.toBe(mid);
    expect(r.redact(mid)).toContain(REDACTED);
    // Below 4 characters is still refused, or ordinary output would be wrecked.
    r.register(["the"]);
    expect(r.redact("the cat")).toBe("the cat");
  });
});

describe("createRedactor's short card values match on digit boundaries (SV-07)", () => {
  test("a registered security code and expiry are redacted in a later output", () => {
    // As `fill_card` registers them before the fill; the later output is what a merchant
    // page echoes and a second `browser extract` would hand the model.
    const r = createRedactor([]);
    r.registerDigits(["739", "12/29"]);
    const later = "Paid. CVC 739, exp 12/29, ship by 2029-12-01.";
    const redacted = r.redact(later);
    expect(redacted).not.toContain("739");
    expect(redacted).not.toContain("12/29");
    expect(redacted).toContain(`CVC ${REDACTED}`);
    expect(redacted).toContain(`exp ${REDACTED}`);
    // A date in the same output is not the CSC rule's business.
    expect(redacted).toContain("2029-12-01");
  });

  test("a value inside a longer number or a price is left alone", () => {
    const r = createRedactor([]);
    r.registerDigits(["739"]);
    // `17390` and `$7.39` were the false positives a bare 3-digit rule produced: digits
    // before or after the value mean it is another number, not the code.
    expect(r.redact("total 17390")).toBe("total 17390");
    expect(r.redact("price $7.39")).toBe("price $7.39");
    expect(r.redact("code 739.")).toBe(`code ${REDACTED}.`);
  });

  test("every expiry spelling fill_card registers is redacted, and the split one is caught", () => {
    const r = createRedactor([]);
    const values = shortCardValues({
      securityCode: "739",
      expMonth: "2",
      expYear: "29",
    });
    r.registerDigits(values);
    for (const spelling of [
      "2/29",
      "02/29",
      "02/2029",
      "02-29",
      "0229",
      "02 / 29",
      "2029",
    ]) {
      expect(r.redact(`exp ${spelling}`)).toContain(REDACTED);
    }
    // The same value split across two pushes of one call's streams: the hold-back carries
    // the start, so neither half leaves raw.
    const m = r.merged();
    const released = [
      ...m.push([
        { stream: "stdout", text: "CVC 7" },
        { stream: "stderr", text: "3" },
      ]),
      ...m.push([{ stream: "stderr", text: "9 done" }]),
      ...m.end(),
    ]
      .map((part) => part.text)
      .join("");
    expect(released).not.toContain("739");
    expect(released).toContain(REDACTED);
  });

  test("below three characters or not a number, a value is ignored rather than wrecking output", () => {
    const r = createRedactor([]);
    r.registerDigits(["12", "the", "a/b"]);
    expect(r.redact("12 the a/b")).toBe("12 the a/b");
  });

  test("a card number's spaced and hyphenated groupings are redacted from a later output", () => {
    const r = createRedactor([]);
    const visa = "4242424242424242";
    const amex = "378282246310005";
    for (const number of [visa, amex]) {
      for (const grouped of cardNumberGroupings(number)) r.register([grouped]);
    }
    const later =
      "Card 4242 4242 4242 4242 or 4242-4242-4242-4242; amex 3782 822463 10005, 3782-822463-10005.";
    const redacted = r.redact(later);
    for (const form of [
      "4242 4242 4242 4242",
      "4242-4242-4242-4242",
      "3782 822463 10005",
      "3782-822463-10005",
    ]) {
      expect(redacted).not.toContain(form);
    }
    expect(redacted).toContain(REDACTED);
  });
});
