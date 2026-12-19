/**
 * CN-04a: infers IMAP/SMTP settings (presets → Mozilla ISPDB → MX).
 * Every accepted host is resolved and checked against `egressPolicy()` and TLS rules.
 */
import { resolveMx } from "node:dns/promises";
import { type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import {
  EMAIL_PRESETS,
  type EmailPreset,
  type EmailSettings,
  presetForDomain,
  presetForMx,
  presetSettings,
  providerHelp,
  secureSettings,
} from "./settings.ts";
import {
  cancelBody,
  httpsUrlStrict,
  pinnedSend,
  readStreamText,
  resolveChecked,
  withTimeout,
} from "./shared.ts";

export const ISPDB_BASE = "https://autoconfig.thunderbird.net/v1.1";
const MAX_ISPDB_BYTES = 256 * 1024;

export interface AdvancedHint {
  reason: string;
  provider?: { id: string; name: string; help?: string; helpUrl?: string };
}

export type InferOutcome =
  | { ok: true; settings: EmailSettings; provider?: EmailPreset }
  | { ok: false; hint: AdvancedHint };

export type MxResolver = (
  domain: string,
) => Promise<readonly { exchange: string; priority: number }[]>;

export interface InferOptions {
  lookup?: Lookup;
  fetch?: PinnedFetch;
  mx?: MxResolver;
  ispdbBase?: string;
  timeoutMs?: number;
}

const RE_DOMAIN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const RE_BAD_LOCAL = /[\s<>()[\],;:"\\]/;
const RE_SERVER_BLOCK =
  /<(incomingServer|outgoingServer)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
const RE_TYPE_ATTR = /\btype\s*=\s*"([^"]+)"/i;
const TAG_REGEXES = new Map<string, RegExp>([
  ["type", /<type\b[^>]*>([\s\S]*?)<\/type>/i],
  ["hostname", /<hostname\b[^>]*>([\s\S]*?)<\/hostname>/i],
  ["port", /<port\b[^>]*>([\s\S]*?)<\/port>/i],
  ["socketType", /<socketType\b[^>]*>([\s\S]*?)<\/socketType>/i],
]);

export function splitAddress(
  address: string,
): { address: string; domain: string } | null {
  const value = address.trim();
  const at = value.lastIndexOf("@");
  if (at < 1 || at === value.length - 1 || value.length > 320) return null;
  const domain = value.slice(at + 1).toLowerCase();
  if (!RE_DOMAIN.test(domain) || RE_BAD_LOCAL.test(value.slice(0, at))) {
    return null;
  }
  return { address: value, domain };
}

async function publicHost(host: string, lookup: Lookup): Promise<boolean> {
  return (await resolveChecked(host, lookup)).status === "ok";
}

function tag(block: string, name: string): string | undefined {
  const re = TAG_REGEXES.get(name);
  const value = re?.exec(block)?.[1]?.trim();
  return value ? value : undefined;
}

function serverBlock(xml: string, type: "imap" | "smtp"): string | undefined {
  RE_SERVER_BLOCK.lastIndex = 0;
  for (const m of xml.matchAll(RE_SERVER_BLOCK)) {
    const declared =
      tag(m[3] ?? "", "type") ?? RE_TYPE_ATTR.exec(m[2] ?? "")?.[1];
    if ((declared ?? "").toLowerCase() === type) return m[3] ?? "";
  }
  return undefined;
}

function discovered(
  block: string | undefined,
  fallbackPort: number,
): { host: string; port: number; security: "ssl" | "starttls" } | null {
  if (!block) return null;
  const host = tag(block, "hostname")?.toLowerCase();
  const rawPort = tag(block, "port");
  const socket = (tag(block, "socketType") ?? "").toUpperCase();
  if (!host) return null;
  const port = rawPort === undefined ? fallbackPort : Number(rawPort);
  const security =
    socket === "SSL" || socket === "SSL/TLS"
      ? "ssl"
      : socket === "STARTTLS"
        ? "starttls"
        : undefined;
  return security && Number.isInteger(port) ? { host, port, security } : null;
}

async function fromIspdb(
  xml: string,
  address: string,
  lookup: Lookup,
): Promise<EmailSettings | null> {
  const incoming = discovered(serverBlock(xml, "imap"), 993);
  const outgoing = discovered(serverBlock(xml, "smtp"), 465);
  if (!incoming || !outgoing) return null;
  const secure = secureSettings(incoming, outgoing);
  if ("error" in secure) return null;
  if (
    !(await publicHost(secure.imap.host, lookup)) ||
    !(await publicHost(secure.smtp.host, lookup))
  ) {
    return null;
  }
  return {
    ...secure,
    username: address,
    gmail: secure.imap.host === "imap.gmail.com",
  };
}

const STREAM_ERR = () => new Error("ispdb_failed");
const STREAM_ERRORS = {
  timeout: STREAM_ERR,
  tooLarge: STREAM_ERR,
  unreachable: STREAM_ERR,
};

