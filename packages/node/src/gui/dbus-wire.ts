/**
 * D-Bus wire format (specification version 1), marshalling and framing. RA-11a.
 *
 * Everything here is pure: bytes in, bytes out. The connection in `dbus.ts` owns the socket,
 * authentication and reply routing. Decoding runs on text a peer sent us, so every rule below
 * fails with `DBusWireError` and names the rule, never the value (it may be a credential).
 */

/** The cap we enforce on a whole message. The spec allows 128 MiB; 16 is plenty here. */
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/** The spec's own cap on a single array. */
export const MAX_ARRAY_BYTES = 64 * 1024 * 1024;

/** The deepest nesting of arrays, structs, dict entries and variants we decode. */
export const MAX_DEPTH = 32;

export const MESSAGE_TYPE_METHOD_CALL = 1;
export const MESSAGE_TYPE_METHOD_RETURN = 2;
export const MESSAGE_TYPE_ERROR = 3;
export const MESSAGE_TYPE_SIGNAL = 4;

export const FLAG_NO_REPLY_EXPECTED = 0x1;
export const FLAG_NO_AUTO_START = 0x2;

/** A malformed signature, message or value. The message names the rule that failed. */
export class DBusWireError extends Error {
  override readonly name = "DBusWireError";

  constructor(message: string) {
    super(message);
  }
}

/** A variant value: `v` on the wire, a signature plus one value of that type. */
export class Variant {
  constructor(
    readonly signature: string,
    readonly value: DBusValue,
  ) {}
}

/** A marshalled D-Bus value. Structs are arrays, dictionaries are maps or plain objects. */
export type DBusValue =
  | boolean
  | number
  | bigint
  | string
  | Variant
  | DBusValue[]
  | Map<DBusValue, DBusValue>;

export type BasicCode =
  | "y"
  | "b"
  | "n"
  | "q"
  | "i"
  | "u"
  | "x"
  | "t"
  | "d"
  | "h"
  | "s"
  | "o"
  | "g";

export type SignatureType =
  | { readonly kind: "basic"; readonly code: BasicCode }
  | { readonly kind: "variant" }
  | { readonly kind: "array"; readonly element: SignatureType }
  | { readonly kind: "struct"; readonly fields: readonly SignatureType[] }
  | {
      readonly kind: "dictEntry";
      readonly key: SignatureType;
      readonly value: SignatureType;
    };

const BASIC_CODES = new Set<string>([
  "y",
  "b",
  "n",
  "q",
  "i",
  "u",
  "x",
  "t",
  "d",
  "h",
  "s",
  "o",
  "g",
]);

const DICT_KEY_CODES = new Set<string>([
  "y",
  "b",
  "n",
  "q",
  "i",
  "u",
  "x",
  "t",
  "d",
  "h",
  "s",
  "o",
  "g",
]);

const MAX_SIGNATURE_LENGTH = 255;

/** Parses a signature into its complete types. `[]` for the empty signature. */
export function parseSignature(signature: string): SignatureType[] {
  if (typeof signature !== "string") {
    throw new DBusWireError("the signature is not a string");
  }
  if (signature.length > MAX_SIGNATURE_LENGTH) {
    throw new DBusWireError("the signature is longer than 255 bytes");
  }
  const types: SignatureType[] = [];
  let index = 0;
  while (index < signature.length) {
    const parsed = parseOne(signature, index, 0);
    if (parsed.type.kind === "dictEntry") {
      throw new DBusWireError(
        "a dict entry is only valid as an array's element type",
      );
    }
    types.push(parsed.type);
    index = parsed.next;
  }
  return types;
}

interface ParsedType {
  readonly type: SignatureType;
  readonly next: number;
}

