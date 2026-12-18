import { CryptoRpc } from '@bitpay-labs/crypto-rpc';
import { AdapterError, AdapterErrorCode, AllProvidersUnavailableError } from '../../../providers/chain-state/external/adapters/errors';
import { TronGridAdapter } from '../../../providers/chain-state/external/adapters/trongrid';
import { ExternalApiStream, MergedStream } from '../../../providers/chain-state/external/streams/apiStream';
import { InternalStateProvider } from '../../../providers/chain-state/internal/internal';
import { Config } from '../../../services/config';
import { TransformWithEventPipe } from '../../../utils/streamWithEventPipe';
import { TrxWalletTransactionsStream } from './history';
import type { IBlock } from '../../../types/Block';
import type { ChainNetwork } from '../../../types/ChainNetwork';
import type { ITRXNetworkConfig } from '../../../types/Config';
import type {
  BroadcastTransactionParams,
  GetBalanceForAddressParams,
  GetEstimateSmartFeeParams,
  GetWalletBalanceParams,
  IChainStateService,
  StreamAddressUtxosParams,
  StreamTransactionParams,
  StreamWalletTransactionsParams
} from '../../../types/namespaces/ChainStateProvider';
import type { TrxRpc } from '@bitpay-labs/crypto-rpc/lib/trx/TrxRpc';
import type { Readable, Transform } from 'stream';

// Indexed history providers TRX has an adapter for, by lowercased routing name
const HISTORY_ADAPTERS = { trongrid: TronGridAdapter };

/**
 * Native TRX, read live: tip, fee parameters, balances and broadcast from a TRON full node, and history from
 * an indexed provider (TronGrid). Nothing is synced. Wallet records (creation, addresses) are the shared ones.
 */
export class TRXStateProvider extends InternalStateProvider implements IChainStateService {
  private rpcs: { [network: string]: TrxRpc } = {};
  private historyProviders: { [network: string]: TronGridAdapter } = {};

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

  /**
   * The network's indexed history provider: the first in its indexedProviderRouting. Without one, history is
   * unavailable (503), never empty.
   */
  getHistoryProvider(network: string): TronGridAdapter {
    if (!this.historyProviders[network]) {
      const config = Config.chainConfig({ chain: this.chain, network }) as ITRXNetworkConfig | undefined;
      const [entry] = [...(config?.indexedProviderRouting || [])].sort((a, b) => a.priority - b.priority);
      if (!entry) {
        throw new AllProvidersUnavailableError('config', this.chain, network);
      }
      const Adapter = HISTORY_ADAPTERS[entry.name.toLowerCase()];
      if (!Adapter) {
        throw new Error(`No TRX indexed provider adapter for ${entry.name}`);
      }
      this.historyProviders[network] = new Adapter(entry, network);
    }
    return this.historyProviders[network];
  }

  /** Native transfers to or from an address, newest first, each with its confirmations at the node's tip. */
  async streamAddressTransactions(params: StreamAddressUtxosParams) {
    const { network, address, args = {} } = params;
    refuseTokenFilter(args);
    const history = this.getHistoryProvider(network);
    const tip = await this.getRpc(network).getTip();
    const transfers = history.streamTransfers({
      chain: this.chain,
      network,
      address,
      args: { limit: Number(args.limit) || 10, startBlock: args.startBlock, endBlock: args.endBlock }
    });
    const rows = pipeWithErrors(transfers, new TransformWithEventPipe({
      objectMode: true,
      transform: (t, _, done) => done(null, {
        chain: t.chain,
        network: t.network,
        txid: t.txid,
        blockHeight: t.blockHeight,
        blockTime: t.blockTime,
        blockTimeNormalized: t.blockTime,
        from: t.from,
        to: t.to,
        value: t.value,
        fee: t.fee,
        ...(t.error ? { error: t.error } : {}),
        confirmations: tip.height - t.blockHeight + 1
      })
    }));
    return surfaceErrors(rows);
  }

  /** The wallet's native transfer history as BWS reads it: one JSON line per transaction. */
  async streamWalletTransactions(params: StreamWalletTransactionsParams) {
    const { network, wallet, args = {} as any } = params;
    refuseTokenFilter(args);
    const addresses = (await this.getWalletAddresses(wallet._id!)).map(a => a.address);
    if (addresses.length === 0) {
      throw new AdapterError('walletAddresses', AdapterErrorCode.INVALID_REQUEST, 'No addresses found for wallet');
    }
    const history = this.getHistoryProvider(network);
    const sources = addresses.map(address => history.streamTransfers({
      chain: this.chain,
      network,
      address,
      args: { startBlock: args.startBlock, endBlock: args.endBlock }
    }));
    const merged = ExternalApiStream.mergeStreams(sources, new MergedStream());
    const lines = pipeWithErrors(merged, new TrxWalletTransactionsStream(addresses));
    (lines as any).jsonl = true;
    return surfaceErrors(lines);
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
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('TRX wallet balance is not an exact whole number of sun');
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

/**
 * TRX history is native transfers only. A token filter is refused (400) rather than ignored, which would pass
 * native rows off as that token's history.
 */
function refuseTokenFilter(args: { tokenAddress?: unknown }) {
  if (args.tokenAddress !== undefined) {
    throw new AdapterError('TRX', AdapterErrorCode.INVALID_REQUEST, 'token history is not supported');
  }
}

/** source.pipe(destination), with source's errors passed on to destination. */
function pipeWithErrors<T extends Transform>(source: Readable, destination: T): T {
  source.on('error', err => destination.emit('error', err));
  return source.pipe(destination);
}

/**
 * Destroys the stream on error, so a failure that comes before the route attaches its handlers still reaches
 * it (as the EVM wallet stream does).
 */
function surfaceErrors<T extends Transform>(stream: T): T {
  stream.on('error', err => {
    if (!stream.destroyed) stream.destroy(err);
  });
  return stream;
}
