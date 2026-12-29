import { Transactions, TronWeb, Utils, Validation } from '@bitpay-labs/crypto-wallet-core';

/** Connection settings for a TRON full node's HTTP API. There is no default endpoint. */
export interface TrxRpcConfig {
  chain?: string;
  protocol?: string;
  host?: string;
  port?: number | string;
  /** Request timeout in ms (default 15000) */
  timeout?: number;
  /** Extra headers for every request, e.g. a provider API key */
  headers?: Record<string, string>;
  /**
   * Port of the node's solidity API (/walletsolidity/*), on the same protocol and host. java-tron serves it on
   * its own port (8091 by default); without one, it is asked on port, as gateways serve both there.
   */
  solidityPort?: number | string;
  [key: string]: any;
}

export interface TrxTip {
  height: number;
  /** Block id: 8-byte block number followed by 24 bytes of the block hash */
  hash: string;
  /** Block time in ms, from the block header */
  time: number;
}

export interface TrxChainParameters {
  /** Sun per byte of bandwidth */
  transactionFee: number;
  createAccountFee: number;
  createNewAccountFeeInSystemContract: number;
  createNewAccountBandwidthRate: number;
}

export interface TrxAccountResources {
  freeNetRemaining: number;
  stakedNetRemaining: number;
}

export interface TrxTransaction {
  txid: string;
  blockHeight: number | null;
  blockTime: number | null;
  fee: number | null;
  result: string | null;
}

/** A TRC-20 transaction's receipt: its block, fee, result and every Transfer event the token emitted in it. */
export interface TrxTokenTransfers {
  txid: string;
  blockHeight: number;
  blockTime: number;
  fee: number;
  /** The receipt's result, e.g. SUCCESS or REVERT */
  result: string | null;
  /** In log order; value is the exact amount in the token's smallest unit, as a decimal string */
  transfers: Array<{ from: string; to: string; value: string }>;
}

/** A transfer in a solidified block: native TRX (value in sun) or a TRC-20 token (value exact, in base units). */
export type TrxBlockTransfer =
  | { txid: string; from: string; to: string; value: number }
  | { txid: string; tokenAddress: string; from: string; to: string; value: string };

/** A solidified block's successful transfers, in block order and, within a transaction, in log order. */
export interface TrxBlockTransfers extends TrxTip {
  transfers: TrxBlockTransfer[];
  /** Every transaction in the block, in order, with the account that sent it (null when its contract has none) */
  transactions: Array<{ txid: string; owner: string | null }>;
}

// keccak256('Transfer(address,address,uint256)')
const TRANSFER_TOPIC = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export interface TrxEnergyParameters {
  /** Sun per unit of Energy */
  energyFee: number;
  /** Largest fee_limit a transaction may set, in sun */
  maxFeeLimit: number;
}

const ENERGY_PARAMETERS: { [key in keyof TrxEnergyParameters]: string } = {
  energyFee: 'getEnergyFee',
  maxFeeLimit: 'getMaxFeeLimit'
};

/** A TRC-20 amount in base units, exactly (CWC Utils.Trx.parseTokenAmount), or an error. */
function parseTokenAmount(amount: unknown): bigint {
  const value = Utils.Trx.parseTokenAmount(amount);
  if (value === undefined) {
    throw new Error(`Invalid TRC-20 amount: ${amount}`);
  }
  return value;
}

// java-tron's result codes (e.g. SIGERROR, CONTRACT_VALIDATE_ERROR). Its messages are free text and never kept.
const NODE_RESULT_CODE = /^[A-Z_]{1,64}$/;
const nodeResultCode = (code: unknown): string => (typeof code === 'string' && NODE_RESULT_CODE.test(code) ? code : 'UNKNOWN');

const CHAIN_PARAMETERS: { [key in keyof TrxChainParameters]: string } = {
  transactionFee: 'getTransactionFee',
  createAccountFee: 'getCreateAccountFee',
  createNewAccountFeeInSystemContract: 'getCreateNewAccountFeeInSystemContract',
  createNewAccountBandwidthRate: 'getCreateNewAccountBandwidthRate'
};

