import { CryptoRpc } from '@bitpay-labs/crypto-rpc';
import logger from '../../../logger';
import { BlockEvent, EventStorage, TxEvent } from '../../../models/events';
import { StateStorage } from '../../../models/state';
import { WalletAddressStorage } from '../../../models/walletAddress';
import { BaseP2PWorker } from '../../../services/p2p';
import * as utils from '../../../utils';
import { TrxNotificationSettings, TrxNotifier, TrxNotifierDeps, notificationSettings } from './notifier';
import type { TrxRpc } from '@bitpay-labs/crypto-rpc/lib/trx/TrxRpc';
import type { ObjectId } from 'mongodb';

/**
 * Signals transfers to registered TRX wallet addresses as 'tx' events, from solidified blocks of its own node
 * (notifications.provider). Opt-in per network (notifications.enabled); it runs beside the module's external
 * chain source, and only on the elected syncing node, writing only while it holds the lease.
 */
export class TrxNotificationWorker extends BaseP2PWorker {
  /** P2pManager starts it although the network's chainSource is 'external' */
  static runsWithExternalSource = true;

  private settings: TrxNotificationSettings;
  private notifier: Pick<TrxNotifier, 'pass'>;

  constructor(params: { chain; network; chainConfig }) {
    super(params);
    this.chain = params.chain;
    this.network = params.network;
    const settings = notificationSettings(params.chainConfig);
    if (!settings) {
      throw new Error(`TRX notifications are not enabled for ${params.network}`);
    }
    this.settings = settings;
    this.notifier = new TrxNotifier(this.chain, this.network, this.deps(), { maxBlocksPerPass: settings.maxBlocksPerPass });
  }

  async start() {
    this.refreshSyncingNode();
  }

  async stop() {
    this.stopping = true;
    await this.unregisterSyncingNode();
  }

  /** One pass at a time; a failed pass is logged and retried from the same checkpoint after the interval. */
  async sync() {
    while (!this.stopping && this.isSyncingNode) {
      try {
        await this.notifier.pass();
      } catch (err: any) {
        // TrxRpc's messages are its own, never the node's text
        logger.error(`TRX ${this.network} notifications: ${err?.message || err}`);
      }
      await utils.wait(this.settings.pollIntervalMs);
    }
  }

  deps(): TrxNotifierDeps {
    const { chain, network } = this;
    let rpc: TrxRpc | undefined;
    const getRpc = () => (rpc ??= new CryptoRpc({ chain, ...this.settings.provider } as any).get(chain) as TrxRpc);
    // A write without the lease fails the pass, so the checkpoint stays and the block is read again
    const leased = async (what: string, fn: () => Promise<unknown>) => {
      if ((await this.write(async () => (await fn(), true))) !== true) {
        throw new Error(`TRX ${network} notifications: not the syncing node, cannot ${what}`);
      }
    };
    return {
      rpc: {
        getSolidifiedTip: () => getRpc().getSolidifiedTip(),
        getSolidifiedBlockTransfers: params => getRpc().getSolidifiedBlockTransfers(params)
      },
      getCheckpoint: () => StateStorage.getTrxNotifiedHeight({ chain, network }),
      setCheckpoint: height => leased('move the checkpoint (lease)', () => StateStorage.setTrxNotifiedHeight({ chain, network, height })),
      findWallets: async addresses => {
        const rows = await WalletAddressStorage.collection
          .find({ chain, network, address: { $in: addresses } })
          .project({ address: 1, wallet: 1 })
          .toArray();
        const wallets = new Map<string, ObjectId[]>();
        for (const row of rows) {
          wallets.set(row.address, [...(wallets.get(row.address) || []), row.wallet]);
        }
        return wallets;
      },
      // One 'tx' event per transfer: its shape is TRX's own (TrxTransferEvent), not a stored transaction's
      signal: events => leased('signal events (lease)', () => Promise.all(events.map(e => EventStorage.signalTx(e as unknown as TxEvent)))),
      // Its shape is TRX's own (TrxBlockEvent): hash and height, as every block event has, and the txids to confirm
      signalBlock: block => leased('signal a block (lease)', () => EventStorage.signalBlock(block as unknown as BlockEvent))
    };
  }
}
