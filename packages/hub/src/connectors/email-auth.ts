/**
 * Purelymail inbound RFC 5322 header inspection, RFC 8601 `Authentication-Results`
 * verification, recipient routing extraction, and canonical Message-ID normalization.
 *
 * Security (fail-closed):
 * - Headers are extracted strictly top-to-bottom from the raw RFC 5322 header section
 *   before the first blank line (`\r\n\r\n` or `\n\n`), preserving server-prepended order.
 * - `Authentication-Results` is trusted ONLY when:
 *   1. It appears ABOVE any external `Received` hop (i.e. any hop not strictly internal
 *      to the trusted receiving mail domain, such as `purelymail.com`), and
 *   2. Its `authserv-id` belongs to the trusted receiving mail domain.
 * - Anything at or below an external `Received` hop is untrusted sender-controlled data
 *   and is strictly ignored so forged `Authentication-Results` headers fail closed.
 */
import type { EmailAuthVerdict } from "@bokybot/protocol";
import { authenticatedSender, parseMailbox } from "./agentmail.ts";
import type { AgentMailAuthResults } from "./agentmail-api.ts";

export interface RawHeader {
  name: string;
  value: string;
}

export interface ParsedAuthResults {
  auth: AgentMailAuthResults | undefined;
  /** True when the authoritative SPF clause carried an explicit `smtp.mailfrom` domain. */
  spfDomainPresent: boolean;
}

const VALID_VERDICTS = new Set<EmailAuthVerdict>([
  "pass",
  "fail",
  "none",
  "neutral",
  "softfail",
  "temperror",
  "permerror",
]);

function matchesDomain(host: string, trustedDomain: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  const td = trustedDomain.trim().toLowerCase().replace(/\.$/, "");
  if (h === "" || td === "") return false;
  return h === td || h.endsWith(`.${td}`);
}

/**
 * Derives the authoritative `authserv-id` / trusted mail domain from the configured
 * inbound host (e.g. `pop3.purelymail.com` -> `purelymail.com`, `imap.example.org` ->
 * `example.org`).
 */
export function trustedAuthDomain(inboundHost: string): string {
  const host = inboundHost.trim().toLowerCase().replace(/\.$/, "");
  if (host === "purelymail.com" || host.endsWith(".purelymail.com")) {
    return "purelymail.com";
  }
  const stripped = host.replace(/^(pop3|pop|imap|mail|mx|smtp)\./, "");
  return stripped.includes(".") ? stripped : host;
}

/**
 * Extracts raw RFC 5322 headers in exact top-to-bottom order, unfolding continuation
 * lines per RFC 5322 §2.2.3. Stops at the blank line separating headers from body.
 */
export function extractRawHeaders(
  raw: Buffer | Uint8Array | string,
): RawHeader[] {
  const text =
    typeof raw === "string" ? raw : Buffer.from(raw).toString("latin1");
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blankIdx = normalized.indexOf("\n\n");
  const headerBlock =
    blankIdx === -1 ? normalized : normalized.slice(0, blankIdx);
  if (headerBlock.trim() === "") return [];

  const rawLines = headerBlock.split("\n");
  const unfolded: string[] = [];
  for (const line of rawLines) {
    if (line === "") break;
    if (
      (line.startsWith(" ") || line.startsWith("\t")) &&
      unfolded.length > 0
    ) {
      unfolded[unfolded.length - 1] =
        `${unfolded[unfolded.length - 1]} ${line.trim()}`;
    } else {
      unfolded.push(line);
    }
  }

  const out: RawHeader[] = [];
  for (const line of unfolded) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name !== "") out.push({ name, value });
  }
  return out;
}

/**
 * Strips RFC 5322 CFWS comments `( ... )` in linear time, respecting nested parens and
 * quoted strings so comment tokens cannot spoof `Authentication-Results` or `Received`.
 */
function stripComments(input: string): string {
  let out = "";
  let depth = 0;
  let inQuote = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (escaped) {
      if (depth === 0) out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inQuote || depth > 0)) {
      if (depth === 0) out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"' && depth === 0) {
      inQuote = !inQuote;
      out += ch;
      continue;
    }
    if (!inQuote) {
      if (ch === "(") {
        depth += 1;
        out += " ";
        continue;
      }
      if (ch === ")" && depth > 0) {
        depth -= 1;
        out += " ";
        continue;
      }
    }
    if (depth === 0) out += ch;
  }
  return out;
}

/** Splits a header value on `;` outside double quotes. */
function splitSemicolons(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuote = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuote) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      current += ch;
      continue;
    }
    if (ch === ";" && !inQuote) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() !== "") parts.push(current.trim());
  return parts;
}

/**
 * Checks whether a `Received` header represents an internal hop inside `trustedDomain`.
 * Returns false (external / untrusted boundary) unless `by` matches `trustedDomain` AND
 * `from` (when present) also matches `trustedDomain`.
 */
