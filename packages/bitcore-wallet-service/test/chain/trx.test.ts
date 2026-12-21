'use strict';

import * as chai from 'chai';
import 'chai/register-should';
import { ChainService } from '../../src/lib/chain';
import { Common } from '../../src/lib/common';
import { Address } from '../../src/lib/model/address';

const should = chai.should();
const { Constants, Defaults, Utils } = Common;

// xpub at m/44'/195'/0' for the public BIP39 test mnemonic "abandon ... about".
const TRX_ACCOUNT_XPUB = 'xpub6D1AabNHCupeiLM65ZR9UStMhJ1vCpyV4XbZdyhMZBiJXALQtmn9p42VTQckoHVn8WNqS7dqnJokZHAHcHGoaQgmv8D45oNUKx6DZMNZBCd';
const TRX_ADDRESS_0_0 = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';

describe('Chain TRX', function() {
  it('should be registered as a single-address, non-UTXO chain', () => {
    Utils.checkValueInCollection('trx', Constants.CHAINS).should.equal(true);
    Utils.checkValueInCollection('livenet', Constants.NETWORKS.trx).should.equal(true);
    ChainService.isUTXOChain('trx').should.equal(false);
    ChainService.isSingleAddress('trx').should.equal(true);
  });

  it('should not claim multisig or threshold-signature support', () => {
    ChainService.supportsMultisig('trx').should.equal(false);
    ChainService.supportsThresholdsig('trx').should.equal(false);
  });

  it('should derive the receive address from the account xpub', () => {
    const address = Address.derive(
      'wallet-id',
      Constants.SCRIPT_TYPES.P2PKH,
      [{ xPubKey: TRX_ACCOUNT_XPUB }],
      'm/0/0',
      1,
      'trx',
      'livenet',
      false,
      'trx'
    );
    address.address.should.equal(TRX_ADDRESS_0_0);
  });

  it('should validate addresses through crypto-wallet-core', () => {
    const wallet = { chain: 'trx', network: 'livenet' } as any;
    should.not.exist(ChainService.validateAddress(wallet, TRX_ADDRESS_0_0, { from: TRX_ADDRESS_0_0 }));
    (() => ChainService.validateAddress(wallet, '0x928c9af0651632157ef27a2cf17ca72c575a4d21', { from: TRX_ADDRESS_0_0 }))
      .should.throw(/Invalid address/i);
  });

  it('should use the shared fee level estimator with one level and no made-up default rate', () => {
    Defaults.FEE_LEVELS.trx.should.deep.equal([{ name: 'normal', nbBlocks: 1 }]);
    should.not.exist((ChainService as any).hasChainFeeLevels);
    should.not.exist((ChainService as any).getChainFeeLevels);
    should.not.exist((ChainService.get('trx') as any).getChainFeeLevels);
  });

  it('should cache the TRX chain tip for less than a transaction stays valid', () => {
    Defaults.BLOCKHEIGHT_CACHE_TIME.trx.should.be.a('number').and.be.below(Defaults.TRX_TX_EXPIRATION_MS);
  });

  it('should refuse to quote fees without a TRX provider', async () => {
    let err;
    try {
      await ChainService.getFee({ _getBlockchainExplorer: () => undefined } as any, { chain: 'trx' } as any, {});
    } catch (e) {
      err = e;
    }
    should.exist(err);
    err.code.should.equal('NOT_SUPPORTED');
    should.exist(ChainService.checkTx({} as any, { chain: 'trx' } as any));
  });

  it('should say balance is unavailable when no TRX explorer is configured', function(done) {
    const server = { walletId: '1', _getBlockchainExplorer: () => undefined };
    ChainService.getWalletBalance(server as any, { chain: 'trx', network: 'livenet' } as any, {}, (err, balance) => {
      should.exist(err);
      err.code.should.equal('NOT_SUPPORTED');
      err.message.should.match(/no TRX explorer is configured/);
      should.not.exist(balance);
      done();
    });
  });

  it('should pass explorer failures through unchanged', function(done) {
    const outage = new Error('explorer down');
    const server = { walletId: '1', _getBlockchainExplorer: () => ({ getBalance: (_w, cb) => cb(outage) }) };
    ChainService.getWalletBalance(server as any, { chain: 'trx', network: 'livenet' } as any, {}, err => {
      should.equal(err, outage);
      done();
    });
  });

  it('should report the explorer balance, with nothing locked when nothing is pending', function(done) {
    const server = {
      walletId: '1',
      _getBlockchainExplorer: () => ({
        getBalance: (_wallet, cb) => cb(null, { balance: 7000000, confirmed: 6000000, unconfirmed: 1000000 })
      }),
      getPendingTxs: (_opts, cb) => cb(null, []),
      storage: { fetchAddressesPage: (_walletId, _opts, cb) => cb(null, [{ address: TRX_ADDRESS_0_0 }]) }
    };
    const wallet = { chain: 'trx', network: 'livenet' };

    ChainService.getWalletBalance(server as any, wallet as any, {}, (err, balance) => {
      should.not.exist(err);
      balance.should.deep.equal({
        totalAmount: 7000000,
        totalConfirmedAmount: 6000000,
        lockedAmount: 0,
        lockedConfirmedAmount: 0,
        availableAmount: 7000000,
        availableConfirmedAmount: 6000000,
        byAddress: [{ address: TRX_ADDRESS_0_0, path: undefined, amount: 7000000 }]
      });
      done();
    });
  });
  describe('TRC-20 balance', function() {
    // A public mainnet contract address used only as a string; nothing is fetched
    const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
    const pending = (fields: object) => ({ isExpired: () => false, ...fields });
    const serverWith = (bcBalance: any, txps: any[], seen: { wallet?: any; pendingOpts?: any }) => ({
      walletId: '1',
      _getBlockchainExplorer: () => ({
        getBalance: (wallet, cb) => {
          seen.wallet = { ...wallet };
          cb(null, bcBalance);
        }
      }),
      getPendingTxs: (opts, cb) => {
        seen.pendingOpts = opts;
        cb(null, txps);
      },
      storage: { fetchAddressesPage: (_walletId, _opts, cb) => cb(null, [{ address: TRX_ADDRESS_0_0 }]) }
    });

    it('asks the explorer for the token balance, and locks only that token\'s pending amounts, not TRX fees', function(done) {
      const seen: any = {};
      const txps = [
        pending({ tokenAddress: TOKEN, amount: 1500000, fee: 900000 }),
        pending({ amount: 2000000, fee: 100000 })
      ];
      // bitcore-node gives token balances as exact strings of base units
      const server = serverWith({ balance: '9000000', confirmed: '9000000', unconfirmed: '0' }, txps, seen);
      ChainService.getWalletBalance(server as any, { chain: 'trx', network: 'livenet' } as any, { tokenAddress: TOKEN }, (err, balance) => {
        should.not.exist(err);
        seen.wallet.tokenAddress.should.equal(TOKEN);
        seen.pendingOpts.should.deep.equal({ tokenAddress: TOKEN });
        balance.should.deep.equal({
          totalAmount: '9000000',
          totalConfirmedAmount: '9000000',
          lockedAmount: '1500000',
          lockedConfirmedAmount: '1500000',
          availableAmount: '7500000',
          availableConfirmedAmount: '7500000',
          byAddress: [{ address: TRX_ADDRESS_0_0, path: undefined, amount: '9000000' }]
        });
        done();
      });
    });

    it('keeps token amounts past 2^53 exact, as strings of base units', function(done) {
      const total = 2n ** 70n + 5n;
      const txps = [pending({ tokenAddress: TOKEN, amount: '9007199254740993' }), pending({ tokenAddress: TOKEN, amount: 2 })];
      const server = serverWith({ balance: total.toString(), confirmed: (total - 1n).toString(), unconfirmed: '1' }, txps, {});
      ChainService.getWalletBalance(server as any, { chain: 'trx', network: 'livenet' } as any, { tokenAddress: TOKEN }, (err, balance) => {
        should.not.exist(err);
        const locked = 9007199254740995n;
        balance.should.deep.include({
          totalAmount: total.toString(),
          totalConfirmedAmount: (total - 1n).toString(),
          lockedAmount: locked.toString(),
          availableAmount: (total - locked).toString(),
          availableConfirmedAmount: (total - 1n - locked).toString()
        });
        done();
      });
    });

    for (const bad of ['1.5', 1.5, 'abc', '', undefined, 2 ** 53]) {
      it(`refuses a token balance of ${JSON.stringify(bad)} rather than guess, in the token's own units`, function(done) {
        const server = serverWith({ balance: bad, confirmed: '1', unconfirmed: '0' }, [], {});
        ChainService.getWalletBalance(server as any, { chain: 'trx', network: 'livenet' } as any, { tokenAddress: TOKEN }, err => {
          should.exist(err);
          err.message.should.match(/not an exact whole number of token units/);
          done();
        });
      });
    }

    it('leaves the native balance as it was: every pending amount and fee locked', function(done) {
      const seen: any = {};
      const server = serverWith({ balance: 9000000, confirmed: 9000000, unconfirmed: 0 }, [pending({ amount: 2000000, fee: 100000 })], seen);
      ChainService.getWalletBalance(server as any, { chain: 'trx', network: 'livenet' } as any, {}, (err, balance) => {
        should.not.exist(err);
        should.not.exist(seen.wallet.tokenAddress);
        seen.pendingOpts.should.deep.equal({});
        balance.lockedAmount.should.equal(2100000);
        done();
      });
    });
  });
});
