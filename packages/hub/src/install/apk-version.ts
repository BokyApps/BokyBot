/**
 * Extracts `android:versionName` directly from an APK's binary `AndroidManifest.xml`
 * without loading the full APK into memory and with zero external dependencies.
 *
 * Used by `install/android.ts` to name downloaded APKs `bokybot-foss-<version>.apk` so
 * browsers stop saving duplicate `bokybot-foss (1).apk`, `bokybot-foss (2).apk` files.
 */
import { closeSync, openSync, readSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LOCAL_SIG = 0x04034b50;
const MAX_EOCD_SEARCH = 65_557;
const MAX_CD_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_COMP_BYTES = 1 * 1024 * 1024;
const MAX_MANIFEST_RAW_BYTES = 4 * 1024 * 1024;

const RES_XML_TYPE = 0x0003;
const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const UTF8_FLAG = 1 << 8;
const ATTR_TYPE_STRING = 0x03;
const ATTR_TYPE_INT_DEC = 0x10;
const ATTR_TYPE_INT_HEX = 0x11;
const ANDROID_VERSION_CODE_RES_ID = 0x0101021b;
const ANDROID_VERSION_NAME_RES_ID = 0x0101021c;

const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;

export interface ApkManifestMeta {
  versionName: string | null;
  versionCode: number | null;
}

function readSlice(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function extractManifestFromApkFd(fd: number, fileSize: number): Buffer | null {
  if (fileSize < 22) return null;
  const tailLen = Math.min(fileSize, MAX_EOCD_SEARCH);
  const tail = readSlice(fd, fileSize - tailLen, tailLen);

  let eocdPos = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== ZIP_EOCD_SIG) continue;
    const commentLen = tail.readUInt16LE(i + 20);
    if (i + 22 + commentLen === tail.length) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) return null;

  const cdSize = tail.readUInt32LE(eocdPos + 12);
  const cdOffset = tail.readUInt32LE(eocdPos + 16);
  if (cdSize === 0 || cdSize > MAX_CD_BYTES || cdOffset + cdSize > fileSize) {
    return null;
  }

  const cd = readSlice(fd, cdOffset, cdSize);
  let pos = 0;
  while (pos + 46 <= cd.length) {
    if (cd.readUInt32LE(pos) !== ZIP_CD_SIG) break;
    const method = cd.readUInt16LE(pos + 10);
    const compSize = cd.readUInt32LE(pos + 20);
    const uncompSize = cd.readUInt32LE(pos + 24);
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    const localOffset = cd.readUInt32LE(pos + 42);
    const nameEnd = pos + 46 + nameLen;
    if (nameEnd > cd.length) break;

    if (
      nameLen === 19 &&
      cd.subarray(pos + 46, nameEnd).toString("utf8") === "AndroidManifest.xml"
    ) {
      if (
        (method !== 0 && method !== 8) ||
        compSize === 0 ||
        compSize > MAX_MANIFEST_COMP_BYTES ||
        uncompSize > MAX_MANIFEST_RAW_BYTES ||
        localOffset + 30 > fileSize
      ) {
        return null;
      }
      const localHdr = readSlice(fd, localOffset, 30);
      if (localHdr.length < 30 || localHdr.readUInt32LE(0) !== ZIP_LOCAL_SIG) {
        return null;
      }
      const lNameLen = localHdr.readUInt16LE(26);
      const lExtraLen = localHdr.readUInt16LE(28);
      const dataOffset = localOffset + 30 + lNameLen + lExtraLen;
      if (dataOffset + compSize > fileSize) return null;

      const payload = readSlice(fd, dataOffset, compSize);
      if (payload.length !== compSize) return null;
      if (method === 0) return payload;
      const inflated = inflateRawSync(payload, {
        maxOutputLength: MAX_MANIFEST_RAW_BYTES,
      });
      return inflated;
    }

    pos = nameEnd + extraLen + commentLen;
  }
  return null;
}

function parseStringPool(
  buf: Buffer,
  off: number,
  hdrSize: number,
  chunkSize: number,
): string[] {
  if (hdrSize < 28 || off + chunkSize > buf.length) return [];
  const stringCount = buf.readUInt32LE(off + 8);
  const flags = buf.readUInt32LE(off + 16);
  const stringsStart = buf.readUInt32LE(off + 20);
  const isUtf8 = (flags & UTF8_FLAG) !== 0;
  const offsetsBase = off + hdrSize;
  const dataBase = off + stringsStart;
  const chunkEnd = off + chunkSize;
  if (
    stringCount > 100_000 ||
    offsetsBase + stringCount * 4 > chunkEnd ||
    dataBase > chunkEnd
  ) {
    return [];
  }

  const out: string[] = new Array(stringCount);
  for (let i = 0; i < stringCount; i++) {
    const rel = buf.readUInt32LE(offsetsBase + i * 4);
    let p = dataBase + rel;
    if (p >= chunkEnd) {
      out[i] = "";
      continue;
    }
    if (isUtf8) {
      // Skip UTF-16 char count length prefix (1 or 2 bytes)
      const c1 = buf[p++] ?? 0;
      if ((c1 & 0x80) !== 0 && p < chunkEnd) p++;
      if (p >= chunkEnd) {
        out[i] = "";
        continue;
      }
      // Read UTF-8 byte length (1 or 2 bytes)
      let byteLen = buf[p++] ?? 0;
      if ((byteLen & 0x80) !== 0 && p < chunkEnd) {
        byteLen = ((byteLen & 0x7f) << 8) | (buf[p++] ?? 0);
      }
      const end = Math.min(p + byteLen, chunkEnd);
      out[i] = buf.subarray(p, end).toString("utf8");
    } else {
      if (p + 2 > chunkEnd) {
        out[i] = "";
        continue;
      }
      let charLen = buf.readUInt16LE(p);
      p += 2;
      if ((charLen & 0x8000) !== 0 && p + 2 <= chunkEnd) {
        charLen = ((charLen & 0x7fff) << 16) | buf.readUInt16LE(p);
        p += 2;
      }
      const end = Math.min(p + charLen * 2, chunkEnd);
      out[i] = buf.subarray(p, end).toString("utf16le");
    }
  }
  return out;
}

