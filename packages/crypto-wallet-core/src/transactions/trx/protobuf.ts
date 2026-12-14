/* eslint-disable no-bitwise -- protobuf varint and field-key encoding are bit operations */
/*
 * Minimal protobuf wire helpers for the TRX codec: varint (0) and length-delimited (2) fields only.
 * Decoding returns sub-buffers of the input, never re-encoded copies, so signed bytes stay exact.
 */
export const WIRE_VARINT = 0;
export const WIRE_BYTES = 2;

export type Field = { field: number; wire: number; value: bigint | Buffer };

export function encodeVarint(value: bigint): Buffer {
  if (value < 0n) throw new Error('Cannot encode a negative varint');
  const out: number[] = [];
  do {
    let byte = Number(value & 0x7fn);
    value >>= 7n;
    if (value > 0n) byte |= 0x80;
    out.push(byte);
  } while (value > 0n);
  return Buffer.from(out);
}

export function varintField(field: number, value: number | bigint): Buffer {
  return Buffer.concat([encodeVarint(BigInt(field << 3 | WIRE_VARINT)), encodeVarint(BigInt(value))]);
}

export function bytesField(field: number, value: Buffer): Buffer {
  return Buffer.concat([encodeVarint(BigInt(field << 3 | WIRE_BYTES)), encodeVarint(BigInt(value.length)), value]);
}

export function decodeFields(buf: Buffer): Field[] {
  const fields: Field[] = [];
  let pos = 0;
  const readVarint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (pos >= buf.length) throw new Error('Truncated TRX transaction');
      const byte = buf[pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return result;
      shift += 7n;
      if (shift > 63n) throw new Error('Invalid varint in TRX transaction');
    }
  };
  while (pos < buf.length) {
    const key = readVarint();
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === WIRE_VARINT) {
      fields.push({ field, wire, value: readVarint() });
    } else if (wire === WIRE_BYTES) {
      const len = Number(readVarint());
      if (pos + len > buf.length) throw new Error('Truncated TRX transaction');
      fields.push({ field, wire, value: buf.subarray(pos, pos + len) });
      pos += len;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wire} in TRX transaction`);
    }
  }
  return fields;
}

export function only(fields: Field[], field: number, wire: number, name: string): Field['value'] {
  const matches = fields.filter(f => f.field === field);
  if (matches.length !== 1 || matches[0].wire !== wire) {
    throw new Error(`TRX transaction must have exactly one ${name}`);
  }
  return matches[0].value;
}

export function toSafeNumber(value: bigint, name: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`TRX ${name} is too large`);
  return Number(value);
}
