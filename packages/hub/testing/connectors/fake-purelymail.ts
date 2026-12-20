/**
 * In-memory test doubles for Purelymail (TLS POP3 server, fake IMAP/SMTP, RFC 5322 builder).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls, { type Server as TlsServer } from "node:tls";
import {
  type PurelymailImapFactory,
  type PurelymailSmtpFactory,
  type PurelymailSmtpMail,
  PurelymailSmtpError as SmtpErrorClass,
} from "../../src/connectors/purelymail.ts";
import { hasCtrl } from "../../src/connectors/shared.ts";

let cachedTlsCreds: { key: string; cert: string } | undefined;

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
  const lines = raw.toString("latin1").replace(/\r?\n/g, "\r\n").split("\r\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const body =
    lines.length === 0
      ? ""
      : `${lines.map((l) => (l.startsWith(".") ? `.${l}` : l)).join("\r\n")}\r\n`;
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
    const cs = options.chunkSize;
    if (!cs || cs <= 0) {
      sock.write(buf);
      return;
    }
    for (let i = 0; i < buf.length; i += cs)
      sock.write(buf.subarray(i, i + cs));
  };

  const server: TlsServer = tls.createServer(
    { key: creds.key, cert: creds.cert, minVersion: "TLSv1.2" },
    (sock) => {
      let state: "auth" | "tx" | "closed" = "auth";
      let givenUser: string | null = null;
      let lineBuf = "";
      const staged = new Set<number>();
      const writeLine = (line: string) =>
        sendBytes(sock, Buffer.from(`${line}\r\n`, "utf8"));
      writeLine("+OK fake POP3 server ready");

      sock.on("data", (chunk: Buffer) => {
        lineBuf += chunk.toString("utf8");
        for (;;) {
          const idx = lineBuf.indexOf("\r\n");
          if (idx === -1) break;
          const line = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 2);
          if (state === "closed") continue;
          const sp = line.indexOf(" ");
          const cmd = (sp === -1 ? line : line.slice(0, sp)).toUpperCase();
          const arg = sp === -1 ? "" : line.slice(sp + 1);
          commands.push(cmd === "PASS" ? "PASS ***" : line);

          if (cmd === "QUIT") {
            if (state === "tx" && staged.size > 0) {
              for (const i of [...staged].sort((a, b) => b - a)) {
                const removed = messages.splice(i, 1)[0];
                if (removed) committedDeletes.push(removed.uidl);
              }
            }
            state = "closed";
            writeLine("+OK bye");
            sock.end();
          } else if (state === "auth") {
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
            } else writeLine("-ERR auth first");
          } else if (cmd === "STAT") {
            let total = 0;
            let count = 0;
            for (let i = 0; i < messages.length; i += 1) {
              if (staged.has(i)) continue;
              count += 1;
              total += messages[i]?.raw.length ?? 0;
            }
            writeLine(`+OK ${count} ${total}`);
          } else if (cmd === "UIDL") {
            writeLine("+OK");
            for (let i = 0; i < messages.length; i += 1) {
              if (!staged.has(i)) writeLine(`${i + 1} ${messages[i]?.uidl}`);
            }
            writeLine(".");
          } else if (cmd === "RETR" || cmd === "DELE") {
            const num = Number.parseInt(arg, 10);
            const msg = messages[num - 1];
            if (!msg || staged.has(num - 1)) writeLine("-ERR no such message");
            else if (cmd === "RETR") {
              writeLine(`+OK ${msg.raw.length} octets`);
              sendBytes(sock, dotStuffPop3(msg.raw));
            } else {
              staged.add(num - 1);
              writeLine(`+OK marked ${num} deleted`);
            }
          } else writeLine("-ERR unknown command");
        }
      });
    },
  );

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  return {
    port: typeof addr === "object" && addr ? addr.port : 0,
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
    listRemainingUidls: () => messages.map((m) => m.uidl),
    close: () => new Promise<void>((r) => server.close(() => r())),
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
      verify: async () => {
        assertReady();
        return { messageCount: messages.length };
      },
      listUids: async (deleteAfterFetch) => {
        assertReady();
        return {
          uidValidity: "101",
          uids: messages
            .filter((m) => deleteAfterFetch || !m.seen)
            .map((m) => m.uid),
        };
      },
      fetchRaw: async (uid, maxBytes) => {
        assertReady();
        const msg = messages.find((m) => m.uid === uid);
        if (!msg) throw new Error("not_found");
        if (msg.raw.byteLength > maxBytes) throw new Error("too_large");
        return Buffer.from(msg.raw);
      },
      markSeen: async (uid) => {
        assertReady();
        const msg = messages.find((m) => m.uid === uid);
        if (msg) {
          msg.seen = true;
          seenUids.push(uid);
        }
      },
      deleteMessage: async (uid) => {
        assertReady();
        const idx = messages.findIndex((m) => m.uid === uid);
        if (idx !== -1) {
          messages.splice(idx, 1);
          deletedUids.push(uid);
        }
      },
      close: async () => {},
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
    remainingUids: () => messages.map((m) => m.uid),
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
  const checkCreds = (user: string, pass: string) => {
    if (failUnreachable) throw new SmtpErrorClass("unreachable", "Unreachable");
    if (failAuth || user !== expectedUsername || pass !== expectedPassword) {
      throw new SmtpErrorClass("auth", "Bad SMTP credentials");
    }
  };
  return {
    factory: (cfg) => ({
      verify: async () => {
        verifyCalls += 1;
        checkCreds(cfg.username, cfg.password);
      },
      send: async (mail) => {
        const checked: (string | undefined)[] = [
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
        if (checked.some((v) => v !== undefined && hasCtrl(v))) {
          throw new SmtpErrorClass(
            "invalid",
            "Email headers and filenames cannot contain line breaks.",
          );
        }
        checkCreds(cfg.username, cfg.password);
        sent.push(mail);
      },
    }),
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
  const lines = [
    ...(opts.topHeaders ?? []).map(([k, v]) => `${k}: ${v}`),
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    ...(opts.cc ? [`Cc: ${opts.cc}`] : []),
    `Subject: ${opts.subject}`,
    ...(opts.date ? [`Date: ${opts.date}`] : []),
    ...(opts.messageId ? [`Message-ID: ${opts.messageId}`] : []),
    ...(opts.inReplyTo ? [`In-Reply-To: ${opts.inReplyTo}`] : []),
    ...(opts.references ? [`References: ${opts.references}`] : []),
    ...(opts.autoSubmitted ? [`Auto-Submitted: ${opts.autoSubmitted}`] : []),
    "MIME-Version: 1.0",
  ];
  const isHtml = opts.html !== undefined && opts.text === undefined;
  const bodyPart = isHtml
    ? ['Content-Type: text/html; charset="utf-8"', "", opts.html ?? ""]
    : ['Content-Type: text/plain; charset="utf-8"', "", opts.text ?? ""];

  if (opts.attachments?.length) {
    const b = "----bokybot-test-boundary-01";
    lines.push(
      `Content-Type: multipart/mixed; boundary="${b}"`,
      "",
      `--${b}`,
      ...bodyPart,
    );
    for (const att of opts.attachments) {
      const b64 = (
        typeof att.content === "string"
          ? Buffer.from(att.content, "utf8")
          : att.content
      ).toString("base64");
      lines.push(
        `--${b}`,
        `Content-Type: ${att.contentType}; name="${att.filename}"`,
        `Content-Disposition: attachment; filename="${att.filename}"`,
        "Content-Transfer-Encoding: base64",
        "",
        b64,
      );
    }
    lines.push(`--${b}--`);
  } else {
    lines.push(...bodyPart);
  }
  return Buffer.from(`${lines.join("\r\n")}\r\n`, "utf8");
}