/**
 * The only error TrxRpc throws for a node call. It holds no request, response or cause: the node routes answer
 * some failures with res.json(err), and a request's headers carry provider keys.
 */
export class TrxRpcError extends Error {
  /** HTTP status, when the node answered with one */
  status?: number;
  /** java-tron's rejection code, or the network error code */
  code?: string;

  constructor(message: string, fields: { status?: number; code?: string } = {}) {
    super(message);
    this.name = 'TrxRpcError';
    if (fields.status !== undefined) this.status = fields.status;
    if (fields.code !== undefined) this.code = fields.code;
  }
}

/** A failed request as a TrxRpcError: status or a plain network code, never the request or the body. */
function requestError(path: string, err: any): TrxRpcError {
  const status = err?.response?.status;
  if (Number.isInteger(status)) {
    return new TrxRpcError(`TRX node ${path} failed: HTTP ${status}`, { status });
  }
  const code = typeof err?.code === 'string' && /^[A-Z_]{1,32}$/.test(err.code) ? err.code : undefined;
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ERR_CANCELED') {
    return new TrxRpcError(`TRX node ${path} failed: timed out`, { code });
  }
  return new TrxRpcError(`TRX node ${path} failed: request failed${code ? ` (${code})` : ''}`, code ? { code } : {});
}

const isAddressWord = (x: unknown): x is string => typeof x === 'string' && /^0{24}[0-9a-f]{40}$/i.test(x);
const wordToAddress = (word: string) => TronWeb.address.fromHex('41' + word.slice(24).toLowerCase());
// Longest token name or symbol accepted, in bytes
const MAX_TEXT_BYTES = 1024;

const isWhole = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const isHex32 = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/i.test(x);
// A contract address in a log: 20 bytes of hex, without TRON's 41 prefix
const LOG_ADDRESS_HEX = /^[0-9a-f]{40}$/i;
// An address in a block read without visible=true: 41 then 20 bytes of hex
const PREFIXED_ADDRESS_HEX = /^41[0-9a-f]{40}$/i;

/** A block's height, id and time, checked: the id starts with the 8-byte block number. */
function blockTip(block: any): TrxTip {
  const raw = block?.block_header?.raw_data || {};
  const height = raw.number ?? 0;
  if (!isWhole(height)) {
    throw new Error('TRX node returned a block without a valid number');
  }
  if (!isHex32(block.blockID) || block.blockID.slice(0, 16).toLowerCase() !== height.toString(16).padStart(16, '0')) {
    throw new Error('TRX node returned an invalid block id');
  }
  if (!isWhole(raw.timestamp)) {
    throw new Error('TRX node returned a block without a block time');
  }
  return { height, hash: block.blockID.toLowerCase(), time: raw.timestamp };
}

/** A 41-prefixed hex address from a block (no visible=true) as Base58. */
function hexToAddress(hex: unknown, txid: string): string {
  if (typeof hex !== 'string' || !PREFIXED_ADDRESS_HEX.test(hex)) {
    throw new Error(`TRX transaction ${txid} has an invalid address`);
  }
  return TronWeb.address.fromHex(hex.toLowerCase());
}

/**
 * Native TRX over a TRON full node's HTTP API (/wallet/*), through TronWeb's HTTP provider.
 *
 * The node omits every field whose value is zero, so an omitted number reads as 0. Anything else that is
 * not the expected shape is an error: this client never fills in a value the node did not give.
 */
export class TrxRpc {
  config: TrxRpcConfig;
  tronWeb: TronWeb;

  constructor(config: TrxRpcConfig) {
    const { protocol, host, port, timeout = 15000, headers } = config || {};
    if (!protocol || !host || port == null || port === '') {
      throw new Error('TRX RPC needs an explicit protocol, host and port');
    }
    if (!['http', 'https'].includes(protocol)) {
      throw new Error('TRX RPC protocol must be http or https');
    }
    this.config = config;
    const fullHost = `${protocol}://${host}:${port}`;
    this.tronWeb = new TronWeb({ fullHost });
    // Rebuilt to apply the timeout and headers; TronWeb's fullHost option takes neither
    const provider = new this.tronWeb.providers.HttpProvider(fullHost, timeout, '', '', headers || {});
    this.tronWeb.setFullNode(provider);
    const { solidityPort } = config;
    this.tronWeb.setSolidityNode(solidityPort == null || solidityPort === ''
      ? provider
      : new this.tronWeb.providers.HttpProvider(`${protocol}://${host}:${solidityPort}`, timeout, '', '', headers || {}));
  }