function parseOne(signature: string, index: number, depth: number): ParsedType {
  if (depth > MAX_DEPTH) {
    throw new DBusWireError("the signature nests deeper than 32 levels");
  }
  const char = signature[index];
  if (char === undefined) {
    throw new DBusWireError("the signature ends in the middle of a type");
  }
  if (char === "v") {
    return { type: { kind: "variant" }, next: index + 1 };
  }
  if (BASIC_CODES.has(char)) {
    return {
      type: { kind: "basic", code: char as BasicCode },
      next: index + 1,
    };
  }
  if (char === "a") {
    const element = parseOne(signature, index + 1, depth + 1);
    return {
      type: { kind: "array", element: element.type },
      next: element.next,
    };
  }
  if (char === "(") {
    const fields: SignatureType[] = [];
    let next = index + 1;
    while (signature[next] !== ")") {
      if (next >= signature.length) {
        throw new DBusWireError("a struct in the signature is not closed");
      }
      const field = parseOne(signature, next, depth + 1);
      if (field.type.kind === "dictEntry") {
        throw new DBusWireError("a struct member cannot be a bare dict entry");
      }
      fields.push(field.type);
      next = field.next;
    }
    if (fields.length === 0) {
      throw new DBusWireError("a struct in the signature has no members");
    }
    return {
      type: { kind: "struct", fields },
      next: next + 1,
    };
  }
  if (char === "{") {
    const key = parseOne(signature, index + 1, depth + 1);
    if (key.type.kind !== "basic" || !DICT_KEY_CODES.has(key.type.code)) {
      throw new DBusWireError("a dict key is not a basic type");
    }
    const value = parseOne(signature, key.next, depth + 1);
    if (signature[value.next] !== "}") {
      throw new DBusWireError("a dict entry in the signature is not closed");
    }
    if (value.type.kind === "dictEntry") {
      throw new DBusWireError("a dict value cannot be a bare dict entry");
    }
    return {
      type: { kind: "dictEntry", key: key.type, value: value.type },
      next: value.next + 1,
    };
  }
  throw new DBusWireError("the signature contains an unknown type code");
}

/** Validates an object path without echoing it. */
export function validateObjectPath(path: string): void {
  if (typeof path !== "string" || path.length === 0 || path[0] !== "/") {
    throw new DBusWireError("the object path does not begin with a slash");
  }
  if (path === "/") return;
  if (path.endsWith("/")) {
    throw new DBusWireError("the object path ends with a slash");
  }
  for (const component of path.slice(1).split("/")) {
    if (component.length === 0) {
      throw new DBusWireError("the object path has an empty component");
    }
    if (!/^[A-Za-z0-9_]+$/.test(component)) {
      throw new DBusWireError(
        "the object path has a character outside [A-Za-z0-9_]",
      );
    }
  }
}

/** Validates a signature value (the payload of type `g`). */
export function validateSignatureValue(signature: string): void {
  parseSignature(signature);
}

function basicAlignment(code: BasicCode): number {
  switch (code) {
    case "y":
      return 1;
    case "n":
    case "q":
      return 2;
    case "b":
    case "i":
    case "u":
    case "h":
    case "s":
    case "o":
    case "g":
      return 4;
    case "x":
    case "t":
    case "d":
      return 8;
  }
}

function alignmentOf(type: SignatureType): number {
  switch (type.kind) {
    case "basic":
      return basicAlignment(type.code);
    case "variant":
      return 1;
    case "array":
      return 4;
    case "struct":
    case "dictEntry":
      return 8;
  }
}

const UTF8 = new TextEncoder();
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

class Writer {
  private data = new Uint8Array(256);
  private view = new DataView(this.data.buffer);
  private offset = 0;

  private ensure(size: number): void {
    const needed = this.offset + size;
    if (needed <= this.data.length) return;
    let capacity = this.data.length * 2;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.data.subarray(0, this.offset));
    this.data = next;
    this.view = new DataView(next.buffer);
  }

  align(alignment: number): void {
    const padding = (alignment - (this.offset % alignment)) % alignment;
    this.ensure(padding);
    this.offset += padding;
  }

  u8(value: number): void {
    this.ensure(1);
    this.view.setUint8(this.offset, value);
    this.offset += 1;
  }

  u16(value: number): void {
    this.ensure(2);
    this.view.setUint16(this.offset, value, true);
    this.offset += 2;
  }

  i16(value: number): void {
    this.ensure(2);
    this.view.setInt16(this.offset, value, true);
    this.offset += 2;
  }

  u32(value: number): void {
    this.ensure(4);
    this.view.setUint32(this.offset, value, true);
    this.offset += 4;
  }

  i32(value: number): void {
    this.ensure(4);
    this.view.setInt32(this.offset, value, true);
    this.offset += 4;
  }

  i64(value: bigint): void {
    this.ensure(8);
    this.view.setBigInt64(this.offset, value, true);
    this.offset += 8;
  }

  u64(value: bigint): void {
    this.ensure(8);
    this.view.setBigUint64(this.offset, value, true);
    this.offset += 8;
  }

  f64(value: number): void {
    this.ensure(8);
    this.view.setFloat64(this.offset, value, true);
    this.offset += 8;
  }

  bytes(value: Uint8Array): void {
    this.ensure(value.length);
    this.data.set(value, this.offset);
    this.offset += value.length;
  }

  setU32(at: number, value: number): void {
    this.view.setUint32(at, value, true);
  }

  position(): number {
    return this.offset;
  }

  finish(): Uint8Array {
    return this.data.slice(0, this.offset);
  }
}

