import { CryptoRpc } from '@bitpay-labs/crypto-rpc';
import { Utils, Validation } from '@bitpay-labs/crypto-wallet-core';
import { AdapterError, AdapterErrorCode, AllProvidersUnavailableError } from '../../../providers/chain-state/external/adapters/errors';
import { TransientReceiptError, TronGridAdapter, TrxTokenReceiptLookup, TrxTokenTransferRecord } from '../../../providers/chain-state/external/adapters/trongrid';
import { ExternalApiStream, MergedStream } from '../../../providers/chain-state/external/streams/apiStream';
import { InternalStateProvider } from '../../../providers/chain-state/internal/internal';
import { Config } from '../../../services/config';
import { TransformWithEventPipe } from '../../../utils/streamWithEventPipe';
import { TrxTokenWalletTransactionsStream, TrxWalletTransactionsStream } from './history';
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
 * Native TRX and TRC-20 tokens, read live: tip, fee parameters, balances and broadcast from a TRON full node,
 * and history from an indexed provider (TronGrid). Nothing is synced. Wallet records (creation, addresses) are
 * the shared ones. A tokenAddress argument selects that TRC-20 token instead of TRX.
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

  /**
   * Transfers to or from an address, newest first, each with its confirmations at the node's tip: native, or
   * with tokenAddress, every Transfer event of that token.
   */
  async streamAddressTransactions(params: StreamAddressUtxosParams) {
    const { network, address, args = {} } = params;
    const tokenAddress = tokenAddressOf(args, network);
    const history = this.getHistoryProvider(network);
    const tip = await this.getRpc(network).getTip();
    if (tokenAddress) {
      const records = history.streamTokenTransfers({
        chain: this.chain,
        network,
        address,
        tokenAddress,
        args: { limit: Number(args.limit) || 10, startBlock: args.startBlock, endBlock: args.endBlock }
      }, this.receiptLookup(network, tokenAddress));
      const tokenRows = pipeWithErrors(records, new TransformWithEventPipe({
        objectMode: true,
        transform(r: TrxTokenTransferRecord, _, done) {
          try {
            for (const t of r.transfers) {
              if (t.from !== address && t.to !== address) continue;
              this.push({
                chain: r.chain,
                network: r.network,
                txid: r.txid,
                blockHeight: r.blockHeight,
                blockTime: r.blockTime,
                blockTimeNormalized: r.blockTime,
                tokenAddress: r.tokenAddress,
                from: t.from,
                to: t.to,
                // Exact base units, as a decimal string
                value: t.value,
                fee: r.fee,
                confirmations: tip.height - r.blockHeight + 1
              });
            }
            done();
          } catch (err) {
            done(err as Error);
          }
        }
      }));
      return surfaceErrors(tokenRows);
    }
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

  /**
   * The wallet's history as BWS reads it, one JSON line each: per native transaction, or with tokenAddress, per
   * Transfer event of that token.
   */
  async streamWalletTransactions(params: StreamWalletTransactionsParams) {
    const { network, wallet, args = {} as any } = params;
    const tokenAddress = tokenAddressOf(args, network);
    const addresses = (await this.getWalletAddresses(wallet._id!)).map(a => a.address);
    if (addresses.length === 0) {
      throw new AdapterError('walletAddresses', AdapterErrorCode.INVALID_REQUEST, 'No addresses found for wallet');
    }
    const history = this.getHistoryProvider(network);
    if (tokenAddress) {
      const lookup = this.receiptLookup(network, tokenAddress);
      const tokenSources = addresses.map(address => history.streamTokenTransfers({
        chain: this.chain,
        network,
        address,
        tokenAddress,
        args: { startBlock: args.startBlock, endBlock: args.endBlock }
      }, lookup));
      const tokenMerged = ExternalApiStream.mergeStreams(tokenSources, new MergedStream());
      const tokenLines = pipeWithErrors(tokenMerged, new TrxTokenWalletTransactionsStream(addresses));
      (tokenLines as any).jsonl = true;
      return surfaceErrors(tokenLines);
    }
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

  /**
   * Balance in sun (numbers), or with tokenAddress, in the token's base units (balanceOf) as exact decimal
   * strings: token amounts can be far past 2^53.
   */
  async getBalanceForAddress(params: GetBalanceForAddressParams) {
    const { network, address, args } = params;
    if (args?.time) {
      throw new Error('TRX balance at a past time is not supported');
    }
    const tokenAddress = tokenAddressOf(args || {}, network);
    if (tokenAddress) {
      const tokenBalance = (await this.getRpc(network).getTokenBalance({ address, tokenAddress })).toString();
      return { confirmed: tokenBalance, unconfirmed: '0', balance: tokenBalance };
    }
    const balance = await this.getRpc(network).getBalance({ address });
    return { confirmed: balance, unconfirmed: 0, balance };
  }

  async getWalletBalance(params: GetWalletBalanceParams) {
    const { network, wallet, args } = params;
    if (wallet._id === undefined) {
      throw new Error('Wallet balance can only be retrieved for wallets with the _id property');
    }
    const tokenAddress = tokenAddressOf(args || {}, network);
    const addresses = await this.getWalletAddresses(wallet._id);
    let total = 0n;
    for (const { address } of addresses) {
      total += BigInt((await this.getBalanceForAddress({ chain: this.chain, network, address, args: tokenAddress ? { tokenAddress } : {} })).balance);
    }
    if (tokenAddress) {
      const tokenBalance = total.toString();
      return { confirmed: tokenBalance, unconfirmed: '0', balance: tokenBalance };
    }
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('TRX wallet balance is not an exact whole number of sun');
    }
    const balance = Number(total);
    return { confirmed: balance, unconfirmed: 0, balance };
  }

  /** A TRC-20 token's name, symbol and decimals, read from its contract. */
  async getTokenInfo({ network, tokenAddress }: { network: string; tokenAddress: string }) {
    return this.getRpc(network).getTokenInfo({ tokenAddress: tokenAddressOf({ tokenAddress }, network)! });
  }

  /**
   * What an Energy quote for a TRC-20 transfer needs, all read-only: the Energy a simulated transfer uses now
   * (and the Dynamic Energy Model's part of it), the sender's staked Energy left, and the Energy price and
   * largest fee limit. amount is exact base units, as a decimal string. A simulation that would revert is an
   * error, never a quote.
   */
  async getTokenTransferEnergy(params: TokenTransferEnergyParams) {
    checkTokenTransferEnergyParams(params);
    const { network, tokenAddress, from, to, amount } = params;
    const rpc = this.getRpc(network);
    const [estimate, energy, prices] = await Promise.all([
      rpc.estimateTokenTransfer({ from, tokenAddress, to, amount }),
      rpc.getAccountEnergy({ address: from }),
      rpc.getEnergyParameters()
    ]);
    return { ...estimate, ...energy, ...prices };
  }

  /** Reads a TRC-20 transaction's receipt from the node; a failure is the provider's, so history is not served. */
  private receiptLookup(network: string, tokenAddress: string): TrxTokenReceiptLookup {
    return async txid => {
      try {
        return await this.getRpc(network).getTokenTransfers({ txid, tokenAddress });
      } catch (err: any) {
        throw receiptLookupError(err);
      }
    };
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

export interface TokenTransferEnergyParams {
  network: string;
  tokenAddress: string;
  from: string;
  to: string;
  /** Exact base units, a decimal string */
  amount: string;
}

/** Refuses (400) a token transfer quote request that is not well formed, before any provider call. */
export function checkTokenTransferEnergyParams(params: TokenTransferEnergyParams) {
  const { network, from, to, amount } = params;
  tokenAddressOf({ tokenAddress: params.tokenAddress }, network);
  if (!Validation.validateAddress('TRX', network, from) || !Validation.validateAddress('TRX', network, to)) {
    throw new AdapterError('TRX', AdapterErrorCode.INVALID_REQUEST, 'invalid address');
  }
  // A query string, so only the decimal form CWC reads exactly
  if (typeof amount !== 'string' || Utils.Trx.parseTokenAmount(amount) === undefined) {
    throw new AdapterError('TRX', AdapterErrorCode.INVALID_REQUEST, 'invalid amount: a positive whole number of base units');
  }
}

/**
 * The request's TRC-20 contract (Base58), if any. Anything else is refused (400) before any provider call,
 * rather than ignored, which would pass native rows off as that token's.
 */
// Network failures TrxRpc reports by code that pass on their own: a dropped, refused or unresolved connection
const TRANSIENT_NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE']);
const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ERR_CANCELED']);

/**
 * A failed receipt lookup as an AdapterError, from the status or network code TrxRpc (TrxRpcError) gives it.
 * Throttling, timeouts, server errors and dropped connections may pass, so they are TransientReceiptErrors and
 * the token history retries them; a rejected key, any other status and a malformed answer do not. The
 * message is TrxRpc's own, never the node's text.
 */
export function receiptLookupError(err: any): AdapterError {
  const NAME = 'TRX node';
  const message = typeof err?.message === 'string' && err.message ? err.message : 'receipt lookup failed';
  const status = err?.status;
  const code = err?.code;
  if (Number.isInteger(status)) {
    if (status === 401 || status === 403) return new AdapterError(NAME, AdapterErrorCode.AUTH, message);
    if (status === 429) return new TransientReceiptError(NAME, AdapterErrorCode.RATE_LIMIT, message);
    if (status >= 500) return new TransientReceiptError(NAME, AdapterErrorCode.UPSTREAM, message);
    return new AdapterError(NAME, AdapterErrorCode.UPSTREAM, message);
  }
  if (TIMEOUT_CODES.has(code)) return new TransientReceiptError(NAME, AdapterErrorCode.TIMEOUT, message);
  if (TRANSIENT_NETWORK_CODES.has(code)) return new TransientReceiptError(NAME, AdapterErrorCode.UPSTREAM, message);
  return new AdapterError(NAME, AdapterErrorCode.UPSTREAM, message);
}

function tokenAddressOf(args: { tokenAddress?: unknown }, network: string): string | undefined {
  const { tokenAddress } = args;
  if (tokenAddress === undefined) return undefined;
  if (!Validation.validateAddress('TRX', network, tokenAddress)) {
    throw new AdapterError('TRX', AdapterErrorCode.INVALID_REQUEST, 'invalid token address');
  }
  return tokenAddress as string;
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
