/**
 * POP3-over-TLS client (`node:tls`, TLSv1.2+, DNS-pinned via `pinnedMailAddress`).
 * Plaintext ports are unconditionally refused; credentials and server lines never leak in errors.
 */
import tls, { type TLSSocket } from "node:tls";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import {
  FORBIDDEN_PLAINTEXT_PORTS,
  hasCtrl,
  isIpLiteral,
  isTlsLikeError,
} from "./shared.ts";
import { EmailTransportError, pinnedMailAddress } from "./transport.ts";

export const DEFAULT_MAX_POP3_MESSAGE_BYTES = 25 * 1024 * 1024;
const MAX_LINE_BYTES = 8192;
const DEFAULT_CONNECT_TIMEOUT_MS = 12_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const RE_STAT = /^\+OK\s+(\d+)\s+(\d+)/;
const RE_UIDL = /^(\d+)\s+(\S+)$/;
const CRLF = Buffer.from("\r\n");

export type Pop3ErrorKind =
  | "auth"
  | "unreachable"
  | "tls"
  | "protocol"
  | "too_large"
  | "invalid";

export class Pop3Error extends Error {
  constructor(
    readonly kind: Pop3ErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "Pop3Error";
  }
}

export interface Pop3ClientOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  lookup?: Lookup;
  allowPrivate?: boolean;
  allowTestPorts?: boolean;
  rejectUnauthorized?: boolean;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  maxMessageBytes?: number;
}

export interface Pop3Stat {
  count: number;
  octets: number;
}

export interface Pop3UidlEntry {
  num: number;
  uidl: string;
}

export interface Pop3Client {
  connect(): Promise<void>;
  stat(): Promise<Pop3Stat>;
  uidl(): Promise<Pop3UidlEntry[]>;
  retr(num: number): Promise<Buffer>;
  dele(num: number): Promise<void>;
  quit(): Promise<void>;
  close(): void;
}

export type Pop3ClientFactory = (options: Pop3ClientOptions) => Pop3Client;

const UNREACHABLE_MSG =
  "The mail server could not be reached. Check the connection or the server settings.";

function classifySocketError(error: unknown): Pop3Error {
  if (error instanceof Pop3Error) return error;
  if (error instanceof EmailTransportError) {
    return new Pop3Error("unreachable", error.message);
  }
  if (isTlsLikeError(error)) {
    return new Pop3Error(
      "tls",
      "Could not verify the mail server's TLS certificate.",
    );
  }
  return new Pop3Error("unreachable", UNREACHABLE_MSG);
}

function validateOptions(options: Pop3ClientOptions): void {
  if (
    options.host.trim() === "" ||
    options.host.length > 253 ||
    hasCtrl(options.host)
  ) {
    throw new Pop3Error("invalid", "Invalid POP3 host.");
  }
  if (
    !Number.isInteger(options.port) ||
    options.port < 1 ||
    options.port > 65_535 ||
    FORBIDDEN_PLAINTEXT_PORTS.has(options.port) ||
    (!options.allowTestPorts && options.port !== 995)
  ) {
    throw new Pop3Error("invalid", "POP3 requires encrypted TLS on port 995.");
  }
  if (
    options.username.trim() === "" ||
    options.password === "" ||
    hasCtrl(options.username) ||
    hasCtrl(options.password)
  ) {
    throw new Pop3Error(
      "invalid",
      "Username and password must not contain line breaks or control characters.",
    );
  }
}

async function resolveTargetIp(
  host: string,
  lookup: Lookup,
  allowPrivate: boolean,
): Promise<string> {
  if (!allowPrivate) {
    try {
      return await pinnedMailAddress(host, lookup);
    } catch (error) {
      throw classifySocketError(error);
    }
  }
  if (isIpLiteral(host)) return host;
  const first = (await resolveHost(host, lookup).catch(() => null))?.[0];
  if (!first) throw new Pop3Error("unreachable", UNREACHABLE_MSG);
  return first;
}

