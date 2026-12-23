'use strict';

import * as chai from 'chai';
import 'chai/register-should';
import sinon from 'sinon';
import { ChainService } from '../../src/lib/chain';
import { TxProposal } from '../../src/lib/model/txproposal';

const should = chai.should();

// Public BIP39 test mnemonic account (never real funds). Values match the synthetic fixture in
// crypto-wallet-core/test/trx-transactions.test.ts, produced by an independent implementation.
const ACCOUNT_XPUB = 'xpub6D1AabNHCupeiLM65ZR9UStMhJ1vCpyV4XbZdyhMZBiJXALQtmn9p42VTQckoHVn8WNqS7dqnJokZHAHcHGoaQgmv8D45oNUKx6DZMNZBCd';
const FROM = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const TO = 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM';
const AMOUNT = 1500000;
const NOW = 1793950715968;
// The chain tip as the shared explorer height lookup returns it: height, block id and block time (ms)
const TIP = { height: 0xd156, hash: '000000000000d156d46d1188196e3ee5' + '0'.repeat(32), time: 1793950713000 };
const REF_FIELDS = { refBlockBytes: 'd156', refBlockHash: 'd46d1188196e3ee5', expiration: 1793950773000, timestamp: NOW };
const UNSIGNED_TX = '0a85010a02d1562208d46d1188196e3ee54088deb1fe9a345a67080112630a2d747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e5472616e73666572436f6e747261637412320a1541c8599111f29c1e1e061265b4af93ea1f274ad78a121541d9eb1101ba37f55c436cc668ed1ac18d23d6c66318e0c65b70c0a0aefe9a34';
const SIGNATURE = '7b23fe2454e8ad5a37d236105b4d58cd400dcc0886beb64cd514e27861a958bb4a606d5e3fb63e0f019ce1fefa2e0dc0750152f04c6e796378111ab7e46f5d7101';
const SIGNED_TX = UNSIGNED_TX + '1241' + SIGNATURE;
const TXID = '3c7e8aeba5df9482c6c08928a61a669981f496bacec40ca65d997a8d5062784a';
const BANDWIDTH = 203 + 64; // signed protobuf bytes + fixed result allowance
const PARAMS = { transactionFee: 1000, createAccountFee: 100000, createNewAccountFeeInSystemContract: 1000000, createNewAccountBandwidthRate: 1 };

const trx = ChainService.get('trx');
const provider = (resources, params = PARAMS) => ({
  getTrxChainParameters: sinon.stub().callsArgWith(0, null, params),
  getTrxResources: sinon.stub().callsArgWith(1, null, resources)
});
const wallet = { chain: 'trx', network: 'livenet' } as any;
const serverWith = (bc, extra = {}) => ({ walletId: 'w1', _getBlockchainExplorer: () => bc, ...extra }) as any;
const txpFields = { chain: 'trx', from: FROM, outputs: [{ toAddress: TO, amount: AMOUNT }], ...REF_FIELDS };
const rejects = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected a rejection');
};

