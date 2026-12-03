/**
 * A software WebAuthn authenticator for abuse tests (H-10): P-256, "none" attestation, a
 * signature counter the test can wind back. It plays the browser's part, so a test drives
 * the Hub's real verification rather than a mock of it.
 */
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";

export const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const sha256 = (b: Uint8Array | string) =>
  new Uint8Array(createHash("sha256").update(b).digest());

/** Just enough CBOR for an attestation object and a COSE key. */
function cbor(v: unknown): Uint8Array {
  const head = (major: number, n: number): number[] =>
    n < 24
      ? [(major << 5) | n]
      : n < 256
        ? [(major << 5) | 24, n]
        : [(major << 5) | 25, n >> 8, n & 0xff];
  if (typeof v === "number") {
    return new Uint8Array(v >= 0 ? head(0, v) : head(1, -1 - v));
  }
  if (typeof v === "string") {
    const b = new TextEncoder().encode(v);
    return new Uint8Array([...head(3, b.length), ...b]);
  }
  if (v instanceof Uint8Array)
    return new Uint8Array([...head(2, v.length), ...v]);
  if (v instanceof Map) {
    const parts = [...v].flatMap(([k, x]) => [...cbor(k), ...cbor(x)]);
    return new Uint8Array([...head(5, v.size), ...parts]);
  }
  throw new Error("cbor: unsupported");
}

const u32 = (n: number) => [
  (n >>> 24) & 255,
  (n >>> 16) & 255,
  (n >>> 8) & 255,
  n & 255,
];
const UP_UV = 0x01 | 0x04;

export class SoftAuthenticator {
  readonly id = randomBytes(16);
  readonly key: KeyObject;
  private readonly cose: Uint8Array;
  counter = 0;
  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    this.key = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    this.cose = cbor(
      new Map<number, unknown>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, new Uint8Array(Buffer.from(jwk.x ?? "", "base64url"))],
        [-3, new Uint8Array(Buffer.from(jwk.y ?? "", "base64url"))],
      ]),
    );
  }
  private clientData(type: string, challenge: string, origin: string) {
    return new TextEncoder().encode(
      JSON.stringify({ type, challenge, origin, crossOrigin: false }),
    );
  }
  create(challenge: string, rpId: string, origin: string) {
    const authData = new Uint8Array([
      ...sha256(rpId),
      UP_UV | 0x40,
      ...u32(this.counter),
      ...new Uint8Array(16),
      this.id.length >> 8,
      this.id.length & 255,
      ...this.id,
      ...this.cose,
    ]);
    const attestationObject = cbor(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]),
    );
    return {
      id: b64u(this.id),
      rawId: b64u(this.id),
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(
          this.clientData("webauthn.create", challenge, origin),
        ),
        attestationObject: b64u(attestationObject),
        transports: ["internal"],
      },
    };
  }
  get(challenge: string, rpId: string, origin: string, flags = UP_UV) {
    this.counter++;
    const authData = new Uint8Array([
      ...sha256(rpId),
      flags,
      ...u32(this.counter),
    ]);
    const clientDataJSON = this.clientData("webauthn.get", challenge, origin);
    const signature = sign(
      "sha256",
      Buffer.concat([authData, sha256(clientDataJSON)]),
      { key: this.key, dsaEncoding: "der" },
    );
    return {
      id: b64u(this.id),
      rawId: b64u(this.id),
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(clientDataJSON),
        authenticatorData: b64u(authData),
        signature: b64u(signature),
      },
    };
  }
}