  private async call(path: string, payload: object = {}, method: 'get' | 'post' = 'post'): Promise<any> {
    return this.request(this.tronWeb.fullNode, 'wallet', path, payload, method);
  }

  /** The node's solidity API: only blocks enough block producers have confirmed that they can no longer change. */
  private async callSolidity(path: string, payload: object = {}, opts: { list?: boolean } = {}): Promise<any> {
    return this.request(this.tronWeb.solidityNode, 'walletsolidity', path, payload, 'post', opts);
  }

  private async request(node: any, api: string, path: string, payload: object, method: 'get' | 'post', opts: { list?: boolean } = {}): Promise<any> {
    let res: any;
    try {
      res = await node.request(`${api}/${path}`, payload, method);
    } catch (err) {
      throw requestError(path, err);
    }
    // A list answer (receipts of a block) is a JSON array, or {} when there are none
    if (opts.list && Array.isArray(res)) return res;
    if (res == null || typeof res !== 'object' || Array.isArray(res)) {
      throw new Error(`TRX node returned an unexpected ${path} response`);
    }
    // java-tron reports errors as { Error }; gateways in front of it (e.g. TronGrid) may answer 200 with their
    // own error body. Only a broadcast answer carries a top-level message, alongside its result.
    const status = Number(res.statusCode ?? res.StatusCode);
    const failed = res.Error || res.error || res.Success === false || res.success === false || status >= 400 ||
      (res.message !== undefined && res.result === undefined);
    if (failed) {
      // Not the provider's text: it can echo the request, key included
      throw new TrxRpcError(`TRX node ${path} failed: error response`);
    }
    return res;
  }

  private checkAddress(address: string) {
    if (!Validation.validateAddress('TRX', 'mainnet', address)) {
      throw new Error(`Invalid TRX address: ${address}`);
    }
  }

  /**
   * The contract as its 20-byte hex, after checking it is a Base58 TRON address. This client has no network:
   * TRON addresses are the same on every network, and the validator does not use it.
   */
  private tokenHex(tokenAddress: string): string {
    if (!Validation.validateAddress('TRX', 'mainnet', tokenAddress)) {
      throw new Error('Invalid TRX token address');
    }
    return TronWeb.address.toHex(tokenAddress).slice(2).toLowerCase();
  }

  /**
   * One ABI value from a contract's output, decoded by TronWeb. TronWeb alone is lenient (it truncates a uint8,
   * ignores extra or nonzero bytes, and returns some decoding errors as the value), so only output that is
   * exactly the canonical encoding of what it decoded is accepted.
   */
  private decodeOne(type: 'uint256' | 'uint8', hex: string, what: string): bigint;
  private decodeOne(type: 'string', hex: string, what: string): string;
  private decodeOne(type: 'bool', hex: string, what: string): boolean;
  private decodeOne(type: 'uint256' | 'uint8' | 'string' | 'bool', hex: string, what: string): bigint | string | boolean {
    const abi = this.tronWeb.utils.abi;
    let value: unknown;
    try {
      [value] = abi.decodeParams([], [type], '0x' + hex, false);
      if (abi.encodeParams([type], [value]).slice(2).toLowerCase() !== hex) value = undefined;
    } catch {
      value = undefined;
    }
    const ok = type === 'string'
      ? typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_TEXT_BYTES
      : type === 'bool' ? typeof value === 'boolean' : typeof value === 'bigint';
    if (!ok) throw new Error(`TRX node returned an unexpected ${what} result`);
    return value as bigint | string | boolean;
  }

  /** A read-only contract call; nothing is signed or broadcast. Returns the raw output as hex. */
  private async constantCall(tokenAddress: string, selector: string, parameter = '', owner?: string): Promise<string> {
    return (await this.constantResult(tokenAddress, selector, parameter, owner)).out;
  }

