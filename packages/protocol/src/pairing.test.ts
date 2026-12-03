import { describe, expect, test } from "bun:test";
import { fixtures as f } from "../testing/index.ts";
import {
  buildVerificationLink,
  DeviceCertificate,
  deriveSessionId,
  deviceCertificateSigningInput,
  deviceCheckCode,
  exportPublicKey,
  generateSigningKeyPair,
  type KeyCheckCode,
  keyFingerprint,
  nodeAuthSigningInput,
  normalizeCheckCode,
  normalizeUserCode,
  parseVerificationLink,
  parseVerificationLinkParts,
  SIGNING_PURPOSE,
  sign,
  TOOL_CALL_SIGNED_FIELDS,
  type ToolCallParams,
  toolCallSigningInput,
  USER_CODE_ALPHABET,
  UserCode,
  verify,
} from "./index.ts";

const dec = new TextDecoder();
const KEY_ID =
  "sha256:1a440587d52cd82a508220151d31b9b60ffbb3e2b971e0f47ddcc0bcbc8ec5f6";

const call: ToolCallParams = {
  callId: f.ids.call1,
  deviceId: f.ids.vm,
  tool: "shell",
  args: { cmd: "ls ~", cwd: "/home/alex" },
  risk: "exec",
  issuedAt: 1_791_000_011_000,
  expiresAt: 1_791_000_041_000,
  timeoutMs: 30_000,
};

