/**
 * In-memory test doubles for Purelymail (TLS POP3 server + fake IMAP/SMTP factories +
 * RFC 5322 email builder). Uses an ephemeral self-signed X.509 certificate generated in
 * a temporary directory via `openssl` so zero PEM private keys live in the repo.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls, { type Server as TlsServer } from "node:tls";
import type {
  PurelymailImapFactory,
  PurelymailSmtpError,
  PurelymailSmtpFactory,
  PurelymailSmtpMail,
} from "./purelymail.ts";
import { PurelymailSmtpError as SmtpErrorClass } from "./purelymail.ts";

let cachedTlsCreds: { key: string; cert: string } | undefined;

/** Generates and caches a 127.0.0.1 / localhost self-signed cert for tests. */
export function ephemeralLocalhostCert(): { key: string; cert: string } {
  if (cachedTlsCreds) return cachedTlsCreds;
  const dir = mkdtempSync(join(tmpdir(), "bokybot-pop3-cert-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  try {
    const proc = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ]);
    if (proc.exitCode !== 0) {
      throw new Error(
        `openssl failed (${proc.exitCode}): ${proc.stderr.toString()}`,
      );
    }
    cachedTlsCreds = {
      key: readFileSync(keyPath, "utf8"),
      cert: readFileSync(certPath, "utf8"),
    };
    return cachedTlsCreds;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface FakePop3Message {
  uidl: string;
  raw: Buffer;
}

export interface FakePop3ServerOptions {
  username?: string;
  password?: string;
  /** Optional drip chunk size (in bytes) for testing split TCP reads. */
  chunkSize?: number;
}

export interface FakePop3Server {
  readonly port: number;
  readonly cert: string;
  readonly commands: string[];
  readonly committedDeletes: string[];
  rejectAuth: boolean;
  addMessage(uidl: string, raw: Buffer | string): void;
  listRemainingUidls(): string[];
  close(): Promise<void>;
}

function dotStuffPop3(raw: Buffer): Buffer {
  const text = raw.toString("latin1");
  const normalized = text.replace(/\r?\n/g, "\r\n");
  const lines = normalized.split("\r\n");
  // Drop a single trailing empty element produced by a final CRLF so RETR reproduces the
  // original lines cleanly; an explicit blank last line stays intact.
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const stuffed = lines
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");
  const body = lines.length === 0 ? "" : `${stuffed}\r\n`;
  return Buffer.from(`${body}.\r\n`, "latin1");
}

export async function createFakePop3Server(
  options: FakePop3ServerOptions = {},
): Promise<FakePop3Server> {
  const creds = ephemeralLocalhostCert();
  const messages: FakePop3Message[] = [];
  const committedDeletes: string[] = [];
  const commands: string[] = [];
  let rejectAuth = false;

  const expectedUser = options.username ?? "boss@example.com";
  const expectedPass = options.password ?? "purely-app-pass";

  const sendBytes = (sock: tls.TLSSocket, buf: Buffer) => {
    const chunkSize = options.chunkSize;
    if (!chunkSize || chunkSize <= 0) {
      sock.write(buf);
      return;
    }
    for (let i = 0; i < buf.length; i += chunkSize) {
      sock.write(buf.subarray(i, i + chunkSize));
    }
  };

  const server: TlsServer = tls.createServer(
    {
      key: creds.key,
      cert: creds.cert,
      minVersion: "TLSv1.2",
    },
    (sock) => {
      let state: "auth" | "tx" | "closed" = "auth";
      let givenUser: string | null = null;
      let lineBuf = "";
      const stagedDeleteIdx = new Set<number>();

      const writeLine = (line: string) => {
        sendBytes(sock, Buffer.from(`${line}\r\n`, "utf8"));
      };

      writeLine("+OK fake POP3 server ready");

      sock.on("data", (chunk: Buffer) => {
        lineBuf += chunk.toString("utf8");
        while (true) {
          const idx = lineBuf.indexOf("\r\n");
          if (idx === -1) break;
          const line = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 2);
          if (state === "closed") continue;

          const space = line.indexOf(" ");
          const cmd = (
            space === -1 ? line : line.slice(0, space)
          ).toUpperCase();
          const arg = space === -1 ? "" : line.slice(space + 1);
          commands.push(cmd === "PASS" ? "PASS ***" : line);

          if (cmd === "QUIT") {
            if (state === "tx" && stagedDeleteIdx.size > 0) {
              const indices = [...stagedDeleteIdx].sort((a, b) => b - a);
              for (const i of indices) {
                const removed = messages.splice(i, 1)[0];
                if (removed) committedDeletes.push(removed.uidl);
              }
            }
            state = "closed";
            writeLine("+OK bye");
            sock.end();
            continue;
          }

          if (state === "auth") {
            if (cmd === "USER") {
              givenUser = arg;
              writeLine("+OK user accepted");
            } else if (cmd === "PASS") {
              if (
                rejectAuth ||
                givenUser !== expectedUser ||
                arg !== expectedPass
              ) {
                writeLine("-ERR authentication failed");
              } else {
                state = "tx";
                writeLine("+OK mailbox locked and ready");
              }
            } else {
              writeLine("-ERR auth first");
            }
            continue;
          }

          if (cmd === "STAT") {
            let total = 0;
            let count = 0;
            for (let i = 0; i < messages.length; i += 1) {
              if (stagedDeleteIdx.has(i)) continue;
              count += 1;
              total += messages[i]?.raw.length ?? 0;
            }
            writeLine(`+OK ${count} ${total}`);
          } else if (cmd === "UIDL") {
            writeLine("+OK");
            for (let i = 0; i < messages.length; i += 1) {
              if (stagedDeleteIdx.has(i)) continue;
              writeLine(`${i + 1} ${messages[i]?.uidl}`);
            }
            writeLine(".");
          } else if (cmd === "RETR") {
            const num = Number.parseInt(arg, 10);
            const idx = num - 1;
            const msg = messages[idx];
            if (!msg || stagedDeleteIdx.has(idx)) {
              writeLine("-ERR no such message");
            } else {
              writeLine(`+OK ${msg.raw.length} octets`);
              sendBytes(sock, dotStuffPop3(msg.raw));
            }
          } else if (cmd === "DELE") {
            const num = Number.parseInt(arg, 10);
            const idx = num - 1;
            const msg = messages[idx];
            if (!msg || stagedDeleteIdx.has(idx)) {
              writeLine("-ERR no such message");
            } else {
              stagedDeleteIdx.add(idx);
              writeLine(`+OK marked ${num} deleted`);
            }
          } else {
            writeLine("-ERR unknown command");
          }
        }
      });
    },
  );

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    cert: creds.cert,
    commands,
    committedDeletes,
    get rejectAuth() {
      return rejectAuth;
    },
    set rejectAuth(v: boolean) {
      rejectAuth = v;
    },
    addMessage(uidl, raw) {
      messages.push({
        uidl,
        raw:
          typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw),
      });
    },
    listRemainingUidls() {
      return messages.map((m) => m.uidl);
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

export interface FakeImapMessage {
  uid: number;
  seen: boolean;
  raw: Buffer;
}

export interface FakeImapController {
  factory: PurelymailImapFactory;
  readonly seenUids: number[];
  readonly deletedUids: number[];
  failAuth: boolean;
  failConnect: boolean;
  addMessage(raw: Buffer | string, seen?: boolean): number;
  remainingUids(): number[];
}

export function createFakeImap(
  expectedUsername = "boss@example.com",
  expectedPassword = "purely-app-pass",
): FakeImapController {
  let nextUid = 1;
  const messages: FakeImapMessage[] = [];
  const seenUids: number[] = [];
  const deletedUids: number[] = [];
  let failAuth = false;
  let failConnect = false;

  const factory: PurelymailImapFactory = (cfg) => {
    const assertReady = () => {
      if (failConnect) throw new Error("ECONNREFUSED");
      if (
        failAuth ||
        cfg.username !== expectedUsername ||
        cfg.password !== expectedPassword
      ) {
        const err = new Error("Authentication failed") as Error & {
          authenticationFailed?: boolean;
        };
        err.authenticationFailed = true;
        throw err;
      }
    };

    return {
      async verify() {
        assertReady();
        return { messageCount: messages.length };
      },
      async listUids(deleteAfterFetch) {
        assertReady();
        const uids = messages
          .filter((m) => deleteAfterFetch || !m.seen)
          .map((m) => m.uid);
        return { uidValidity: "101", uids };
      },
      async fetchRaw(uid, maxBytes) {
        assertReady();
        const msg = messages.find((m) => m.uid === uid);
        if (!msg) throw new Error("not_found");
        if (msg.raw.byteLength > maxBytes) throw new Error("too_large");
        return Buffer.from(msg.raw);
      },
      async markSeen(uid) {
        assertReady();
        const msg = messages.find((m) => m.uid === uid);
        if (msg) {
          msg.seen = true;
          seenUids.push(uid);
        }
      },
      async deleteMessage(uid) {
        assertReady();
        const idx = messages.findIndex((m) => m.uid === uid);
        if (idx !== -1) {
          messages.splice(idx, 1);
          deletedUids.push(uid);
        }
      },
      async close() {},
    };
  };

  return {
    factory,
    seenUids,
    deletedUids,
    get failAuth() {
      return failAuth;
    },
    set failAuth(v: boolean) {
      failAuth = v;
    },
    get failConnect() {
      return failConnect;
    },
    set failConnect(v: boolean) {
      failConnect = v;
    },
    addMessage(raw, seen = false) {
      const uid = nextUid++;
      messages.push({
        uid,
        seen,
        raw:
          typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw),
      });
      return uid;
    },
    remainingUids() {
      return messages.map((m) => m.uid);
    },
  };
}

