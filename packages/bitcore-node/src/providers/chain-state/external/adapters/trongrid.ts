import { TronWeb, Utils, Validation } from '@bitpay-labs/crypto-wallet-core';
import axios from 'axios';
import config from '../../../../config';
import { ExternalApiStream } from '../streams/apiStream';
import { AdapterError, AdapterErrorCode } from './errors';
import { isTimeoutError, timeoutOptions } from './timeout';
import type { IMultiProviderConfig } from '../../../../types/Config';

const NAME = 'TronGrid';
const URLS: Record<string, string> = {
  mainnet: 'https://api.trongrid.io',
  nile: 'https://nile.trongrid.io'
};
// TronGrid's largest page
const MAX_PAGE_SIZE = 200;

/** A native TRX transfer, as the TRX history streams pass it on. Amounts are sun. */
export interface TrxTransfer {
  chain: string;
  network: string;
  txid: string;
  blockHeight: number;
  blockTime: Date;
  from: string;
  to: string;
  value: number;
  fee: number;
  /** The contract result when it is not SUCCESS */
  error?: string;
}

export interface TrxTransferStreamParams {
  chain: string;
  network: string;
  address: string;
  args: { startBlock?: number | string; endBlock?: number | string; limit?: number | string; pageSize?: number };
}

/** A TRC-20 transaction's receipt as the TRX node gives it (TrxRpc.getTokenTransfers). blockTime is ms. */
export interface TrxTokenReceipt {
  txid: string;
  blockHeight: number;
  blockTime: number;
  fee: number;
  result: string | null;
  /** Every Transfer event of the token, in log order; value is exact, a decimal string */
  transfers: Array<{ from: string; to: string; value: string }>;
}

/**
 * A receipt lookup failure that may pass on its own (the node is busy, slow, throttling or unreachable for a
 * moment). A lookup throws this for those only; the token history retries them, and nothing else.
 */
export class TransientReceiptError extends AdapterError {}

/** A TRC-20 receipt, or null when the node has no block for the transaction (yet). */
export type TrxTokenReceiptLookup = (txid: string) => Promise<TrxTokenReceipt | null>;

/** One transaction that moved the token: its block and fee, and all of the token's Transfer events in it. */
export interface TrxTokenTransferRecord {
  chain: string;
  network: string;
  tokenAddress: string;
  txid: string;
  blockHeight: number;
  blockTime: Date;
  /** TRX the sender paid, in sun */
  fee: number;
  transfers: Array<{ from: string; to: string; value: string }>;
}

export interface TrxTokenTransferStreamParams extends TrxTransferStreamParams {
  /** The TRC-20 contract, Base58 */
  tokenAddress: string;
}

/**
 * TronGrid's indexed account history (GET /v1/accounts/{address}/transactions), for native TRX transfers.
 * Its API key comes from config.externalProviders.trongrid.apiKey; the URL from the network unless the
 * routing entry gives baseUrl.
 */
export class TronGridAdapter {
  readonly name = NAME;
  readonly baseUrl: string;
  private requestTimeout: number;

  constructor(providerConfig: IMultiProviderConfig, network: string) {
    const baseUrl = providerConfig.baseUrl || URLS[network];
    if (!baseUrl) {
      throw new Error(`TronGridAdapter: no TronGrid URL for ${network}; set baseUrl in its indexedProviderRouting entry`);
    }
    if (!isAllowedUrl(baseUrl)) {
      // The API key goes with every request, so never in clear text off this machine
      throw new Error('TronGridAdapter: baseUrl must be https, or plain http to loopback');
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.requestTimeout = providerConfig.requestTimeout ?? 30000;
  }

  /** Native transfers that touch `address`, newest first, one per txid. */
  streamTransfers(params: TrxTransferStreamParams): TronGridTransferStream {
    return new TronGridTransferStream(this.baseUrl, this.requestTimeout, params);
  }

  /**
   * Transactions that moved the TRC-20 token to or from `address`, newest first, one per txid.
   * TronGrid only says which transactions to look at: its items have no block number or event index. Block,
   * fee and the events come from each transaction's receipt, which every TronGrid item must match.
   */
  streamTokenTransfers(params: TrxTokenTransferStreamParams, getReceipt: TrxTokenReceiptLookup): TronGridTokenTransferStream {
    return new TronGridTokenTransferStream(this.baseUrl, this.requestTimeout, params, getReceipt);
  }
}

function isAllowedUrl(url: string) {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' || (protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(hostname));
  } catch {
    return false;
  }
}

