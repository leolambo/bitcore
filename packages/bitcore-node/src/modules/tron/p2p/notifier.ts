import type { IProvider, ITRXNetworkConfig } from '../../../types/Config';
import type { TrxBlockTransfer, TrxBlockTransfers, TrxTip } from '@bitpay-labs/crypto-rpc/lib/trx/TrxRpc';
import type { ObjectId } from 'mongodb';

/**
 * A transfer to a registered wallet address, as signalled on the 'tx' event stream: one per transaction,
 * recipient and asset. value is sun (a number) for TRX, or the token's exact base units (a decimal string)
 * for a TRC-20 token, the sum of all of that token's Transfers to the recipient in the transaction.
 */
export interface TrxTransferEvent {
  chain: string;
  network: string;
  txid: string;
  blockHeight: number;
  blockHash: string;
  blockTime: Date;
  from: string;
  to: string;
  value: number | string;
  tokenAddress?: string;
  wallets: ObjectId[];
}

/**
 * A solidified block, as signalled on the 'block' event stream once its transfer events are: txids lists the
 * block's transactions that a registered address sent or received a transfer in, in block order, so wallet
 * services can confirm them without asking a node. A block is final once solidified.
 */
export interface TrxBlockEvent {
  chain: string;
  network: string;
  hash: string;
  height: number;
  time: Date;
  txids: string[];
}

export interface TrxNotifierDeps {
  rpc: {
    getSolidifiedTip(): Promise<TrxTip>;
    getSolidifiedBlockTransfers(params: { height: number }): Promise<TrxBlockTransfers>;
  };
  /** The last block whose events were all signalled; undefined before the first pass */
  getCheckpoint(): Promise<number | undefined>;
  setCheckpoint(height: number): Promise<void>;
  /** The wallets that registered each of these addresses; addresses no wallet registered are left out */
  findWallets(addresses: string[]): Promise<Map<string, ObjectId[]>>;
  signal(events: TrxTransferEvent[]): Promise<void>;
  signalBlock(block: TrxBlockEvent): Promise<void>;
}

export interface TrxNotificationSettings {
  provider: IProvider;
  pollIntervalMs: number;
  maxBlocksPerPass: number;
}

const DEFAULT_POLL_INTERVAL_MS = 3000; // one TRON block
const MIN_POLL_INTERVAL_MS = 1000;
const DEFAULT_MAX_BLOCKS_PER_PASS = 20;
const MAX_BLOCKS_PER_PASS = 100;

const bounded = (x: unknown, min: number, max: number, fallback: number) =>
  (typeof x === 'number' && Number.isFinite(x) ? Math.min(max, Math.max(min, Math.floor(x))) : fallback);

/**
 * The network's notification settings, or undefined when it has not opted in. The producer reads every
 * solidified block (two node calls each), so it needs its own explicitly configured node: it never falls back
 * to the network's provider, which may be a metered indexed API.
 */
export function notificationSettings(config: Partial<ITRXNetworkConfig>): TrxNotificationSettings | undefined {
  const n = config?.notifications;
  if (!n?.enabled) return undefined;
  if (!n.provider?.host) {
    throw new Error('TRX notifications need notifications.provider: a TRON node to read solidified blocks from');
  }
  return {
    provider: n.provider,
    pollIntervalMs: bounded(n.pollIntervalMs, MIN_POLL_INTERVAL_MS, Number.MAX_SAFE_INTEGER, DEFAULT_POLL_INTERVAL_MS),
    maxBlocksPerPass: bounded(n.maxBlocksPerPass, 1, MAX_BLOCKS_PER_PASS, DEFAULT_MAX_BLOCKS_PER_PASS)
  };
}

/**
 * Turns solidified TRON blocks into transfer events for registered wallet addresses. Each pass reads the blocks
 * after the checkpoint in order, up to maxBlocksPerPass, and moves the checkpoint only once a block's events
 * were signalled; any failure ends the pass with the checkpoint before that block, so the next pass starts
 * there and no block is skipped. A block whose events were signalled but whose checkpoint did not save is read
 * again: delivery is at least once, and consumers dedupe by transaction, recipient and asset.
 */
export class TrxNotifier {
  constructor(
    private chain: string,
    private network: string,
    private deps: TrxNotifierDeps,
    private opts: { maxBlocksPerPass: number }
  ) {}

  async pass(): Promise<void> {
    const tip = await this.deps.rpc.getSolidifiedTip();
    const checkpoint = await this.deps.getCheckpoint();
    if (checkpoint === undefined) {
      // Notifications start now: history before the first pass is not replayed
      await this.deps.setCheckpoint(tip.height);
      return;
    }
    if (tip.height < checkpoint) {
      throw new Error(`TRX ${this.network} solidified tip ${tip.height} is behind the notification checkpoint ${checkpoint}`);
    }
    const last = Math.min(tip.height, checkpoint + this.opts.maxBlocksPerPass);
    for (let height = checkpoint + 1; height <= last; height++) {
      const block = await this.deps.rpc.getSolidifiedBlockTransfers({ height });
      const addresses = [...new Set([...block.transfers.map(t => t.to), ...block.transactions.map(t => t.owner)])]
        .filter((a): a is string => !!a);
      const walletsOf = addresses.length ? await this.deps.findWallets(addresses) : new Map<string, ObjectId[]>();
      const events = this.events(block, walletsOf);
      if (events.length) await this.deps.signal(events);
      // After its payments, so a wallet service never confirms a transfer it was not told of
      const touched = new Set(events.map(e => e.txid));
      await this.deps.signalBlock({
        chain: this.chain,
        network: this.network,
        hash: block.hash,
        height: block.height,
        time: new Date(block.time),
        txids: block.transactions.filter(t => touched.has(t.txid) || (t.owner && walletsOf.get(t.owner)?.length)).map(t => t.txid)
      });
      await this.deps.setCheckpoint(height);
    }
  }

  private events(block: TrxBlockTransfers, walletsOf: Map<string, ObjectId[]>): TrxTransferEvent[] {
    // One event per transaction, recipient and asset, in block order
    const grouped = new Map<string, { first: TrxBlockTransfer; total: bigint }>();
    for (const t of block.transfers) {
      if (!walletsOf.get(t.to)?.length) continue;
      const tokenAddress = 'tokenAddress' in t ? t.tokenAddress : '';
      const key = `${t.txid}:${t.to}:${tokenAddress}`;
      const group = grouped.get(key);
      if (group) group.total += BigInt(t.value);
      else grouped.set(key, { first: t, total: BigInt(t.value) });
    }
    const events: TrxTransferEvent[] = [];
    for (const { first, total } of grouped.values()) {
      const isToken = 'tokenAddress' in first;
      if (!isToken && total > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`TRX transfer ${first.txid} adds up to more sun than a number holds exactly`);
      }
      events.push({
        chain: this.chain,
        network: this.network,
        txid: first.txid,
        blockHeight: block.height,
        blockHash: block.hash,
        blockTime: new Date(block.time),
        from: first.from,
        to: first.to,
        value: isToken ? total.toString() : Number(total),
        ...(isToken ? { tokenAddress: first.tokenAddress } : {}),
        wallets: walletsOf.get(first.to)!
      });
    }
    return events;
  }
}
