/**
 * CN-04a: TLS-only mail server settings and preset data (`email-presets.json`).
 * Validated at load and after inference so plaintext or downgraded ports have no representation.
 */
import type { ConnectorCatalogueEntry } from "@bokybot/protocol";
import { z } from "zod";
import presetsFile from "./email-presets.json" with { type: "json" };

export const MailSecurity = z.enum(["ssl", "starttls"]);
export type MailSecurity = z.infer<typeof MailSecurity>;

export const MailServer = z.object({
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
  security: MailSecurity,
});
export type MailServer = z.infer<typeof MailServer>;

export const EmailSettings = z.object({
  username: z.string().min(3).max(320),
  imap: MailServer,
  smtp: MailServer,
  providerId: z.string().max(32).optional(),
  providerName: z.string().max(64).optional(),
  gmail: z.boolean().default(false),
});
export type EmailSettings = z.infer<typeof EmailSettings>;

export const CalendarSettings = z.object({
  host: z.string().min(1).max(253),
});
export type CalendarSettings = z.infer<typeof CalendarSettings>;

const Preset = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/),
  name: z.string().min(1).max(64),
  domains: z.array(z.string().min(1).max(255)).max(64),
  mxSuffixes: z.array(z.string().min(1).max(255)).max(16).optional(),
  help: z.string().min(1).max(400).optional(),
  helpUrl: z.string().max(2048).optional(),
  notice: z.string().min(1).max(500).optional(),
  unavailable: z.string().min(1).max(400).optional(),
  imap: MailServer.optional(),
  smtp: MailServer.optional(),
  gmail: z.boolean().optional(),
});
export type EmailPreset = z.infer<typeof Preset>;

const PresetsFile = z.object({
  version: z.literal(1),
  providers: z.array(Preset).min(1).max(64),
});

export const EMAIL_PRESETS: readonly EmailPreset[] = (() => {
  const parsed = PresetsFile.safeParse(presetsFile);
  if (!parsed.success) {
    throw new Error("connectors: email-presets.json is not valid");
  }
  return parsed.data.providers;
})();

const DOMAIN_MAP = new Map<string, EmailPreset>();
for (const preset of EMAIL_PRESETS) {
  for (const domain of preset.domains) {
    if (!DOMAIN_MAP.has(domain)) DOMAIN_MAP.set(domain, preset);
  }
}

export function presetForDomain(domain: string): EmailPreset | undefined {
  return DOMAIN_MAP.get(domain.trim().toLowerCase());
}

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
    imap: { host: imap.host, port: imap.port, security: "ssl" },
    smtp: {
      host: smtp.host,
      port: smtp.port,
      security: smtp.security === "starttls" ? "starttls" : "ssl",
    },
    gmail: false,
  };
}
