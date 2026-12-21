import { createHash } from 'crypto';
import BitcoreLib from '@bitpay-labs/bitcore-lib';
import { ethers } from 'ethers';
import { txJsonToPb } from 'tronweb/utils';
import { TrxDeriver } from '../../derivation/trx';
import { TrxValidation } from '../../validation/trx';
import { WIRE_BYTES, WIRE_VARINT, bytesField, decodeFields, only, toSafeNumber } from './protobuf';
import {
  ANY_TYPE_URL,
  ANY_VALUE,
  CONTRACT_PARAMETER,
  CONTRACT_TYPE,
  RAW_CONTRACT,
  RAW_EXPIRATION,
  RAW_REF_BLOCK_BYTES,
  RAW_REF_BLOCK_HASH,
  RAW_TIMESTAMP,
  TRANSFER_AMOUNT,
  TRANSFER_CONTRACT,
  TRANSFER_CONTRACT_TYPE_URL,
  TRANSFER_OWNER,
  TRANSFER_TO,
  TX_RAW_DATA,
  TX_SIGNATURE
} from './schema';
import type { Key } from '../../types/derivation';

/*
 * Native TRON TransferContract codec.
 *
 * A transaction is the protobuf `Transaction { raw raw_data = 1; repeated bytes signature = 2; }`
 * from java-tron's Tron.proto, hex encoded. The txid and the signing hash are both sha256(raw_data).
 * Signatures are 65 bytes, r || s || v with v in {0, 1}.
 *
 * raw_data is encoded once, in create(), by tronweb's protobuf encoder (pinned to 6.5.2), and
 * afterwards only ever copied byte for byte: decoding reads it but nothing re-encodes it, so signing
 * cannot change the signed fields. tronweb encodes zero, negative and over-2^53 amounts without
 * complaint, so create() validates every field before handing it over.
 */

const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

const HEX_DIGITS = /^[0-9a-f]*$/i;
/** `value` is exactly `bytes` bytes written as hex digits. */
const isHexOfBytes = (value: unknown, bytes: number): boolean =>
  typeof value === 'string' && value.length === bytes * 2 && HEX_DIGITS.test(value);

function sha256(buf: Buffer): Buffer {
  return createHash('sha256').update(buf).digest();
}

export class TRXTxProvider {
  private deriver = new TrxDeriver();
  private validation = new TrxValidation();

  /** The 21-byte 41-prefixed hex form tronweb's encoder takes. */
  protected addressToHex(address: string, name: string): string {
    if (!this.validation.validateAddress('mainnet', address)) {
      throw new Error(`Invalid TRX ${name} address: ${address}`);
    }
    return Buffer.from(BitcoreLib.encoding.Base58Check.decode(address)).toString('hex');
  }

