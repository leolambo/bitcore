import { BitcoreLib, Deriver, Transactions, Utils, Validation } from '@bitpay-labs/crypto-wallet-core';
import config from '../../../config';
import { IChain, IHistoryAmounts } from '../../../types/chain';
import { Common } from '../../common';
import { Defaults } from '../../common/defaults';
import { ClientError } from '../../errors/clienterror';
import { Errors } from '../../errors/errordefinitions';

const CHAIN = 'TRX';
// crypto-wallet-core's codec for TRC-20 transfer(address,uint256) proposals
const TOKEN_CHAIN = 'TRXTRC20';
/** A proposal that transfers a TRC-20 token rather than TRX. */
const isTokenTransfer = (txp): boolean => !!txp?.tokenAddress;
// Bytes TRON adds to every non-shielded transaction's size when charging bandwidth.
const RESULT_BANDWIDTH_ALLOWANCE = 64;
// A signature field on the wire: 1 key byte + 1 length byte + 65 signature bytes.
const SIGNATURE_FIELD_BYTES = 67;
// Energy added to a TRC-20 transfer's simulated Energy for its fee limit: the Dynamic Energy Model's penalty is
// set per maintenance period (6 hours on mainnet) and can rise before the transfer lands.
const TRC20_ENERGY_MARGIN_PERCENT = 20;

const isNonNegativeInteger = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const sumBig = (xs: Array<number | string | bigint | undefined>) => xs.reduce<bigint>((sum, x) => sum + BigInt(x || 0), 0n);
// A transaction id: 32 bytes of hex
const TXID_HEX = /^[0-9a-fA-F]{64}$/;
// A whole number in decimal, optionally negative: no space, fraction, exponent or prefix
const INTEGER_DIGITS = /^-?\d+$/;
/** x as a bigint if it is a safe integer, a bigint or a digit string; undefined if it is anything else. */
const toExactBig = (x: unknown): bigint | undefined =>
  Number.isSafeInteger(x) ? BigInt(x as number) : typeof x === 'bigint' ? x : typeof x === 'string' && INTEGER_DIGITS.test(x) ? BigInt(x) : undefined;
/**
 * x (a number, bigint or digit string) as a number of sun, if a number holds it exactly (|x| <= 2^53 - 1);
 * throws otherwise rather than round.
 */
