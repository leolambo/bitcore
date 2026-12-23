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
 * Turns TRC-20 transactions into wallet history lines, one per Transfer event that touches the wallet (one
 * transaction can move the token several times, even by the same amount). Each transaction is taken once,
 * however many of the wallet's address histories list it. satoshis is the amount in the token's base units as
 * an exact decimal string (negative for send), since token amounts can be far past 2^53; fee is the TRX (sun)
 * the sender paid, a number as for native lines.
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
      const lines: string[] = [];
      for (const t of record.transfers) {
        const sending = this.addresses.has(t.from);
        const receiving = this.addresses.has(t.to);
        if (!sending && !receiving) continue;
        const category = sending ? (receiving ? 'move' : 'send') : 'receive';
        const value = BigInt(t.value);
        const line = {
          txid: record.txid,
          chain: record.chain,
          network: record.network,
          height: record.blockHeight,
          blockTime: record.blockTime,
          category,
          satoshis: (category === 'send' ? -value : value).toString(),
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
