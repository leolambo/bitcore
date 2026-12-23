'use strict';

import { Transactions } from '@bitpay-labs/crypto-wallet-core';
import * as chai from 'chai';
import 'chai/register-should';
import sinon from 'sinon';
import { ChainService } from '../../src/lib/chain';
import { TxProposal } from '../../src/lib/model/txproposal';

const should = chai.should();

/*
 * A TRC-20 transfer proposal. Bytes, txid and signature are the java-tron golden vector of
 * crypto-wallet-core/test/trx-trc20-transactions.test.ts (SMALL): /wallet/triggersmartcontract built it on a
 * private TronBox, never broadcast. FROM is the public BIP39 test-mnemonic account (never real funds), the
 * same account as the native send tests.
 */
const ACCOUNT_XPUB = 'xpub6D1AabNHCupeiLM65ZR9UStMhJ1vCpyV4XbZdyhMZBiJXALQtmn9p42VTQckoHVn8WNqS7dqnJokZHAHcHGoaQgmv8D45oNUKx6DZMNZBCd';
const FROM = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const TO = 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM';
const TOKEN = 'TJgAny6Sy7zSZVucYpCf4ZhkCkHW1nhfrh';
const AMOUNT = '1500000';
const FEE_LIMIT = 30000000;
const VECTOR_FIELDS = { refBlockBytes: '0002', refBlockHash: '67746c15a15d3fc2', expiration: 1797674584123, timestamp: 1797631384253 };
const UNSIGNED_TX = '0ad3010a020002220867746c15a15d3fc240bb9085eea8345aae01081f12a9010a31747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e54726967676572536d617274436f6e747261637412740a1541c8599111f29c1e1e061265b4af93ea1f274ad78a1215415f8037985eebfefb1331e448a9b6ae5ecf6b6ead2244a9059cbb000000000000000000000000d9eb1101ba37f55c436cc668ed1ac18d23d6c663000000000000000000000000000000000000000000000000000000000016e36070bdb5b8d9a83490018087a70e';
const TXID = 'b4ad20b99cb382c0c00796fad0a75b6a2977c438e8dbd320f4c794be517716a2';
// TronWeb's signature of the vector with v as 0/1 (CWC's form)
const SIGNATURE = 'ba804758dc4a089536cd85016a1edc21195674209685cabf44e97896a956e4c97a11481694dc9e6ac7e05b9e7970b0f38eb47c1b934fce0eaf251bf1373dd86601';

// For the create-time quote: the same chain tip as the native send tests
const NOW = 1793950715968;
const TIP = { height: 0xd156, hash: '000000000000d156d46d1188196e3ee5' + '0'.repeat(32), time: 1793950713000 };
const REF_FIELDS = { refBlockBytes: 'd156', refBlockHash: 'd46d1188196e3ee5', expiration: 1793950773000, timestamp: NOW };
const PARAMS = { transactionFee: 1000, createAccountFee: 100000, createNewAccountFeeInSystemContract: 1000000, createNewAccountBandwidthRate: 1 };
const RESOURCES = { stakedNetRemaining: 0, freeNetRemaining: 0, publicNetRemaining: 0 };
const ENERGY = { energyUsed: 64285, energyPenalty: 0, stakedEnergyRemaining: 0, energyFee: 100, maxFeeLimit: 15000000000 };
// 64285 Energy + 20%, rounded up, x 100 sun
const QUOTED_FEE_LIMIT = 7714200;

const wallet = { chain: 'trx', network: 'livenet' } as any;
const tokenTxp = (extra = {}) => ({
  chain: 'trx', from: FROM, tokenAddress: TOKEN, feeLimit: FEE_LIMIT, outputs: [{ toAddress: TO, amount: AMOUNT }],
  ...VECTOR_FIELDS, getCurrentSignatures: () => [], ...extra
}) as any;
const rejects = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected a rejection');
};
// The bandwidth TRON charges a signed transfer: unsigned bytes + signature field + result allowance
const bandwidthOf = (tx: string) => tx.length / 2 + 67 + 64;