function isInternalReceived(value: string, trustedDomain: string): boolean {
  const clean = stripComments(value).replace(/\s+/g, " ").trim();
  const byMatch = /\bby\s+([^\s;]+)/i.exec(clean);
  const byHost = byMatch?.[1]?.replace(/^\[|\]$/g, "");
  if (!byHost || !matchesDomain(byHost, trustedDomain)) {
    return false;
  }
  const fromMatch = /\bfrom\s+([^\s;]+)/i.exec(clean);
  if (fromMatch?.[1]) {
    const fromHost = fromMatch[1].replace(/^\[|\]$/g, "");
    if (!matchesDomain(fromHost, trustedDomain)) {
      return false;
    }
  }
  return true;
}

function normalizeVerdict(raw: string): EmailAuthVerdict | undefined {
  const v = raw.trim().toLowerCase();
  if (v === "policy" || v === "hardfail") return "fail";
  return VALID_VERDICTS.has(v as EmailAuthVerdict)
    ? (v as EmailAuthVerdict)
    : undefined;
}

function cleanDomainToken(raw: string): string | undefined {
  let token = raw.trim().replace(/^["'<]+|["'>;]+$/g, "");
  const at = token.lastIndexOf("@");
  if (at !== -1) token = token.slice(at + 1);
  token = token.replace(/\.$/, "").toLowerCase();
  return token !== "" && /^[a-z0-9.-]{1,253}$/.test(token) ? token : undefined;
}

function addressDomain(address: string): string {
  const at = address.lastIndexOf("@");
  return at === -1 ? "" : address.slice(at + 1).toLowerCase();
}

function sameOrganisation(a: string, b: string): boolean {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return (
    left === right || left.endsWith(`.${right}`) || right.endsWith(`.${left}`)
  );
}

/**
 * Parses the topmost authoritative `Authentication-Results` header(s) stamped above any
 * external `Received` hop. Fails closed on missing/untrusted headers.
 */
export function parseAuthoritativeAuthResults(
  rawOrHeaders: Buffer | Uint8Array | string | readonly RawHeader[],
  inboundHost: string,
  fromAddress: string,
): ParsedAuthResults {
  const headers = Array.isArray(rawOrHeaders)
    ? (rawOrHeaders as readonly RawHeader[])
    : extractRawHeaders(rawOrHeaders as Buffer | Uint8Array | string);
  const trustedDomain = trustedAuthDomain(inboundHost);
  if (trustedDomain === "") {
    return { auth: undefined, spfDomainPresent: false };
  }

  let dmarc: EmailAuthVerdict | undefined;
  let dmarcDomain: string | undefined;
  let spf: EmailAuthVerdict | undefined;
  let spfDomain: string | undefined;
  let spfDomainPresent = false;
  let dkim: EmailAuthVerdict | undefined;
  let dkimDomain: string | undefined;
  let foundAny = false;

  const fromDomain = addressDomain(fromAddress);

  for (const h of headers) {
    if (h.name === "received") {
      if (!isInternalReceived(h.value, trustedDomain)) {
        break;
      }
      continue;
    }
    if (h.name !== "authentication-results") continue;

    const uncommented = stripComments(h.value);
    const segments = splitSemicolons(uncommented);
    if (segments.length < 2) continue;

    const authservToken = (segments[0] ?? "")
      .trim()
      .split(/\s+/)[0]
      ?.replace(/^"|"$/g, "");
    if (!authservToken || !matchesDomain(authservToken, trustedDomain)) {
      continue;
    }

    // Track DKIM signatures in this header separately so aligned passing DKIM wins when
    // multiple DKIM signatures exist in the same header.
    let headerDkimFirst:
      | { verdict: EmailAuthVerdict; domain?: string }
      | undefined;
    let headerDkimAlignedPass:
      | { verdict: EmailAuthVerdict; domain: string }
      | undefined;

    for (const seg of segments.slice(1)) {
      if (seg === "" || /^none$/i.test(seg)) continue;
      const methodMatch =
        /^([a-z0-9-]+)(?:\/[0-9.]+)?\s*=\s*([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(
          seg,
        );
      if (!methodMatch) continue;
      const method = (methodMatch[1] ?? "").toLowerCase();
      const verdict = normalizeVerdict(methodMatch[2] ?? "");
      if (!verdict) continue;
      const rest = methodMatch[3] ?? "";

      const propValue = (ptype: string, prop: string): string | undefined => {
        const re = new RegExp(
          `(?:^|\\s)${ptype}\\.${prop}\\s*=\\s*("[^"]*"|<[^>]*>|[^\\s;]+)`,
          "i",
        );
        const m = re.exec(rest);
        return m?.[1];
      };

      if (method === "dmarc" && dmarc === undefined) {
        dmarc = verdict;
        const dom = propValue("header", "from");
        if (dom) dmarcDomain = cleanDomainToken(dom);
        foundAny = true;
      } else if (method === "spf" && spf === undefined) {
        spf = verdict;
        const mailfrom = propValue("smtp", "mailfrom");
        if (mailfrom) {
          const parsedDom = cleanDomainToken(mailfrom);
          if (parsedDom) {
            spfDomain = parsedDom;
            spfDomainPresent = true;
          }
        }
        foundAny = true;
      } else if (method === "dkim" && dkim === undefined) {
        const dVal = propValue("header", "d");
        const dom = dVal ? cleanDomainToken(dVal) : undefined;
        if (!headerDkimFirst) {
          headerDkimFirst = { verdict, ...(dom ? { domain: dom } : {}) };
        }
        if (
          verdict === "pass" &&
          dom !== undefined &&
          fromDomain !== "" &&
          sameOrganisation(dom, fromDomain)
        ) {
          headerDkimAlignedPass = { verdict, domain: dom };
        }
        foundAny = true;
      }
    }

    if (dkim === undefined && (headerDkimAlignedPass || headerDkimFirst)) {
      const chosen = headerDkimAlignedPass ?? headerDkimFirst;
      if (chosen) {
        dkim = chosen.verdict;
        if (chosen.domain) dkimDomain = chosen.domain;
      }
    }
  }

  if (!foundAny) return { auth: undefined, spfDomainPresent: false };
  return {
    auth: {
      ...(spf !== undefined ? { spf } : {}),
      ...(spfDomain !== undefined ? { spfDomain } : {}),
      ...(dkim !== undefined ? { dkim } : {}),
      ...(dkimDomain !== undefined ? { dkimDomain } : {}),
      ...(dmarc !== undefined ? { dmarc } : {}),
      ...(dmarcDomain !== undefined ? { dmarcDomain } : {}),
    },
    spfDomainPresent,
  };
}

/**
 * Runs AgentMail's exact `authenticatedSender` rule while ensuring SPF alignment fails
 * closed if the authoritative `Authentication-Results` header omitted `smtp.mailfrom`.
 */
export function authenticatedPurelymailSender(
  parsed: ParsedAuthResults,
  fromAddress: string,
): boolean {
  if (!parsed.auth) return false;
  const effective: AgentMailAuthResults =
    parsed.auth.spf === "pass" && !parsed.spfDomainPresent
      ? { ...parsed.auth, spfDomain: "unaligned.invalid" }
      : parsed.auth;
  return authenticatedSender(effective, fromAddress);
}

/** Extracts normalized lowercase recipient addresses from envelope + address headers. */
export function extractRecipientAddresses(
  headers: readonly RawHeader[],
  parsedTo: readonly { address?: string | undefined }[] | undefined,
  parsedCc: readonly { address?: string | undefined }[] | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushAddress = (raw: string | undefined) => {
    if (!raw) return;
    const parsed = parseMailbox(raw);
    if (!parsed || seen.has(parsed.address)) return;
    seen.add(parsed.address);
    out.push(parsed.address);
  };

  for (const name of ["delivered-to", "x-original-to", "envelope-to"]) {
    for (const h of headers) {
      if (h.name !== name) continue;
      for (const part of h.value.split(",")) {
        pushAddress(part);
      }
    }
  }
  for (const list of [parsedTo, parsedCc]) {
    for (const entry of list ?? []) {
      pushAddress(entry.address);
    }
  }
  return out;
}

/** Normalizes a single RFC 5322 Message-ID (`<...>`), stripping angle-bracket trivia & whitespace. */
export function normalizeRfcMessageId(
  value: string | undefined,
): string | null {
  if (!value) return null;
  const cleaned = value.replace(/[\r\n]/g, " ").trim();
  if (cleaned === "") return null;
  const bracketed = /<([^<>\s]{1,280})>/.exec(cleaned);
  if (bracketed?.[1]) {
    return `<${bracketed[1].toLowerCase()}>`;
  }
  const bare = cleaned.split(/\s+/)[0]?.trim();
  if (!bare || bare.length > 280) return null;
  return `<${bare.replace(/^<|>$/g, "").toLowerCase()}>`;
}

/** Extracts an ordered, deduplicated list of RFC 5322 Message-IDs (e.g. from `References`). */
export function parseRfcMessageIds(value: string | undefined): string[] {
  if (!value) return [];
  const cleaned = value.replace(/[\r\n]/g, " ").trim();
  if (cleaned === "") return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const matches = cleaned.match(/<[^<>\s]{1,280}>/g);
  if (matches && matches.length > 0) {
    for (const m of matches) {
      const id = `<${m.slice(1, -1).toLowerCase()}>`;
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  }
  for (const token of cleaned.split(/[\s,]+/)) {
    const id = normalizeRfcMessageId(token);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}
