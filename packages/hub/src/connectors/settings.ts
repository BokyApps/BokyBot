/**
 * CN-04a: mail server settings and the preset data they are inferred from.
 *
 * The product rule is "the user types only what they know": an address and an app password.
 * Everything a mail client would otherwise ask for lives in `email-presets.json`, a data
 * file with one entry per provider, so a new provider is a data change and never code.
 * Inference (presets → Mozilla's ISPDB → the domain's MX) is in `infer.ts`.
 *
 * Security: these settings decide where an app password is sent, so they are validated
 * once at module load (`presets`) and again after inference (`secureSettings`). Only TLS
 * exists here: IMAP 993 and SMTP 465 are implicit TLS, SMTP 587 is STARTTLS; a plaintext
 * port or a downgrade has no representation.
 */
import type { ConnectorCatalogueEntry } from "@bokybot/protocol";
import { z } from "zod";
import presetsFile from "./email-presets.json" with { type: "json" };

/** How the server's TLS starts. There is no `none`: plaintext is not configurable. */
export const MailSecurity = z.enum(["ssl", "starttls"]);
export type MailSecurity = z.infer<typeof MailSecurity>;

export const MailServer = z.object({
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
  security: MailSecurity,
});
export type MailServer = z.infer<typeof MailServer>;

/**
 * A connected mailbox's non-secret settings, stored on the connector row. The password is
 * the vault item's; this object never holds it.
 */
export const EmailSettings = z.object({
  username: z.string().min(3).max(320),
  imap: MailServer,
  smtp: MailServer,
  providerId: z.string().max(32).optional(),
  providerName: z.string().max(64).optional(),
  /** Gmail's IMAP SEARCH accepts `X-GM-RAW`, so plain words become Gmail's own query syntax. */
  gmail: z.boolean().default(false),
});
export type EmailSettings = z.infer<typeof EmailSettings>;

export const CalendarSettings = z.object({
  /** The feed's host. Its path is the secret and stays in the vault. */
  host: z.string().min(1).max(253),
});
export type CalendarSettings = z.infer<typeof CalendarSettings>;

const PresetServer = z.object({
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
  security: MailSecurity,
});

const Preset = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/),
  name: z.string().min(1).max(64),
  domains: z.array(z.string().min(1).max(255)).max(64),
  mxSuffixes: z.array(z.string().min(1).max(255)).max(16).optional(),
  help: z.string().min(1).max(400).optional(),
  helpUrl: z.string().max(2048).optional(),
  notice: z.string().min(1).max(500).optional(),
  unavailable: z.string().min(1).max(400).optional(),
  imap: PresetServer.optional(),
  smtp: PresetServer.optional(),
  gmail: z.boolean().optional(),
});
export type EmailPreset = z.infer<typeof Preset>;

const PresetsFile = z.object({
  version: z.literal(1),
  providers: z.array(Preset).min(1).max(64),
});

/**
 * The parsed preset data. Parsed at load so a bad edit can't become a surprising runtime
 * default: the Hub refuses to start rather than send a password somewhere unexpected.
 */
export const EMAIL_PRESETS: readonly EmailPreset[] = (() => {
  const parsed = PresetsFile.safeParse(presetsFile);
  if (!parsed.success) {
    throw new Error("connectors: email-presets.json is not valid");
  }
  return parsed.data.providers;
})();

/** The provider whose domain list names `domain` exactly, if any. */
export function presetForDomain(domain: string): EmailPreset | undefined {
  const wanted = domain.trim().toLowerCase();
  return EMAIL_PRESETS.find((p) => p.domains.includes(wanted));
}

/** The provider whose MX suffix matches one of `exchanges`, if any. */
export function presetForMx(
  exchanges: readonly string[],
): EmailPreset | undefined {
  const hosts = exchanges.map((h) => h.trim().toLowerCase().replace(/\.$/, ""));
  return EMAIL_PRESETS.find((p) =>
    (p.mxSuffixes ?? []).some((suffix) => {
      const s = suffix.toLowerCase();
      return hosts.some((h) => h === s || h.endsWith(`.${s}`));
    }),
  );
}

/** A provider's settings from its preset, when it has a complete pair. */
export function presetSettings(preset: EmailPreset): EmailSettings | undefined {
  if (!preset.imap || !preset.smtp) return undefined;
  return {
    username: "",
    imap: preset.imap,
    smtp: preset.smtp,
    providerId: preset.id,
    providerName: preset.name,
    gmail: preset.gmail === true,
  };
}

/** What a person reads under the password field, for the provider their address names. */
export function providerHelp(preset: EmailPreset | undefined): {
  help?: string;
  helpUrl?: string;
  notice?: string;
  unavailable?: string;
} {
  if (!preset) return {};
  return {
    ...(preset.help !== undefined ? { help: preset.help } : {}),
    ...(preset.helpUrl !== undefined ? { helpUrl: preset.helpUrl } : {}),
    ...(preset.notice !== undefined ? { notice: preset.notice } : {}),
    ...(preset.unavailable !== undefined
      ? { unavailable: preset.unavailable }
      : {}),
  };
}

/**
 * The Settings tiles, and the provider help the email form shows. Built from the same data
 * file that inference uses, so a tile can never promise a provider the Hub can't reach.
 */
export function connectorCatalogue(): ConnectorCatalogueEntry[] {
  return [
    {
      kind: "email",
      name: "Email account",
      icon: "✉️",
      blurb:
        "Search, read and send mail from your own mailbox. Your bots only see mail from an account you connect.",
      help: "Use an app password, not your normal password. For most mailboxes you make one in the provider's security settings; the form shows where.",
      providers: EMAIL_PRESETS.map((p) => ({
        id: p.id,
        name: p.name,
        domains: p.domains,
        ...providerHelp(p),
      })),
    },
    {
      kind: "calendar",
      name: "Calendar feed",
      icon: "📅",
      blurb:
        "Let your bots see what's on your calendar, read-only, from its secret iCal link.",
      help: "Google: Calendar settings → “Secret address in iCal format”. Outlook and iCloud: publish or share the calendar and copy the ICS link.",
      helpUrl: "https://calendar.google.com/calendar/u/0/r/settings",
    },
  ];
}

/**
 * Checks the TLS rules on a settings pair, after presets, ISPDB or advanced input. Returns
 * the pair or the rule it broke, and never echoes a host it refused as if it were fine.
 */
export function secureSettings(
  imap: { host: string; port: number; security: string },
  smtp: { host: string; port: number; security: string },
): EmailSettings | { error: string } {
  const okImap =
    imap.port === 993 && imap.security === "ssl" && imap.host.length <= 253;
  const okSmtp =
    (smtp.port === 465 && smtp.security === "ssl") ||
    (smtp.port === 587 && smtp.security === "starttls");
  if (!okImap || !okSmtp || smtp.host.length > 253) {
    return {
      error:
        "mail servers need encrypted connections (IMAP port 993, SMTP port 465 or 587), and these don't",
    };
  }
  return {
    username: "",
    imap: {
      host: imap.host,
      port: imap.port,
      security: "ssl",
    },
    smtp: {
      host: smtp.host,
      port: smtp.port,
      security: smtp.security === "starttls" ? "starttls" : "ssl",
    },
    gmail: false,
  };
}