describe('Chain TRX TRC-20 send', function() {
  let clock;
  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });
  afterEach(() => clock.restore());

  describe('transaction', function() {
    it('should build exactly the bytes java-tron builds, with the signed fee limit', () => {
      ChainService.getBitcoreTx(tokenTxp(), { signed: false }).uncheckedSerialize().should.deep.equal([UNSIGNED_TX]);
    });

    it('should apply the owner signature and expose the txid', () => {
      const tx = ChainService.getBitcoreTx(tokenTxp(), { signed: false });
      ChainService.addSignaturesToBitcoreTx('trx', tx, [], [], [SIGNATURE], ACCOUNT_XPUB, undefined);
      tx.uncheckedSerialize().should.deep.equal([UNSIGNED_TX + '1241' + SIGNATURE]);
      tx.id.should.equal(TXID);
    });

    it('should accept a valid proposal and refuse one it cannot build or that has expired', () => {
      should.not.exist(ChainService.checkTx({} as any, tokenTxp()));
      for (const extra of [{ feeLimit: undefined }, { feeLimit: 0 }, { outputs: [] }, { payProUrl: 'https://example.invalid/i/1' }, { isTokenSwap: true },
        { multiSendContractAddress: TO }, { multisigContractAddress: TO }]) {
        should.exist(ChainService.checkTx({} as any, tokenTxp(extra)), JSON.stringify(extra));
      }
      clock.setSystemTime(VECTOR_FIELDS.expiration);
      ChainService.checkTx({} as any, tokenTxp()).message.should.match(/expired/i);
    });

    it('should keep building native transfers with the native codec', () => {
      const native = tokenTxp({ tokenAddress: undefined, feeLimit: undefined, outputs: [{ toAddress: TO, amount: 1500000 }] });
      Transactions.get({ chain: 'TRX' }).decode(ChainService.getBitcoreTx(native, { signed: false }).uncheckedSerialize()[0]).contractType.should.equal('TransferContract');
    });
  });

  describe('amount', function() {
    it('should accept exact token amounts up to a uint256, and keep native amounts to safe numbers', () => {
      for (const amount of ['1', AMOUNT, (2n ** 80n).toString(), (2n ** 256n - 1n).toString(), 2n ** 70n, 1500000]) {
        ChainService.checkValidTxAmount('trx', { amount }, { tokenAddress: TOKEN }).should.equal(true, String(amount));
      }
      for (const amount of [0, '0', '01', '-1', '1.5', '1e6', '', null, (2n ** 256n).toString(), 2 ** 53]) {
        ChainService.checkValidTxAmount('trx', { amount }, { tokenAddress: TOKEN }).should.equal(false, String(amount));
      }
      ChainService.checkValidTxAmount('trx', { amount: (2n ** 80n).toString() }, {}).should.equal(false);
      ChainService.checkValidTxAmount('trx', { amount: (2n ** 80n).toString() }).should.equal(false);
    });
  });

  describe('quote at creation', function() {
    const explorer = (energy: any = ENERGY) => ({
      getTrxChainParameters: sinon.stub().callsArgWith(0, null, PARAMS),
      getTrxResources: sinon.stub().callsArgWith(1, null, RESOURCES),
      getTrxTokenTransferEnergy: sinon.stub().callsFake((_opts, cb) => (energy instanceof Error ? cb(energy) : cb(null, energy)))
    });
    const serverWith = (bc: any) => ({
      walletId: 'w1',
      _getBlockchainExplorer: () => bc,
      _getBlockchainTip: (_c, _n, cb) => cb(null, TIP)
    }) as any;
    const opts = (extra = {}) => ({ tokenAddress: TOKEN, from: FROM, outputs: [{ toAddress: TO, amount: (2n ** 80n).toString() }], ...extra });

    it('should sign in a fee limit from the Energy quote, and set the fee to the most the transfer can burn', async () => {
      const bc = explorer();
      const fields = await ChainService.getTxCreateFields(serverWith(bc), wallet, opts());
      // Sized with the largest fee limit, so the bandwidth is never underestimated
      const sizing = Transactions.create({
        chain: 'TRXTRC20', from: FROM, recipients: [{ address: TO, amount: (2n ** 80n).toString() }], tokenAddress: TOKEN,
        feeLimit: ENERGY.maxFeeLimit, ...REF_FIELDS
      });
      fields.should.deep.equal({ ...REF_FIELDS, feeLimit: QUOTED_FEE_LIMIT, fee: QUOTED_FEE_LIMIT + bandwidthOf(sizing) * 1000 });
      bc.getTrxTokenTransferEnergy.firstCall.args[0].should.deep.equal({ tokenAddress: TOKEN, from: FROM, to: TO, amount: (2n ** 80n).toString() });
      bc.getTrxResources.firstCall.args[0].should.deep.equal({ from: FROM, to: undefined });
    });

    it('should give getFee that fee without asking the provider again', async () => {
      const bc = explorer();
      const server = serverWith(bc);
      const o: any = opts();
      Object.assign(o, await ChainService.getTxCreateFields(server, wallet, o));
      const calls = bc.getTrxTokenTransferEnergy.callCount;
      (await ChainService.getFee(server, wallet, o)).should.deep.equal({ fee: o.fee });
      bc.getTrxTokenTransferEnergy.callCount.should.equal(calls);
    });

    it('should leave native proposals without a fee limit', async () => {
      // A native quote also needs the recipient's activation state
      const bc = { ...explorer(), getTrxResources: sinon.stub().callsArgWith(1, null, { ...RESOURCES, recipientActivated: true }) };
      const fields = await ChainService.getTxCreateFields(serverWith(bc), wallet, opts({ tokenAddress: undefined, outputs: [{ toAddress: TO, amount: 1 }] }));
      // Its reference block, and its bandwidth fee and reserve; no fee limit
      fields.should.deep.include(REF_FIELDS);
      should.not.exist((fields as any).feeLimit);
      Object.keys(fields).sort().should.deep.equal([...Object.keys(REF_FIELDS), 'fee', 'feeReserve'].sort());
    });

    it('should refuse what it cannot quote: a transfer that would fail, too much Energy, no Energy provider', async () => {
      (await rejects(ChainService.getTxCreateFields(serverWith(explorer(new Error('TRX token call transfer(address,uint256) reverted'))), wallet, opts())))
        .message.should.match(/reverted/);
      (await rejects(ChainService.getTxCreateFields(serverWith(explorer({ ...ENERGY, maxFeeLimit: 6000000 })), wallet, opts())))
        .should.include({ code: 'TRC20_FEE_LIMIT_EXCEEDED' });
      const { getTrxTokenTransferEnergy, ...noEnergy } = explorer();
      (await rejects(ChainService.getTxCreateFields(serverWith(noEnergy), wallet, opts()))).should.include({ code: 'NOT_SUPPORTED' });
    });

    it('should refuse more than one recipient and send max for tokens', async () => {
      (await rejects(ChainService.getTxCreateFields(serverWith(explorer()), wallet, opts({ outputs: [{ toAddress: TO, amount: '1' }, { toAddress: TO, amount: '1' }] }))))
        .message.should.match(/one recipient/);
      (await rejects(ChainService.getTxCreateFields(serverWith(explorer()), wallet, opts({ sendMax: true })))).should.include({ code: 'NOT_SUPPORTED' });
      const err = await new Promise<any>(resolve => ChainService.getWalletSendMaxInfo(serverWith(explorer()), wallet, { tokenAddress: TOKEN }, resolve));
      err.should.include({ code: 'NOT_SUPPORTED' });
    });
  });

  describe('funds', function() {
    const FEE = 8059200;
    // getBalance answers by asset: the TRC-20 balance (exact strings) with tokenAddress, the TRX balance without
    const serverWith = (token: any, native: any) => {
      const getBalance = sinon.stub().callsFake((o, cb) => cb(null, o.tokenAddress ? token : native));
      return { server: { walletId: 'w1', getBalance } as any, getBalance };
    };
    const select = (server, txp = tokenTxp({ fee: FEE })) => new Promise<any>(resolve =>
      ChainService.selectTxInputs(server, { ...txp, getTotalAmountBigInt: () => BigInt(AMOUNT) }, wallet, {}, resolve));
    const tokenBalance = (total: string, available = total) => ({ totalAmount: total, availableAmount: available });
    const trxBalance = (total: number, available = total) => ({ totalAmount: total, availableAmount: available });

    it('should accept when the token balance covers the amount and the TRX balance covers the fee', async () => {
      const { server, getBalance } = serverWith(tokenBalance(AMOUNT), trxBalance(FEE));
      should.not.exist(await select(server));
      getBalance.args.map(a => a[0].tokenAddress).should.have.members([TOKEN, undefined]);
    });

    it('should refuse a funded token transfer whose fee the TRX balance cannot cover, before anything is signed', async () => {
      (await select(serverWith(tokenBalance((2n ** 80n).toString()), trxBalance(FEE - 1)).server)).should.include({ code: 'INSUFFICIENT_FUNDS_FOR_FEE' });
    });

    it('should refuse when the token balance is short, and report locked funds on either side', async () => {
      (await select(serverWith(tokenBalance('1499999'), trxBalance(FEE)).server)).should.include({ code: 'INSUFFICIENT_FUNDS' });
      (await select(serverWith(tokenBalance(AMOUNT, '1499999'), trxBalance(FEE)).server)).should.include({ code: 'LOCKED_FUNDS' });
      (await select(serverWith(tokenBalance(AMOUNT), trxBalance(FEE, FEE - 1)).server)).should.include({ code: 'LOCKED_FUNDS' });
    });
  });

  describe('reservations', function() {
    // As storage gives a pending proposal: its amount, and the same amount exactly in its outputs
    const pending = ({ amount, ...fields }: any) => ({ isExpired: () => false, amount, outputs: [{ toAddress: TO, amount }], ...fields });
    const balance = (opts: any, txps: any[], walletObj: any = { ...wallet }) => new Promise<any>((resolve, reject) => {
      const seen: any[] = [];
      const server = {
        walletId: 'w1',
        _getBlockchainExplorer: () => ({
          getBalance: (w, cb) => {
            seen.push(w.tokenAddress);
            cb(null, w.tokenAddress ? { balance: '9000000', confirmed: '9000000' } : { balance: 20000000, confirmed: 20000000 });
          }
        }),
        getPendingTxs: (o, cb) => cb(null, o.tokenAddress ? txps.filter(t => t.tokenAddress === o.tokenAddress) : txps),
        storage: { fetchAddressesPage: (_w, _o, cb) => cb(null, []) }
      } as any;
      ChainService.getWalletBalance(server, walletObj, opts, (err, res) => (err ? reject(err) : resolve({ res, seen })));
    });
    const txps = [
      pending({ tokenAddress: TOKEN, amount: (2n ** 80n).toString(), fee: 8059200 }),
      pending({ amount: 1000000, fee: 267000 })
    ];

    it('should hold only the fee of a token proposal in the TRX balance, and the whole native proposal as before', async () => {
      const { res } = await balance({}, txps);
      res.should.include({ totalAmount: 20000000, lockedAmount: 8059200 + 1267000, availableAmount: 20000000 - 9326200 });
    });

    it('should hold only that token\'s amounts in the token balance', async () => {
      const { res } = await balance({ tokenAddress: TOKEN }, [pending({ tokenAddress: TOKEN, amount: '5', fee: 8059200 }), pending({ amount: 1000000, fee: 267000 })]);
      res.should.include({ totalAmount: '9000000', lockedAmount: '5', availableAmount: '8999995' });
    });

    it('should hold exact amounts of stored proposals, past 2^53, read back as storage gives them', async () => {
      const big = (2n ** 80n + 3n).toString();
      const create = (fields: object) => TxProposal.create({
        walletId: 'w1', creatorId: 'c1', chain: 'trx', coin: 'trx', network: 'livenet', walletM: 1, walletN: 1, from: FROM,
        ...REF_FIELDS, expiration: NOW + 60000, ...fields
      } as any);
      const created = [
        create({ tokenAddress: TOKEN, feeLimit: QUOTED_FEE_LIMIT, fee: 8059200, outputs: [{ toAddress: TO, amount: big }] }),
        create({ tokenAddress: TOKEN, feeLimit: QUOTED_FEE_LIMIT, fee: 8059200, outputs: [{ toAddress: TO, amount: '7' }] }),
        create({ fee: 267000, outputs: [{ toAddress: TO, amount: 1000000 }] })
      ];
      // What storage keeps and fetchPendingTxs rebuilds
      const stored = created.map(txp => TxProposal.fromObj(JSON.parse(JSON.stringify(txp.toObject()))));
      stored[0].outputs[0].amount.should.equal(big);
      (await balance({ tokenAddress: TOKEN }, stored)).res.should.include({ lockedAmount: (2n ** 80n + 10n).toString() });
      (await balance({}, stored)).res.should.include({ lockedAmount: 8059200 * 2 + 1267000 });
    });

    it('should not leave a token on the wallet for a later native balance read', async () => {
      const w = { ...wallet };
      const first = await balance({ tokenAddress: TOKEN }, [], w);
      const second = await balance({}, [], w);
      first.seen.should.deep.equal([TOKEN]);
      second.seen.should.deep.equal([undefined]);
      second.res.totalAmount.should.equal(20000000);
    });
  });
});