describe("signing inputs", () => {
  test("are canonical JSON naming their purpose", () => {
    const input = dec.decode(
      nodeAuthSigningInput({
        protocolVersion: 0,
        deviceId: f.ids.pc,
        hubKeyId: KEY_ID,
        nodeNonce: "node-nonce-0001x",
        hubNonce: "hub-nonce-0001xx",
      }),
    );
    expect(input).toBe(
      `{"deviceId":"${f.ids.pc}","hubKeyId":"${KEY_ID}","hubNonce":"hub-nonce-0001xx","nodeNonce":"node-nonce-0001x","protocolVersion":0,"purpose":"bokybot/node.auth/v0"}`,
    );
  });

  test("every purpose is distinct", () => {
    const all = Object.values(SIGNING_PURPOSE);
    expect(new Set(all).size).toBe(all.length);
  });

  test("a tool.call input covers every signed field and the session", async () => {
    const s1 = await deriveSessionId("hub-nonce-0001xx", "node-nonce-0001x");
    const base = dec.decode(toolCallSigningInput(call, s1));
    expect(JSON.parse(base)).toEqual({
      ...call,
      sessionId: s1,
      purpose: SIGNING_PURPOSE.toolCall,
    });

    const changed: Record<string, unknown> = {
      callId: f.ids.call2,
      deviceId: f.ids.pc,
      tool: "files_list",
      args: { cmd: "rm -rf ~", cwd: "/home/alex" },
      risk: "read",
      issuedAt: call.issuedAt + 1,
      expiresAt: call.expiresAt + 60_000,
      timeoutMs: 1,
      sandbox: { bot: f.ids.boss, roots: [] },
      bot: f.ids.boss,
      sudo: { secret: "ob95-sudo-pw" },
    };
    for (const field of TOOL_CALL_SIGNED_FIELDS) {
      const other = dec.decode(
        toolCallSigningInput({ ...call, [field]: changed[field] }, s1),
      );
      expect(other).not.toBe(base);
    }
    const s2 = await deriveSessionId("hub-nonce-0002xx", "node-nonce-0001x");
    expect(dec.decode(toolCallSigningInput(call, s2))).not.toBe(base);
  });

  test("a field the receiver doesn't know is not part of what was signed", async () => {
    const s = await deriveSessionId("hub-nonce-0001xx", "node-nonce-0001x");
    const withExtra = { ...call, future: "field" } as ToolCallParams;
    expect(dec.decode(toolCallSigningInput(withExtra, s))).toBe(
      dec.decode(toolCallSigningInput(call, s)),
    );
  });

  test("a node that predates a call's sandbox drops it and fails the check, so it never runs unconfined (SB-03)", async () => {
    const s = await deriveSessionId("hub-nonce-0001xx", "node-nonce-0001x");
    const confined: ToolCallParams = {
      ...call,
      sandbox: { bot: f.ids.boss, roots: [] },
    };
    const { sandbox: _dropped, ...asOldNodeSeesIt } = confined;
    expect(dec.decode(toolCallSigningInput(asOldNodeSeesIt, s))).not.toBe(
      dec.decode(toolCallSigningInput(confined, s)),
    );
    // And a call with no sandbox signs exactly as it did before the field existed.
    expect(
      JSON.parse(dec.decode(toolCallSigningInput(call, s))),
    ).not.toHaveProperty("sandbox");
  });

  test("a node that predates a call's bot drops it and fails the check, so it never runs in another bot's profile (N-10)", async () => {
    const s = await deriveSessionId("hub-nonce-0001xx", "node-nonce-0001x");
    const owned: ToolCallParams = { ...call, bot: f.ids.boss };
    const { bot: _dropped, ...asOldNodeSeesIt } = owned;
    expect(dec.decode(toolCallSigningInput(asOldNodeSeesIt, s))).not.toBe(
      dec.decode(toolCallSigningInput(owned, s)),
    );
    // And a call with no bot signs exactly as it did before the field existed.
    expect(
      JSON.parse(dec.decode(toolCallSigningInput(call, s))),
    ).not.toHaveProperty("bot");
  });

  test("a node that predates a call's sudo drops it and fails the check; calls without sudo sign unchanged (OB-95)", async () => {
    const s = await deriveSessionId("hub-nonce-0001xx", "node-nonce-0001x");
    const withSudo: ToolCallParams = { ...call, sudo: { secret: "pw-123" } };
    const { sudo: _dropped, ...asOldNodeSeesIt } = withSudo;
    expect(dec.decode(toolCallSigningInput(asOldNodeSeesIt, s))).not.toBe(
      dec.decode(toolCallSigningInput(withSudo, s)),
    );
    expect(
      JSON.parse(dec.decode(toolCallSigningInput(call, s))),
    ).not.toHaveProperty("sudo");
  });

  test("the session id depends on both nonces and nothing else", async () => {
    const a = await deriveSessionId("hub-nonce-0001xx", "node-nonce-0001x");
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await deriveSessionId("hub-nonce-0001xx", "node-nonce-0001x")).toBe(
      a,
    );
    expect(
      await deriveSessionId("hub-nonce-0001xx", "node-nonce-0002x"),
    ).not.toBe(a);
    expect(
      await deriveSessionId("node-nonce-0001x", "hub-nonce-0001xx"),
    ).not.toBe(a);
  });
});

describe("device certificate", () => {
  test("the hub signs it and the node verifies it with the pinned key", async () => {
    const hub = await generateSigningKeyPair();
    const node = await generateSigningKeyPair();
    const hubPub = await exportPublicKey(hub.publicKey);
    const unsigned = {
      v: 0 as const,
      serial: "abcdefgh12345678",
      deviceId: f.ids.pc,
      userId: f.ids.owner,
      publicKey: await exportPublicKey(node.publicKey),
      hubKeyId: (await keyFingerprint(hubPub)) as string,
      issuedAt: 1_791_000_000_000,
    };
    const cert = DeviceCertificate.parse({
      ...unsigned,
      sig: await sign(hub.privateKey, deviceCertificateSigningInput(unsigned)),
    });
    expect(
      await verify(hubPub, deviceCertificateSigningInput(cert), cert.sig),
    ).toBe(true);
    // Moving the certificate to another user or device breaks it.
    for (const tampered of [
      { ...cert, userId: f.ids.member },
      { ...cert, deviceId: f.ids.vm },
    ]) {
      expect(
        await verify(hubPub, deviceCertificateSigningInput(tampered), cert.sig),
      ).toBe(false);
    }
  });
});

