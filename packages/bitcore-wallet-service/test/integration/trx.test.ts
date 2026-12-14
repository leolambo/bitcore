'use strict';

import * as chai from 'chai';
import 'chai/register-should';
import util from 'util';
import sinon from 'sinon';
import config from '../../src/config';
import { WalletService } from '../../src/lib/server';
import * as TestData from '../testdata';
import helpers from './helpers';

const should = chai.should();

describe('TRX wallet service', function() {
  let blockchainExplorer;

  before(async function() {
    ({ blockchainExplorer } = await helpers.before());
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
    it('should say TRX fee levels are not supported', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      const err = await callErr(server, 'getFeeLevels', { chain: 'trx', network: 'livenet' });
      err.should.include({ code: 'NOT_SUPPORTED', message: 'TRX fee levels are not supported yet' });
    });

    it('should still return fee levels for other chains', async function() {
      helpers.stubFeeLevels({ 1: 40000, 2: 20000, 6: 18000, 24: 9000 });
      const { server } = await helpers.createAndJoinWallet(1, 1);
      const levels = await call(server, 'getFeeLevels', { chain: 'btc', network: 'livenet' });
      levels.length.should.be.above(0);
    });
  });

  describe('#getSendMaxInfo', function() {
    it('should say TRX send max is not supported', async function() {
      const { server } = await helpers.createAndJoinWallet(1, 1, { coin: 'trx' });
      const err = await callErr(server, 'getSendMaxInfo', {});
      err.should.include({ code: 'NOT_SUPPORTED', message: 'TRX transactions are not supported yet' });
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
});