class Reader {
  private position = 0;
  private readonly view: DataView;

  constructor(
    private readonly data: Uint8Array,
    readonly littleEndian: boolean,
  ) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  get pos(): number {
    return this.position;
  }

  set pos(value: number) {
    this.position = value;
  }

  get length(): number {
    return this.data.length;
  }

  private need(size: number): void {
    if (this.position + size > this.data.length) {
      throw new DBusWireError("the message ends in the middle of a value");
    }
  }

  align(alignment: number): void {
    const padding = (alignment - (this.position % alignment)) % alignment;
    this.need(padding);
    this.position += padding;
  }

  u8(): number {
    this.need(1);
    const value = this.view.getUint8(this.position);
    this.position += 1;
    return value;
  }

  u16(): number {
    this.need(2);
    const value = this.view.getUint16(this.position, this.littleEndian);
    this.position += 2;
    return value;
  }

  i16(): number {
    this.need(2);
    const value = this.view.getInt16(this.position, this.littleEndian);
    this.position += 2;
    return value;
  }

  u32(): number {
    this.need(4);
    const value = this.view.getUint32(this.position, this.littleEndian);
    this.position += 4;
    return value;
  }

  i32(): number {
    this.need(4);
    const value = this.view.getInt32(this.position, this.littleEndian);
    this.position += 4;
    return value;
  }

  i64(): bigint {
    this.need(8);
    const value = this.view.getBigInt64(this.position, this.littleEndian);
    this.position += 8;
    return value;
  }

  u64(): bigint {
    this.need(8);
    const value = this.view.getBigUint64(this.position, this.littleEndian);
    this.position += 8;
    return value;
  }

  f64(): number {
    this.need(8);
    const value = this.view.getFloat64(this.position, this.littleEndian);
    this.position += 8;
    return value;
  }

  slice(length: number): Uint8Array {
    this.need(length);
    const value = this.data.subarray(this.position, this.position + length);
    this.position += length;
    return value;
  }

  /** Reads a NUL-terminated UTF-8 string with a 32-bit byte length. */
  string(): string {
    this.align(4);
    const length = this.u32();
    const bytes = this.slice(length);
    const terminator = this.u8();
    if (terminator !== 0) {
      throw new DBusWireError("a string is not NUL-terminated");
    }
    let text: string;
    try {
      text = UTF8_FATAL.decode(bytes);
    } catch {
      throw new DBusWireError("a string is not valid UTF-8");
    }
    if (text.includes("\0")) {
      throw new DBusWireError("a string contains a NUL character");
    }
    return text;
  }

  /** Reads a signature value (type `g`): a byte length, bytes and a NUL. */
  signatureValue(): string {
    const length = this.u8();
    const bytes = this.slice(length);
    const terminator = this.u8();
    if (terminator !== 0) {
      throw new DBusWireError("a signature is not NUL-terminated");
    }
    let text: string;
    try {
      text = UTF8_FATAL.decode(bytes);
    } catch {
      throw new DBusWireError("a signature is not valid UTF-8");
    }
    validateSignatureValue(text);
    return text;
  }
}

function integerValue(
  value: DBusValue,
  min: number,
  max: number,
  rule: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new DBusWireError(rule);
  }
  return value;
}

function bigintValue(
  value: DBusValue,
  min: bigint,
  max: bigint,
  rule: string,
): bigint {
  if (typeof value !== "bigint" || value < min || value > max) {
    throw new DBusWireError(rule);
  }
  return value;
}