const upstream = (detail: string) => new AdapterError(NAME, AdapterErrorCode.UPSTREAM, detail);
const isWhole = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const optionalNumber = (x: unknown) => (x === undefined || x === null || x === '' ? undefined : Number(x));

// A transaction id: 32 bytes of hex
const TXID_HEX = /^[0-9a-fA-F]{64}$/;
const isTxid = (x: unknown): x is string => typeof x === 'string' && TXID_HEX.test(x);

/**
 * A TronGrid address as Base58. TronWeb.isAddress takes exactly two forms, both checked: Base58 (starts with T)
 * and 41-prefixed hex (never starts with T). Native transactions may use either; TRC-20 items are documented
 * as Base58, so base58Only refuses hex there.
 */
function toBase58(address: unknown, field: string, base58Only = false): string {
  if (typeof address === 'string' && TronWeb.isAddress(address)) {
    if (address.startsWith('T')) return address;
    if (!base58Only) return TronWeb.address.fromHex(address);
  }
  throw upstream(`invalid ${field} in transaction`);
}

/** The transfer in a TronGrid transaction, or null when it is some other contract. Throws on a malformed one. */
function toTransfer(chain: string, network: string, tx: any): TrxTransfer | null {
  const contracts = tx?.raw_data?.contract;
  if (!Array.isArray(contracts) || contracts.length !== 1) throw upstream('transaction without exactly one contract');
  if (contracts[0]?.type !== 'TransferContract') return null;
  if (!isTxid(tx.txID)) throw upstream('transaction without a valid txID');
  if (!isWhole(tx.blockNumber)) throw upstream(`transaction ${tx.txID} without a valid blockNumber`);
  if (!isWhole(tx.block_timestamp)) throw upstream(`transaction ${tx.txID} without a valid block_timestamp`);
  const value = contracts[0].parameter?.value || {};
  // JSON numbers past 2^53 are already rounded; refuse them rather than report a wrong amount
  if (!isWhole(value.amount) || value.amount === 0) throw upstream(`transaction ${tx.txID} has an amount that is not a safe whole number of sun`);
  const ret = tx.ret?.[0] || {};
  const fee = ret.fee ?? 0;
  if (!isWhole(fee)) throw upstream(`transaction ${tx.txID} has an invalid fee`);
  const transfer: TrxTransfer = {
    chain,
    network,
    txid: tx.txID.toLowerCase(),
    blockHeight: tx.blockNumber,
    blockTime: new Date(tx.block_timestamp),
    from: toBase58(value.owner_address, 'owner address'),
    to: toBase58(value.to_address, 'recipient address'),
    value: value.amount,
    fee
  };
  if (ret.contractRet !== 'SUCCESS') {
    transfer.error = ret.contractRet || 'UNKNOWN';
  }
  return transfer;
}

/**
 * Pages through an account's history with TronGrid's fingerprint cursor. Every failure, including a 200
 * answer that is not a page, is an error on the stream: never an early end.
 */
export class TronGridTransferStream extends ExternalApiStream {
  private fingerprint: string | null = null;
  private seen = new Set<string>();
  private done = false;
  // A page is being read; and Node asked for more meanwhile
  private reading = false;
  private readAgain = false;
  protected invalid?: AdapterError;
  protected startBlock?: number;
  protected endBlock?: number;
  private pageSize: number;
  // Pinned for the whole walk, so transactions that arrive meanwhile cannot shift the pages
  private maxTimestamp = Date.now();

  constructor(baseUrl: string, private requestTimeout: number, protected params: TrxTransferStreamParams, path = 'transactions') {
    const { address, args } = params;
    super(`${baseUrl}/v1/accounts/${encodeURIComponent(address)}/${path}`, {}, { limit: optionalNumber(args.limit) });
    if (!Validation.validateAddress('TRX', params.network, address)) {
      this.invalid = new AdapterError(NAME, AdapterErrorCode.INVALID_REQUEST, `invalid address: ${address}`);
    }
    this.startBlock = optionalNumber(args.startBlock);
    this.endBlock = optionalNumber(args.endBlock);
    this.pageSize = Math.min(args.pageSize || MAX_PAGE_SIZE, MAX_PAGE_SIZE);
  }

  private finish() {
    this.done = true;
    this.push(null);
  }

