import { once } from "node:events";
import { crc32, createDeflateRaw } from "node:zlib";

export interface ZipEntry {
  name: string;
  mtime: Date;
  open(): ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;
  close?(): Promise<void> | void;
}

export interface ZipSink {
  write(bytes: Uint8Array): unknown;
}

export const ZIP_MAX_ENTRIES = 65_535;
export const ZIP_MAX_BYTES = 0xffff_fffe;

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

const FLAGS = 0x0808;
const DEFLATE = 8;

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
    const reader = (await entry.open()).getReader();
    try {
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
    } finally {
      await entry.close?.();
    }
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
