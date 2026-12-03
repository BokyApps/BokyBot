/**
 * CN-04a: works out a mailbox's IMAP and SMTP servers, so the form asks for only an address
 * and an app password.
 *
 * The order is the one the design names:
 *   1. the provider preset (`email-presets.json`);
 *   2. Mozilla's ISPDB (`autoconfig.thunderbird.net/v1.1/<domain>`), which is what
 *      Thunderbird itself uses for a domain we don't know;
 *   3. the domain's MX record: a workspace hosted at Google uses Gmail's servers.
 * If none answers, the caller shows "Advanced" and the person types the servers.
 *
 * Every host that inference accepts is resolved and checked first (`net/egress.ts`): a
 * forged or compromised autoconfig answer must not point the app password at loopback, a
 * LAN address or a cloud metadata service. TLS is checked too (`settings.ts`), so a
 * discovered answer can't downgrade to plaintext.
 */
import { resolveMx } from "node:dns/promises";
import type { PinnedFetch } from "../net/egress.ts";
import { egressPolicy, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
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

/** The host Mozilla's Thunderbird asks for a domain's client settings. */
export const ISPDB_BASE = "https://autoconfig.thunderbird.net/v1.1";

/** What the form shows when the Hub has to ask for servers itself. */
export interface AdvancedHint {
  reason: string;
  provider?: {
    id: string;
    name: string;
    help?: string;
    helpUrl?: string;
  };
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
  /** The ISPDB fetch, resolved and read, all in. Default 8 s. */
  timeoutMs?: number;
}

const MAX_ISPDB_BYTES = 256 * 1024;

/**
 * An address as typed, and the domain inference uses. The local part may be case-sensitive,
 * so it is kept; the domain is compared case-insensitively.
 */
export function splitAddress(
  address: string,
): { address: string; domain: string } | null {
  const value = address.trim();
  const at = value.lastIndexOf("@");
  if (at < 1 || at === value.length - 1 || value.length > 320) return null;
  const domain = value.slice(at + 1).toLowerCase();
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      domain,
    )
  ) {
    return null;
  }
  if (/[\s<>()[\],;:"\\]/.test(value.slice(0, at))) return null;
  return { address: value, domain };
}

/** Whether every address `host` resolves to is public. Unknown names fail closed. */
async function publicHost(host: string, lookup: Lookup): Promise<boolean> {
  const addresses = await resolveHost(host, lookup);
  if (addresses === null) return false;
  return egressPolicy().check(addresses) === "ok";
}

function tag(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(
    block,
  );
  const value = m?.[1]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** The first server block of `type`, from an ISPDB document. */
function serverBlock(xml: string, type: "imap" | "smtp"): string | undefined {
  const all = xml.matchAll(
    /<(incomingServer|outgoingServer)\b([^>]*)>([\s\S]*?)<\/\1>/gi,
  );
  for (const m of all) {
    const attrs = m[2] ?? "";
    const body = m[3] ?? "";
    const declared =
      tag(body, "type") ?? /\btype\s*=\s*"([^"]+)"/i.exec(attrs)?.[1];
    if ((declared ?? "").toLowerCase() !== type) continue;
    return body;
  }
  return undefined;
}

interface DiscoveredServer {
  host: string;
  port: number;
  security: "ssl" | "starttls";
}

function discovered(
  block: string | undefined,
  fallbackPort: number,
): DiscoveredServer | { error: string } {
  if (!block) return { error: "no server in the discovered settings" };
  const host = tag(block, "hostname")?.toLowerCase();
  const rawPort = tag(block, "port");
  const socket = (tag(block, "socketType") ?? "").toUpperCase();
  if (!host) return { error: "no host in the discovered settings" };
  const port = rawPort === undefined ? fallbackPort : Number(rawPort);
  const security =
    socket === "SSL" || socket === "SSL/TLS"
      ? "ssl"
      : socket === "STARTTLS"
        ? "starttls"
        : undefined;
  if (security === undefined || !Number.isInteger(port)) {
    return { error: "the discovered settings are not encrypted" };
  }
  return { host, port, security };
}

/** Reads one ISPDB document into settings, refusing anything that breaks the rules. */
async function fromIspdb(
  xml: string,
  address: string,
  lookup: Lookup,
): Promise<EmailSettings | null> {
  const incoming = discovered(serverBlock(xml, "imap"), 993);
  const outgoing = discovered(serverBlock(xml, "smtp"), 465);
  if ("error" in incoming || "error" in outgoing) return null;
  const secure = secureSettings(incoming, outgoing);
  if ("error" in secure) return null;
  if (
    !(await publicHost(secure.imap.host, lookup)) ||
    !(await publicHost(secure.smtp.host, lookup))
  ) {
    return null;
  }
  // ISPDB knows the servers, not the provider's name or its app-password page; the caller
  // labels it from the IMAP host when a preset recognises one.
  return {
    ...secure,
    username: address,
    gmail: secure.imap.host === "imap.gmail.com",
  };
}

async function fetchIspdb(
  domain: string,
  options: InferOptions,
  lookup: Lookup,
): Promise<string | null> {
  const base = options.ispdbBase ?? ISPDB_BASE;
  let url: URL;
  try {
    url = new URL(`${base.replace(/\/$/, "")}/${encodeURIComponent(domain)}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  let addresses: string[] | null;
  try {
    addresses = await resolveHost(url.hostname, lookup);
  } catch {
    return null;
  }
  if (addresses === null || egressPolicy().check(addresses) !== "ok")
    return null;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 8_000,
  );
  try {
    const response = await (options.fetch ?? pinnedFetch)(
      url.href,
      {
        method: "GET",
        headers: {
          accept: "application/xml,text/xml,text/plain;q=0.5",
          "user-agent": "BokyBot/0.1 (connectors)",
        },
        redirect: "manual",
        signal: controller.signal,
      },
      addresses,
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_ISPDB_BYTES) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const text = await readCapped(response, MAX_ISPDB_BYTES, controller.signal);
    return text;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readCapped(
  response: Response,
  max: number,
  signal: AbortSignal,
): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) return null;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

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
  if (!preset) return null;
  const base = presetSettings(preset);
  if (!base || !preset.imap || !preset.smtp) return null;
  if (
    !(await publicHost(preset.imap.host, lookup)) ||
    !(await publicHost(preset.smtp.host, lookup))
  ) {
    return null;
  }
  return { preset, settings: { ...base, username: address } };
}

const defaultMx: MxResolver = async (domain) =>
  (await resolveMx(domain)).map((r) => ({
    exchange: r.exchange,
    priority: r.priority,
  }));

/**
 * Infers a mailbox's servers, or says why the form must ask. `provider` on the hint is the
 * one its domain names, so the UI can still show that provider's app-password help.
 */
export async function inferEmail(
  address: string,
  options: InferOptions = {},
): Promise<InferOutcome> {
  const lookup = options.lookup ?? defaultLookup;
  const split = splitAddress(address);
  if (split === null) {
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

/**
 * Whether an advanced pair is acceptable for this address: the hosts must be public (the
 * same rule inference follows), and the TLS rules hold. Returns settings or a plain-words
 * refusal; never the host it refused.
 */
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
  if (split === null) {
    return { error: "That doesn't look like an email address." };
  }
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

/** Re-exported for tests that pin the catalogue against the preset data. */
export const PRESETS = EMAIL_PRESETS;