  /** constantCall's output, with the node's whole answer (e.g. the Energy the call used). */
  private async constantResult(tokenAddress: string, selector: string, parameter = '', owner?: string): Promise<{ out: string; res: any }> {
    this.tokenHex(tokenAddress);
    const res = await this.call('triggerconstantcontract', {
      owner_address: owner || tokenAddress,
      contract_address: tokenAddress,
      function_selector: selector,
      parameter,
      visible: true
    });
    if (res.result?.result !== true) {
      // Only java-tron's code: its message is free text
      const code = nodeResultCode(res.result?.code);
      throw new TrxRpcError(`TRX node triggerconstantcontract failed: ${code}`, { code });
    }
    if (res.transaction?.ret?.[0]?.ret === 'FAILED') {
      throw new Error(`TRX token call ${selector} reverted`);
    }
    const out = res.constant_result;
    // The output's bytes are checked where it is decoded (decodeOne)
    if (!Array.isArray(out) || out.length !== 1 || typeof out[0] !== 'string') {
      throw new Error(`TRX node returned an unexpected ${selector.split('(')[0]} result`);
    }
    return { out: out[0].toLowerCase(), res };
  }

  /**
   * The Energy a TRC-20 transfer of `amount` (exact base units) from `from` to `to` would use now, by
   * simulating transfer(address,uint256) read-only as `from`; nothing is signed or broadcast. energyPenalty is
   * the Dynamic Energy Model's part of energyUsed. A transfer that would revert (e.g. `from` lacks the tokens)
   * or that the token says would fail is refused, never quoted.
   */
  async estimateTokenTransfer(params: { from: string; tokenAddress: string; to: string; amount: string | bigint | number }): Promise<{ energyUsed: number; energyPenalty: number }> {
    const { from, tokenAddress, to } = params;
    const amount = parseTokenAmount(params.amount);
    this.tokenHex(tokenAddress);
    this.checkAddress(from);
    this.checkAddress(to);
    const parameter = this.tronWeb.utils.abi.encodeParams(['address', 'uint256'], [to, amount]).slice(2);
    const { out, res } = await this.constantResult(tokenAddress, 'transfer(address,uint256)', parameter, from);
    // A token may return nothing (pre-standard ones); one that returns must say true
    if (out !== '' && !this.decodeOne('bool', out, 'transfer')) {
      throw new Error('TRC-20 transfer would fail: the token returned false');
    }
    const energyUsed = res.energy_used;
    const energyPenalty = res.energy_penalty ?? 0;
    if (!isWhole(energyUsed) || !isWhole(energyPenalty) || energyPenalty > energyUsed) {
      throw new Error('TRX node returned an unexpected energy estimate');
    }
    return { energyUsed, energyPenalty };
  }

  /** The address's token balance in the token's smallest unit, exact. Read-only: balanceOf. */
  async getTokenBalance({ address, tokenAddress }: { address: string; tokenAddress: string }): Promise<bigint> {
    this.tokenHex(tokenAddress);
    this.checkAddress(address);
    const owner = this.tronWeb.utils.abi.encodeParams(['address'], [address]).slice(2);
    const out = await this.constantCall(tokenAddress, 'balanceOf(address)', owner, address);
    return this.decodeOne('uint256', out, 'balanceOf');
  }

  /** The token's name, symbol and decimals, read from the contract. */
  async getTokenInfo({ tokenAddress }: { tokenAddress: string }): Promise<{ name: string; symbol: string; decimals: number }> {
    this.tokenHex(tokenAddress);
    const [name, symbol, decimals] = await Promise.all([
      this.constantCall(tokenAddress, 'name()'),
      this.constantCall(tokenAddress, 'symbol()'),
      this.constantCall(tokenAddress, 'decimals()')
    ]);
    return {
      name: this.decodeOne('string', name, 'name'),
      symbol: this.decodeOne('string', symbol, 'symbol'),
      decimals: Number(this.decodeOne('uint8', decimals, 'decimals'))
    };
  }