const exactSun = (x: unknown, what: string): number => {
  const big = toExactBig(x);
  if (big !== undefined && big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(big);
  throw new Error(`TRX ${what} is not an exact whole number of sun`);
};
/**
 * TRC-20 history amounts: bitcore-node writes them as exact decimal strings of base units (far past 2^53), and
 * they stay exact strings here. Every row must carry one.
 */
const TRC20_HISTORY_AMOUNTS: IHistoryAmounts = {
  check(tx) {
    if (typeof tx.satoshis !== 'string' || toExactBig(tx.satoshis) === undefined) {
      throw new Error(`Invalid TRC-20 amount in transaction history: ${tx.txid}`);
    }
  },
  abs(satoshis: string) {
    const v = BigInt(satoshis);
    return (v < 0n ? -v : v).toString();
  },
  sum(amounts) {
    return amounts.reduce<bigint>((sum, a) => sum + BigInt(a), 0n).toString();
  },
  isDust(amount, dustThreshold) {
    return BigInt(amount) < BigInt(dustThreshold);
  }
};

/** A TRC-20 amount in base units, exactly; throws rather than guess. */
const exactUnits = (x: unknown, what: string): bigint => {
  const big = toExactBig(x);
  if (big === undefined) throw new Error(`TRX ${what} is not an exact whole number of token units`);
  return big;
};

/**
 * The TRX a native proposal holds for its fee: its reserve (the most it can burn with no bandwidth quota left),
 * or its fee for a proposal made without one.
 */
const heldFee = (txp): bigint => {
  const fee = BigInt(txp.fee || 0);
  const reserve = Number.isSafeInteger(txp.feeReserve) ? BigInt(txp.feeReserve) : 0n;
  return reserve > fee ? reserve : fee;
};

/**
 * What a proposal sends, exactly, from its outputs: they keep the amounts as given (token amounts as digit
 * strings), while the proposal's own amount is a JavaScript number that rounds anything past 2^53.
 */
const outputsTotal = (txp): bigint => (txp.outputs || []).reduce((sum: bigint, o) => sum + exactUnits(o.amount, 'locked amount'), 0n);

export interface TrxTokenOpts {
  address: string;
  symbol: string;
  decimals: number;
  name?: string;
}

/**
 * A TRC-20 token BWS supports (subscribes to confirmations of, and pushes), by its exact Base58 address:
 * Constants.TRX_TOKEN_OPTS, then config.trx.supportedTokens. Undefined for any other token.
 */
export function trxTokenOpts(tokenAddress: unknown): TrxTokenOpts | undefined {
  if (typeof tokenAddress !== 'string') return undefined;
  const known = Common.Constants.TRX_TOKEN_OPTS?.[tokenAddress];
  if (known) return known;
  const configured = (config as any).trx?.supportedTokens;
  if (!Array.isArray(configured)) return undefined;
  return configured.find(t => t?.address === tokenAddress && isConfiguredToken(t));
}

const isConfiguredToken = (t): t is TrxTokenOpts =>
  Validation.validateAddress('trx', 'mainnet', t.address) && typeof t.symbol === 'string' && !!t.symbol &&
  Number.isSafeInteger(t.decimals) && t.decimals >= 0 && t.decimals <= 77;

/**
 * TRON native single-signature transfers (TransferContract only).
 *
 * Fees and broadcasting come from the TRX explorer, which must offer getTrxChainParameters and
 * getTrxResources; without them every send path fails closed with NOT_SUPPORTED. The reference block is
 * the chain tip from the shared, cached explorer height lookup, which must include the block time. The
 * fields TRON signs (reference block, expiration, timestamp) are fixed when the proposal is created and
 * are never refreshed, so a proposal that outlives its expiration fails and stops reserving funds.
 */
export class TrxChain implements IChain {
  private notSupported(what = 'transactions') {
    return new ClientError('NOT_SUPPORTED', `TRX ${what} are not supported yet`);
  }

  private explorerMethod(server, wallet, method: string) {
    const bc = server._getBlockchainExplorer(wallet.chain || wallet.coin, wallet.network);
    if (!bc || typeof bc[method] !== 'function') {
      throw new ClientError('NOT_SUPPORTED', `TRX ${method} is unavailable: no TRX provider is configured`);
    }
    return bc[method].bind(bc);
  }

  supportsMultisig() {
    return false;
  }

  supportsThresholdsig() {
    return false;
  }

  /** Token histories keep exact string amounts; native TRX amounts stay numbers. */
  getHistoryAmounts(opts: { tokenAddress?: string }): IHistoryAmounts | undefined {
    return opts?.tokenAddress ? TRC20_HISTORY_AMOUNTS : undefined;
  }

  getMissingExplorerError() {
    return new ClientError('NOT_SUPPORTED', 'TRX balance is unavailable: no TRX explorer is configured');
  }

  isUTXOChain() {
    return false;
  }

  isSingleAddress() {
    return true;
  }

  /** Livenet only, like BTC and ETH: bitcore-node's TRX producer signals each solidified block with its txids. */
  notifyConfirmations(network: string) {
    return network === 'livenet';
  }

  getSizeSafetyMargin() {
    return 0;
  }

  getInputSizeSafetyMargin() {
    return 0;
  }

  getDustAmountValue() {
    return 0;
  }

  addressFromStorageTransform(network, address): void {
    if (network != 'livenet') {
      const x = address.address.indexOf(':' + network);
      if (x >= 0) {
        address.address = address.address.substr(0, x);
      }
    }
  }

  addressToStorageTransform(network, address): void {
    if (network != 'livenet') address.address += ':' + network;
  }

  validateAddress(wallet, inaddr, opts) {
    if (!Validation.validateAddress('trx', wallet.network, inaddr)) {
      throw Errors.INVALID_ADDRESS;
    }
    if (opts?.from && !Validation.validateAddress('trx', wallet.network, opts.from)) {
      throw Errors.INVALID_ADDRESS;
    }
  }

  onCoin(_coin) {
    return null;
  }

  /**
   * A transfer to a wallet address, as bitcore-node signals it (one event per transfer): the incoming payment
   * to notify, or null for an event that is not one. Native amounts are sun, a safe whole number; TRC-20
   * amounts are exact decimal strings of base units, never numbers, which may already be rounded.
   */
  onTx(tx) {
    if (typeof tx?.txid !== 'string' || !TXID_HEX.test(tx.txid)) return null;
    const network = tx.network || 'mainnet';
    if (typeof tx.to !== 'string' || !Validation.validateAddress('trx', network, tx.to)) return null;
    const { tokenAddress, value } = tx;
    if (tokenAddress !== undefined) {
      if (typeof tokenAddress !== 'string' || !Validation.validateAddress('trx', network, tokenAddress)) return null;
      if (typeof value !== 'string' || Utils.Trx.parseTokenAmount(value) === undefined) return null;
    } else if (!Number.isSafeInteger(value) || value <= 0) {
      return null;
    }
    return { txid: tx.txid, out: { address: tx.to, amount: value, tokenAddress } };
  }

  /**
   * Explorer balance, with the amount and fee of pending proposals locked. With opts.tokenAddress, the TRC-20
   * balance in the token's base units, as exact decimal strings (token amounts can be far past 2^53), with
   * only that token's pending amounts locked (fees are TRX).
   */
  getWalletBalance(server, wallet, opts, cb) {
    const bc = server._getBlockchainExplorer(wallet.chain || wallet.coin, wallet.network);
    if (!bc) {
      return cb(this.getMissingExplorerError());
    }
    const tokenAddress = opts?.tokenAddress;
    // Set the requested asset without changing the wallet used by later balance reads.
    const query = { ...wallet, tokenAddress: tokenAddress || undefined };
    bc.getBalance(query, (err, bcBalance) => {
      if (err) return cb(err);
      server.getPendingTxs(tokenAddress ? { tokenAddress } : {}, (err, txps) => {
        if (err) return cb(err);
        let result: { [k: string]: any };
        try {
          // An expired proposal can no longer be broadcast. getPendingTxs still returns it (and reconciles
          // accepted ones against the chain), but it reserves nothing.
          const live = txps.filter(txp => !txp.isExpired());
          if (tokenAddress) {
            const balance = exactUnits(bcBalance?.balance, 'balance');
            const confirmed = exactUnits(bcBalance?.confirmed, 'confirmed balance');
            const locked = live.filter(txp => txp.tokenAddress === tokenAddress).reduce((sum, txp) => sum + outputsTotal(txp), 0n);
            result = {
              totalAmount: balance.toString(),
              totalConfirmedAmount: confirmed.toString(),
              lockedAmount: locked.toString(),
              lockedConfirmedAmount: locked.toString(),
              availableAmount: (balance - locked).toString(),
              availableConfirmedAmount: (confirmed - locked).toString(),
              byAddress: []
            };
          } else {
            const balance = exactSun(bcBalance?.balance, 'balance');
            const confirmed = exactSun(bcBalance?.confirmed, 'confirmed balance');
            // A token proposal holds TRX only for its fee; its amount is held in the token's own balance
            const locked = exactSun(sumBig(live.flatMap(txp => (isTokenTransfer(txp) ? [txp.fee] : [txp.amount, heldFee(txp)]))), 'locked amount');
            result = {
              totalAmount: balance,
              totalConfirmedAmount: confirmed,
              lockedAmount: locked,
              lockedConfirmedAmount: locked,
              availableAmount: balance - locked,
              availableConfirmedAmount: confirmed - locked,
              byAddress: []
            };
          }
        } catch (err) {
          return cb(err);
        }
        server.storage.fetchAddressesPage(server.walletId, { limit: 1 }, (err, addresses) => {
          if (err) return cb(err);
          if (addresses.length > 0) {
            const address = { ...addresses[0] };
            this.addressFromStorageTransform(wallet.network, address);
            result.byAddress = [{ address: address.address, path: address.path, amount: result.totalAmount }];
          }
          return cb(null, result);
        });
      });
    });
  }

  /**
   * Everything spendable minus the fee. The transfer is sized with the largest amount it could carry, so
   * the fee is not underestimated. Without a recipient the reserve covers both a regular transfer and one
   * that activates the recipient.
   */
  getWalletSendMaxInfo(server, wallet, opts, cb) {
    if (Number.isFinite(opts?.feePerKb) || Number.isFinite(opts?.fee)) {
      return cb(new ClientError('TRX fees are set by the network; feePerKb and fee are not accepted'));
    }
    if (opts?.tokenAddress) {
      return cb(this.notSupported('send max transfers of TRC-20 tokens'));
    }
    const to = opts?.toAddress;
    try {
      if (to) this.validateAddress(wallet, to, {});
    } catch (err) {
      return cb(err);
    }
    server.getBalance({ wallet }, (err, balance) => {
      if (err) return cb(err);
      server.getAddresses({ noChange: true, limit: 1 }, async (err, addresses) => {
        if (err) return cb(err);
        try {
          const params = await this.chainParameters(server, wallet.chain, wallet.network);
          const from = addresses?.[0]?.address;
          if (!from) {
            // No receive address yet, so nothing can be sent
            return cb(null, { utxosBelowFee: 0, amountBelowFee: 0, amount: 0, fee: 0 });
          }
          const available = Math.max(0, balance.availableAmount);
          const sizing = {
            from,
            outputs: [{ toAddress: to || from, amount: Math.max(1, available) }],
            refBlockBytes: '0000',
            refBlockHash: '0'.repeat(16),
            timestamp: Date.now(),
            expiration: Date.now() + Defaults.TRX_TX_EXPIRATION_MS
          };
          const bytes = this.bandwidth(sizing);
          const res = await this.resources(server, wallet, from, to);
          // The no-quota reserve: bandwidth that would make it free now may be gone by broadcast
          const fee = to
            ? this.noQuotaFee(params, bytes, res.recipientActivated)
            : Math.max(this.noQuotaFee(params, bytes, true), this.noQuotaFee(params, bytes, false));
          return cb(null, { utxosBelowFee: 0, amountBelowFee: 0, amount: Math.max(0, available - fee), fee });
        } catch (err) {
          return cb(err);
        }
      });
    });
  }

  getReserve(_server, _wallet, cb) {
    return cb(this.notSupported());
  }

  /** TRON has no account nonce. */
  async getTransactionCount(): Promise<undefined> {
    return undefined;
  }

  /** Account chain: no change address. */
  async getChangeAddress(): Promise<undefined> {
    return undefined;
  }

  /**
   * The TAPOS reference and expiration that TRON signs, from the chain tip (shared height lookup).
   * expiration is anchored to the tip's block time (TRON's own rule); timestamp records creation time only.
   */
  async getTxCreateFields(server, wallet, opts) {
    const fields = await this.taposFields(server, wallet);
    if (isTokenTransfer(opts)) return { ...fields, ...(await this.tokenTransferFields(server, wallet, opts, fields)) };
    if (!Array.isArray(opts?.outputs)) return fields;
    return { ...fields, ...(await this.nativeFeeFields(server, wallet, opts, fields)) };
  }

  /**
   * A native transfer's fee, what it is expected to burn with the bandwidth it can use now, and its fee
   * reserve, the most it can burn if none is left by broadcast (feeReserve): funds checks, pending holds and
   * send max use the reserve, so a quota spent meanwhile cannot leave the transfer short.
   */
  private async nativeFeeFields(server, wallet, opts, tapos) {
    const to = opts.outputs[0]?.toAddress;
    const params = await this.chainParameters(server, wallet.chain, wallet.network);
    const res = await this.resources(server, wallet, opts.from, to);
    const bytes = this.bandwidth({ ...tapos, from: opts.from, outputs: opts.outputs });
    return {
      fee: this.feeFor(params, res, bytes, res.recipientActivated),
      feeReserve: this.noQuotaFee(params, bytes, res.recipientActivated)
    };
  }

  /**
   * What a native transfer burns with no bandwidth quota at all: all of its bandwidth, or for an unactivated
   * recipient the account creation plus the creation fee that staked bandwidth could otherwise have covered.
   */
  private noQuotaFee(params, bytes: number, recipientActivated: boolean): number {
    if (!recipientActivated) {
      return exactSun(BigInt(params.createNewAccountFeeInSystemContract) + BigInt(params.createAccountFee), 'fee');
    }
    return exactSun(BigInt(bytes) * BigInt(params.transactionFee), 'fee');
  }

  /**
   * A TRC-20 transfer's signed fee limit, from an Energy quote made now, and its fee: the most it can burn
   * (fee limit plus the whole bandwidth cost), which is what the TRX balance must cover and what it holds.
   */
  private async tokenTransferFields(server, wallet, opts, tapos) {
    if (opts.sendMax) {
      throw this.notSupported('send max transfers of TRC-20 tokens');
    }
    if (!Array.isArray(opts.outputs) || opts.outputs.length !== 1) {
      throw new ClientError('TRC-20 transfers need exactly one recipient');
    }
    const { toAddress: to, amount } = opts.outputs[0];
    if (!this.checkValidTxAmount({ amount }, opts)) {
      throw new ClientError('Invalid amount');
    }
    const getEnergy = this.explorerMethod(server, wallet, 'getTrxTokenTransferEnergy');
    const params = await this.chainParameters(server, wallet.chain, wallet.network);
    const res = await this.resources(server, wallet, opts.from);
    const quoteRequest = { tokenAddress: opts.tokenAddress, from: opts.from, to, amount: BigInt(amount).toString() };
    const energy = await new Promise<any>((resolve, reject) => getEnergy(quoteRequest, (err, r) => (err ? reject(err) : resolve(r))));
    // Sized with the largest fee limit allowed, whose varint is the longest, so bandwidth is never underestimated
    const sizingFeeLimit = Number.isSafeInteger(energy?.maxFeeLimit) && energy.maxFeeLimit > 0 ? energy.maxFeeLimit : 1;
    const bytes = this.bandwidth({ ...tapos, from: opts.from, tokenAddress: opts.tokenAddress, feeLimit: sizingFeeLimit, outputs: opts.outputs });
    const quote = this.tokenTransferQuote(params, res, bytes, energy);
    return { feeLimit: quote.feeLimit, fee: quote.maxFee };
  }

  private async taposFields(server, wallet) {
    // Only trust the tip from an explorer that serves TRX, and fail before any lookup otherwise
    this.explorerMethod(server, wallet, 'getTrxChainParameters');
    const tip = await new Promise<any>((resolve, reject) =>
      server._getBlockchainTip(wallet.chain, wallet.network, (err, t) => (err ? reject(err) : resolve(t))));
    const invalid = (why = '') => new ClientError('INVALID_REFERENCE_BLOCK', `Invalid TRX reference block from provider${why}`);
    if (!tip || !Number.isSafeInteger(tip.height) || tip.height <= 0) throw invalid();
    if (typeof tip.hash !== 'string' || !/^[0-9a-f]{64}$/i.test(tip.hash)) throw invalid();
    const numberHex = tip.height.toString(16).padStart(16, '0');
    // A TRON block id starts with the 8-byte block number
    if (tip.hash.slice(0, 16).toLowerCase() !== numberHex) throw invalid();
    // Expiration counts from the block's own time; the local clock is no substitute
    if (!isNonNegativeInteger(tip.time)) throw invalid(': no block time');

    const now = Date.now();
    const expiration = tip.time + Defaults.TRX_TX_EXPIRATION_MS;
    if (expiration <= now) {
      throw new ClientError('STALE_REFERENCE_BLOCK', 'TRX reference block is stale: the transaction would already be expired');
    }
    return {
      refBlockBytes: numberHex.slice(12, 16),
      refBlockHash: tip.hash.slice(16, 32).toLowerCase(),
      expiration,
      timestamp: now
    };
  }

  /** Bandwidth TRON charges for this transfer once signed: signed protobuf size + result allowance. */
  private bandwidth(opts) {
    const unsigned = this.buildUnsigned(opts);
    return unsigned.length / 2 + SIGNATURE_FIELD_BYTES + RESULT_BANDWIDTH_ALLOWANCE;
  }

  private async chainParameters(server, chain: string, network: string) {
    const get = this.explorerMethod(server, { chain, network }, 'getTrxChainParameters');
    const p = await new Promise<any>((resolve, reject) => get((err, res) => (err ? reject(err) : resolve(res))));
    const required = ['transactionFee', 'createAccountFee', 'createNewAccountFeeInSystemContract', 'createNewAccountBandwidthRate'];
    if (!p || required.some(k => !isNonNegativeInteger(p[k]))) {
      throw new ClientError('INVALID_CHAIN_PARAMETERS', 'Incomplete TRX chain parameters from provider');
    }
    return p;
  }

  private async resources(server, wallet, from: string, to?: string) {
    const get = this.explorerMethod(server, wallet, 'getTrxResources');
    const r = await new Promise<any>((resolve, reject) => get({ from, to }, (err, res) => (err ? reject(err) : resolve(res))));
    if (!r || (to && typeof r.recipientActivated !== 'boolean')) {
      throw new ClientError('INVALID_RESOURCES', 'Incomplete TRX resource data from provider');
    }
    // Unknown quotas count as unavailable, so the quote never relies on bandwidth it cannot see
    const quota = (x: unknown) => (isNonNegativeInteger(x) ? x : 0);
    return {
      staked: quota(r.stakedNetRemaining),
      free: quota(r.freeNetRemaining),
      shared: quota(r.publicNetRemaining),
      recipientActivated: r.recipientActivated as boolean | undefined
    };
  }

  /**
   * Fee in sun under TRON's payment rules (developers.tron.network, "Paying for resources"): one quota
   * must cover the whole transaction; free bandwidth needs both the account and the network-wide
   * quota; a transfer to an unactivated address pays account creation and cannot use free bandwidth.
   * Computed from a provider snapshot: an estimate of what the network will charge, not a guarantee.
   */
  private feeFor(params, res, bytes: number, recipientActivated: boolean): number {
    // In BigInt, then back only if exact: the parameters are safe integers, their sums and products need not be
    const big = (x: number) => BigInt(x);
    if (!recipientActivated) {
      const coveredByStake = big(res.staked) >= big(bytes) * big(params.createNewAccountBandwidthRate);
      return exactSun(big(params.createNewAccountFeeInSystemContract) + (coveredByStake ? 0n : big(params.createAccountFee)), 'fee');
    }
    if (res.staked >= bytes || (res.free >= bytes && res.shared >= bytes)) return 0;
    return exactSun(big(bytes) * big(params.transactionFee), 'fee');
  }

  async getFee(server, wallet, opts) {
    if (isTokenTransfer(opts)) {
      // Quoted with the fee limit when the proposal's fields were made (getTxCreateFields)
      if (!Number.isSafeInteger(opts.fee) || opts.fee <= 0 || !Number.isSafeInteger(opts.feeLimit)) {
        throw new ClientError('TRC-20 fee is quoted when the proposal is created');
      }
      return { fee: opts.fee };
    }
    // Quoted with its reserve when the proposal's fields were made (getTxCreateFields)
    if (Number.isSafeInteger(opts.feeReserve) && Number.isSafeInteger(opts.fee)) {
      return { fee: opts.fee };
    }
    const to = opts.outputs?.[0]?.toAddress;
    const params = await this.chainParameters(server, wallet.chain, wallet.network);
    const res = await this.resources(server, wallet, opts.from, to);
    const fee = this.feeFor(params, res, this.bandwidth(opts), res.recipientActivated);
    opts.fee = fee;
    return { fee };
  }

  /**
   * A conservative TRC-20 transfer quote in sun, from bitcore-node's quote inputs (V8 getTrxTokenTransferEnergy)
   * plus the native chain parameters, resources and signed size (bytes). getTxCreateFields uses it for proposals.
   * - feeLimit (signed into the transaction) caps all the Energy the transfer may use, staked or burned
   *   (developers.tron.network, "FeeLimit"): the simulated Energy plus TRC20_ENERGY_MARGIN_PERCENT, since the
   *   Dynamic Energy Model's penalty can move before it lands, times the price; at most the chain's largest fee
   *   limit. Energy that does not fit even unmargined is refused.
   * - fee: what it is expected to burn, Energy beyond the staked Energy plus bandwidth by the native rules (a
   *   token transfer creates no account). maxFee: the most it can burn.
   * The contract deployer's share of the Energy is not counted, so the quote can only be too high.
   */
  tokenTransferQuote(params, res, bytes: number, energy): { feeLimit: number; fee: number; maxFee: number } {
    const e = energy || {};
    const inputs = ['energyUsed', 'stakedEnergyRemaining', 'energyFee', 'maxFeeLimit'];
    if (inputs.some(k => !isNonNegativeInteger(e[k])) || e.energyUsed === 0 || e.energyFee === 0 || e.maxFeeLimit === 0) {
      throw new ClientError('INVALID_ENERGY_QUOTE', 'Incomplete TRC-20 Energy quote from provider');
    }
    const price = BigInt(e.energyFee);
    const cap = BigInt(e.maxFeeLimit);
    if (BigInt(e.energyUsed) * price > cap) {
      throw new ClientError('TRC20_FEE_LIMIT_EXCEEDED', 'The TRC-20 transfer needs more Energy than the largest fee limit allows');
    }
    const needed = (BigInt(e.energyUsed) * BigInt(100 + TRC20_ENERGY_MARGIN_PERCENT) + 99n) / 100n;
    const feeLimit = needed * price < cap ? needed * price : cap;
    const staked = BigInt(e.stakedEnergyRemaining);
    const burn = needed > staked ? (needed - staked) * price : 0n;
    const energyBurn = burn < feeLimit ? burn : feeLimit;
    const bandwidthFee = BigInt(this.feeFor(params, res, bytes, true));
    // The quotas are a snapshot and can be spent before it lands: the most it can burn pays all its bandwidth
    const fullBandwidthFee = BigInt(bytes) * BigInt(params.transactionFee);
    return {
      feeLimit: exactSun(feeLimit, 'fee limit'),
      fee: exactSun(energyBurn + bandwidthFee, 'fee'),
      maxFee: exactSun(feeLimit + fullBandwidthFee, 'fee')
    };
  }

  checkDust() {
    return null;
  }

  checkScriptOutput() {
    return null;
  }

  /**
   * A whole, positive number of sun, given as a number, numeric string or bigint. With opts.tokenAddress, of the
   * token's base units instead: any uint256, exactly (a safe number, a bigint or plain decimal digits).
   */
  checkValidTxAmount(output, opts?): boolean {
    const amount = output?.amount;
    if (opts?.tokenAddress) {
      // The same exact amounts the TRC-20 codec encodes
      return Utils.Trx.parseTokenAmount(amount) !== undefined;
    }
    if (typeof amount === 'number' && !Number.isSafeInteger(amount)) return false;
    if (!['number', 'string', 'bigint'].includes(typeof amount) || !/^\d+$/.test(String(amount))) return false;
    const value = BigInt(amount);
    return value > 0n && value <= BigInt(Number.MAX_SAFE_INTEGER);
  }

  private buildUnsigned(txp): string {
    const { outputs } = txp;
    if (!Array.isArray(outputs) || outputs.length !== 1) {
      throw new ClientError('TRX transfers need exactly one recipient');
    }
    if (isTokenTransfer(txp)) {
      // BWC builds these another way (a native transfer, or a multisend or multisig call), so they could never
      // match what it signs
      if (txp.payProUrl || txp.isTokenSwap || txp.multiSendContractAddress || txp.multisigContractAddress) {
        throw this.notSupported('TRC-20 payment protocol, swap, multisend or multisig transfers');
      }
      return Transactions.create({
        chain: TOKEN_CHAIN,
        from: txp.from,
        recipients: [{ address: outputs[0].toAddress, amount: outputs[0].amount }],
        tokenAddress: txp.tokenAddress,
        feeLimit: txp.feeLimit,
        refBlockBytes: txp.refBlockBytes,
        refBlockHash: txp.refBlockHash,
        expiration: txp.expiration,
        timestamp: txp.timestamp
      });
    }
    return Transactions.create({
      chain: CHAIN,
      from: txp.from,
      recipients: [{ address: outputs[0].toAddress, amount: outputs[0].amount }],
      refBlockBytes: txp.refBlockBytes,
      refBlockHash: txp.refBlockHash,
      expiration: txp.expiration,
      timestamp: txp.timestamp
    });
  }

  getBitcoreTx(txp, opts = { signed: true }) {
    let raw = this.buildUnsigned(txp);
    const tx = {
      id: undefined as string,
      from: txp.from,
      // The codec that built it, and so the one that reads it back to check a signature
      chain: isTokenTransfer(txp) ? TOKEN_CHAIN : CHAIN,
      uncheckedSerialize: () => [raw],
      setSigned: (signed: string) => {
        raw = signed;
        tx.id = Transactions.getHash({ chain: tx.chain, tx: signed });
      },
      txid: () => tx.id,
      txids: () => (tx.id ? [tx.id] : []),
      getFee: () => txp.fee,
      getChangeOutput: () => null
    };
    if (opts.signed) {
      for (const x of txp.getCurrentSignatures()) {
        this.addSignaturesToBitcoreTx(tx, txp.inputs, txp.inputPaths, x.signatures, x.xpub);
      }
    }
    return tx;
  }

  isPrePublishRawBound(): boolean {
    return false;
  }

  /** Explorer rates are already sun per kB. The fee for a transfer comes from getFee, not this rate. */
  convertFeePerKb(p, feePerKb) {
    return [p, feePerKb];
  }

  /** Null when the proposal can still be signed and broadcast. */
  checkTx(_server, txp) {
    if (Number.isSafeInteger(txp.expiration) && Date.now() >= txp.expiration) {
      return Errors.TX_EXPIRED;
    }
    try {
      this.buildUnsigned(txp);
    } catch (err) {
      return err;
    }
    return null;
  }

  checkTxUTXOs(_server, _txp, _opts, cb) {
    return cb();
  }

  selectTxInputs(server, txp, wallet, _opts, cb) {
    if (isTokenTransfer(txp)) {
      return this.selectTokenTransferFunds(server, txp, wallet, cb);
    }
    server.getBalance({ wallet }, (err, balance) => {
      if (err) return cb(err);
      const needed = txp.getTotalAmountBigInt() + heldFee(txp);
      if (BigInt(balance.totalAmount) < needed) return cb(Errors.INSUFFICIENT_FUNDS);
      if (BigInt(balance.availableAmount) < needed) return cb(Errors.LOCKED_FUNDS);
      return cb(this.checkTx(server, txp));
    });
  }

  /**
   * A TRC-20 transfer needs the token for its amount and TRX for its fee, each from its own balance, so a
   * funded token with too little TRX is refused here, before anything is signed.
   */
  private selectTokenTransferFunds(server, txp, wallet, cb) {
    server.getBalance({ wallet, tokenAddress: txp.tokenAddress }, (err, tokenBalance) => {
      if (err) return cb(err);
      server.getBalance({ wallet }, (err, trxBalance) => {
        if (err) return cb(err);
        let amount: bigint, fee: bigint, token, trx;
        try {
          amount = txp.getTotalAmountBigInt();
          fee = exactUnits(txp.fee, 'fee');
          token = { total: exactUnits(tokenBalance?.totalAmount, 'balance'), available: exactUnits(tokenBalance?.availableAmount, 'balance') };
          trx = { total: BigInt(exactSun(trxBalance?.totalAmount, 'balance')), available: BigInt(exactSun(trxBalance?.availableAmount, 'balance')) };
        } catch (err) {
          return cb(err);
        }
        if (token.total < amount) return cb(Errors.INSUFFICIENT_FUNDS);
        if (trx.total < fee) return cb(Errors.INSUFFICIENT_FUNDS_FOR_FEE);
        if (token.available < amount || trx.available < fee) return cb(Errors.LOCKED_FUNDS);
        return cb(this.checkTx(server, txp));
      });
    });
  }

  checkUtxos(opts) {
    if (Number.isFinite(opts?.feePerKb) || Number.isFinite(opts?.fee)) {
      return new ClientError('TRX fees are set by the network; feePerKb and fee are not accepted');
    }
    return null;
  }

  /** Applies the owner's single signature. Throws if it is not from the account that owns the transfer. */
  addSignaturesToBitcoreTx(tx, _inputs, _inputPaths, signatures, xpub) {
    if (!Array.isArray(signatures) || signatures.length !== 1) {
      throw new Error('TRX transfers take exactly one signature');
    }
    const pubKey = new BitcoreLib.HDPublicKey(xpub).deriveChild('m/0/0').publicKey.toString();
    if (Deriver.getAddress(CHAIN, null, pubKey) !== tx.from) {
      throw new Error('Signing key does not own the TRX transfer');
    }
    const [unsigned] = tx.uncheckedSerialize();
    tx.setSigned(Transactions.applySignature({ chain: tx.chain || CHAIN, tx: unsigned, signature: signatures[0] }));
  }

  refreshTxData(_server, txp, _opts, cb) {
    return cb(null, txp);
  }
}