function writeString(writer: Writer, value: DBusValue, rule: string): void {
  if (typeof value !== "string") {
    throw new DBusWireError(rule);
  }
  if (value.includes("\0")) {
    throw new DBusWireError("a string contains a NUL character");
  }
  const bytes = UTF8.encode(value);
  writer.align(4);
  writer.u32(bytes.length);
  writer.bytes(bytes);
  writer.u8(0);
}

function marshalBasic(writer: Writer, code: BasicCode, value: DBusValue): void {
  switch (code) {
    case "y":
      writer.align(1);
      writer.u8(integerValue(value, 0, 0xff, "a byte is outside 0..255"));
      return;
    case "b":
      if (typeof value !== "boolean") {
        throw new DBusWireError("a boolean is not a boolean");
      }
      writer.align(4);
      writer.u32(value ? 1 : 0);
      return;
    case "n":
      writer.align(2);
      writer.i16(
        integerValue(value, -0x8000, 0x7fff, "an int16 is out of range"),
      );
      return;
    case "q":
      writer.align(2);
      writer.u16(integerValue(value, 0, 0xffff, "a uint16 is out of range"));
      return;
    case "i":
      writer.align(4);
      writer.i32(
        integerValue(
          value,
          -0x80000000,
          0x7fffffff,
          "an int32 is out of range",
        ),
      );
      return;
    case "u":
    case "h":
      writer.align(4);
      writer.u32(
        integerValue(
          value,
          0,
          0xffffffff,
          code === "h"
            ? "a unix fd index is out of range"
            : "a uint32 is out of range",
        ),
      );
      return;
    case "x":
      writer.align(8);
      writer.i64(
        bigintValue(
          value,
          -(2n ** 63n),
          2n ** 63n - 1n,
          "an int64 is out of range",
        ),
      );
      return;
    case "t":
      writer.align(8);
      writer.u64(
        bigintValue(value, 0n, 2n ** 64n - 1n, "a uint64 is out of range"),
      );
      return;
    case "d":
      if (typeof value !== "number") {
        throw new DBusWireError("a double is not a number");
      }
      writer.align(8);
      writer.f64(value);
      return;
    case "s":
      writeString(writer, value, "a string is not a string");
      return;
    case "o":
      if (typeof value !== "string") {
        throw new DBusWireError("an object path is not a string");
      }
      validateObjectPath(value);
      writeString(writer, value, "an object path is not a string");
      return;
    case "g":
      if (typeof value !== "string") {
        throw new DBusWireError("a signature is not a string");
      }
      validateSignatureValue(value);
      writer.align(1);
      writer.u8(UTF8.encode(value).length);
      writer.bytes(UTF8.encode(value));
      writer.u8(0);
      return;
  }
}

function marshalType(
  writer: Writer,
  type: SignatureType,
  value: DBusValue,
  depth: number,
): void {
  if (depth > MAX_DEPTH) {
    throw new DBusWireError("the value nests deeper than 32 levels");
  }
  switch (type.kind) {
    case "basic":
      marshalBasic(writer, type.code, value);
      return;
    case "variant": {
      if (!(value instanceof Variant)) {
        throw new DBusWireError("a variant value is not a Variant");
      }
      const inner = parseSignature(value.signature);
      if (inner.length !== 1 || inner[0] === undefined) {
        throw new DBusWireError("a variant signature is not one complete type");
      }
      writer.align(1);
      const encoded = UTF8.encode(value.signature);
      writer.u8(encoded.length);
      writer.bytes(encoded);
      writer.u8(0);
      marshalType(writer, inner[0], value.value, depth + 1);
      return;
    }
    case "array": {
      writer.align(4);
      const lengthAt = writer.position();
      writer.u32(0);
      writer.align(alignmentOf(type.element));
      const start = writer.position();
      if (type.element.kind === "dictEntry") {
        const entries = dictEntries(value);
        for (const [key, entryValue] of entries) {
          writer.align(8);
          marshalType(writer, type.element.key, key, depth + 1);
          marshalType(writer, type.element.value, entryValue, depth + 1);
        }
      } else {
        if (!Array.isArray(value)) {
          throw new DBusWireError("an array value is not an array");
        }
        for (const element of value) {
          marshalType(writer, type.element, element, depth + 1);
        }
      }
      const length = writer.position() - start;
      if (length > MAX_ARRAY_BYTES) {
        throw new DBusWireError("an array is larger than 64 MiB");
      }
      writer.setU32(lengthAt, length);
      return;
    }
    case "struct": {
      if (!Array.isArray(value) || value.length !== type.fields.length) {
        throw new DBusWireError(
          "a struct value does not have one value per member",
        );
      }
      writer.align(8);
      for (let index = 0; index < type.fields.length; index += 1) {
        const field = type.fields[index];
        const fieldValue = value[index];
        if (field === undefined || fieldValue === undefined) {
          throw new DBusWireError("a struct value is missing a member");
        }
        marshalType(writer, field, fieldValue, depth + 1);
      }
      return;
    }
    case "dictEntry":
      throw new DBusWireError("a dict entry is only valid inside an array");
  }
}