export interface FakeSmtpController {
  factory: PurelymailSmtpFactory;
  readonly sent: PurelymailSmtpMail[];
  verifyCalls: number;
  failAuth: boolean;
  failUnreachable: boolean;
}

export function createFakeSmtp(
  expectedUsername = "boss@example.com",
  expectedPassword = "purely-app-pass",
): FakeSmtpController {
  const sent: PurelymailSmtpMail[] = [];
  let verifyCalls = 0;
  let failAuth = false;
  let failUnreachable = false;

  const factory: PurelymailSmtpFactory = (cfg) => ({
    async verify() {
      verifyCalls += 1;
      if (failUnreachable) {
        throw new SmtpErrorClass("unreachable", "Unreachable");
      }
      if (
        failAuth ||
        cfg.username !== expectedUsername ||
        cfg.password !== expectedPassword
      ) {
        throw new SmtpErrorClass("auth", "Bad SMTP credentials");
      }
    },
    async send(mail) {
      const toCheck: (string | undefined)[] = [
        mail.fromAddress,
        mail.fromDisplayName,
        mail.to,
        mail.subject,
        mail.messageId,
        mail.inReplyTo,
        mail.references,
        ...(mail.headers ? Object.entries(mail.headers).flat() : []),
        ...(mail.attachments ? mail.attachments.map((a) => a.filename) : []),
      ];
      for (const v of toCheck) {
        if (v !== undefined && /[\r\n\0]/.test(v)) {
          throw new SmtpErrorClass(
            "invalid",
            "Email headers and filenames cannot contain line breaks.",
          );
        }
      }
      if (failUnreachable) {
        throw new SmtpErrorClass("unreachable", "Unreachable");
      }
      if (
        failAuth ||
        cfg.username !== expectedUsername ||
        cfg.password !== expectedPassword
      ) {
        const err: PurelymailSmtpError = new SmtpErrorClass(
          "auth",
          "Bad SMTP credentials",
        );
        throw err;
      }
      sent.push(mail);
    },
  });

  return {
    factory,
    sent,
    get verifyCalls() {
      return verifyCalls;
    },
    get failAuth() {
      return failAuth;
    },
    set failAuth(v: boolean) {
      failAuth = v;
    },
    get failUnreachable() {
      return failUnreachable;
    },
    set failUnreachable(v: boolean) {
      failUnreachable = v;
    },
  };
}

