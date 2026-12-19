/**
 * RFC 5322 header inspection and fail-closed RFC 8601 `Authentication-Results` parsing.
 * Only `Authentication-Results` headers strictly ABOVE any external `Received` hop and
 * whose `authserv-id` matches `trustedAuthDomain(inboundHost)` are trusted.
 */
import type { EmailAuthVerdict } from "@bokybot/protocol";
import { authenticatedSender, parseMailbox } from "./agentmail.ts";
import type { AgentMailAuthResults } from "./agentmail-api.ts";
import { addressDomain, RE_CRLF, sameOrganisation } from "./shared.ts";

export interface RawHeader {
  name: string;
  value: string;
}

export interface ParsedAuthResults {
  auth: AgentMailAuthResults | undefined;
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

const RE_PREFIX = /^(pop3|pop|imap|mail|mx|smtp)\./;
const RE_BY = /\bby\s+([^\s;]+)/i;
const RE_FROM = /\bfrom\s+([^\s;]+)/i;
const RE_DOMAIN_TOKEN = /^[a-z0-9.-]{1,253}$/;
const RE_METHOD =
  /^([a-z0-9-]+)(?:\/[0-9.]+)?\s*=\s*([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i;
const RE_PROP_HEADER_FROM =
  /(?:^|\s)header\.from\s*=\s*("[^"]*"|<[^>]*>|[^\s;]+)/i;
const RE_PROP_SMTP_MAILFROM =
  /(?:^|\s)smtp\.mailfrom\s*=\s*("[^"]*"|<[^>]*>|[^\s;]+)/i;
const RE_PROP_HEADER_D = /(?:^|\s)header\.d\s*=\s*("[^"]*"|<[^>]*>|[^\s;]+)/i;
const RE_MSGID_BRACKET = /<([^<>\s]{1,280})>/;
const RE_MSGID_BRACKET_G = /<[^<>\s]{1,280}>/g;

function matchesDomain(host: string, trustedDomain: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  const td = trustedDomain.trim().toLowerCase().replace(/\.$/, "");
  return h !== "" && td !== "" && (h === td || h.endsWith(`.${td}`));
}

export function trustedAuthDomain(inboundHost: string): string {
  const host = inboundHost.trim().toLowerCase().replace(/\.$/, "");
  if (host === "purelymail.com" || host.endsWith(".purelymail.com")) {
    return "purelymail.com";
  }
  const stripped = host.replace(RE_PREFIX, "");
  return stripped.includes(".") ? stripped : host;
}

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

  const unfolded: string[] = [];
  for (const line of headerBlock.split("\n")) {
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
    if (name !== "") out.push({ name, value: line.slice(colon + 1).trim() });
  }
  return out;
}

/** Strips RFC 5322 CFWS comments `( ... )` respecting nesting and quoted strings. */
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
    } else if (ch === "\\" && inQuote) {
      current += ch;
      escaped = true;
    } else if (ch === '"') {
      inQuote = !inQuote;
      current += ch;
    } else if (ch === ";" && !inQuote) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim() !== "") parts.push(current.trim());
  return parts;
}

function isInternalReceived(value: string, trustedDomain: string): boolean {
  const clean = stripComments(value).replace(/\s+/g, " ").trim();
  const byHost = RE_BY.exec(clean)?.[1]?.replace(/^\[|\]$/g, "");
  if (!byHost || !matchesDomain(byHost, trustedDomain)) return false;
  const fromHost = RE_FROM.exec(clean)?.[1]?.replace(/^\[|\]$/g, "");
  return !fromHost || matchesDomain(fromHost, trustedDomain);
}

function normalizeVerdict(raw: string): EmailAuthVerdict | undefined {
  const v = raw.trim().toLowerCase();
  if (v === "policy" || v === "hardfail") return "fail";
  return VALID_VERDICTS.has(v as EmailAuthVerdict)
    ? (v as EmailAuthVerdict)
    : undefined;
}

