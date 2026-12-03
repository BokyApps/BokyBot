import { describe, expect, test } from "bun:test";
import type { PinnedFetch } from "../net/egress.ts";
import { advanceEmail, inferEmail, splitAddress } from "./infer.ts";

/** Every host is public unless the test says otherwise. */
const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

const noIspdb: PinnedFetch = async () => new Response("", { status: 404 });

function ispdb(host: string, socket = "SSL", port = 993): PinnedFetch {
  const xml = `<?xml version="1.0"?>
<clientConfig version="1.1">
  <emailProvider id="example.com">
    <incomingServer type="imap">
      <hostname>${host}</hostname>
      <port>${port}</port>
      <socketType>${socket}</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>smtp.example.com</hostname>
      <port>465</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>`;
  return async () => new Response(xml, { status: 200 });
}

const noMx = async () => [];

describe("CN-04a: mailbox server inference", () => {
  test("an address and nothing else finds Gmail's servers from the preset data", async () => {
    const found = await inferEmail("alex@gmail.com", {
      lookup: publicLookup,
      fetch: noIspdb,
      mx: noMx,
    });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.settings.imap).toEqual({
      host: "imap.gmail.com",
      port: 993,
      security: "ssl",
    });
    expect(found.settings.smtp).toEqual({
      host: "smtp.gmail.com",
      port: 465,
      security: "ssl",
    });
    expect(found.settings.username).toBe("alex@gmail.com");
    expect(found.settings.gmail).toBe(true);
    expect(found.settings.providerName).toBe("Gmail");
  });

  test("a Google Workspace domain is recognised from its MX record", async () => {
    const found = await inferEmail("boss@acme-made-up.test", {
      lookup: publicLookup,
      fetch: noIspdb,
      mx: async () => [{ exchange: "aspmx.l.google.com", priority: 1 }],
    });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.settings.imap.host).toBe("imap.gmail.com");
    expect(found.settings.providerId).toBe("gmail");
  });

  test("a provider that needs a different sign-in says so instead of asking for a password that can't work", async () => {
    const found = await inferEmail("alex@outlook.com", {
      lookup: publicLookup,
      fetch: noIspdb,
      mx: noMx,
    });
    expect(found.ok).toBe(false);
    if (found.ok) return;
    expect(found.hint.reason).toContain("Microsoft sign-in");
    expect(found.hint.provider?.id).toBe("outlook");
  });

  test("Mozilla's ISPDB answers for a domain the Hub doesn't know", async () => {
    const found = await inferEmail("sarel@small-host.test", {
      lookup: publicLookup,
      fetch: ispdb("imap.small-host.test"),
      mx: noMx,
    });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.settings.imap.host).toBe("imap.small-host.test");
    expect(found.settings.smtp.host).toBe("smtp.example.com");
    expect(found.settings.providerId).toBeUndefined();
  });

  test("an ISPDB answer pointing IMAP at loopback is refused, never used", async () => {
    const privateLookup = async (host: string): Promise<string[]> =>
      host === "imap.local" ? ["127.0.0.1"] : ["93.184.216.34"];
    const found = await inferEmail("sarel@forged.test", {
      lookup: privateLookup,
      fetch: ispdb("imap.local"),
      mx: noMx,
    });
    expect(found.ok).toBe(false);
    if (found.ok) return;
    expect(found.hint.reason).toContain("Server settings");
  });

  test("an ISPDB answer that is not encrypted is refused (no plaintext or STARTTLS IMAP)", async () => {
    const found = await inferEmail("sarel@plain.test", {
      lookup: publicLookup,
      fetch: ispdb("imap.plain.test", "plain", 143),
      mx: noMx,
    });
    expect(found.ok).toBe(false);
  });

  test("advanced settings refuse a plaintext IMAP port", async () => {
    const result = await advanceEmail(
      "sarel@mail.test",
      {
        imapHost: "imap.mail.test",
        imapPort: 143,
        smtpHost: "smtp.mail.test",
        smtpPort: 465,
      },
      { lookup: publicLookup },
    );
    expect("error" in result).toBe(true);
    if (!("error" in result)) return;
    expect(result.error).toContain("encrypted");
  });

  test("advanced settings refuse a private server, so a password never goes to the LAN", async () => {
    const privateLookup = async (): Promise<string[]> => ["10.0.0.5"];
    const result = await advanceEmail(
      "sarel@mail.test",
      {
        imapHost: "mail.lan",
        imapPort: 993,
        smtpHost: "smtp.lan",
        smtpPort: 465,
      },
      { lookup: privateLookup },
    );
    expect("error" in result).toBe(true);
  });

  test("SMTP 587 is accepted only as STARTTLS, never as plaintext", async () => {
    const result = await advanceEmail(
      "sarel@mail.test",
      {
        imapHost: "imap.mail.test",
        imapPort: 993,
        smtpHost: "smtp.mail.test",
        smtpPort: 587,
      },
      { lookup: publicLookup },
    );
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.smtp.security).toBe("starttls");
  });

  test("an address is split without changing the local part's case", () => {
    expect(splitAddress(" Alex.Van@Gmail.COM ")).toEqual({
      address: "Alex.Van@Gmail.COM",
      domain: "gmail.com",
    });
    expect(splitAddress("not an address")).toBeNull();
  });
});
