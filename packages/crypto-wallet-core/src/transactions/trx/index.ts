/* eslint-disable no-bitwise -- protobuf varint and field-key encoding are bit operations */
import { createHash } from 'crypto';
import BitcoreLib from '@bitpay-labs/bitcore-lib';
import { ethers } from 'ethers';
import { TrxDeriver } from '../../derivation/trx';
import { TrxValidation } from '../../validation/trx';
import type { Key } from '../../types/derivation';

/*
 * Native TRON TransferContract codec.
 *
 * A transaction is the protobuf `Transaction { raw raw_data = 1; repeated bytes signature = 2; }`
 * from java-tron's Tron.proto, hex encoded. The txid and the signing hash are both sha256(raw_data).
 * Signatures are 65 bytes, r || s || v with v in {0, 1}.
 *
 * raw_data is encoded once, in create(), and afterwards only ever copied byte for byte: decoding
 * reads it but nothing re-encodes it, so signing cannot change the signed fields.
 */

const TRANSFER_CONTRACT = 1;
const TRANSFER_CONTRACT_TYPE_URL = 'type.googleapis.com/protocol.TransferContract';

// Tron.proto field numbers
const TX_RAW_DATA = 1;
const TX_SIGNATURE = 2;
const RAW_REF_BLOCK_BYTES = 1;
const RAW_REF_BLOCK_HASH = 4;
const RAW_EXPIRATION = 8;
const RAW_CONTRACT = 11;
const RAW_TIMESTAMP = 14;
const CONTRACT_TYPE = 1;
const CONTRACT_PARAMETER = 2;
const ANY_TYPE_URL = 1;
const ANY_VALUE = 2;
const TRANSFER_OWNER = 1;
const TRANSFER_TO = 2;
const TRANSFER_AMOUNT = 3;

const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

const WIRE_VARINT = 0;
const WIRE_BYTES = 2;

type Field = { field: number; wire: number; value: bigint | Buffer };