function dictEntries(value: DBusValue): [DBusValue, DBusValue][] {
  if (value instanceof Map) {
    return [...value.entries()];
  }
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Variant) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  ) {
    return Object.entries(value);
  }
  throw new DBusWireError("a dictionary value is not a Map or an object");
}

/** Marshals `body` as the values of `signature`, little-endian. */
export function marshalBody(
  signature: string,
  body: readonly DBusValue[],
): Uint8Array {
  const types = parseSignature(signature);
  if (types.length !== body.length) {
    throw new DBusWireError(
      "the body has a different value count than the signature",
    );
  }
  const writer = new Writer();
  for (let index = 0; index < types.length; index += 1) {
    const type = types[index];
    const value = body[index];
    if (type === undefined || value === undefined) {
      throw new DBusWireError("the body is missing a value");
    }
    marshalType(writer, type, value, 0);
  }
  return writer.finish();
}

/** Unmarshals a body. `endianness` is "l" or "B". */
export function unmarshalBody(
  signature: string,
  bytes: Uint8Array,
  endianness: "l" | "B" = "l",
): DBusValue[] {
  const types = parseSignature(signature);
  const reader = new Reader(bytes, endianness === "l");
  const values: DBusValue[] = [];
  for (const type of types) {
    values.push(unmarshalType(reader, type, 0));
  }
  if (reader.pos !== bytes.length) {
    throw new DBusWireError("the body has trailing bytes");
  }
  return values;
}

function unmarshalType(
  reader: Reader,
  type: SignatureType,
  depth: number,
): DBusValue {
  if (depth > MAX_DEPTH) {
    throw new DBusWireError("the value nests deeper than 32 levels");
  }
  switch (type.kind) {
    case "basic":
      return unmarshalBasic(reader, type.code);
    case "variant": {
      // The signature value is validated by `signatureValue`.
      const signature = reader.signatureValue();
      const inner = parseSignature(signature);
      if (inner.length !== 1 || inner[0] === undefined) {
        throw new DBusWireError("a variant signature is not one complete type");
      }
      return new Variant(signature, unmarshalType(reader, inner[0], depth + 1));
    }
    case "array": {
      reader.align(4);
      const byteLength = reader.u32();
      if (byteLength > MAX_ARRAY_BYTES) {
        throw new DBusWireError("an array is larger than 64 MiB");
      }
      reader.align(alignmentOf(type.element));
      const end = reader.pos + byteLength;
      if (end > reader.length) {
        throw new DBusWireError(
          "an array length runs past the end of the message",
        );
      }
      if (type.element.kind === "dictEntry") {
        const map = new Map<DBusValue, DBusValue>();
        while (reader.pos < end) {
          reader.align(8);
          const key = unmarshalType(reader, type.element.key, depth + 1);
          const entryValue = unmarshalType(
            reader,
            type.element.value,
            depth + 1,
          );
          map.set(key, entryValue);
        }
        if (reader.pos !== end) {
          throw new DBusWireError("a dict entry runs past the array's length");
        }
        return map;
      }
      const values: DBusValue[] = [];
      while (reader.pos < end) {
        values.push(unmarshalType(reader, type.element, depth + 1));
      }
      if (reader.pos !== end) {
        throw new DBusWireError(
          "an array element runs past the array's length",
        );
      }
      return values;
    }
    case "struct": {
      reader.align(8);
      const values: DBusValue[] = [];
      for (const field of type.fields) {
        values.push(unmarshalType(reader, field, depth + 1));
      }
      return values;
    }
    case "dictEntry":
      throw new DBusWireError("a dict entry is only valid inside an array");
  }
}