async function fetchIspdb(
  domain: string,
  options: InferOptions,
  lookup: Lookup,
): Promise<string | null> {
  const base = (options.ispdbBase ?? ISPDB_BASE).replace(/\/$/, "");
  const url = httpsUrlStrict(`${base}/${encodeURIComponent(domain)}`, {
    allowQuery: true,
    allowHash: true,
  });
  if (!url) return null;
  const resolved = await resolveChecked(url.hostname, lookup);
  if (resolved.status !== "ok") return null;
  return withTimeout(options.timeoutMs ?? 8_000, async (signal) => {
    try {
      const response = await pinnedSend(
        url.href,
        {
          method: "GET",
          headers: {
            accept: "application/xml,text/xml,text/plain;q=0.5",
            "user-agent": "BokyBot/0.1 (connectors)",
          },
          signal,
        },
        resolved.addresses,
        options.fetch ?? pinnedFetch,
      );
      if (!response.ok) {
        cancelBody(response);
        return null;
      }
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > MAX_ISPDB_BYTES) {
        cancelBody(response);
        return null;
      }
      return await readStreamText(
        response,
        MAX_ISPDB_BYTES,
        signal,
        STREAM_ERRORS,
      );
    } catch {
      return null;
    }
  });
}

const defaultMx: MxResolver = async (domain) =>
  (await resolveMx(domain)).map((r) => ({
    exchange: r.exchange,
    priority: r.priority,
  }));

async function fromMx(
  domain: string,
  address: string,
  options: InferOptions,
  lookup: Lookup,
): Promise<{ preset: EmailPreset; settings: EmailSettings } | null> {
  let records: readonly { exchange: string; priority: number }[];
  try {
    records = await (options.mx ?? defaultMx)(domain);
  } catch {
    return null;
  }
  const preset = presetForMx(records.map((r) => r.exchange));
  const base = preset ? presetSettings(preset) : undefined;
  if (!preset || !base || !preset.imap || !preset.smtp) return null;
  if (
    !(await publicHost(preset.imap.host, lookup)) ||
    !(await publicHost(preset.smtp.host, lookup))
  ) {
    return null;
  }
  return { preset, settings: { ...base, username: address } };
}

export async function inferEmail(
  address: string,
  options: InferOptions = {},
): Promise<InferOutcome> {
  const lookup = options.lookup ?? defaultLookup;
  const split = splitAddress(address);
  if (!split) {
    return {
      ok: false,
      hint: { reason: "That doesn't look like an email address." },
    };
  }
  const preset = presetForDomain(split.domain);
  if (preset?.unavailable !== undefined) {
    return {
      ok: false,
      hint: {
        reason: preset.unavailable,
        provider: {
          id: preset.id,
          name: preset.name,
          ...providerHelp(preset),
        },
      },
    };
  }
  if (preset) {
    const base = presetSettings(preset);
    if (base && preset.imap && preset.smtp) {
      if (
        !(await publicHost(preset.imap.host, lookup)) ||
        !(await publicHost(preset.smtp.host, lookup))
      ) {
        return {
          ok: false,
          hint: {
            reason: `${preset.name}'s mail servers don't look reachable from here.`,
            provider: { id: preset.id, name: preset.name },
          },
        };
      }
      return {
        ok: true,
        settings: { ...base, username: split.address },
        provider: preset,
      };
    }
  }
  const xml = await fetchIspdb(split.domain, options, lookup);
  if (xml) {
    const found = await fromIspdb(xml, split.address, lookup);
    if (found) {
      const named = presetForMx([found.imap.host]);
      return {
        ok: true,
        settings: {
          ...found,
          ...(named ? { providerId: named.id, providerName: named.name } : {}),
        },
        ...(named ? { provider: named } : {}),
      };
    }
  }
  const mx = await fromMx(split.domain, split.address, options, lookup);
  if (mx) return { ok: true, settings: mx.settings, provider: mx.preset };
  return {
    ok: false,
    hint: {
      reason:
        "The Hub couldn't work out this mailbox's servers. Open “Server settings” and type them.",
    },
  };
}

export async function advanceEmail(
  address: string,
  advanced: {
    imapHost: string;
    imapPort: number;
    smtpHost: string;
    smtpPort: number;
  },
  options: InferOptions = {},
): Promise<EmailSettings | { error: string }> {
  const lookup = options.lookup ?? defaultLookup;
  const split = splitAddress(address);
  if (!split) return { error: "That doesn't look like an email address." };
  const secure = secureSettings(
    { host: advanced.imapHost, port: advanced.imapPort, security: "ssl" },
    {
      host: advanced.smtpHost,
      port: advanced.smtpPort,
      security: advanced.smtpPort === 587 ? "starttls" : "ssl",
    },
  );
  if ("error" in secure) return secure;
  if (
    !(await publicHost(advanced.imapHost, lookup)) ||
    !(await publicHost(advanced.smtpHost, lookup))
  ) {
    return {
      error:
        "those servers are on a private or reserved network, so the Hub won't send a password to them",
    };
  }
  return { ...secure, username: split.address };
}

export const PRESETS = EMAIL_PRESETS;
