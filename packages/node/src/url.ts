/**
 * Turns whatever the user gave as the Hub address into the node WebSocket URL, and
 * refuses addresses a node must not talk to.
 *
 * Rules (docs/protocol.md, threat model T1.09 / SEC-10):
 * - `wss://` is required, except for a loopback host where `ws://` is allowed.
 *   There is deliberately no override: the token travels in the first frames.
 * - No credentials and no query string or fragment in the URL (PR-28: no secrets in URLs).
 * - `https://` and `http://` are accepted as spellings of `wss://` and `ws://` (and are
 *   held to the same rule), and a bare origin gets the node endpoint path.
 */

export const NODE_PATH = "/ws/node";

export class HubUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HubUrlError";
  }
}

/** True for `localhost`, `127.0.0.0/8` and `::1` (also written as an IPv4-mapped address). */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost") return true;
  if (h === "[::1]") return true;
  // `URL` normalizes `::ffff:127.0.0.1` to `[::ffff:7f00:1]`.
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(h);
  if (mapped) {
    return Number.parseInt(mapped[1] as string, 16) >> 8 === 127;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) return v4.slice(1).every((p) => Number(p) <= 255) && v4[1] === "127";
  return false;
}

/**
 * Validates `input` and returns the URL to connect to. Throws `HubUrlError` (whose message
 * never includes the input, in case it carried a secret) when it must not be used.
 */
export function resolveHubUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new HubUrlError("the Hub address is not a valid URL");
  }

  let secure: boolean;
  switch (url.protocol) {
    case "wss:":
    case "https:":
      secure = true;
      break;
    case "ws:":
    case "http:":
      secure = false;
      break;
    default:
      throw new HubUrlError(
        "the Hub address must start with wss:// (or ws:// for localhost)",
      );
  }
  if (url.username !== "" || url.password !== "") {
    throw new HubUrlError("the Hub address must not contain credentials");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new HubUrlError(
      "the Hub address must not contain a query string or fragment",
    );
  }
  if (!secure && !isLoopbackHost(url.hostname)) {
    throw new HubUrlError(
      "refusing plain ws:// to a non-local Hub: use wss:// (TLS is required unless the Hub is on this machine)",
    );
  }

  // `new URL` won't change the scheme of a "special" URL in place across ws/http families.
  const out = new URL(
    `${secure ? "wss:" : "ws:"}//${url.host}${url.pathname === "/" ? NODE_PATH : url.pathname}`,
  );
  return out;
}