export function createPop3Client(options: Pop3ClientOptions): Pop3Client {
  validateOptions(options);
  const lookup = options.lookup ?? defaultLookup;
  const connectTimeoutMs =
    options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const commandTimeoutMs =
    options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const maxMessageBytes =
    options.maxMessageBytes ?? DEFAULT_MAX_POP3_MESSAGE_BYTES;

  let socket: TLSSocket | null = null;
  let closed = false;
  let inFlight = false;
  let buffer = Buffer.alloc(0);
  let fatalError: Pop3Error | null = null;
  let notifyData: (() => void) | null = null;

  const wakeWaiter = () => {
    const fn = notifyData;
    notifyData = null;
    fn?.();
  };
  const close = () => {
    closed = true;
    const s = socket;
    socket = null;
    if (s && !s.destroyed) s.destroy();
    wakeWaiter();
  };
  const failSocket = (err: Pop3Error) => {
    if (!fatalError) fatalError = err;
    close();
  };

  const waitMoreData = (deadline: number): Promise<void> => {
    if (fatalError) return Promise.reject(fatalError);
    if (closed || !socket) {
      return Promise.reject(
        new Pop3Error(
          "unreachable",
          "The POP3 connection closed unexpectedly.",
        ),
      );
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const err = new Pop3Error("unreachable", "POP3 command timed out.");
      failSocket(err);
      return Promise.reject(err);
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        notifyData = null;
        const err = new Pop3Error("unreachable", "POP3 command timed out.");
        failSocket(err);
        reject(err);
      }, remaining);
      notifyData = () => {
        clearTimeout(timer);
        if (fatalError) reject(fatalError);
        else resolve();
      };
    });
  };

  const readLine = async (
    deadline: number,
    maxLen = MAX_LINE_BYTES,
  ): Promise<Buffer> => {
    const tooLongErr = () =>
      new Pop3Error(
        maxLen > MAX_LINE_BYTES ? "too_large" : "protocol",
        maxLen > MAX_LINE_BYTES
          ? "The email exceeds the maximum allowed message size."
          : "The mail server sent an invalid POP3 response line.",
      );
    for (;;) {
      const crlf = buffer.indexOf("\r\n");
      if (crlf !== -1) {
        if (crlf > maxLen) {
          const err = tooLongErr();
          failSocket(err);
          throw err;
        }
        const line = buffer.subarray(0, crlf);
        buffer = buffer.subarray(crlf + 2);
        return line;
      }
      if (buffer.length > maxLen) {
        const err = tooLongErr();
        failSocket(err);
        throw err;
      }
      await waitMoreData(deadline);
    }
  };

  const readStatusLine = async (
    deadline: number,
    authStep = false,
  ): Promise<string> => {
    const text = (await readLine(deadline)).toString("utf8");
    if (text.startsWith("+OK")) return text;
    if (text.startsWith("-ERR")) {
      throw authStep
        ? new Pop3Error(
            "auth",
            "The mail server refused the app password. Check that it is an app password, not your normal password.",
          )
        : new Pop3Error(
            "protocol",
            "The mail server rejected the POP3 command.",
          );
    }
    throw new Pop3Error(
      "protocol",
      "The mail server sent an unexpected POP3 response.",
    );
  };

  const readMultiline = async (
    deadline: number,
    maxBytes: number,
  ): Promise<Buffer[]> => {
    const lines: Buffer[] = [];
    let total = 0;
    for (;;) {
      const rawLine = await readLine(
        deadline,
        Math.max(MAX_LINE_BYTES, maxBytes),
      );
      if (rawLine.length === 1 && rawLine[0] === 0x2e) return lines;
      const unstuffed =
        rawLine.length >= 2 && rawLine[0] === 0x2e && rawLine[1] === 0x2e
          ? rawLine.subarray(1)
          : rawLine;
      total += unstuffed.length + 2;
      if (total > maxBytes) {
        const err = new Pop3Error(
          "too_large",
          "The email exceeds the maximum allowed message size.",
        );
        failSocket(err);
        throw err;
      }
      lines.push(unstuffed);
    }
  };

  const runCommand = async <T>(
    fn: (deadline: number) => Promise<T>,
  ): Promise<T> => {
    if (inFlight) {
      throw new Pop3Error(
        "protocol",
        "Another POP3 command is already in flight.",
      );
    }
    if (!socket || closed) {
      throw new Pop3Error("unreachable", "The POP3 connection is not open.");
    }
    inFlight = true;
    try {
      return await fn(Date.now() + commandTimeoutMs);
    } finally {
      inFlight = false;
    }
  };

  const writeLine = (cmd: string): void => {
    if (!socket || closed || socket.destroyed) {
      throw new Pop3Error("unreachable", "The POP3 connection is closed.");
    }
    socket.write(`${cmd}\r\n`);
  };

  const ensurePositiveInt = (num: number): void => {
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new Pop3Error("invalid", "Invalid POP3 message number.");
    }
  };

  return {
    async connect() {
      if (socket && !closed) return;
      closed = false;
      fatalError = null;
      buffer = Buffer.alloc(0);
      const pinnedIp = await resolveTargetIp(
        options.host,
        lookup,
        options.allowPrivate === true,
      );
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const tlsSock = tls.connect({
          host: pinnedIp,
          port: options.port,
          ...(!isIpLiteral(options.host) ? { servername: options.host } : {}),
          rejectUnauthorized: options.rejectUnauthorized ?? true,
          minVersion: "TLSv1.2",
        });
        socket = tlsSock;
        const finish = (err?: Pop3Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };
        const timer = setTimeout(() => {
          const err = new Pop3Error(
            "unreachable",
            "The mail server took too long to connect.",
          );
          failSocket(err);
          finish(err);
        }, connectTimeoutMs);

        tlsSock.on("data", (chunk: Buffer) => {
          buffer =
            buffer.length === 0
              ? Buffer.from(chunk)
              : Buffer.concat([buffer, chunk]);
          if (buffer.length > maxMessageBytes + 65_536) {
            failSocket(
              new Pop3Error(
                "too_large",
                "The mail server response exceeded the byte limit.",
              ),
            );
            return;
          }
          wakeWaiter();
        });
        tlsSock.on("error", (err) => {
          const classified = classifySocketError(err);
          failSocket(classified);
          finish(classified);
        });
        tlsSock.on("close", () => {
          closed = true;
          wakeWaiter();
          finish(
            fatalError ??
              new Pop3Error(
                "unreachable",
                "The POP3 connection closed during handshake.",
              ),
          );
        });
        tlsSock.once("secureConnect", () => finish());
      });

      try {
        await runCommand(async (deadline) => {
          await readStatusLine(deadline);
          writeLine(`USER ${options.username}`);
          await readStatusLine(deadline, true);
          writeLine(`PASS ${options.password}`);
          await readStatusLine(deadline, true);
        });
      } catch (error) {
        close();
        throw error;
      }
    },

    stat: () =>
      runCommand(async (deadline) => {
        writeLine("STAT");
        const m = RE_STAT.exec(await readStatusLine(deadline));
        if (!m) {
          throw new Pop3Error(
            "protocol",
            "The mail server sent an invalid POP3 STAT response.",
          );
        }
        return {
          count: Number.parseInt(m[1] ?? "0", 10),
          octets: Number.parseInt(m[2] ?? "0", 10),
        };
      }),

    uidl: () =>
      runCommand(async (deadline) => {
        writeLine("UIDL");
        await readStatusLine(deadline);
        const lines = await readMultiline(deadline, 4 * 1024 * 1024);
        const entries: Pop3UidlEntry[] = [];
        for (const line of lines) {
          const m = RE_UIDL.exec(line.toString("utf8").trim());
          if (!m) continue;
          const num = Number.parseInt(m[1] ?? "0", 10);
          const uidl = m[2] ?? "";
          if (num > 0 && uidl) entries.push({ num, uidl });
        }
        return entries;
      }),

    retr: (num) => {
      ensurePositiveInt(num);
      return runCommand(async (deadline) => {
        writeLine(`RETR ${num}`);
        await readStatusLine(deadline);
        const lines = await readMultiline(deadline, maxMessageBytes);
        if (lines.length === 0) return Buffer.alloc(0);
        const chunks: Buffer[] = [];
        let len = 0;
        for (const line of lines) {
          chunks.push(line, CRLF);
          len += line.length + 2;
        }
        return Buffer.concat(chunks, len);
      });
    },

    dele: (num) => {
      ensurePositiveInt(num);
      return runCommand(async (deadline) => {
        writeLine(`DELE ${num}`);
        await readStatusLine(deadline);
      });
    },

    async quit() {
      if (!socket || closed) {
        close();
        return;
      }
      try {
        await runCommand(async (deadline) => {
          writeLine("QUIT");
          await readStatusLine(deadline);
        });
      } catch {
        // Server may close immediately upon QUIT.
      } finally {
        close();
      }
    },

    close,
  };
}

export async function verifyPop3(
  options: Pop3ClientOptions,
  factory: Pop3ClientFactory = createPop3Client,
): Promise<Pop3Stat> {
  const client = factory(options);
  try {
    await client.connect();
    const stat = await client.stat();
    await client.quit();
    return stat;
  } finally {
    client.close();
  }
}