/** Parses `android:versionName` and `android:versionCode` from a decoded Android binary XML (`AndroidManifest.xml`). */
export function parseApkManifestMeta(buf: Buffer): ApkManifestMeta {
  const empty: ApkManifestMeta = { versionName: null, versionCode: null };
  if (buf.length < 8) return empty;
  if (buf.readUInt16LE(0) !== RES_XML_TYPE) return empty;
  const rootHdr = buf.readUInt16LE(2);
  if (rootHdr < 8 || rootHdr > buf.length) return empty;

  let strings: string[] = [];
  let resIds: number[] = [];
  let pos = rootHdr;

  while (pos + 8 <= buf.length) {
    const type = buf.readUInt16LE(pos);
    const hdrSize = buf.readUInt16LE(pos + 2);
    const chunkSize = buf.readUInt32LE(pos + 4);
    if (chunkSize < 8 || hdrSize < 8 || pos + chunkSize > buf.length) break;

    if (type === RES_STRING_POOL_TYPE) {
      strings = parseStringPool(buf, pos, hdrSize, chunkSize);
    } else if (type === RES_XML_RESOURCE_MAP_TYPE) {
      const count = Math.floor((chunkSize - hdrSize) / 4);
      resIds = new Array(count);
      for (let i = 0; i < count; i++) {
        resIds[i] = buf.readUInt32LE(pos + hdrSize + i * 4);
      }
    } else if (
      type === RES_XML_START_ELEMENT_TYPE &&
      pos + 36 <= pos + chunkSize
    ) {
      const nameIdx = buf.readInt32LE(pos + 20);
      const tagName = nameIdx >= 0 ? strings[nameIdx] : undefined;
      if (tagName === "manifest") {
        let versionName: string | null = null;
        let versionCode: number | null = null;
        const attrStart = buf.readUInt16LE(pos + 24);
        const attrSize = buf.readUInt16LE(pos + 26);
        const attrCount = buf.readUInt16LE(pos + 28);
        const attrsBase = pos + 16 + attrStart;
        if (
          attrSize >= 20 &&
          attrsBase + attrCount * attrSize <= pos + chunkSize
        ) {
          for (let i = 0; i < attrCount; i++) {
            const a = attrsBase + i * attrSize;
            const attrNameIdx = buf.readInt32LE(a + 4);
            const attrResId =
              attrNameIdx >= 0 ? resIds[attrNameIdx] : undefined;
            const attrNameStr =
              attrNameIdx >= 0 ? strings[attrNameIdx] : undefined;
            const rawValIdx = buf.readInt32LE(a + 8);
            const valueType = buf[a + 15] ?? 0;
            const valueData = buf.readInt32LE(a + 16);

            const isVersionName =
              attrResId === ANDROID_VERSION_NAME_RES_ID ||
              attrNameStr === "versionName";
            if (isVersionName && versionName === null) {
              const raw =
                rawValIdx >= 0 && rawValIdx < strings.length
                  ? strings[rawValIdx]
                  : valueType === ATTR_TYPE_STRING &&
                      valueData >= 0 &&
                      valueData < strings.length
                    ? strings[valueData]
                    : null;
              if (raw && SAFE_VERSION_RE.test(raw)) {
                versionName = raw;
              }
              continue;
            }

            const isVersionCode =
              attrResId === ANDROID_VERSION_CODE_RES_ID ||
              attrNameStr === "versionCode";
            if (isVersionCode && versionCode === null) {
              if (
                (valueType === ATTR_TYPE_INT_DEC ||
                  valueType === ATTR_TYPE_INT_HEX) &&
                valueData > 0
              ) {
                versionCode = valueData;
              }
            }
          }
        }
        return { versionName, versionCode };
      }
    }

    pos += chunkSize;
  }
  return empty;
}

/** Parses `android:versionName` from a decoded Android binary XML (`AndroidManifest.xml`). */
export function parseVersionNameFromManifest(buf: Buffer): string | null {
  return parseApkManifestMeta(buf).versionName;
}

/**
 * Reads `android:versionName` and `android:versionCode` from an APK file on disk,
 * returning nulls if the file is not a valid APK or carries no safe version metadata.
 */
export function readApkManifestMeta(
  apkPath: string,
  fileSize: number,
): ApkManifestMeta {
  let fd: number | undefined;
  try {
    fd = openSync(apkPath, "r");
    const manifest = extractManifestFromApkFd(fd, fileSize);
    if (!manifest) return { versionName: null, versionCode: null };
    return parseApkManifestMeta(manifest);
  } catch {
    return { versionName: null, versionCode: null };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Reads `android:versionName` from an APK file on disk, returning `null` if the file is
 * not a valid APK or carries no safe version string.
 */
export function readApkVersionName(
  apkPath: string,
  fileSize: number,
): string | null {
  return readApkManifestMeta(apkPath, fileSize).versionName;
}