function unmarshalBasic(reader: Reader, code: BasicCode): DBusValue {
  switch (code) {
    case "y":
      reader.align(1);
      return reader.u8();
    case "b": {
      reader.align(4);
      const value = reader.u32();
      if (value !== 0 && value !== 1) {
        throw new DBusWireError("a boolean is neither 0 nor 1");
      }
      return value === 1;
    }
    case "n":
      reader.align(2);
      return reader.i16();
    case "q":
      reader.align(2);
      return reader.u16();
    case "i":
      reader.align(4);
      return reader.i32();
    case "u":
    case "h":
      reader.align(4);
      return reader.u32();
    case "x":
      reader.align(8);
      return reader.i64();
    case "t":
      reader.align(8);
      return reader.u64();
    case "d":
      reader.align(8);
      return reader.f64();
    case "s":
      return reader.string();
    case "o": {
      const path = reader.string();
      validateObjectPath(path);
      return path;
    }
    case "g":
      return reader.signatureValue();
  }
}

/** A D-Bus UNIX file descriptor index (`h` on the wire). */
export type UnixFdIndex = number;

/** A message as it goes out. `serial` is chosen by the connection. */
export interface DBusMessageOut {
  readonly type: number;
  readonly serial: number;
  readonly flags?: number;
  readonly path?: string;
  readonly interface?: string;
  readonly member?: string;
  readonly errorName?: string;
  readonly replySerial?: number;
  readonly destination?: string;
  readonly sender?: string;
  readonly signature?: string;
  readonly body?: readonly DBusValue[];
  /** Number of UNIX FDs attached to this message (header field 9 `UNIX_FDS`). */
  readonly unixFds?: number;
}

/** A message as it came in, with its header fields lifted out. */
export interface DBusMessageIn {
  readonly type: number;
  readonly flags: number;
  readonly serial: number;
  readonly path?: string;
  readonly interface?: string;
  readonly member?: string;
  readonly errorName?: string;
  readonly replySerial?: number;
  readonly sender?: string;
  readonly destination?: string;
  readonly signature: string;
  readonly body: DBusValue[];
  /** Number of UNIX FDs declared in header field 9 (`UNIX_FDS`), if present. */
  readonly unixFds?: number;
  /** UNIX FDs received out-of-band via `SCM_RIGHTS` for this message, if any. */
  readonly fds?: readonly number[];
}

interface HeaderField {
  readonly code: number;
  readonly signature: string;
  readonly value: DBusValue;
}

const HEADER_PATH = 1;
const HEADER_INTERFACE = 2;
const HEADER_MEMBER = 3;
const HEADER_ERROR_NAME = 4;
const HEADER_REPLY_SERIAL = 5;
const HEADER_DESTINATION = 6;
const HEADER_SENDER = 7;
const HEADER_SIGNATURE = 8;
export const HEADER_UNIX_FDS = 9;