  /**
   * The token's Transfer events in a transaction, from its receipt. null until the transaction is in a block.
   * Every event is returned, including identical ones: one transaction can move the same amount twice.
   */
  async getTokenTransfers({ txid, tokenAddress }: { txid: string; tokenAddress: string }): Promise<TrxTokenTransfers | null> {
    const contract = this.tokenHex(tokenAddress);
    if (!isHex32(txid)) {
      throw new Error('Invalid TRX txid');
    }
    const info = await this.call('gettransactioninfobyid', { value: txid });
    if (Object.keys(info).length === 0 || info.blockNumber === undefined) return null;
    if (typeof info.id !== 'string' || info.id.toLowerCase() !== txid.toLowerCase()) {
      throw new Error('TRX node answered for a different transaction');
    }
    const fee = info.fee ?? 0;
    if (!isWhole(info.blockNumber) || !isWhole(info.blockTimeStamp) || !isWhole(fee) || (info.log !== undefined && !Array.isArray(info.log))) {
      throw new Error('TRX node returned an unexpected gettransactioninfobyid response');
    }
    const transfers: TrxTokenTransfers['transfers'] = [];
    for (const log of info.log || []) {
      const topics = log?.topics;
      // The token's TRC-20 Transfer: 3 topics. TRC-721 Transfer has the same signature with 4.
      if (typeof log?.address !== 'string' || log.address.toLowerCase() !== contract) continue;
      if (!Array.isArray(topics) || topics.length !== 3 || String(topics[0]).toLowerCase() !== TRANSFER_TOPIC) continue;
      const [, from, to] = topics;
      if (!isHex32(log.data) || !isAddressWord(from) || !isAddressWord(to)) {
        throw new Error('TRX node returned a malformed Transfer event');
      }
      transfers.push({ from: wordToAddress(from), to: wordToAddress(to), value: BigInt('0x' + log.data).toString() });
    }
    const result = info.receipt?.result;
    return {
      txid: info.id.toLowerCase(),
      blockHeight: info.blockNumber,
      blockTime: info.blockTimeStamp,
      fee,
      result: typeof result === 'string' ? result : null,
      transfers
    };
  }

  /** Latest block. hash is the TRON block id. */
  async getTip(): Promise<TrxTip> {
    return blockTip(await this.call('getnowblock'));
  }

  /** Latest solidified block: it can no longer be reversed. */
  async getSolidifiedTip(): Promise<TrxTip> {
    return blockTip(await this.callSolidity('getnowblock'));
  }