  /**
   * Node asks again whenever a push leaves room, which can be while a page is still being read (TRC-20 pages
   * wait on receipts). One page is read at a time, never the same page twice; and a page that pushes nothing
   * (only other contracts) is followed by the next, since Node would otherwise wait for a push forever.
   */
  async _read() {
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    this.reading = true;
    try {
      let pushed: number;
      do {
        this.readAgain = false;
        pushed = this.results;
        await this.readPage();
      } while (!this.done && (this.readAgain || this.results === pushed));
    } finally {
      this.reading = false;
    }
  }

  private async readPage() {
    if (this.done) return;
    if (this.invalid) {
      this.done = true;
      this.emit('error', this.invalid);
      return;
    }
    try {
      const apiKey = config.externalProviders?.trongrid?.apiKey;
      const response = await axios.get(this.url, {
        params: {
          // Solidified transactions only: a mined one can still be reversed until then
          only_confirmed: true,
          limit: this.pageSize,
          order_by: 'block_timestamp,desc',
          max_timestamp: this.maxTimestamp,
          ...this.extraParams(),
          ...(this.fingerprint ? { fingerprint: this.fingerprint } : {})
        },
        headers: apiKey ? { 'TRON-PRO-API-KEY': apiKey } : {},
        // A redirect would carry the key to wherever it points
        maxRedirects: 0,
        ...timeoutOptions(this.url, this.requestTimeout)
      });
      const body = response.data;
      // Provider text is never repeated: it could echo the request, key included
      if (body?.success !== true || !Array.isArray(body.data)) {
        throw upstream(body?.success === false ? 'error response' : 'unexpected response');
      }

      if (await this.handlePage(body.data)) return this.finish();

      const next = body.meta?.fingerprint || null;
      if (next && next === this.fingerprint) {
        throw upstream('pagination repeated the same fingerprint');
      }
      this.fingerprint = next;
      this.page++;
      if (!next || body.data.length === 0 || (this.limit && this.results >= this.limit)) {
        this.finish();
      }
    } catch (error) {
      this.done = true;
      this.emit('error', classify(error, this.requestTimeout));
    }
  }

  protected extraParams(): Record<string, string> {
    return {};
  }

  /** Pushes a page's transfers; true once the walk is complete. */
  protected async handlePage(data: any[]): Promise<boolean> {
    const { chain, network } = this.params;
    for (const tx of data) {
      const transfer = toTransfer(chain, network, tx);
      if (!transfer) continue;
      // Newest first, so everything after this is older still
      if (this.startBlock !== undefined && transfer.blockHeight < this.startBlock) return true;
      if (this.endBlock !== undefined && transfer.blockHeight > this.endBlock) continue;
      if (this.seen.has(transfer.txid)) continue;
      this.seen.add(transfer.txid);
      if (this.limit && this.results >= this.limit) return true;
      this.push(transfer);
      this.results++;
    }
    return false;
  }
}

// A receipt result is a java-tron code (e.g. REVERT); anything else is not repeated
const RECEIPT_RESULT_CODE = /^[A-Z_]{1,64}$/;
const receiptResultCode = (result: unknown): string =>
  (typeof result === 'string' && RECEIPT_RESULT_CODE.test(result) ? result : 'UNKNOWN');

/** A TronGrid TRC-20 Transfer item, checked; null for other event types (approvals). */
function toTokenEvent(item: any, tokenAddress: string) {
  if (item?.type !== 'Transfer') {
    if (typeof item?.type !== 'string') throw upstream('TRC-20 item without a type');
    return null;
  }
  const txid = item.transaction_id;
  if (!isTxid(txid)) throw upstream('TRC-20 item without a valid transaction_id');
  if (item.token_info?.address !== tokenAddress) throw upstream(`TRC-20 item ${txid} is for another contract`);
  if (!isWhole(item.block_timestamp)) throw upstream(`TRC-20 item ${txid} without a valid block_timestamp`);
  // An exact uint256 in decimal, as TronGrid documents it; never a JSON number, which may already be rounded
  // A Transfer event may move 0; anything else must be a positive uint256 (CWC's exact TRC-20 amount)
  const value = item.value;
  if (typeof value !== 'string' || (value !== '0' && Utils.Trx.parseTokenAmount(value) === undefined)) {
    throw upstream(`TRC-20 item ${txid} without a valid value`);
  }
  return {
    txid: txid.toLowerCase(),
    blockTime: item.block_timestamp as number,
    from: toBase58(item.from, 'from address', true),
    to: toBase58(item.to, 'to address', true),
    value
  };
}

