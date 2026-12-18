import { TronWeb, Validation } from '@bitpay-labs/crypto-wallet-core';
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

function toBase58(address: unknown, field: string): string {
  if (typeof address === 'string') {
    const base58 = /^41[0-9a-fA-F]{40}$/.test(address) ? TronWeb.address.fromHex(address) : address;
    if (Validation.validateAddress('TRX', 'mainnet', base58)) return base58;
  }
  throw upstream(`invalid ${field} in transaction`);
}

/** The transfer in a TronGrid transaction, or null when it is some other contract. Throws on a malformed one. */
function toTransfer(chain: string, network: string, tx: any): TrxTransfer | null {
  const contracts = tx?.raw_data?.contract;
  if (!Array.isArray(contracts) || contracts.length !== 1) throw upstream('transaction without exactly one contract');
  if (contracts[0]?.type !== 'TransferContract') return null;
  if (typeof tx.txID !== 'string' || !/^[0-9a-fA-F]{64}$/.test(tx.txID)) throw upstream('transaction without a valid txID');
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
  private invalid?: AdapterError;
  private startBlock?: number;
  private endBlock?: number;
  private pageSize: number;
  // Pinned for the whole walk, so transactions that arrive meanwhile cannot shift the pages
  private maxTimestamp = Date.now();

  constructor(baseUrl: string, private requestTimeout: number, private params: TrxTransferStreamParams) {
    const { address, args } = params;
    super(`${baseUrl}/v1/accounts/${encodeURIComponent(address)}/transactions`, {}, { limit: optionalNumber(args.limit) });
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

  async _read() {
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

      const { chain, network } = this.params;
      for (const tx of body.data) {
        const transfer = toTransfer(chain, network, tx);
        if (!transfer) continue;
        // Newest first, so everything after this is older still
        if (this.startBlock !== undefined && transfer.blockHeight < this.startBlock) return this.finish();
        if (this.endBlock !== undefined && transfer.blockHeight > this.endBlock) continue;
        if (this.seen.has(transfer.txid)) continue;
        this.seen.add(transfer.txid);
        if (this.limit && this.results >= this.limit) return this.finish();
        this.push(transfer);
        this.results++;
      }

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
