import { jsonStringify } from '../../../utils';
import { TransformWithEventPipe } from '../../../utils/streamWithEventPipe';
import type { TrxTransfer } from '../../../providers/chain-state/external/adapters/trongrid';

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
