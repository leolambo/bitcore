import { decodeParams, encodeParams, id, txJsonToPb } from 'tronweb/utils';
import { parseTokenAmount } from '../../utils/trx';
import { TRXTxProvider } from '../trx';
import { WIRE_BYTES, WIRE_VARINT, decodeFields, only, toSafeNumber } from '../trx/protobuf';
import {
  RAW_FEE_LIMIT,
  TRIGGER_CONTRACT,
  TRIGGER_DATA,
  TRIGGER_OWNER,
  TRIGGER_SMART_CONTRACT,
  TRIGGER_SMART_CONTRACT_TYPE_URL
} from '../trx/schema';

// transfer(address,uint256): a9059cbb
const TRANSFER_SELECTOR = id('transfer(address,uint256)').slice(2, 10);

/*
 * TRC-20 transfer(address,uint256) on TRON: a TriggerSmartContract with no TRX attached (no call_value,
 * call_token_value or token_id) and a fee_limit, the most sun the energy may burn. raw_data is encoded once
 * by tronweb's protobuf encoder and the call data by its ABI encoder; decode reads both back strictly (the
 * call must be exactly the canonical encoding) so nothing else can pass for a transfer. Signing, hashing and
 * the TAPOS fields are the native codec's.
 */
export class TRC20TxProvider extends TRXTxProvider {
  /** Base units as a positive uint256 (Utils.Trx.parseTokenAmount), or an error. */
  private parseTokenAmount(amount: unknown): bigint {
    const value = parseTokenAmount(amount);
    if (value === undefined) {
      throw new Error(`Invalid TRC-20 amount: ${amount}`);
    }
    return value;
  }

  /** The recipient and amount of transfer(address,uint256) call data, which must be its exact encoding. */
  private decodeTransferData(data: Buffer): { to: string; amount: bigint } {
    const hex = data.toString('hex');
    if (hex.slice(0, 8) !== TRANSFER_SELECTOR) {
      throw new Error('Only TRC-20 transfer(address,uint256) calls are supported for TRXTRC20');
    }
    const args = hex.slice(8);
    let to: unknown, amount: unknown;
    try {
      [to, amount] = decodeParams([], ['address', 'uint256'], '0x' + args, false);
      // tronweb's decoder is lenient (it ignores extra bytes and dirty padding): only the canonical encoding counts
      if (encodeParams(['address', 'uint256'], [to, amount]).slice(2) !== args) to = undefined;
    } catch {
      to = undefined;
    }
    if (typeof to !== 'string' || typeof amount !== 'bigint') {
      throw new Error('Invalid TRC-20 transfer call data');
    }
    if (amount <= 0n) {
      throw new Error('TRC-20 transfer amount must be positive');
    }
    return { to: this.bytesToAddress(Buffer.from(to, 'hex')), amount };
  }

  create(params: {
    from: string;
    recipients: Array<{ address: string; amount: number | string | bigint }>;
    tokenAddress: string;
    /** Most sun the transaction may burn for energy */
    feeLimit: number;
    refBlockBytes: string;
    refBlockHash: string;
    expiration: number;
    timestamp: number;
  }): string {
    const { from, recipients, tokenAddress, feeLimit, refBlockBytes, refBlockHash, expiration, timestamp } = params;
    if (!Array.isArray(recipients) || recipients.length !== 1) {
      throw new Error('TRC-20 transfers need exactly one recipient');
    }
    const { address, amount } = recipients[0];
    const value = this.parseTokenAmount(amount);
    if (!Number.isSafeInteger(feeLimit) || feeLimit <= 0) {
      throw new Error('feeLimit must be a positive whole number of sun');
    }
    this.checkTapos(params);
    const owner = this.addressToHex(from, 'from');
    const contract = this.addressToHex(tokenAddress, 'token');
    const to = this.addressToHex(address, 'recipient');

    const pb = txJsonToPb({
      raw_data: {
        ref_block_bytes: refBlockBytes.toLowerCase(),
        ref_block_hash: refBlockHash.toLowerCase(),
        expiration,
        timestamp,
        fee_limit: feeLimit,
        contract: [{
          type: 'TriggerSmartContract',
          parameter: {
            type_url: TRIGGER_SMART_CONTRACT_TYPE_URL,
            value: {
              owner_address: owner,
              contract_address: contract,
              data: TRANSFER_SELECTOR + encodeParams(['address', 'uint256'], [to, value]).slice(2)
            }
          }
        }]
      }
    });
    const tx = Buffer.from(pb.serializeBinary()).toString('hex');
    // Read it back so a change in what tronweb emits fails here, not at the node.
    const d = this.decode(tx);
    if (d.from !== from || d.tokenAddress !== tokenAddress || d.to !== address || d.amount !== value.toString() ||
      d.feeLimit !== feeLimit || d.expiration !== expiration || d.timestamp !== timestamp ||
      d.refBlockBytes !== refBlockBytes.toLowerCase() || d.refBlockHash !== refBlockHash.toLowerCase()) {
      throw new Error('TRX encoder produced unexpected bytes');
    }
    return tx;
  }

  /** Reads a TRC-20 transfer; the amount is an exact decimal string. Throws for anything else. */
  decode(tx: string): any {
    const { rawFields, type, typeUrl, value, signatures, refBlockBytes, refBlockHash, expiration, timestamp } = this.decodeContract(tx);
    if (type !== BigInt(TRIGGER_SMART_CONTRACT) || typeUrl !== TRIGGER_SMART_CONTRACT_TYPE_URL) {
      throw new Error('Only TRC-20 transfer(address,uint256) calls are supported for TRXTRC20');
    }
    const call = decodeFields(value);
    if (call.some(f => ![TRIGGER_OWNER, TRIGGER_CONTRACT, TRIGGER_DATA].includes(f.field))) {
      // call_value (3), call_token_value (5), token_id (6) or anything unknown: not a plain token transfer
      throw new Error('A TRC-20 transfer must not set call_value, call_token_value, token_id or other fields');
    }
    const { to, amount } = this.decodeTransferData(only(call, TRIGGER_DATA, WIRE_BYTES, 'call data') as Buffer);
    return {
      contractType: 'TriggerSmartContract',
      from: this.bytesToAddress(only(call, TRIGGER_OWNER, WIRE_BYTES, 'owner_address') as Buffer),
      tokenAddress: this.bytesToAddress(only(call, TRIGGER_CONTRACT, WIRE_BYTES, 'contract_address') as Buffer),
      to,
      amount: amount.toString(),
      feeLimit: toSafeNumber(only(rawFields, RAW_FEE_LIMIT, WIRE_VARINT, 'fee_limit') as bigint, 'fee_limit'),
      refBlockBytes,
      refBlockHash,
      expiration,
      timestamp,
      signatures
    };
  }
}