  /**
   * The successful transfers in a solidified block: native TransferContract transactions, and the TRC-20
   * Transfer events (three topics: TRC-721 has four) of every transaction whose receipt is SUCCESS, with
   * exact amounts; a zero-value Transfer moves nothing and is left out, and so is a Transfer-topic log that is
   * not a well-formed TRC-20 Transfer (any contract can emit one). Errors on an answer it cannot read (block,
   * transactions, receipts), so a caller never takes an incomplete block as complete.
   */
  async getSolidifiedBlockTransfers({ height }: { height: number }): Promise<TrxBlockTransfers> {
    if (!isWhole(height)) {
      throw new Error('Invalid TRX block height');
    }
    const block = await this.callSolidity('getblockbynum', { num: height });
    if (!block.block_header) {
      throw new Error(`TRX block ${height} is not solidified yet`);
    }
    const tip = blockTip(block);
    if (tip.height !== height) {
      throw new Error(`TRX node returned another block than ${height}`);
    }
    const transactions = block.transactions ?? [];
    let infos = await this.callSolidity('gettransactioninfobyblocknum', { num: height }, { list: true });
    if (!Array.isArray(infos)) {
      if (Object.keys(infos).length) throw new Error('TRX node returned an unexpected gettransactioninfobyblocknum response');
      infos = [];
    }
    if (!Array.isArray(transactions)) {
      throw new Error('TRX node returned an unexpected getblockbynum response');
    }
    const inBlock = new Set<string>();
    for (const tx of transactions) {
      if (!isHex32(tx?.txID)) throw new Error(`TRX block ${height} has a transaction without a valid id`);
      inBlock.add(tx.txID.toLowerCase());
    }
    const receipts = new Map<string, any>();
    for (const info of infos) {
      const id = typeof info?.id === 'string' ? info.id.toLowerCase() : '';
      if (!inBlock.has(id) || info.blockNumber !== height) {
        throw new Error(`TRX node returned a receipt that is not of block ${height}`);
      }
      receipts.set(id, info);
    }

    const transfers: TrxBlockTransfer[] = [];
    const owners: TrxBlockTransfers['transactions'] = [];
    for (const tx of transactions) {
      const txid = tx.txID.toLowerCase();
      const contracts = tx.raw_data?.contract;
      if (!Array.isArray(contracts) || contracts.length !== 1) {
        throw new Error(`TRX transaction ${txid} does not have exactly one contract`);
      }
      const { type, parameter } = contracts[0] || {};
      const owner = parameter?.value?.owner_address;
      owners.push({ txid, owner: owner === undefined ? null : hexToAddress(owner, txid) });
      if (type === 'TransferContract') {
        if (tx.ret?.[0]?.contractRet !== 'SUCCESS') continue;
        const value = parameter?.value || {};
        if (!isWhole(value.amount) || value.amount === 0) {
          throw new Error(`TRX transaction ${txid} has an amount that is not a whole number of sun`);
        }
        transfers.push({ txid, from: hexToAddress(value.owner_address, txid), to: hexToAddress(value.to_address, txid), value: value.amount });
        continue;
      }
      if (type !== 'TriggerSmartContract') continue;
      const info = receipts.get(txid);
      if (!info) {
        throw new Error(`TRX node returned no receipt for contract call ${txid}`);
      }
      if (info.receipt?.result !== 'SUCCESS') continue;
      if (info.log !== undefined && !Array.isArray(info.log)) {
        throw new Error(`TRX node returned an unexpected receipt for ${txid}`);
      }
      for (const log of info.log || []) {
        const topics = log?.topics;
        if (!Array.isArray(topics) || topics.length !== 3 || String(topics[0]).toLowerCase() !== TRANSFER_TOPIC) continue;
        const [, from, to] = topics;
        // Any contract can emit a log with the Transfer topic: one that does not decode as a TRC-20 Transfer
        // moves no token, and is skipped rather than stop the whole block
        if (typeof log.address !== 'string' || !LOG_ADDRESS_HEX.test(log.address) || !isHex32(log.data) || !isAddressWord(from) || !isAddressWord(to)) {
          continue;
        }
        const value = BigInt('0x' + log.data);
        if (value === 0n) continue;
        transfers.push({
          txid,
          tokenAddress: TronWeb.address.fromHex('41' + log.address.toLowerCase()),
          from: wordToAddress(from),
          to: wordToAddress(to),
          value: value.toString()
        });
      }
    }
    return { ...tip, transfers, transactions: owners };
  }

  /** Account balance in sun; an account that does not exist yet has none. */
  async getAccountInfo({ address }: { address: string }) {
    this.checkAddress(address);
    const account = await this.call('getaccount', { address, visible: true });
    const activated = Object.keys(account).length > 0;
    if (activated && account.address !== address) {
      throw new Error(account.address ? 'TRX node answered for a different account' : 'TRX node returned an unexpected getaccount response');
    }
    const balance = account.balance ?? 0;
    if (!isWhole(balance)) {
      throw new Error('TRX node returned an invalid balance');
    }
    return { address, balance, activated };
  }

  async getBalance({ address }: { address: string }): Promise<number> {
    return (await this.getAccountInfo({ address })).balance;
  }

  /** Bandwidth the account can still use now, from its daily free allowance and from staking. */
  async getAccountResources({ address }: { address: string }): Promise<TrxAccountResources> {
    const field = await this.accountResources(address);
    return {
      freeNetRemaining: Math.max(0, field('freeNetLimit') - field('freeNetUsed')),
      stakedNetRemaining: Math.max(0, field('NetLimit') - field('NetUsed'))
    };
  }

  /** Energy the account can still use now from staking or delegation; past that, Energy burns TRX. */
  async getAccountEnergy({ address }: { address: string }): Promise<{ stakedEnergyRemaining: number }> {
    const field = await this.accountResources(address);
    return { stakedEnergyRemaining: Math.max(0, field('EnergyLimit') - field('EnergyUsed')) };
  }

