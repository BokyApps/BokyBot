import { z } from "zod";

/*
 * The secret primitives that both `secrets.ts` (P-08) and `vault.ts` (SV-01) build on, in
 * their own module so the two can import each other's schemas without a cycle.
 */

/** Longest value `secret.submit` takes: room for a PEM key or a long token, not a file. */
export const SECRET_VALUE_MAX = 16 * 1024;

/**
 * OB-92: the longest password the card types into a terminal: `terminal_send`'s 16,384
 * characters of text, less the Enter the node adds. SV-12: a sudo password the Vault keeps
 * has the same cap, so a saved one can always be typed.
 */
export const MAX_TERMINAL_SECRET_CHARS = 16_383;

/**
 * A host a secret may be sent to: a DNS name or an IPv4 address, lowercase, with an
 * optional port. No scheme, path or userinfo, so the card shows exactly where it goes.
 * It must also be the host a URL parser would connect to: `0x7f.1`, `2130706433` and
 * `0177.0.0.1` all mean 127.0.0.1, and a card must not show loopback as something else.
 */
export const SecretHost = z
  .string()
  .max(260)
  .regex(
    /^(?=[^:]{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::[1-9][0-9]{0,4})?$/,
    "a lowercase host name, with an optional port",
  )
  .refine((h) => Number(h.split(":")[1] ?? 1) <= 65_535, "a port up to 65535")
  .refine(isCanonicalHost, "a host written the way a URL parser reads it");

function isCanonicalHost(h: string): boolean {
  try {
    return new URL(`https://${h}`).hostname === h.split(":")[0];
  } catch {
    return false;
  }
}

export type ApiKeyHostErrorCode =
  | "empty"
  | "scheme"
  | "userinfo"
  | "wildcard"
  | "ip_literal"
  | "private_host"
  | "invalid";

export type ApiKeyHostResult =
  | { ok: true; host: string }
  | { ok: false; code: ApiKeyHostErrorCode; message: string };

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control chars prevents header/URL smuggling
const HOST_CONTROL_OR_SPACE_RE = /[\s\x00-\x1f\x7f]/;
const IPV4_LITERAL_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const NUMERIC_TLD_RE = /(?:^|\.)\d+$/;
const RESERVED_PRIVATE_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".home.arpa",
  ".metadata.goog",
] as const;

function isPrivateOrReservedApiHost(bareHost: string): boolean {
  if (
    bareHost === "localhost" ||
    bareHost === "metadata.goog" ||
    !bareHost.includes(".")
  ) {
    return true;
  }
  return RESERVED_PRIVATE_SUFFIXES.some((suffix) => bareHost.endsWith(suffix));
}

/**
 * Strictly validates and normalizes an API-key host binding (bare `host[:port]` or an
 * `https://...` URL) into a canonical lowercase `SecretHost` (default `:443` and trailing
 * DNS dots stripped). Fails closed on non-HTTPS schemes, userinfo, wildcards, IP literals,
 * loopback/private/link-local/single-label/metadata hosts, and malformed inputs.
 */