/** TronGrid's TRC-20 history of one contract, each transaction checked against and filled in from its receipt. */
export class TronGridTokenTransferStream extends TronGridTransferStream {
  /** Waits before each repeat of a receipt lookup that failed for a passing reason: at most three lookups a txid. */
  static RECEIPT_RETRY_DELAYS_MS = [500, 1000];
  /** Repeated lookups allowed in one walk, so a wallet with many transfers cannot multiply its node calls. */
  static RECEIPT_RETRY_BUDGET = 10;
  private receipts = new Map<string, TrxTokenReceipt>();
  private retriesLeft = TronGridTokenTransferStream.RECEIPT_RETRY_BUDGET;

  constructor(baseUrl: string, requestTimeout: number, protected params: TrxTokenTransferStreamParams, private getReceipt: TrxTokenReceiptLookup) {
    super(baseUrl, requestTimeout, params, 'transactions/trc20');
    if (!this.invalid && !Validation.validateAddress('TRX', params.network, params.tokenAddress)) {
      this.invalid = new AdapterError(NAME, AdapterErrorCode.INVALID_REQUEST, 'invalid token address');
    }
  }

  protected extraParams() {
    return { contract_address: this.params.tokenAddress };
  }

  /**
   * The node's receipt for a transaction TronGrid listed. A lookup that failed for a passing reason
   * (TransientReceiptError), or a node with no block for it yet, is tried again a few times within the walk's
   * budget; anything else fails the history at once.
   */
  private async receipt(txid: string): Promise<TrxTokenReceipt> {
    const delays = TronGridTokenTransferStream.RECEIPT_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      let receipt: TrxTokenReceipt | null = null;
      let failure: AdapterError;
      // A node behind TronGrid has no block for it yet: that passes too
      let transient = true;
      try {
        receipt = await this.getReceipt(txid);
        failure = upstream(`confirmed TRC-20 transaction ${txid} is not in a block at the node`);
      } catch (err) {
        failure = err instanceof AdapterError ? err : upstream(`receipt lookup for ${txid} failed`);
        transient = err instanceof TransientReceiptError;
      }
      if (receipt) {
        // A receipt that was read is the node's answer: never asked for again
        if (receipt.result !== 'SUCCESS') {
          throw upstream(`TRC-20 transaction ${txid} has receipt result ${receiptResultCode(receipt.result)}`);
        }
        return receipt;
      }
      if (!transient || attempt >= delays.length || this.retriesLeft <= 0) {
        throw failure;
      }
      this.retriesLeft--;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }

  protected async handlePage(data: any[]): Promise<boolean> {
    const { chain, network, tokenAddress } = this.params;
    for (const item of data) {
      const event = toTokenEvent(item, tokenAddress);
      if (!event) continue;
      const first = !this.receipts.has(event.txid);
      if (first) this.receipts.set(event.txid, await this.receipt(event.txid));
      const receipt = this.receipts.get(event.txid)!;
      if (receipt.blockTime !== event.blockTime) throw upstream(`TRC-20 item ${event.txid} has another block time than its receipt`);
      if (!receipt.transfers.some(t => t.from === event.from && t.to === event.to && t.value === event.value)) {
        throw upstream(`TRC-20 item ${event.txid} is not in its receipt`);
      }
      // Later items of the same transaction are events already taken from its receipt
      if (!first) continue;
      // Newest first, so everything after this is older still
      if (this.startBlock !== undefined && receipt.blockHeight < this.startBlock) return true;
      if (this.endBlock !== undefined && receipt.blockHeight > this.endBlock) continue;
      if (this.limit && this.results >= this.limit) return true;
      const record: TrxTokenTransferRecord = {
        chain,
        network,
        tokenAddress,
        txid: event.txid,
        blockHeight: receipt.blockHeight,
        blockTime: new Date(receipt.blockTime),
        fee: receipt.fee,
        transfers: receipt.transfers.map(t => ({ ...t }))
      };
      this.push(record);
      this.results++;
    }
    return false;
  }
}

function classify(error: unknown, timeout: number): AdapterError {
  if (error instanceof AdapterError) return error;
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    if (status === 401 || status === 403) return new AdapterError(NAME, AdapterErrorCode.AUTH, 'authentication failed');
    if (status === 429) return new AdapterError(NAME, AdapterErrorCode.RATE_LIMIT, 'rate limited');
    if (isTimeoutError(error)) return new AdapterError(NAME, AdapterErrorCode.TIMEOUT, `request timed out after ${timeout}ms`);
    if (status) return upstream(`HTTP ${status}`);
    // e.g. ECONNREFUSED; never the message, which can carry the URL or response
    return upstream(error.code ? `request failed (${error.code})` : 'request failed');
  }
  return upstream('request failed');
}