function encodeVarint(value: bigint): Buffer {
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

function varintField(field: number, value: number | bigint): Buffer {
  return Buffer.concat([encodeVarint(BigInt(field << 3 | WIRE_VARINT)), encodeVarint(BigInt(value))]);
}

function bytesField(field: number, value: Buffer): Buffer {
  return Buffer.concat([encodeVarint(BigInt(field << 3 | WIRE_BYTES)), encodeVarint(BigInt(value.length)), value]);
}

function decodeFields(buf: Buffer): Field[] {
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

function only(fields: Field[], field: number, wire: number, name: string): Field['value'] {
  const matches = fields.filter(f => f.field === field);
  if (matches.length !== 1 || matches[0].wire !== wire) {
    throw new Error(`TRX transaction must have exactly one ${name}`);
  }
  return matches[0].value;
}

function toSafeNumber(value: bigint, name: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`TRX ${name} is too large`);
  return Number(value);
}

function sha256(buf: Buffer): Buffer {
  return createHash('sha256').update(buf).digest();
}

export class TRXTxProvider {
  private deriver = new TrxDeriver();
  private validation = new TrxValidation();

  private addressToBytes(address: string, name: string): Buffer {
    if (!this.validation.validateAddress('mainnet', address)) {
      throw new Error(`Invalid TRX ${name} address: ${address}`);
    }
    return Buffer.from(BitcoreLib.encoding.Base58Check.decode(address));
  }

  private bytesToAddress(bytes: Buffer): string {
    return BitcoreLib.encoding.Base58Check.encode(bytes);
  }

  private splitTx(tx: string): { raw: Buffer; signatures: Buffer[] } {
    if (typeof tx !== 'string' || !/^([0-9a-f]{2})+$/i.test(tx)) {
      throw new Error('TRX transaction must be a hex string');
    }
    const fields = decodeFields(Buffer.from(tx, 'hex'));
    for (const f of fields) {
      if (f.field !== TX_RAW_DATA && f.field !== TX_SIGNATURE) {
        throw new Error(`Unexpected field ${f.field} in TRX transaction`);
      }
    }
    const raw = only(fields, TX_RAW_DATA, WIRE_BYTES, 'raw_data') as Buffer;
    const signatures = fields.filter(f => f.field === TX_SIGNATURE).map(f => {
      if (f.wire !== WIRE_BYTES) throw new Error('Invalid TRX signature field');
      return f.value as Buffer;
    });
    return { raw, signatures };
  }

  private parseSignature(signature: string): ethers.Signature {
    if (typeof signature !== 'string' || !/^[0-9a-f]{130}$/i.test(signature)) {
      throw new Error('TRX signature must be 65 bytes of hex (r || s || v)');
    }
    const v = parseInt(signature.slice(128), 16);
    if (v !== 0 && v !== 1) {
      throw new Error('TRX signature recovery byte must be 0 or 1');
    }
    // TRON nodes accept high-s signatures (the documented broadcast example has one). They recover the
    // same key as (n - s) with the parity flipped, which is the form ethers accepts.
    let s = BigInt('0x' + signature.slice(64, 128));
    let yParity = v;
    if (s > SECP256K1_N / 2n) {
      s = SECP256K1_N - s;
      yParity = 1 - yParity;
    }
    return ethers.Signature.from({ r: '0x' + signature.slice(0, 64), s: ethers.toBeHex(s, 32), yParity: yParity as 0 | 1 });
  }

  create(params: {
    from: string;
    recipients: Array<{ address: string; amount: number | string | bigint }>;
    refBlockBytes: string;
    refBlockHash: string;
    expiration: number;
    timestamp: number;
  }): string {
    const { from, recipients, refBlockBytes, refBlockHash, expiration, timestamp } = params;
    if (!Array.isArray(recipients) || recipients.length !== 1) {
      throw new Error('TRX transfers need exactly one recipient');
    }
    const { address, amount } = recipients[0];
    let amountBig: bigint;
    try {
      if (typeof amount === 'number' && !Number.isSafeInteger(amount)) throw new Error();
      amountBig = BigInt(amount);
    } catch {
      throw new Error(`Invalid TRX amount: ${amount}`);
    }
    if (amountBig <= 0n || amountBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Invalid TRX amount: ${amount}`);
    }
    if (typeof refBlockBytes !== 'string' || !/^[0-9a-f]{4}$/i.test(refBlockBytes)) {
      throw new Error('refBlockBytes must be 2 bytes of hex');
    }
    if (typeof refBlockHash !== 'string' || !/^[0-9a-f]{16}$/i.test(refBlockHash)) {
      throw new Error('refBlockHash must be 8 bytes of hex');
    }
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
      throw new Error('timestamp must be a positive integer (ms)');
    }
    if (!Number.isSafeInteger(expiration) || expiration <= timestamp) {
      throw new Error('expiration must be an integer (ms) after timestamp');
    }

    const transfer = Buffer.concat([
      bytesField(TRANSFER_OWNER, this.addressToBytes(from, 'from')),
      bytesField(TRANSFER_TO, this.addressToBytes(address, 'recipient')),
      varintField(TRANSFER_AMOUNT, amountBig)
    ]);
    const contract = Buffer.concat([
      varintField(CONTRACT_TYPE, TRANSFER_CONTRACT),
      bytesField(CONTRACT_PARAMETER, Buffer.concat([
        bytesField(ANY_TYPE_URL, Buffer.from(TRANSFER_CONTRACT_TYPE_URL)),
        bytesField(ANY_VALUE, transfer)
      ]))
    ]);
    const raw = Buffer.concat([
      bytesField(RAW_REF_BLOCK_BYTES, Buffer.from(refBlockBytes, 'hex')),
      bytesField(RAW_REF_BLOCK_HASH, Buffer.from(refBlockHash, 'hex')),
      varintField(RAW_EXPIRATION, expiration),
      bytesField(RAW_CONTRACT, contract),
      varintField(RAW_TIMESTAMP, timestamp)
    ]);
    return bytesField(TX_RAW_DATA, raw).toString('hex');
  }

  /** Reads a native TRX transfer. Throws for any other contract type. */
  decode(tx: string) {
    const { raw, signatures } = this.splitTx(tx);
    const rawFields = decodeFields(raw);
    const contract = decodeFields(only(rawFields, RAW_CONTRACT, WIRE_BYTES, 'contract') as Buffer);
    const type = only(contract, CONTRACT_TYPE, WIRE_VARINT, 'contract type') as bigint;
    const parameter = decodeFields(only(contract, CONTRACT_PARAMETER, WIRE_BYTES, 'contract parameter') as Buffer);
    const typeUrl = (only(parameter, ANY_TYPE_URL, WIRE_BYTES, 'type_url') as Buffer).toString();
    if (type !== BigInt(TRANSFER_CONTRACT) || typeUrl !== TRANSFER_CONTRACT_TYPE_URL) {
      throw new Error('Only native TransferContract transactions are supported for TRX');
    }
    const transfer = decodeFields(only(parameter, ANY_VALUE, WIRE_BYTES, 'contract value') as Buffer);
    return {
      contractType: 'TransferContract',
      from: this.bytesToAddress(only(transfer, TRANSFER_OWNER, WIRE_BYTES, 'owner_address') as Buffer),
      to: this.bytesToAddress(only(transfer, TRANSFER_TO, WIRE_BYTES, 'to_address') as Buffer),
      amount: toSafeNumber(only(transfer, TRANSFER_AMOUNT, WIRE_VARINT, 'amount') as bigint, 'amount'),
      refBlockBytes: (only(rawFields, RAW_REF_BLOCK_BYTES, WIRE_BYTES, 'ref_block_bytes') as Buffer).toString('hex'),
      refBlockHash: (only(rawFields, RAW_REF_BLOCK_HASH, WIRE_BYTES, 'ref_block_hash') as Buffer).toString('hex'),
      expiration: toSafeNumber(only(rawFields, RAW_EXPIRATION, WIRE_VARINT, 'expiration') as bigint, 'expiration'),
      timestamp: toSafeNumber(only(rawFields, RAW_TIMESTAMP, WIRE_VARINT, 'timestamp') as bigint, 'timestamp'),
      signatures: signatures.map(s => s.toString('hex'))
    };
  }

  /** sha256(raw_data). Same before and after signing. */
  getHash(params: { tx: string }): string {
    return sha256(this.splitTx(params.tx).raw).toString('hex');
  }

  getSighash(params: { tx: string }): string {
    return this.getHash(params);
  }

  /** No field may change between proposal creation and publish. */
  getMutableFields(_rawTx: string): Record<string, never> {
    return {};
  }

  getSignature(params: { tx: string; key: Pick<Key, 'privKey'> }): string {
    const { tx, key } = params;
    const privKey = key.privKey.startsWith('0x') ? key.privKey : '0x' + key.privKey;
    const sig = new ethers.SigningKey(privKey).sign('0x' + this.getSighash({ tx }));
    return sig.r.slice(2) + sig.s.slice(2) + sig.yParity.toString(16).padStart(2, '0');
  }

  /** Address that produced `signature` over this transaction's raw_data. */
  getSigner(params: { tx: string; signature: string }): string {
    const { tx, signature } = params;
    const pubKey = ethers.SigningKey.recoverPublicKey('0x' + this.getSighash({ tx }), this.parseSignature(signature));
    return this.deriver.addressFromPublicKeyBuffer(Buffer.from(pubKey.slice(2), 'hex'));
  }

  /** Appends the owner's signature. raw_data is copied unchanged. */
  applySignature(params: { tx: string; signature: string }): string {
    const { tx, signature } = params;
    const { raw, signatures } = this.splitTx(tx);
    if (signatures.length > 0) {
      throw new Error('TRX transaction is already signed');
    }
    const { from } = this.decode(tx);
    if (this.getSigner({ tx, signature }) !== from) {
      throw new Error('TRX signature does not match the owner address');
    }
    return Buffer.concat([bytesField(TX_RAW_DATA, raw), bytesField(TX_SIGNATURE, Buffer.from(signature, 'hex'))]).toString('hex');
  }

  sign(params: { tx: string; key: Pick<Key, 'privKey'> }): string {
    const { tx, key } = params;
    return this.applySignature({ tx, signature: this.getSignature({ tx, key }) });
  }
}