describe('Chain TRX native send', function() {
  let clock;
  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });
  afterEach(() => {
    clock.restore();
  });

  describe('reference block', function() {
    // A server whose shared tip lookup answers with `tip`, behind an explorer that has the TRX provider
    const serverWithTip = (tip, bc: any) => {
      const lookup = sinon.stub().callsFake((_chain, _network, cb) => (tip instanceof Error ? cb(tip) : cb(null, tip)));
      return { server: serverWith(bc, { _getBlockchainTip: lookup }), lookup };
    };
    const fieldsFrom = tip => ChainService.getTxCreateFields(serverWithTip(tip, provider({})).server, wallet, {});

    it('should derive the signed reference fields from the shared chain tip lookup', async () => {
      const { server, lookup } = serverWithTip(TIP, provider({}));
      (await ChainService.getTxCreateFields(server, wallet, {})).should.deep.equal(REF_FIELDS);
      lookup.calledOnce.should.equal(true);
      lookup.firstCall.args.slice(0, 2).should.deep.equal(['trx', 'livenet']);
    });

    it('should fail closed without a TRX provider, before looking up the tip', async () => {
      for (const bc of [undefined, {}, { getBlockchainHeight: sinon.stub() }]) {
        const { server, lookup } = serverWithTip(TIP, bc);
        const err = await rejects(ChainService.getTxCreateFields(server, wallet, {}));
        err.should.include({ code: 'NOT_SUPPORTED' });
        lookup.called.should.equal(false);
      }
    });

    it('should pass tip lookup failures through', async () => {
      const outage = new Error('provider down');
      should.equal(await rejects(fieldsFrom(outage)), outage);
    });

    it('should reject a block id that does not start with the block number', async () => {
      (await rejects(fieldsFrom({ ...TIP, height: 0xd157 }))).message.should.match(/reference block/i);
    });

    it('should reject a tip without a block time instead of using the clock', async () => {
      for (const time of [undefined, null, NaN, -1, 1.5, '1793950713000']) {
        const err = await rejects(fieldsFrom({ ...TIP, time }));
        err.should.include({ code: 'INVALID_REFERENCE_BLOCK' });
        err.message.should.match(/time/i, String(time));
      }
    });

    it('should reject malformed tip data', async () => {
      for (const tip of [{ ...TIP, hash: 'zz' }, { ...TIP, hash: undefined }, { ...TIP, height: 0 }, null]) {
        (await rejects(fieldsFrom(tip))).message.should.match(/reference block/i);
      }
    });

    it('should reject a tip too old to leave time before expiration', async () => {
      clock.setSystemTime(REF_FIELDS.expiration);
      const err = await rejects(fieldsFrom(TIP));
      err.should.include({ code: 'STALE_REFERENCE_BLOCK' });
    });
  });

  describe('fee', function() {
    const quote = resources => ChainService.getFee(
      serverWith(provider(resources)),
      wallet,
      { ...txpFields, outputs: [{ toAddress: TO, amount: AMOUNT }] }
    );
    const activated = { recipientActivated: true, stakedNetRemaining: 0, freeNetRemaining: 0, publicNetRemaining: 0 };
    const unactivated = { ...activated, recipientActivated: false };

    it('should burn bandwidth when no single quota covers the transaction', async () => {
      (await quote(activated)).fee.should.equal(BANDWIDTH * 1000);
    });

    it('should be free when staked bandwidth covers the transaction', async () => {
      (await quote({ ...activated, stakedNetRemaining: BANDWIDTH })).fee.should.equal(0);
    });

    it('should be free when both free quotas cover the transaction', async () => {
      (await quote({ ...activated, freeNetRemaining: 600, publicNetRemaining: 1e9 })).fee.should.equal(0);
    });

    it('should not combine quotas', async () => {
      (await quote({ ...activated, stakedNetRemaining: 200, freeNetRemaining: 200, publicNetRemaining: 1e9 })).fee.should.equal(BANDWIDTH * 1000);
    });

    it('should not count free bandwidth when the shared quota is short or unknown', async () => {
      (await quote({ ...activated, freeNetRemaining: 600, publicNetRemaining: 100 })).fee.should.equal(BANDWIDTH * 1000);
      (await quote({ ...activated, freeNetRemaining: 600, publicNetRemaining: undefined })).fee.should.equal(BANDWIDTH * 1000);
    });

    it('should charge account creation for an unactivated recipient', async () => {
      (await quote(unactivated)).fee.should.equal(1000000 + 100000);
      (await quote({ ...unactivated, stakedNetRemaining: BANDWIDTH })).fee.should.equal(1000000);
      (await quote({ ...unactivated, freeNetRemaining: 600, publicNetRemaining: 1e9 })).fee.should.equal(1000000 + 100000);
    });

    it('should fail closed without a TRX resource provider', async () => {
      for (const bc of [undefined, {}]) {
        const err = await rejects(ChainService.getFee(serverWith(bc), wallet, { ...txpFields }));
        err.should.include({ code: 'NOT_SUPPORTED' });
      }
    });

    it('should reject incomplete chain parameters instead of guessing', async () => {
      for (const missing of Object.keys(PARAMS)) {
        const params = { ...PARAMS };
        delete params[missing];
        const bc = { ...provider(activated), getTrxChainParameters: sinon.stub().callsArgWith(0, null, params) };
        const err = await rejects(ChainService.getFee(serverWith(bc), wallet, { ...txpFields }));
        err.message.should.match(/chain parameters/i);
      }
    });

    it('should reject resource data without the recipient activation state', async () => {
      const resources = { ...activated };
      delete resources.recipientActivated;
      const err = await rejects(ChainService.getFee(serverWith(provider(resources)), wallet, { ...txpFields }));
      err.message.should.match(/resource/i);
    });
  });

  // The fee is what the network is expected to burn now; the reserve is the most it can burn if every quota it
  // counted on is gone by broadcast. Funds checks, pending holds and send max use the reserve.
  describe('fee reserve', function() {
    const activated = { recipientActivated: true, stakedNetRemaining: 0, freeNetRemaining: 0, publicNetRemaining: 0 };
    const unactivated = { ...activated, recipientActivated: false };
    const serverWithTip = bc => serverWith(bc, { _getBlockchainTip: (_c, _n, cb) => cb(null, TIP) });
    const fields = resources => ChainService.getTxCreateFields(serverWithTip(provider(resources)), wallet, { from: FROM, outputs: [{ toAddress: TO, amount: AMOUNT }] });

    it('should quote the fee and the no-quota reserve when the proposal is created', async () => {
      (await fields(activated)).should.deep.include({ fee: BANDWIDTH * 1000, feeReserve: BANDWIDTH * 1000 });
      (await fields({ ...activated, stakedNetRemaining: BANDWIDTH })).should.deep.include({ fee: 0, feeReserve: BANDWIDTH * 1000 });
      (await fields({ ...activated, freeNetRemaining: 600, publicNetRemaining: 1e9 })).should.deep.include({ fee: 0, feeReserve: BANDWIDTH * 1000 });
    });

    it('should reserve the whole account creation for an unactivated recipient, staked bandwidth or not', async () => {
      (await fields({ ...unactivated, stakedNetRemaining: BANDWIDTH })).should.deep.include({ fee: 1000000, feeReserve: 1100000 });
      (await fields(unactivated)).should.deep.include({ fee: 1100000, feeReserve: 1100000 });
    });

    it('should keep the quote of creation for the proposal\'s fee, without asking the provider again', async () => {
      const bc = provider(activated);
      (await ChainService.getFee(serverWith(bc), wallet, { ...txpFields, fee: 0, feeReserve: 267000 })).should.deep.equal({ fee: 0 });
      bc.getTrxResources.called.should.equal(false);
    });

    it('should keep the reserve on the stored proposal', () => {
      const txp = TxProposal.create({ walletId: 'w1', creatorId: 'c1', chain: 'trx', coin: 'trx', network: 'livenet', walletM: 1, walletN: 1, outputs: [{ toAddress: TO, amount: AMOUNT }], fee: 0, feeReserve: 267000 } as any);
      TxProposal.fromObj(JSON.parse(JSON.stringify(txp.toObject()))).feeReserve.should.equal(267000);
    });

    const select = (balance, fee, feeReserve?) => new Promise(resolve => trx.selectTxInputs(
      serverWith(undefined, { getBalance: (_opts, cb) => cb(null, balance) }),
      { ...txpFields, fee, feeReserve, getCurrentSignatures: () => [], getTotalAmountBigInt: () => BigInt(AMOUNT) } as any,
      wallet,
      {},
      resolve
    ));

    it('should need the amount and the reserve, not just the expected fee', async () => {
      (await select({ totalAmount: AMOUNT + 266999, availableAmount: AMOUNT + 266999 }, 0, 267000) as any).code.should.equal('INSUFFICIENT_FUNDS');
      should.not.exist(await select({ totalAmount: AMOUNT + 267000, availableAmount: AMOUNT + 267000 }, 0, 267000));
      // A proposal without one (made before) needs its fee, as before
      should.not.exist(await select({ totalAmount: AMOUNT, availableAmount: AMOUNT }, 0));
    });

    it('should hold the reserve of a pending native proposal, and only the fee of a token one', done => {
      const pending = fields => ({ isExpired: () => false, ...fields });
      const server = serverWith({ getBalance: sinon.stub().callsArgWith(1, null, { balance: 5000000, confirmed: 5000000 }) }, {
        getPendingTxs: (_opts, cb) => cb(null, [
          pending({ amount: 1000000, fee: 0, feeReserve: 267000 }),
          pending({ amount: 1000, fee: 1100000, feeReserve: 1100000 }),
          pending({ amount: 2000, fee: 300000 }),
          pending({ tokenAddress: 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf', amount: 5, fee: 8000000 })
        ]),
        storage: { fetchAddressesPage: (_w, _o, cb) => cb(null, []) }
      });
      ChainService.getWalletBalance(server, wallet, {}, (err, balance) => {
        should.not.exist(err);
        balance.should.include({ lockedAmount: 1267000 + 1101000 + 302000 + 8000000 });
        done();
      });
    });
  });

  describe('transaction', function() {
    const txpLike = (extra = {}) => ({ ...txpFields, getCurrentSignatures: () => [], ...extra }) as any;

    it('should build the exact unsigned transfer', () => {
      ChainService.getBitcoreTx(txpLike(), { signed: false }).uncheckedSerialize().should.deep.equal([UNSIGNED_TX]);
    });

    it('should apply the owner signature and expose the txid', () => {
      const tx = ChainService.getBitcoreTx(txpLike(), { signed: false });
      ChainService.addSignaturesToBitcoreTx('trx', tx, [], [], [SIGNATURE], ACCOUNT_XPUB, undefined);
      tx.uncheckedSerialize().should.deep.equal([SIGNED_TX]);
      tx.id.should.equal(TXID);
    });

    it('should reject a signature that is not from the owner', () => {
      const tx = ChainService.getBitcoreTx(txpLike({ from: TO }), { signed: false });
      (() => ChainService.addSignaturesToBitcoreTx('trx', tx, [], [], [SIGNATURE], ACCOUNT_XPUB, undefined)).should.throw();
    });

    it('should report an expired proposal from checkTx', () => {
      should.not.exist(ChainService.checkTx({} as any, txpLike()));
      clock.setSystemTime(REF_FIELDS.expiration);
      ChainService.checkTx({} as any, txpLike()).message.should.match(/expired/i);
    });
  });

  describe('amount', function() {
    it('should accept whole sun amounts as numbers, numeric strings or bigints', () => {
      for (const amount of [1, 1500000, '1500000', 1500000n, Number.MAX_SAFE_INTEGER]) {
        ChainService.checkValidTxAmount('trx', { amount }).should.equal(true, String(amount));
      }
    });

    it('should refuse zero, negative, fractional, non-numeric and oversized amounts', () => {
      for (const amount of [0, -1, '-1', 1.5, '1.5', 'abc', '', null, undefined, NaN, Number.MAX_SAFE_INTEGER + 1, '9007199254740993']) {
        ChainService.checkValidTxAmount('trx', { amount }).should.equal(false, String(amount));
      }
    });
  });

  describe('funds', function() {
    const select = (balance, fee = 267000) => new Promise(resolve => trx.selectTxInputs(
      serverWith(undefined, { getBalance: (_opts, cb) => cb(null, balance) }),
      { ...txpFields, fee, getCurrentSignatures: () => [], getTotalAmountBigInt: () => BigInt(AMOUNT) } as any,
      wallet,
      {},
      resolve
    ));

    it('should accept when the available balance covers amount and fee', async () => {
      should.not.exist(await select({ totalAmount: AMOUNT + 267000, availableAmount: AMOUNT + 267000 }));
    });

    it('should refuse when the balance does not cover amount and fee', async () => {
      (await select({ totalAmount: AMOUNT + 266999, availableAmount: AMOUNT + 266999 }) as any).code.should.equal('INSUFFICIENT_FUNDS');
    });

    const pending = (amount, fee, expired = false) => ({ amount, fee, isExpired: () => expired });

    it('should stop locking funds for expired proposals but still read them through getPendingTxs', done => {
      const getPendingTxs = sinon.stub().callsFake((_opts, cb) => cb(null, [pending(1000000, 267000), pending(3000000, 267000, true)]));
      const server = serverWith({ getBalance: sinon.stub().callsArgWith(1, null, { balance: 5000000, confirmed: 5000000 }) }, {
        getPendingTxs,
        storage: { fetchAddressesPage: (_w, _o, cb) => cb(null, []) }
      });
      ChainService.getWalletBalance(server, wallet, {}, (err, balance) => {
        should.not.exist(err);
        // getPendingTxs is where accepted proposals are reconciled against the chain
        getPendingTxs.calledOnce.should.equal(true);
        balance.should.include({ lockedAmount: 1267000, availableAmount: 3733000, lockedConfirmedAmount: 1267000, availableConfirmedAmount: 3733000 });
        done();
      });
    });

    it('should lock the amount and fee of pending proposals in the balance', done => {
      const server = serverWith({ getBalance: sinon.stub().callsArgWith(1, null, { balance: 5000000, confirmed: 5000000 }) }, {
        getPendingTxs: (_opts, cb) => cb(null, [pending(1000000, 267000), pending('2000', '1100000')]),
        storage: { fetchAddressesPage: (_w, _o, cb) => cb(null, []) }
      });
      ChainService.getWalletBalance(server, wallet, {}, (err, balance) => {
        should.not.exist(err);
        balance.should.include({ totalAmount: 5000000, lockedAmount: 2369000, availableAmount: 2631000, lockedConfirmedAmount: 2369000, availableConfirmedAmount: 2631000 });
        done();
      });
    });

    it('should report locked funds when pending proposals hold the difference', async () => {
      (await select({ totalAmount: AMOUNT + 267000, availableAmount: AMOUNT }) as any).code.should.equal('LOCKED_FUNDS');
    });
  });
  // Sun past 2^53 cannot be held exactly as a number: refuse it rather than round a balance or fee
  describe('exact amounts', function() {
    const MAX = Number.MAX_SAFE_INTEGER;
    const pending = (amount, fee) => ({ amount, fee, isExpired: () => false });
    const balanceOf = (bcBalance, txps: any[] = []) => new Promise<any>(resolve => ChainService.getWalletBalance(
      serverWith({ getBalance: sinon.stub().callsArgWith(1, null, bcBalance) }, {
        getPendingTxs: (_opts, cb) => cb(null, txps),
        storage: { fetchAddressesPage: (_w, _o, cb) => cb(null, []) }
      }),
      wallet, {}, (err, balance) => resolve({ err, balance })
    ));

    it('should keep representable balances as numbers, up to the largest exact one', async () => {
      const { err, balance } = await balanceOf({ balance: MAX, confirmed: MAX }, [pending(MAX - 10, 10)]);
      should.not.exist(err);
      balance.should.include({ totalAmount: MAX, lockedAmount: MAX, availableAmount: 0 });
    });

    for (const [name, bcBalance] of [
      ['a balance past 2^53', { balance: 2 ** 53, confirmed: 0 }],
      ['a confirmed balance past 2^53', { balance: 0, confirmed: 2 ** 53 }],
      ['a fractional balance', { balance: 1.5, confirmed: 1.5 }],
      ['a decimal string balance', { balance: '5000000.5', confirmed: '5000000' }],
      ['an exponent string balance', { balance: '5e6', confirmed: '5000000' }],
      ['a digit string past 2^53', { balance: '9007199254740992', confirmed: '0' }]
    ] as Array<[string, any]>) {
      it(`should refuse ${name} from the explorer`, async () => {
        (await balanceOf(bcBalance)).err.message.should.match(/exact/);
      });
    }

    it('should read an exact digit string from the explorer as a number', async () => {
      const { err, balance } = await balanceOf({ balance: '5000000', confirmed: '4000000' });
      should.not.exist(err);
      balance.should.include({ totalAmount: 5000000, totalConfirmedAmount: 4000000, availableAmount: 5000000 });
    });

    it('should refuse pending amounts that lock more than it can hold exactly', async () => {
      (await balanceOf({ balance: 5, confirmed: 5 }, [pending(MAX, 1)])).err.message.should.match(/exact/);
    });

    const quoteWith = (params, resources) => ChainService.getFee(
      serverWith(provider(resources, params)), wallet, { ...txpFields, outputs: [{ toAddress: TO, amount: AMOUNT }] });

    it('should refuse a bandwidth fee past 2^53', async () => {
      const err = await rejects(quoteWith({ ...PARAMS, transactionFee: 2 ** 50 }, { recipientActivated: true }));
      err.message.should.match(/exact/);
    });

    it('should refuse an account creation fee past 2^53', async () => {
      const err = await rejects(quoteWith({ ...PARAMS, createAccountFee: MAX, createNewAccountFeeInSystemContract: 1 }, { recipientActivated: false }));
      err.message.should.match(/exact/);
    });

    it('should still quote the largest exact fee', async () => {
      (await quoteWith({ ...PARAMS, createAccountFee: MAX - 1, createNewAccountFeeInSystemContract: 1 }, { recipientActivated: false })).fee.should.equal(MAX);
    });
  });

  describe('fee levels', function() {
    it('should keep the sampled point with the rate, as every chain does for fee sampling', () => {
      ChainService.convertFeePerKb('trx', 1, 1000000).should.deep.equal([1, 1000000]);
      Object.fromEntries([ChainService.convertFeePerKb('trx', 3, 1000000)]).should.deep.equal({ 3: 1000000 });
    });
  });

  describe('send max', function() {
    const AVAILABLE = 10000000; // 4-byte amount varint: one byte more than the 1.5 TRX fixture
    const sendMax = (resources, opts = {}, available = AVAILABLE) => new Promise<any>((resolve, reject) => trx.getWalletSendMaxInfo(
      serverWith(provider(resources), {
        getBalance: (_o, cb) => cb(null, { totalAmount: available, availableAmount: available }),
        getAddresses: (_o, cb) => cb(null, [{ address: FROM }])
      }),
      wallet,
      opts,
      (err, info) => (err ? reject(err) : resolve(info))
    ));
    const activated = { recipientActivated: true, stakedNetRemaining: 0, freeNetRemaining: 0, publicNetRemaining: 0 };

    it('should send everything but the exact fee to a known recipient', async () => {
      const info = await sendMax(activated, { toAddress: TO });
      info.should.include({ fee: (204 + 64) * 1000, amount: AVAILABLE - 268000 });
    });

    it('should hold back the no-quota reserve even when bandwidth would make the transfer free now', async () => {
      const info = await sendMax({ ...activated, stakedNetRemaining: 1000, freeNetRemaining: 600, publicNetRemaining: 1e9 }, { toAddress: TO });
      info.should.include({ fee: (204 + 64) * 1000, amount: AVAILABLE - 268000 });
    });

    it('should hold back the whole account creation for an unactivated recipient, staked bandwidth or not', async () => {
      const info = await sendMax({ ...activated, recipientActivated: false, stakedNetRemaining: 1000 }, { toAddress: TO });
      info.should.include({ fee: 1100000, amount: AVAILABLE - 1100000 });
    });

    it('should reserve enough for a regular or an activating transfer when the recipient is unknown', async () => {
      const info = await sendMax(activated);
      info.should.include({ fee: 1100000, amount: AVAILABLE - 1100000 });
    });

    it('should report nothing to send when the fee exceeds the balance', async () => {
      const info = await sendMax(activated, { toAddress: TO }, 100000);
      info.should.include({ amount: 0 });
    });

    it('should fail closed without a TRX provider', async () => {
      const err = await rejects(new Promise((resolve, reject) => trx.getWalletSendMaxInfo(
        serverWith(undefined, {
          getBalance: (_o, cb) => cb(null, { totalAmount: AVAILABLE, availableAmount: AVAILABLE }),
          getAddresses: (_o, cb) => cb(null, [{ address: FROM }])
        }),
        wallet, { toAddress: TO }, (err, info) => (err ? reject(err) : resolve(info)))));
      err.should.include({ code: 'NOT_SUPPORTED' });
    });
  });
});