  /** Whole sun as a safe integer. Strings must be plain decimal digits. */
  private parseAmount(amount: unknown): number {
    let value: bigint;
    if (typeof amount === 'bigint') {
      value = amount;
    } else if (typeof amount === 'number' && Number.isSafeInteger(amount)) {
      value = BigInt(amount);
    } else if (typeof amount === 'string' && /^[0-9]+$/.test(amount)) {
      value = BigInt(amount);
    } else {
      throw new Error(`Invalid TRX amount: ${amount}`);
    }
    if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Invalid TRX amount: ${amount}`);
    }
    return Number(value);
  }

  protected bytesToAddress(bytes: Buffer): string {
    return BitcoreLib.encoding.Base58Check.encode(bytes);
  }

  /** The TAPOS reference and timing fields every TRON transaction signs. */
  protected checkTapos(params: { refBlockBytes: string; refBlockHash: string; expiration: number; timestamp: number }) {
    const { refBlockBytes, refBlockHash, expiration, timestamp } = params;
    if (!isHexOfBytes(refBlockBytes, 2)) {
      throw new Error('refBlockBytes must be 2 bytes of hex');
    }
    if (!isHexOfBytes(refBlockHash, 8)) {
      throw new Error('refBlockHash must be 8 bytes of hex');
    }
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
      throw new Error('timestamp must be a positive integer (ms)');
    }
    if (!Number.isSafeInteger(expiration) || expiration <= timestamp) {
      throw new Error('expiration must be an integer (ms) after timestamp');
    }
  }

  /** raw_data's fields, its one contract's type, type_url and value, and the signatures. Nothing is re-encoded. */
  protected decodeContract(tx: string) {
    const { raw, signatures } = this.splitTx(tx);
    const rawFields = decodeFields(raw);
    const contract = decodeFields(only(rawFields, RAW_CONTRACT, WIRE_BYTES, 'contract') as Buffer);
    const type = only(contract, CONTRACT_TYPE, WIRE_VARINT, 'contract type') as bigint;
    const parameter = decodeFields(only(contract, CONTRACT_PARAMETER, WIRE_BYTES, 'contract parameter') as Buffer);
    const typeUrl = (only(parameter, ANY_TYPE_URL, WIRE_BYTES, 'type_url') as Buffer).toString();
    const value = only(parameter, ANY_VALUE, WIRE_BYTES, 'contract value') as Buffer;
    return {
      rawFields,
      type,
      typeUrl,
      value,
      signatures: signatures.map(s => s.toString('hex')),
      refBlockBytes: (only(rawFields, RAW_REF_BLOCK_BYTES, WIRE_BYTES, 'ref_block_bytes') as Buffer).toString('hex'),
      refBlockHash: (only(rawFields, RAW_REF_BLOCK_HASH, WIRE_BYTES, 'ref_block_hash') as Buffer).toString('hex'),
      expiration: toSafeNumber(only(rawFields, RAW_EXPIRATION, WIRE_VARINT, 'expiration') as bigint, 'expiration'),
      timestamp: toSafeNumber(only(rawFields, RAW_TIMESTAMP, WIRE_VARINT, 'timestamp') as bigint, 'timestamp')
    };
  }

  protected splitTx(tx: string): { raw: Buffer; signatures: Buffer[] } {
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
    const sun = this.parseAmount(amount);
    this.checkTapos(params);

    const pb = txJsonToPb({
      raw_data: {
        ref_block_bytes: refBlockBytes.toLowerCase(),
        ref_block_hash: refBlockHash.toLowerCase(),
        expiration,
        timestamp,
        contract: [{
          type: 'TransferContract',
          parameter: {
            type_url: TRANSFER_CONTRACT_TYPE_URL,
            value: {
              owner_address: this.addressToHex(from, 'from'),
              to_address: this.addressToHex(address, 'recipient'),
              amount: sun
            }
          }
        }]
      }
    });
    const tx = Buffer.from(pb.serializeBinary()).toString('hex');
    // Read it back so a change in what tronweb emits fails here, not at the node.
    const d = this.decode(tx);
    if (d.from !== from || d.to !== address || d.amount !== sun || d.expiration !== expiration || d.timestamp !== timestamp ||
      d.refBlockBytes !== refBlockBytes.toLowerCase() || d.refBlockHash !== refBlockHash.toLowerCase()) {
      throw new Error('TRX encoder produced unexpected bytes');
    }
    return tx;
  }

  /** Reads a native TRX transfer. Throws for any other contract type. */
  decode(tx: string) {
    const { type, typeUrl, value, signatures, refBlockBytes, refBlockHash, expiration, timestamp } = this.decodeContract(tx);
    if (type !== BigInt(TRANSFER_CONTRACT) || typeUrl !== TRANSFER_CONTRACT_TYPE_URL) {
      throw new Error('Only native TransferContract transactions are supported for TRX');
    }
    const transfer = decodeFields(value);
    return {
      contractType: 'TransferContract',
      from: this.bytesToAddress(only(transfer, TRANSFER_OWNER, WIRE_BYTES, 'owner_address') as Buffer),
      to: this.bytesToAddress(only(transfer, TRANSFER_TO, WIRE_BYTES, 'to_address') as Buffer),
      amount: toSafeNumber(only(transfer, TRANSFER_AMOUNT, WIRE_VARINT, 'amount') as bigint, 'amount'),
      refBlockBytes,
      refBlockHash,
      expiration,
      timestamp,
      signatures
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
