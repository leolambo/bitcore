'use strict';

import * as chai from 'chai';
import 'chai/register-should';
import util from 'util';
import sinon from 'sinon';
import config from '../../src/config';
import { Defaults } from '../../src/lib/common/defaults';
import { Deriver } from '@bitpay-labs/crypto-wallet-core';
import { Wallet } from '../../src/lib/model';
import { WalletService } from '../../src/lib/server';
import * as TestData from '../testdata';
import helpers from './helpers';

const should = chai.should();

describe('TRX wallet service', function() {
  let blockchainExplorer;
  let storage;

  before(async function() {
    ({ blockchainExplorer, storage } = await helpers.before());
  });

  beforeEach(async function() {
    await helpers.beforeEach();
  });

  afterEach(function() {
    sinon.restore();
  });

  after(async function() {
    await helpers.after();
  });

  const call = (server: WalletService, method: string, opts = {}) => util.promisify(server[method]).call(server, opts);
  const callErr = async (server: WalletService, method: string, opts = {}) => {
    try {
      await call(server, method, opts);
    } catch (err) {
      return err;
    }
    throw new Error(`${method} should have failed`);
  };
  // Simulates a deployment with no explorer for the wallet's chain. Stubbed rather than unset so
  // no chain falls back to its default public explorer URL.
  const withoutExplorer = (server: WalletService) => sinon.stub(server, '_getBlockchainExplorer').returns(undefined);

  describe('#getFeeLevels', function() {
    it('should price the single TRX level from the shared estimator and cache it', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      // The shared estimator samples nbBlocks 1..3 and caches only when every sample has a rate
      const estimate = helpers.stubFeeLevels({ 1: 1000000 }, true, 'trx');
      const levels = await call(server, 'getFeeLevels', { chain: 'trx', network: 'livenet' });
      levels.should.deep.equal([{ level: 'normal', feePerKb: 1000000, nbBlocks: 1 }]);
      estimate.firstCall.args[0].should.include({ chain: 'trx', network: 'livenet', nbBlocks: 1 });
      const calls = estimate.callCount;
      (await call(server, 'getFeeLevels', { chain: 'trx', network: 'livenet' })).should.deep.equal(levels);
      estimate.callCount.should.equal(calls);
    });

    it('should fail explicitly, without a default rate, when there is no current TRX rate', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      const outcomes = [
        () => delete blockchainExplorer.estimateFee, // explorer without a fee provider
        () => { blockchainExplorer.estimateFee = sinon.stub().callsArgWith(1, new Error('provider down')); },
        () => helpers.stubFeeLevels({}, false, 'trx') // provider answers with no rate
      ];
      for (const setup of outcomes) {
        setup();
        const err = await callErr(server, 'getFeeLevels', { chain: 'trx', network: 'livenet' });
        err.should.include({ code: 'FEE_RATE_UNAVAILABLE' });
      }
      // Nothing was cached, so a later answer is used as soon as the provider has one
      helpers.stubFeeLevels({ 1: 1000000 }, false, 'trx');
      (await call(server, 'getFeeLevels', { chain: 'trx', network: 'livenet' }))[0].feePerKb.should.equal(1000000);
    });

    it('should still return fee levels for other chains', async function() {
      helpers.stubFeeLevels({ 1: 40000, 2: 20000, 6: 18000, 24: 9000 });
      const { server } = await helpers.createAndJoinWallet(1, 1);
      const levels = await call(server, 'getFeeLevels', { chain: 'btc', network: 'livenet' });
      levels.length.should.be.above(0);
    });
  });

  describe('#createTx', function() {
    it('should ask for a receive address instead of crashing when the wallet has none', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      const err = await callErr(server, 'createTx', { outputs: [{ toAddress: 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM', amount: 1 }] });
      err.message.should.match(/receive address/);
    });
  });

  describe('#_getBlockchainTip', function() {
    const tip = (server: WalletService, chain = 'trx', network = 'livenet') =>
      util.promisify(server._getBlockchainTip).call(server, chain, network);

    it('should return the block time with height and hash, and cache all three', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      blockchainExplorer.getBlockchainHeight = sinon.stub().callsArgWith(0, null, 53590, 'ab'.repeat(32), 1793950713000);
      (await tip(server)).should.deep.equal({ height: 53590, hash: 'ab'.repeat(32), time: 1793950713000 });
      (await tip(server)).should.deep.equal({ height: 53590, hash: 'ab'.repeat(32), time: 1793950713000, cached: true });
      blockchainExplorer.getBlockchainHeight.callCount.should.equal(1);
    });

    it('should keep _getBlockchainHeight answering height and hash from the same cache', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1);
      blockchainExplorer.getBlockchainHeight = sinon.stub().callsArgWith(0, null, 1000, 'hash');
      const [height, hash] = await new Promise<any[]>((resolve, reject) =>
        server._getBlockchainHeight('btc', 'livenet', (err, ...res) => (err ? reject(err) : resolve(res))));
      height.should.equal(1000);
      hash.should.equal('hash');
      (await tip(server, 'btc')).should.deep.equal({ height: 1000, hash: 'hash', time: undefined, cached: true });
      blockchainExplorer.getBlockchainHeight.callCount.should.equal(1);
    });

    it('should refetch the TRX tip once its short cache time has passed', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      try {
        blockchainExplorer.getBlockchainHeight = sinon.stub().callsArgWith(0, null, 53590, 'ab'.repeat(32), 1793950713000);
        await tip(server);
        clock.tick(Defaults.BLOCKHEIGHT_CACHE_TIME.trx + 1);
        await tip(server);
        blockchainExplorer.getBlockchainHeight.callCount.should.equal(2);
      } finally {
        clock.restore();
      }
    });
  });

  describe('#getSendMaxInfo', function() {
    it('should fail closed on TRX send max without a TRX provider', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      const err = await callErr(server, 'getSendMaxInfo', {});
      err.should.include({ code: 'NOT_SUPPORTED' });
      err.message.should.match(/no TRX provider/);
    });

    it('should still answer for other chains', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1);
      helpers.stubFeeLevels({ 1: 40000, 2: 20000, 6: 18000, 24: 9000 });
      const info = await call(server, 'getSendMaxInfo', { feePerKb: 10000 });
      info.should.have.property('amount');
    });
  });

  describe('#getBalance and #getStatus without a TRX explorer', function() {
    it('should return NOT_SUPPORTED from getBalance', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      withoutExplorer(server);
      const err = await callErr(server, 'getBalance', {});
      err.should.include({ code: 'NOT_SUPPORTED', message: 'TRX balance is unavailable: no TRX explorer is configured' });
    });

    it('should return NOT_SUPPORTED from getStatus', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      withoutExplorer(server);
      const err = await callErr(server, 'getStatus', {});
      err.should.include({ code: 'NOT_SUPPORTED', message: 'TRX balance is unavailable: no TRX explorer is configured' });
    });

    it('should keep the existing error for other chains without an explorer', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1);
      withoutExplorer(server);
      const err = await callErr(server, 'getBalance', {});
      should.not.exist(err.code);
      err.message.should.equal('Could not get blockchain explorer instance');
    });

    it('should not add an explorer lookup before syncWallet for other chains', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1);
      const sync = sinon.spy(server, 'syncWallet');
      const lookup = sinon.spy(server, '_getBlockchainExplorer');
      await call(server, 'getBalance', {});
      lookup.firstCall.calledAfter(sync.firstCall).should.equal(true);
    });

    it('should pass a configured explorer failure through unchanged', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      const outage = new Error('explorer down');
      blockchainExplorer.getBalance = sinon.stub().callsArgWith(1, outage);
      const err = await callErr(server, 'getBalance', {});
      should.equal(err, outage);
    });
  });

  describe('#getBalance byAddress', function() {
    let allowRegtest;
    beforeEach(function() {
      allowRegtest = config.allowRegtest;
      config.allowRegtest = true;
    });
    afterEach(function() {
      config.allowRegtest = allowRegtest;
    });

    // helpers.createAndJoinWallet only picks a testnet xpub for 'testnet', so join regtest by hand
    const createTrxWallet = async (network: string) => {
      const creator = new WalletService();
      const walletId = await call(creator, 'createWallet', { name: 'trx', m: 1, n: 1, pubKey: TestData.keyPair.pub, coin: 'trx', network });
      const copayer = TestData.copayers[0];
      const { copayerId } = await call(creator, 'joinWallet', helpers.getSignedCopayerOpts({
        walletId,
        coin: 'trx',
        name: 'copayer 1',
        xPubKey: network === 'livenet' ? copayer.xPubKey_44H_0H_0H : copayer.xPubKey_44H_0H_0HtSAME,
        requestPubKey: copayer.pubKey_1H_0
      }));
      return helpers.getAuthServer(copayerId);
    };

    for (const network of ['livenet', 'testnet', 'regtest']) {
      it(`should report the plain ${network} address`, async function() {
        const server = await createTrxWallet(network);
        const address = await call(server, 'createAddress', {});
        address.address.should.match(/^T[1-9A-HJ-NP-Za-km-z]{33}$/);
        blockchainExplorer.getBalance = sinon.stub().callsArgWith(1, null, { unconfirmed: 0, confirmed: 5, balance: 5 });

        const balance = await call(server, 'getBalance', {});
        balance.byAddress.should.deep.equal([{ address: address.address, path: 'm/0/0', amount: 5 }]);

        const [stored] = await call(server, 'getAddresses', {});
        stored.address.should.equal(address.address);
      });
    }
  });
  describe('Nile testnet naming', function() {
    const copayer = TestData.copayers[0];
    const LOCAL_EXPLORER = 'http://127.0.0.1:9';
    let allowRegtest;
    beforeEach(function() {
      allowRegtest = config.allowRegtest;
      config.allowRegtest = true;
    });
    afterEach(function() {
      config.allowRegtest = allowRegtest;
    });

    const createTrxWallet = async (network: string) => {
      const creator = new WalletService();
      const walletId = await call(creator, 'createWallet', { name: 'trx', m: 1, n: 1, pubKey: TestData.keyPair.pub, coin: 'trx', network });
      const { copayerId } = await call(creator, 'joinWallet', helpers.getSignedCopayerOpts({
        walletId,
        coin: 'trx',
        name: 'copayer 1',
        xPubKey: network === 'livenet' ? copayer.xPubKey_44H_0H_0H : copayer.xPubKey_44H_0H_0HtSAME,
        requestPubKey: copayer.pubKey_1H_0
      }));
      return helpers.getAuthServer(copayerId);
    };

    it('should store the generic testnet name as nile', async function() {
      const server = await createTrxWallet('testnet');
      const wallet = await call(server, 'getWallet', {});
      wallet.network.should.equal('nile');
    });

    it('should accept nile directly', async function() {
      const server = await createTrxWallet('nile');
      const wallet = await call(server, 'getWallet', {});
      wallet.network.should.equal('nile');
    });

    it('should keep regtest separate from nile', async function() {
      const server = await createTrxWallet('regtest');
      const wallet = await call(server, 'getWallet', {});
      wallet.network.should.equal('regtest');
    });

    it('should derive the receive address from the testnet xpub and store it with the nile suffix', async function() {
      const server = await createTrxWallet('testnet');
      const address = await call(server, 'createAddress', {});
      address.address.should.equal(Deriver.deriveAddress('TRX', 'testnet', copayer.xPubKey_44H_0H_0HtSAME, 0, false));
      address.network.should.equal('nile');
      const stored = await storage.db.collection('addresses').findOne({ walletId: server.walletId });
      stored.address.should.equal(address.address + ':nile');
    });

    it('should derive the same BE auth keys as the generic testnet name', async function() {
      const server = await createTrxWallet('livenet');
      const stored = (await call(server, 'getWallet', {})).toObject();
      const base = (network: string) => Wallet.fromObj({ ...stored, network, beAuthPrivateKey2: undefined, beAuthPublicKey2: undefined });
      const nile = base('nile');
      const generic = base('testnet');
      nile.updateBEKeys();
      generic.updateBEKeys();
      nile.beAuthPrivateKey2.should.equal(generic.beAuthPrivateKey2);
    });

    it('should route and authenticate explorer registration on the configured nile explorer', async function() {
      const server = await createTrxWallet('testnet');
      server.blockchainExplorer = undefined;
      server.blockchainExplorerOpts = { trx: { nile: { url: LOCAL_EXPLORER } } };
      const wallet = await call(server, 'getWallet', {});
      const bc = server._getBlockchainExplorer(wallet.chain, wallet.network);
      bc.network.should.equal('nile');
      bc.baseUrl.should.equal(LOCAL_EXPLORER + '/api/TRX/nile');

      const calls = [];
      bc.Client = class {
        opts;
        constructor(opts) { this.opts = opts; }
        register(args) { calls.push({ ...this.opts, ...args }); return Promise.resolve(); }
      };
      wallet.updateBEKeys();
      await util.promisify(bc.register).call(bc, wallet);
      calls.should.have.length(1);
      calls[0].baseUrl.should.equal(LOCAL_EXPLORER + '/api/TRX/nile');
      calls[0].authKey.toString().should.equal(wallet.beAuthPrivateKey2);
      calls[0].payload.should.deep.equal({ name: wallet.id, pubKey: wallet.beAuthPublicKey2 });
    });

    it('should not fall back to a public TRX explorer', async function() {
      const server = await createTrxWallet('testnet');
      server.blockchainExplorer = undefined;
      server.blockchainExplorerOpts = {};
      should.not.exist(server._getBlockchainExplorer('trx', 'testnet'));
      should.not.exist(server._getBlockchainExplorer('trx', 'livenet'));
    });

    it('should estimate nile fee levels under nile for the testnet alias too', async function() {
      const server = await createTrxWallet('testnet');
      const estimate = helpers.stubFeeLevels({ 1: 1000000 }, false, 'trx');
      for (const network of ['nile', 'testnet']) {
        (await call(server, 'getFeeLevels', { chain: 'trx', network }))[0].feePerKb.should.equal(1000000);
      }
      estimate.args.every(([opts]) => opts.network === 'nile').should.equal(true);
    });
  });
  // TRC-20 amounts are exact strings of base units end to end, including through the history cache in Mongo
  describe('TRC-20 exact amounts', function() {
    // A public mainnet contract address used only as a string; nothing is fetched
    const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
    const BIG = (2n ** 80n + 3n).toString();
    const HEIGHT = 1000;
    let server: WalletService;
    let address: string;

    beforeEach(async function() {
      ({ server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' }));
      address = (await call(server, 'createAddress', {})).address;
      blockchainExplorer.getBlockchainHeight = sinon.stub().callsArgWith(0, null, HEIGHT, 'hash');
    });

    it('should give token balances as exact strings, and native balances as numbers still', async function() {
      blockchainExplorer.getBalance = sinon.stub().callsFake((wallet, cb) => cb(null, wallet.tokenAddress === TOKEN
        ? { balance: BIG, confirmed: BIG, unconfirmed: '0' }
        : { balance: 5000000, confirmed: 5000000, unconfirmed: 0 }));
      const token = await call(server, 'getBalance', { tokenAddress: TOKEN });
      token.should.deep.include({ totalAmount: BIG, availableAmount: BIG, lockedAmount: '0' });
      token.byAddress.should.deep.equal([{ address, path: 'm/0/0', amount: BIG }]);
      (await call(server, 'getStatus', { tokenAddress: TOKEN })).balance.totalAmount.should.equal(BIG);
      const native = await call(server, 'getBalance', {});
      native.should.deep.include({ totalAmount: 5000000, availableAmount: 5000000, lockedAmount: 0 });
    });

    it('should keep token history amounts exact through the history cache, with TRX fees as numbers', async function() {
      // Lines as V8.getTransactions parses them from bitcore-node, deep enough to be cached
      const lines = [
        { txid: 'a'.repeat(64), chain: 'TRX', network: 'livenet', height: 900, blockTime: new Date(1_700_000_000_000).toISOString(), category: 'receive', satoshis: BIG, fee: 345000, from: 'TKcEU8ekq2ZoFzLSGFYCUY6aocJBX9X31b', address, tokenAddress: TOKEN },
        { txid: 'b'.repeat(64), chain: 'TRX', network: 'livenet', height: 899, blockTime: new Date(1_699_999_997_000).toISOString(), category: 'send', satoshis: '-9007199254740993', fee: 7, from: address, address: 'TKcEU8ekq2ZoFzLSGFYCUY6aocJBX9X31b', tokenAddress: TOKEN }
      ];
      const getTransactions = sinon.stub().callsFake((wallet, _startBlock, cb) => cb(null, wallet.tokenAddress === TOKEN ? lines.map(l => ({ ...l })) : []));
      blockchainExplorer.getTransactions = getTransactions;
      const history = () => new Promise<{ txs: any[]; fromCache: boolean }>((resolve, reject) =>
        server.getTxHistory({ tokenAddress: TOKEN }, (err, txs, fromCache) => (err ? reject(err) : resolve({ txs, fromCache }))));
      const summary = (txs: any[]) => txs.map(t => [t.txid[0], t.action, t.amount, t.fees, t.outputs.map(o => o.amount)]);
      const expected = [['a', 'received', BIG, 345000, [BIG]], ['b', 'sent', '9007199254740993', 7, ['9007199254740993']]];

      const first = await history();
      first.fromCache.should.equal(false);
      summary(first.txs).should.deep.equal(expected);
      const second = await history();
      second.fromCache.should.equal(true);
      summary(second.txs).should.deep.equal(expected);
      // The native history is cached apart and has none of it
      (await call(server, 'getTxHistory', {})).should.deep.equal([]);
    });
  });
});