export interface BuildRawEmailOptions {
  /** Top-to-bottom extra headers prepended above standard headers (e.g. Received, Authentication-Results). */
  topHeaders?: Array<[string, string]>;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  date?: string;
  autoSubmitted?: string;
  text?: string;
  html?: string;
  attachments?: Array<{
    filename: string;
    contentType: string;
    content: Buffer | string;
  }>;
}

export function buildRawEmail(opts: BuildRawEmailOptions): Buffer {
  const lines: string[] = [];
  for (const [k, v] of opts.topHeaders ?? []) {
    lines.push(`${k}: ${v}`);
  }
  lines.push(`From: ${opts.from}`);
  lines.push(`To: ${opts.to}`);
  if (opts.cc) lines.push(`Cc: ${opts.cc}`);
  lines.push(`Subject: ${opts.subject}`);
  if (opts.date) lines.push(`Date: ${opts.date}`);
  if (opts.messageId) lines.push(`Message-ID: ${opts.messageId}`);
  if (opts.inReplyTo) lines.push(`In-Reply-To: ${opts.inReplyTo}`);
  if (opts.references) lines.push(`References: ${opts.references}`);
  if (opts.autoSubmitted) lines.push(`Auto-Submitted: ${opts.autoSubmitted}`);
  lines.push("MIME-Version: 1.0");

  if (opts.attachments && opts.attachments.length > 0) {
    const boundary = "----bokybot-test-boundary-01";
    lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    lines.push("");
    lines.push(`--${boundary}`);
    if (opts.html !== undefined && opts.text === undefined) {
      lines.push('Content-Type: text/html; charset="utf-8"');
      lines.push("");
      lines.push(opts.html);
    } else {
      lines.push('Content-Type: text/plain; charset="utf-8"');
      lines.push("");
      lines.push(opts.text ?? "");
    }
    for (const att of opts.attachments) {
      const b64 = (
        typeof att.content === "string"
          ? Buffer.from(att.content, "utf8")
          : att.content
      ).toString("base64");
      lines.push(`--${boundary}`);
      lines.push(`Content-Type: ${att.contentType}; name="${att.filename}"`);
      lines.push(`Content-Disposition: attachment; filename="${att.filename}"`);
      lines.push("Content-Transfer-Encoding: base64");
      lines.push("");
      lines.push(b64);
    }
    lines.push(`--${boundary}--`);
  } else if (opts.html !== undefined && opts.text === undefined) {
    lines.push('Content-Type: text/html; charset="utf-8"');
    lines.push("");
    lines.push(opts.html);
  } else {
    lines.push('Content-Type: text/plain; charset="utf-8"');
    lines.push("");
    lines.push(opts.text ?? "");
  }

  return Buffer.from(`${lines.join("\r\n")}\r\n`, "utf8");
}