export function parseApiKeyHost(raw: string): ApiKeyHostResult {
  if (typeof raw !== "string") {
    return {
      ok: false,
      code: "invalid",
      message: "Enter a valid domain name or https:// URL.",
    };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return {
      ok: false,
      code: "empty",
      message: "Enter a site like api.example.com or https://api.example.com.",
    };
  }
  if (HOST_CONTROL_OR_SPACE_RE.test(trimmed)) {
    return {
      ok: false,
      code: "invalid",
      message: "Enter a valid domain name or https:// URL.",
    };
  }
  if (trimmed.includes("*")) {
    return {
      ok: false,
      code: "wildcard",
      message:
        "Wildcard hosts like *.example.com aren't allowed. Enter the exact host name.",
    };
  }

  let parsed: URL;
  if (trimmed.includes("://")) {
    if (!/^https:\/\//i.test(trimmed)) {
      return {
        ok: false,
        code: "scheme",
        message:
          "Only https:// sites are allowed for API keys. Use a domain name or https:// URL.",
      };
    }
    try {
      parsed = new URL(trimmed);
    } catch {
      return {
        ok: false,
        code: "invalid",
        message: "Enter a valid domain name or https:// URL.",
      };
    }
    if (parsed.protocol !== "https:") {
      return {
        ok: false,
        code: "scheme",
        message:
          "Only https:// sites are allowed for API keys. Use a domain name or https:// URL.",
      };
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return {
        ok: false,
        code: "userinfo",
        message: "Remove any username or password from the URL.",
      };
    }
  } else {
    if (/^[a-z][a-z0-9+.-]*:(?!\d+$)/i.test(trimmed)) {
      return {
        ok: false,
        code: "scheme",
        message:
          "Only https:// sites are allowed for API keys. Use a domain name or https:// URL.",
      };
    }
    if (trimmed.startsWith("[") || trimmed.includes("::")) {
      return {
        ok: false,
        code: "ip_literal",
        message:
          "IP addresses aren't allowed for API keys. Enter a domain name.",
      };
    }
    if (/[/?#@\\[\]]/.test(trimmed) || trimmed.endsWith(":")) {
      return {
        ok: false,
        code: "invalid",
        message: "Enter a valid domain name or https:// URL.",
      };
    }
    try {
      parsed = new URL(`https://${trimmed}`);
    } catch {
      return {
        ok: false,
        code: "invalid",
        message: "Enter a valid domain name or https:// URL.",
      };
    }
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return {
        ok: false,
        code: "invalid",
        message: "Enter a valid domain name or https:// URL.",
      };
    }
  }

  const rawHostname = parsed.hostname.toLowerCase();
  if (rawHostname.startsWith("[") || rawHostname.includes(":")) {
    return {
      ok: false,
      code: "ip_literal",
      message: "IP addresses aren't allowed for API keys. Enter a domain name.",
    };
  }
  const bareHost = rawHostname.replace(/\.+$/, "");
  if (bareHost === "" || bareHost.startsWith(".") || bareHost.includes("..")) {
    return {
      ok: false,
      code: "invalid",
      message: "Enter a valid domain name or https:// URL.",
    };
  }
  if (IPV4_LITERAL_RE.test(bareHost) || NUMERIC_TLD_RE.test(bareHost)) {
    return {
      ok: false,
      code: "ip_literal",
      message: "IP addresses aren't allowed for API keys. Enter a domain name.",
    };
  }
  if (isPrivateOrReservedApiHost(bareHost)) {
    return {
      ok: false,
      code: "private_host",
      message:
        "Local or private addresses aren't allowed for API keys. Enter a public domain name.",
    };
  }

  const port = parsed.port;
  const canonical = port && port !== "443" ? `${bareHost}:${port}` : bareHost;
  if (!SecretHost.safeParse(canonical).success) {
    return {
      ok: false,
      code: "invalid",
      message: "Enter a valid domain name or https:// URL.",
    };
  }
  return { ok: true, host: canonical };
}

/**
 * Input schema for `vault.add` / `vault.update` `fields.hosts`: accepts either a canonical
 * `SecretHost` (including IPv4 hosts for `ssh_key` / `sudo`) or an API-key host/https URL
 * accepted by `parseApiKeyHost`. Per-type validation on the Hub enforces exact rules.
 */
export const VaultHostInput = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (h) => SecretHost.safeParse(h).success || parseApiKeyHost(h).ok,
    "a valid host name or https:// URL",
  );

/**
 * A handle to a secret in the vault: what the model holds instead of the value (H-61). It
 * opens nothing by itself: the Hub dereferences it only for its user, and only for the use
 * it was given for.
 */
export const SecretHandle = z.string().regex(/^vlt_[0-9a-hjkmnp-tv-z]{26}$/);
export type SecretHandle = z.infer<typeof SecretHandle>;
