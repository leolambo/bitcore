import { jsonStringify } from '../../../utils';
import { TransformWithEventPipe } from '../../../utils/streamWithEventPipe';
import type { TrxTokenTransferRecord, TrxTransfer } from '../../../providers/chain-state/external/adapters/trongrid';

/**
 * Turns native TRX transfers into the wallet history lines BWS reads (one JSON object per line), from the
 * wallet's side: send (negative), receive, or move between its own addresses. Each txid is listed once,
 * however many of the wallet's address histories it appears in. Amounts and fees are sun.
 */
export class TrxWalletTransactionsStream extends TransformWithEventPipe {
  private addresses: Set<string>;
  private seen = new Set<string>();

  constructor(walletAddresses: string[]) {
    super({ objectMode: true });
    this.addresses = new Set(walletAddresses);
  }

  _transform(transfer: TrxTransfer, _, done) {
    if (this.seen.has(transfer.txid)) return done();
    this.seen.add(transfer.txid);
    const sending = this.addresses.has(transfer.from);
    const receiving = this.addresses.has(transfer.to);
    if (!sending && !receiving) return done();
    const category = sending ? (receiving ? 'move' : 'send') : 'receive';
    const line: any = {
      txid: transfer.txid,
      chain: transfer.chain,
      network: transfer.network,
      height: transfer.blockHeight,
      blockTime: transfer.blockTime,
      category,
      satoshis: category === 'send' ? -transfer.value : transfer.value,
      fee: transfer.fee,
      from: transfer.from,
      address: transfer.to
    };
    if (transfer.error) line.error = transfer.error;
    return done(null, jsonStringify(line) + '\n');
  }
}

/**
 * A TRC-20 amount as a number, when a number holds it exactly. Wallet consumers (BWS) add amounts up as
 * numbers, so a larger one is refused rather than rounded.
 */
export function exactAmount(value: bigint, what = 'amount'): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`TRC-20 ${what} is too large to report as an exact number`);
  }
  return Number(value);
}

/**
 * Turns TRC-20 transactions into wallet history lines, one per Transfer event that touches the wallet (one
 * transaction can move the token several times, even by the same amount). Each transaction is taken once,
 * however many of the wallet's address histories list it. Amounts are in the token's smallest unit; fee is
 * the TRX (sun) the sender paid. Per transaction, the amounts of each category must add up exactly too,
 * because BWS sums them.
 */
export class TrxTokenWalletTransactionsStream extends TransformWithEventPipe {
  private addresses: Set<string>;
  private seen = new Set<string>();

  constructor(walletAddresses: string[]) {
    super({ objectMode: true });
    this.addresses = new Set(walletAddresses);
  }

  _transform(record: TrxTokenTransferRecord, _, done) {
    if (this.seen.has(record.txid)) return done();
    this.seen.add(record.txid);
    try {
      const sums = { send: 0n, receive: 0n, move: 0n };
      const lines: string[] = [];
      for (const t of record.transfers) {
        const sending = this.addresses.has(t.from);
        const receiving = this.addresses.has(t.to);
        if (!sending && !receiving) continue;
        const category = sending ? (receiving ? 'move' : 'send') : 'receive';
        const value = BigInt(t.value);
        sums[category] += value;
        exactAmount(sums[category]);
        const line = {
          txid: record.txid,
          chain: record.chain,
          network: record.network,
          height: record.blockHeight,
          blockTime: record.blockTime,
          category,
          satoshis: exactAmount(category === 'send' ? -value : value),
          fee: record.fee,
          from: t.from,
          address: t.to,
          tokenAddress: record.tokenAddress
        };
        lines.push(jsonStringify(line) + '\n');
      }
      for (const line of lines) this.push(line);
      return done();
    } catch (err) {
      return done(err);
    }
  }
}