  /** A reader of getaccountresource's whole-number fields; the node omits zeros. */
  private async accountResources(address: string): Promise<(k: string) => number> {
    this.checkAddress(address);
    const r = await this.call('getaccountresource', { address, visible: true });
    return (k: string) => {
      const v = r[k] ?? 0;
      if (!isWhole(v)) throw new Error(`TRX node returned an invalid resource value for ${k}`);
      return v;
    };
  }

  async getChainParameters(): Promise<TrxChainParameters> {
    return this.chainParameters<TrxChainParameters>(CHAIN_PARAMETERS);
  }

  /** The Energy price (sun per Energy) and the largest fee_limit a transaction may set (sun). */
  async getEnergyParameters(): Promise<TrxEnergyParameters> {
    return this.chainParameters<TrxEnergyParameters>(ENERGY_PARAMETERS);
  }

  private async chainParameters<T>(keys: { [name in keyof T]: string }): Promise<T> {
    const res = await this.call('getchainparameters', {}, 'get');
    if (!Array.isArray(res.chainParameter)) {
      throw new Error('TRX node returned no chain parameters');
    }
    const out = {} as T;
    for (const [name, key] of Object.entries(keys) as Array<[string, string]>) {
      const entry = res.chainParameter.find(p => p?.key === key);
      if (!entry) throw new Error(`TRX node did not return chain parameter ${key}`);
      const value = entry.value ?? 0;
      if (!isWhole(value)) throw new Error(`TRX node returned an invalid ${key}`);
      out[name] = value;
    }
    return out;
  }

  /** Bandwidth price as sun per kB, the unit wallets use for fee rates. */
  async estimateFee(): Promise<number> {
    const rate = (await this.getChainParameters()).transactionFee * 1000;
    if (!Number.isSafeInteger(rate)) {
      throw new Error('TRX fee rate is not an exact whole number of sun');
    }
    return rate;
  }

  /** Broadcasts the signed transaction byte for byte and returns its txid. */
  async sendRawTransaction({ rawTx }: { rawTx: string }): Promise<string> {
    if (typeof rawTx !== 'string' || !/^([0-9a-f]{2})+$/i.test(rawTx)) {
      throw new Error('TRX raw transaction must be hex');
    }
    let txid: string;
    try {
      txid = Transactions.getHash({ chain: 'TRX', tx: rawTx });
    } catch {
      throw new Error('Not a TRX transaction');
    }
    const res = await this.call('broadcasthex', { transaction: rawTx });
    if (res.result !== true) {
      // java-tron's response codes (e.g. SIGERROR, DUP_TRANSACTION_ERROR); its message is free text and left out
      const code = nodeResultCode(res.code);
      throw new TrxRpcError(`TRX broadcast rejected: ${code}`, { code });
    }
    if (typeof res.txid !== 'string' || res.txid.toLowerCase() !== txid) {
      throw new Error('TRX node returned a txid that does not match the transaction');
    }
    return txid;
  }

  /** null when the node does not know the transaction; block fields are null until it is mined. */
  async getTransaction({ txid }: { txid: string }): Promise<TrxTransaction | null> {
    if (!isHex32(txid)) {
      throw new Error('Invalid TRX txid');
    }
    const tx = await this.call('gettransactionbyid', { value: txid });
    if (Object.keys(tx).length === 0) return null;
    if (typeof tx.txID !== 'string' || tx.txID.toLowerCase() !== txid.toLowerCase()) {
      throw new Error(tx.txID ? 'TRX node answered for a different transaction' : 'TRX node returned an unexpected gettransactionbyid response');
    }
    const info = await this.call('gettransactioninfobyid', { value: txid });
    const mined = isWhole(info.blockNumber);
    return {
      txid: tx.txID,
      blockHeight: mined ? info.blockNumber : null,
      blockTime: mined && isWhole(info.blockTimeStamp) ? info.blockTimeStamp : null,
      fee: mined ? info.fee ?? 0 : null,
      result: tx.ret?.[0]?.contractRet ?? null
    };
  }

  async validateAddress({ address }: { address: string }): Promise<boolean> {
    return Validation.validateAddress('TRX', 'mainnet', address);
  }
}