describe("user code (joining by sign-in)", () => {
  test("eight base-20 consonants with a dash, nothing else", () => {
    expect(USER_CODE_ALPHABET).toHaveLength(20);
    expect(USER_CODE_ALPHABET).not.toMatch(/[AEIOUY0-9]/);
    for (const ok of ["BDFG-HJKL", "ZZZZ-BBBB"]) {
      expect(UserCode.safeParse(ok).success).toBe(true);
    }
    for (const bad of [
      "BDFGHJKL",
      "bdfg-hjkl",
      "ABCD-EFGH",
      "BDFG-HJK1",
      "BDF-GHJKL",
      "",
      "246810",
    ]) {
      expect(UserCode.safeParse(bad).success).toBe(false);
    }
  });

  test("a typed code is normalised: any case, spaces or dashes; a wrong length or letter is refused", () => {
    expect(normalizeUserCode("bdfg hjkl")).toBe("BDFG-HJKL");
    expect(normalizeUserCode(" bdfg-HJKL ")).toBe("BDFG-HJKL");
    expect(normalizeUserCode("BDFGHJKL")).toBe("BDFG-HJKL");
    for (const bad of [
      "BDFG-HJK",
      "BDFG-HJKLM",
      "AEIO-UBDF",
      "",
      "x".repeat(100),
    ]) {
      expect(normalizeUserCode(bad)).toBeNull();
    }
  });
});

describe("verification links", () => {
  test("round-trip, with the code in the fragment so it never reaches a log", () => {
    const text = buildVerificationLink(
      "https://hub.example.com",
      "BDFG-HJKL" as UserCode,
    );
    expect(text).toBe("https://hub.example.com/device#code=BDFG-HJKL");
    expect(new URL(text).search).toBe("");
    expect(parseVerificationLink(text)).toBe("BDFG-HJKL");
  });

  test("keep a base path, and allow plain http only on loopback", () => {
    for (const hubUrl of [
      "https://example.com/boky",
      "http://127.0.0.1:8080",
      "http://localhost:8080",
      "http://[::1]:8080",
    ]) {
      expect(
        parseVerificationLink(
          buildVerificationLink(hubUrl, "BDFG-HJKL" as UserCode),
        ),
      ).toBe("BDFG-HJKL");
    }
  });

  test("anything unsafe or malformed is refused", () => {
    const good = buildVerificationLink(
      "https://hub.example.com",
      "BDFG-HJKL" as UserCode,
    );
    const bad = [
      good.replace("https:", "http:"), // cleartext off loopback (INV-18)
      good.replace("hub.example.com", "user:pw@hub.example.com"),
      good.replace("/device#", "/device?code=BDFG-HJKL#"),
      good.replace("/device#", "/devices#"),
      good.replace("code=BDFG-HJKL", "code=BDFG-HJK"),
      "javascript:alert(1)//device#code=BDFG-HJKL",
      "BDFG-HJKL",
      "",
      `${good}${"x".repeat(2048)}`,
    ];
    for (const text of bad) expect(parseVerificationLink(text)).toBeNull();
  });
});

