/**
 * OB-31: a zip written as its files are read, for a bot that sends several files or a
 * folder at once. Nothing is held whole: each entry is deflated as it streams, and its CRC
 * and sizes follow it in a data descriptor (general-purpose bit 3), so no seeking back.
 *
 * No ZIP64: the caller keeps the input under 4 GiB and 65,535 entries (`send.ts` stays far
 * below both), which is what lets every size and offset fit the classic 32-bit fields.
 * Names are UTF-8 (bit 11) and always relative, with `/` between folders.
 */
import { once } from "node:events";
import { crc32, createDeflateRaw } from "node:zlib";

export interface ZipEntry {
  /** The path inside the zip: relative, `/`-separated. */
  name: string;
  mtime: Date;
  open(): ReadableStream<Uint8Array>;
}

export interface ZipSink {
  write(bytes: Uint8Array): unknown;
}

/** The most entries and bytes one zip may hold without ZIP64. */
export const ZIP_MAX_ENTRIES = 65_535;
export const ZIP_MAX_BYTES = 0xffff_fffe;

/** DOS date and time, as the zip headers keep them (local time, two-second steps). */
function dos(at: Date): { time: number; date: number } {
  const year = Math.min(Math.max(at.getFullYear(), 1980), 2107);
  return {
    time:
      (at.getHours() << 11) |
      (at.getMinutes() << 5) |
      Math.floor(at.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate(),
  };
}

const FLAGS = 0x0808; // bit 3: sizes in a data descriptor; bit 11: UTF-8 names
const DEFLATE = 8;

/** Writes `entries` as one zip to `sink`; resolves with the bytes written. */
export async function writeZip(
  entries: readonly ZipEntry[],
  sink: ZipSink,
): Promise<number> {
  if (entries.length > ZIP_MAX_ENTRIES) throw new Error("too many entries");
  let offset = 0;
  const put = (bytes: Uint8Array) => {
    sink.write(bytes);
    offset += bytes.byteLength;
    if (offset > ZIP_MAX_BYTES) throw new Error("zip too large");
  };
  const central: Buffer[] = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const { time, date } = dos(entry.mtime);
    const start = offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAGS, 6);
    local.writeUInt16LE(DEFLATE, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    // CRC and sizes are 0 here: they come in the descriptor after the data.
    local.writeUInt16LE(name.length, 26);
    put(local);
    put(name);

    let crc = 0;
    let size = 0;
    let packed = 0;
    const deflate = createDeflateRaw();
    deflate.on("data", (chunk: Buffer) => {
      packed += chunk.length;
      put(chunk);
    });
    const ended = once(deflate, "end");
    const reader = entry.open().getReader();
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      crc = crc32(chunk, crc);
      size += chunk.byteLength;
      if (size > ZIP_MAX_BYTES) throw new Error("zip too large");
      if (!deflate.write(chunk)) await once(deflate, "drain");
    }
    deflate.end();
    await ended;

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(packed, 8);
    descriptor.writeUInt32LE(size, 12);
    put(descriptor);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(FLAGS, 8);
    header.writeUInt16LE(DEFLATE, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(date, 14);
    header.writeUInt32LE(crc >>> 0, 16);
    header.writeUInt32LE(packed, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(start, 42);
    central.push(header, name);
  }
  const cdStart = offset;
  for (const part of central) put(part);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(offset - cdStart, 12);
  end.writeUInt32LE(cdStart, 16);
  put(end);
  return offset;
}
