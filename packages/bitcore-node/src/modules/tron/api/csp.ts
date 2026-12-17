import { CryptoRpc } from '@bitpay-labs/crypto-rpc';
import { InternalStateProvider } from '../../../providers/chain-state/internal/internal';
import { Config } from '../../../services/config';
import type { IBlock } from '../../../types/Block';
import type { ChainNetwork } from '../../../types/ChainNetwork';
import type { ITRXNetworkConfig } from '../../../types/Config';
import type {
  BroadcastTransactionParams,
  GetBalanceForAddressParams,
  GetEstimateSmartFeeParams,
  GetWalletBalanceParams,
  IChainStateService,
  StreamTransactionParams
} from '../../../types/namespaces/ChainStateProvider';
import type { TrxRpc } from '@bitpay-labs/crypto-rpc/lib/trx/TrxRpc';

/**
 * Native TRX, read live from a TRON full node: tip, fee parameters, balances and broadcast. Nothing is
 * synced, so wallets get balances but no history. Wallet records (creation, addresses) are the shared ones.
 */
export class TRXStateProvider extends InternalStateProvider implements IChainStateService {
  private rpcs: { [network: string]: TrxRpc } = {};

  constructor(chain: string = 'TRX') {
    super(chain);
  }

  getRpc(network: string): TrxRpc {
    if (!this.rpcs[network]) {
      const config = Config.chainConfig({ chain: this.chain, network }) as ITRXNetworkConfig | undefined;
      if (!config?.provider) {
        throw new Error(`No TRX provider configured for ${network}`);
      }
      this.rpcs[network] = new CryptoRpc({ ...config.provider, chain: this.chain }).get<TrxRpc>(this.chain);
    }
    return this.rpcs[network];
  }

  /** The node's latest block. time is the block's own time. */
  async getLocalTip({ network }: ChainNetwork): Promise<IBlock> {
    const tip = await this.getRpc(network).getTip();
    return {
      chain: this.chain,
      network,
      height: tip.height,
      hash: tip.hash,
      time: new Date(tip.time),
      timeNormalized: new Date(tip.time),
      processed: true
    } as IBlock;
  }

  /** Sun per kB of bandwidth. TRON has no fee market, so the target does not change it. */
  async getFee(params: GetEstimateSmartFeeParams) {
    const { network, target } = params;
    return { feerate: await this.getRpc(network).estimateFee(), blocks: target };
  }

  async broadcastTransaction(params: BroadcastTransactionParams) {
    const { network, rawTx } = params;
    const rpc = this.getRpc(network);
    if (Array.isArray(rawTx)) {
      const txids: string[] = [];
      for (const tx of rawTx) {
        txids.push(await rpc.sendRawTransaction({ rawTx: tx }));
      }
      return txids;
    }
    return rpc.sendRawTransaction({ rawTx });
  }

  /**
   * A transaction as the node knows it (blockHeight -1 until mined), or undefined if the node does not
   * know it. BWS uses this to find out whether a broadcast it could not confirm reached the chain.
   */
  async getTransaction(params: StreamTransactionParams) {
    const { network, txId } = params;
    const tx = await this.getRpc(network).getTransaction({ txid: txId });
    if (!tx) {
      return undefined;
    }
    return {
      chain: this.chain,
      network,
      txid: tx.txid,
      blockHeight: tx.blockHeight ?? -1,
      blockTime: tx.blockTime == null ? null : new Date(tx.blockTime).toISOString(),
      fee: tx.fee,
      result: tx.result
    };
  }

  async getBalanceForAddress(params: GetBalanceForAddressParams) {
    const { network, address, args } = params;
    if (args?.time) {
      throw new Error('TRX balance at a past time is not supported');
    }
    const balance = await this.getRpc(network).getBalance({ address });
    return { confirmed: balance, unconfirmed: 0, balance };
  }

  async getWalletBalance(params: GetWalletBalanceParams) {
    const { network, wallet } = params;
    if (wallet._id === undefined) {
      throw new Error('Wallet balance can only be retrieved for wallets with the _id property');
    }
    const addresses = await this.getWalletAddresses(wallet._id);
    let total = 0n;
    for (const { address } of addresses) {
      total += BigInt((await this.getBalanceForAddress({ chain: this.chain, network, address, args: {} })).balance);
    }
    const balance = Number(total);
    return { confirmed: balance, unconfirmed: 0, balance };
  }

  async getChainParameters({ network }: { network: string }) {
    return this.getRpc(network).getChainParameters();
  }

  /** What a fee quote needs: the sender's bandwidth and, with a recipient, whether it is activated. */
  async getResources({ network, address, to }: { network: string; address: string; to?: string }) {
    const rpc = this.getRpc(network);
    const resources = await rpc.getAccountResources({ address });
    if (!to) {
      return resources;
    }
    const { activated } = await rpc.getAccountInfo({ address: to });
    return { ...resources, recipientActivated: activated };
  }
}