function cleanDomainToken(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let token = raw.trim().replace(/^["'<]+|["'>;]+$/g, "");
  const at = token.lastIndexOf("@");
  if (at !== -1) token = token.slice(at + 1);
  token = token.replace(/\.$/, "").toLowerCase();
  return RE_DOMAIN_TOKEN.test(token) ? token : undefined;
}

export function parseAuthoritativeAuthResults(
  rawOrHeaders: Buffer | Uint8Array | string | readonly RawHeader[],
  inboundHost: string,
  fromAddress: string,
): ParsedAuthResults {
  const headers = Array.isArray(rawOrHeaders)
    ? (rawOrHeaders as readonly RawHeader[])
    : extractRawHeaders(rawOrHeaders as Buffer | Uint8Array | string);
  const trustedDomain = trustedAuthDomain(inboundHost);
  if (trustedDomain === "") return { auth: undefined, spfDomainPresent: false };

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
      if (!isInternalReceived(h.value, trustedDomain)) break;
      continue;
    }
    if (h.name !== "authentication-results") continue;
    const segments = splitSemicolons(stripComments(h.value));
    if (segments.length < 2) continue;
    const authservToken = (segments[0] ?? "")
      .trim()
      .split(/\s+/)[0]
      ?.replace(/^"|"$/g, "");
    if (!authservToken || !matchesDomain(authservToken, trustedDomain)) {
      continue;
    }

    let headerDkimFirst:
      | { verdict: EmailAuthVerdict; domain?: string }
      | undefined;
    let headerDkimAlignedPass:
      | { verdict: EmailAuthVerdict; domain: string }
      | undefined;

    for (const seg of segments.slice(1)) {
      if (seg === "" || /^none$/i.test(seg)) continue;
      const m = RE_METHOD.exec(seg);
      if (!m) continue;
      const method = (m[1] ?? "").toLowerCase();
      const verdict = normalizeVerdict(m[2] ?? "");
      if (!verdict) continue;
      const rest = m[3] ?? "";

      if (method === "dmarc" && dmarc === undefined) {
        dmarc = verdict;
        dmarcDomain = cleanDomainToken(RE_PROP_HEADER_FROM.exec(rest)?.[1]);
        foundAny = true;
      } else if (method === "spf" && spf === undefined) {
        spf = verdict;
        const parsedDom = cleanDomainToken(
          RE_PROP_SMTP_MAILFROM.exec(rest)?.[1],
        );
        if (parsedDom) {
          spfDomain = parsedDom;
          spfDomainPresent = true;
        }
        foundAny = true;
      } else if (method === "dkim" && dkim === undefined) {
        const dom = cleanDomainToken(RE_PROP_HEADER_D.exec(rest)?.[1]);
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

export function authenticatedPurelymailSender(
  parsed: ParsedAuthResults,
  fromAddress: string,
): boolean {
  if (!parsed.auth) return false;
  // Fail closed when an SPF pass omitted `smtp.mailfrom`.
  const effective: AgentMailAuthResults =
    parsed.auth.spf === "pass" && !parsed.spfDomainPresent
      ? { ...parsed.auth, spfDomain: "unaligned.invalid" }
      : parsed.auth;
  return authenticatedSender(effective, fromAddress);
}

export function extractRecipientAddresses(
  headers: readonly RawHeader[],
  parsedTo: readonly { address?: string | undefined }[] | undefined,
  parsedCc: readonly { address?: string | undefined }[] | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | undefined) => {
    if (!raw) return;
    const parsed = parseMailbox(raw);
    if (!parsed || seen.has(parsed.address)) return;
    seen.add(parsed.address);
    out.push(parsed.address);
  };
  for (const h of headers) {
    if (
      h.name === "delivered-to" ||
      h.name === "x-original-to" ||
      h.name === "envelope-to"
    ) {
      for (const part of h.value.split(",")) push(part);
    }
  }
  for (const list of [parsedTo, parsedCc]) {
    for (const entry of list ?? []) push(entry.address);
  }
  return out;
}

export function normalizeRfcMessageId(
  value: string | undefined,
): string | null {
  if (!value) return null;
  const cleaned = value.replace(RE_CRLF, " ").trim();
  if (cleaned === "") return null;
  const bracketed = RE_MSGID_BRACKET.exec(cleaned);
  if (bracketed?.[1]) return `<${bracketed[1].toLowerCase()}>`;
  const bare = cleaned.split(/\s+/)[0]?.trim();
  if (!bare || bare.length > 280) return null;
  return `<${bare.replace(/^<|>$/g, "").toLowerCase()}>`;
}

export function parseRfcMessageIds(value: string | undefined): string[] {
  if (!value) return [];
  const cleaned = value.replace(RE_CRLF, " ").trim();
  if (cleaned === "") return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | null) => {
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  const matches = cleaned.match(RE_MSGID_BRACKET_G);
  if (matches && matches.length > 0) {
    for (const m of matches) add(`<${m.slice(1, -1).toLowerCase()}>`);
    return out;
  }
  for (const token of cleaned.split(/[\s,]+/))
    add(normalizeRfcMessageId(token));
  return out;
}