/** Encodes a whole message, little-endian. */
export function encodeMessage(message: DBusMessageOut): Uint8Array {
  const signature = message.signature ?? "";
  const body = marshalBody(signature, message.body ?? []);
  const fields: HeaderField[] = [];
  if (message.path !== undefined) {
    fields.push({ code: HEADER_PATH, signature: "o", value: message.path });
  }
  if (message.interface !== undefined) {
    fields.push({
      code: HEADER_INTERFACE,
      signature: "s",
      value: message.interface,
    });
  }
  if (message.member !== undefined) {
    fields.push({ code: HEADER_MEMBER, signature: "s", value: message.member });
  }
  if (message.errorName !== undefined) {
    fields.push({
      code: HEADER_ERROR_NAME,
      signature: "s",
      value: message.errorName,
    });
  }
  if (message.replySerial !== undefined) {
    fields.push({
      code: HEADER_REPLY_SERIAL,
      signature: "u",
      value: message.replySerial,
    });
  }
  if (message.destination !== undefined) {
    fields.push({
      code: HEADER_DESTINATION,
      signature: "s",
      value: message.destination,
    });
  }
  if (message.sender !== undefined) {
    fields.push({ code: HEADER_SENDER, signature: "s", value: message.sender });
  }
  if (signature.length > 0) {
    fields.push({
      code: HEADER_SIGNATURE,
      signature: "g",
      value: signature,
    });
  }
  if (message.unixFds !== undefined && message.unixFds > 0) {
    fields.push({
      code: HEADER_UNIX_FDS,
      signature: "u",
      value: message.unixFds,
    });
  }

  const writer = new Writer();
  writer.u8(0x6c); // little-endian
  writer.u8(message.type);
  writer.u8(message.flags ?? 0);
  writer.u8(1); // protocol version
  writer.u32(body.length);
  writer.u32(message.serial);
  writer.align(4);
  const lengthAt = writer.position();
  writer.u32(0);
  const fieldsStart = writer.position();
  for (const field of fields) {
    writer.align(8);
    writer.u8(field.code);
    marshalType(
      writer,
      { kind: "variant" },
      new Variant(field.signature, field.value),
      0,
    );
  }
  writer.setU32(lengthAt, writer.position() - fieldsStart);
  writer.align(8);
  writer.bytes(body);
  const encoded = writer.finish();
  if (encoded.length > MAX_MESSAGE_BYTES) {
    throw new DBusWireError("the message is larger than 16 MiB");
  }
  return encoded;
}

function expectFieldSignature(field: HeaderField, expected: string): DBusValue {
  if (field.signature !== expected) {
    throw new DBusWireError("a header field has the wrong type");
  }
  return field.value;
}

function headerString(field: HeaderField, expected: string): string {
  const value = expectFieldSignature(field, expected);
  if (typeof value !== "string") {
    throw new DBusWireError("a header field is not a string");
  }
  return value;
}

function headerU32(field: HeaderField): number {
  const value = expectFieldSignature(field, "u");
  if (typeof value !== "number") {
    throw new DBusWireError("a header field is not a uint32");
  }
  return value;
}