describe("P-07 review: check codes and link origins", () => {
  test("a check code is stable per key, differs between keys, and can't be computed from the fingerprint alone", async () => {
    const a = await exportPublicKey((await generateSigningKeyPair()).publicKey);
    const b = await exportPublicKey((await generateSigningKeyPair()).publicKey);
    const code = await deviceCheckCode(a);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(await deviceCheckCode(a)).toBe(code);
    expect(await deviceCheckCode(b)).not.toBe(code);
    expect((await keyFingerprint(a)) ?? "").not.toContain(
      code.replace("-", "").toLowerCase(),
    );
  });

  test("a typed check code is normalized: case, spaces, dashes, O for 0 and I or L for 1", () => {
    expect(normalizeCheckCode(" 7k2m q9xr ")).toBe("7K2M-Q9XR");
    expect(normalizeCheckCode("OILO-0000")).toBe("0110-0000");
    expect(normalizeCheckCode("7K2M-Q9X")).toBeNull();
    expect(normalizeCheckCode("7K2M-Q9XU")).toBeNull();
  });

  test("a verification link for another host is refused when the Hub's origin is given", () => {
    const link = "https://hub.example/device#code=BDFG-HJKL";
    expect(parseVerificationLink(link, { origin: "https://hub.example" })).toBe(
      "BDFG-HJKL",
    );
    expect(
      parseVerificationLink(link, { origin: "https://my-hub.example" }),
    ).toBeNull();
  });

  test("OB-104: buildVerificationLink carries an optional check code in the fragment and round-trips through parseVerificationLinkParts", () => {
    const withCheck = buildVerificationLink(
      "https://hub.example.com",
      "BDFG-HJKL" as UserCode,
      "7K2M-9QXD" as KeyCheckCode,
    );
    expect(withCheck).toBe(
      "https://hub.example.com/device#code=BDFG-HJKL&check=7K2M-9QXD",
    );
    expect(new URL(withCheck).search).toBe("");
    expect(parseVerificationLinkParts(withCheck)).toEqual({
      userCode: "BDFG-HJKL",
      checkCode: "7K2M-9QXD",
    });
    // parseVerificationLink stays backwards compatible on links carrying check=.
    expect(parseVerificationLink(withCheck)).toBe("BDFG-HJKL");

    const withoutCheck = buildVerificationLink(
      "https://hub.example.com",
      "BDFG-HJKL" as UserCode,
    );
    expect(withoutCheck).toBe("https://hub.example.com/device#code=BDFG-HJKL");
    expect(parseVerificationLinkParts(withoutCheck)).toEqual({
      userCode: "BDFG-HJKL",
      checkCode: null,
    });
  });

  test("OB-104: parseVerificationLinkParts normalizes a valid check code, degrades a malformed check to null without throwing, and enforces all URL safety rules", () => {
    expect(
      parseVerificationLinkParts(
        "https://hub.example/device#code=bdfg-hjkl&check=7k2m%209qxd",
      ),
    ).toEqual({ userCode: "BDFG-HJKL", checkCode: "7K2M-9QXD" });

    for (const badCheck of ["short", "7K2M-9QXU", "%zz", ""]) {
      expect(
        parseVerificationLinkParts(
          `https://hub.example/device#code=BDFG-HJKL&check=${badCheck}`,
        ),
      ).toEqual({ userCode: "BDFG-HJKL", checkCode: null });
    }

    const withCheck =
      "https://hub.example/device#code=BDFG-HJKL&check=7K2M-9QXD";
    expect(
      parseVerificationLinkParts(withCheck, { origin: "https://hub.example" }),
    ).toEqual({ userCode: "BDFG-HJKL", checkCode: "7K2M-9QXD" });
    expect(
      parseVerificationLinkParts(withCheck, {
        origin: "https://other.example",
      }),
    ).toBeNull();
    for (const unsafe of [
      "http://hub.example/device#code=BDFG-HJKL&check=7K2M-9QXD",
      "https://user:pass@hub.example/device#code=BDFG-HJKL&check=7K2M-9QXD",
      "https://hub.example/device?code=BDFG-HJKL&check=7K2M-9QXD",
      "https://hub.example/device?x=1#code=BDFG-HJKL&check=7K2M-9QXD",
      "https://hub.example/other#code=BDFG-HJKL&check=7K2M-9QXD",
      `${withCheck}${"x".repeat(2048)}`,
    ]) {
      expect(parseVerificationLinkParts(unsafe)).toBeNull();
    }
  });
});