/** Decodes one complete message. Throws `DBusWireError` on anything malformed. */
export function decodeMessage(bytes: Uint8Array): DBusMessageIn {
  if (bytes.length > MAX_MESSAGE_BYTES) {
    throw new DBusWireError("the message is larger than 16 MiB");
  }
  if (bytes.length < 16) {
    throw new DBusWireError("the message is shorter than its fixed header");
  }
  const endianness = bytes[0];
  if (endianness !== 0x6c && endianness !== 0x42) {
    throw new DBusWireError("the message has an unknown endianness");
  }
  const littleEndian = endianness === 0x6c;
  const reader = new Reader(bytes, littleEndian);
  reader.pos = 0;
  reader.u8(); // endianness, already checked
  const type = reader.u8();
  if (
    type !== MESSAGE_TYPE_METHOD_CALL &&
    type !== MESSAGE_TYPE_METHOD_RETURN &&
    type !== MESSAGE_TYPE_ERROR &&
    type !== MESSAGE_TYPE_SIGNAL
  ) {
    throw new DBusWireError("the message has an unknown type");
  }
  const flags = reader.u8();
  const version = reader.u8();
  if (version !== 1) {
    throw new DBusWireError("the message has a protocol version other than 1");
  }
  const bodyLength = reader.u32();
  if (bodyLength > MAX_MESSAGE_BYTES) {
    throw new DBusWireError("the message body is larger than 16 MiB");
  }
  const serial = reader.u32();
  if (serial === 0) {
    throw new DBusWireError("the message serial is zero");
  }

  // The header fields are `a(yv)` starting at byte 12.
  reader.align(4);
  const fieldsLength = reader.u32();
  const fieldsStart = reader.pos;
  const fieldsEnd = fieldsStart + fieldsLength;
  if (fieldsEnd > bytes.length) {
    throw new DBusWireError(
      "the header fields run past the end of the message",
    );
  }

  let path: string | undefined;
  let iface: string | undefined;
  let member: string | undefined;
  let errorName: string | undefined;
  let replySerial: number | undefined;
  let destination: string | undefined;
  let sender: string | undefined;
  let bodySignature = "";
  let unixFds: number | undefined;
  const seen = new Set<number>();

  while (reader.pos < fieldsEnd) {
    reader.align(8);
    if (reader.pos >= fieldsEnd) {
      throw new DBusWireError("a header field is not aligned inside the array");
    }
    const code = reader.u8();
    const value = unmarshalType(reader, { kind: "variant" }, 0);
    if (!(value instanceof Variant)) {
      throw new DBusWireError("a header field is not a variant");
    }
    const field: HeaderField = {
      code,
      signature: value.signature,
      value: value.value,
    };
    if (code >= HEADER_PATH && code <= HEADER_UNIX_FDS) {
      if (seen.has(code)) {
        throw new DBusWireError("a header field appears twice");
      }
      seen.add(code);
    }
    switch (code) {
      case HEADER_PATH:
        path = headerString(field, "o");
        break;
      case HEADER_INTERFACE:
        iface = headerString(field, "s");
        break;
      case HEADER_MEMBER:
        member = headerString(field, "s");
        break;
      case HEADER_ERROR_NAME:
        errorName = headerString(field, "s");
        break;
      case HEADER_REPLY_SERIAL:
        replySerial = headerU32(field);
        break;
      case HEADER_DESTINATION:
        destination = headerString(field, "s");
        break;
      case HEADER_SENDER:
        sender = headerString(field, "s");
        break;
      case HEADER_SIGNATURE:
        bodySignature = headerString(field, "g");
        break;
      case HEADER_UNIX_FDS:
        unixFds = headerU32(field);
        break;
      default:
        // Unknown header fields must be ignored (spec §"Header fields").
        break;
    }
  }
  if (reader.pos !== fieldsEnd) {
    throw new DBusWireError("a header field runs past the array's length");
  }
  reader.align(8);
  const headerEnd = reader.pos;
  if (headerEnd + bodyLength !== bytes.length) {
    throw new DBusWireError("the message length does not match its header");
  }
  const body =
    bodyLength === 0 && bodySignature === ""
      ? []
      : unmarshalBody(
          bodySignature,
          bytes.subarray(headerEnd, headerEnd + bodyLength),
          endianness === 0x6c ? "l" : "B",
        );

  const message: {
    type: number;
    flags: number;
    serial: number;
    path?: string;
    interface?: string;
    member?: string;
    errorName?: string;
    replySerial?: number;
    sender?: string;
    destination?: string;
    signature: string;
    body: DBusValue[];
    unixFds?: number;
  } = { type, flags, serial, signature: bodySignature, body };
  if (path !== undefined) message.path = path;
  if (iface !== undefined) message.interface = iface;
  if (member !== undefined) message.member = member;
  if (errorName !== undefined) message.errorName = errorName;
  if (replySerial !== undefined) message.replySerial = replySerial;
  if (sender !== undefined) message.sender = sender;
  if (destination !== undefined) message.destination = destination;
  if (unixFds !== undefined) message.unixFds = unixFds;
  return message;
}

/**
 * Splits a byte stream into messages. Handles messages split across chunks and several
 * messages coalesced into one chunk; a framing error throws before any allocation grows.
 */
export class DBusFrameDecoder {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): DBusMessageIn[] {
    if (chunk.length > 0) {
      const merged = new Uint8Array(this.buffer.length + chunk.length);
      merged.set(this.buffer);
      merged.set(chunk, this.buffer.length);
      this.buffer = merged;
    }
    const messages: DBusMessageIn[] = [];
    let offset = 0;
    while (this.buffer.length - offset >= 16) {
      const view = this.buffer.subarray(offset);
      const endianness = view[0];
      if (endianness !== 0x6c && endianness !== 0x42) {
        throw new DBusWireError("the message has an unknown endianness");
      }
      const littleEndian = endianness === 0x6c;
      const bodyLength = new DataView(
        view.buffer,
        view.byteOffset,
        view.byteLength,
      ).getUint32(4, littleEndian);
      const fieldsLength = new DataView(
        view.buffer,
        view.byteOffset,
        view.byteLength,
      ).getUint32(12, littleEndian);
      const headerLength = (16 + fieldsLength + 7) & ~7;
      const total = headerLength + bodyLength;
      if (total > MAX_MESSAGE_BYTES) {
        throw new DBusWireError("the message is larger than 16 MiB");
      }
      if (view.length < total) break;
      messages.push(decodeMessage(view.subarray(0, total)));
      offset += total;
    }
    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    return messages;
  }
}
