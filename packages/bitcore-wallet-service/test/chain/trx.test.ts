'use strict';

import * as chai from 'chai';
import 'chai/register-should';
import { ChainService } from '../../src/lib/chain';
import { Common } from '../../src/lib/common';
import { Address } from '../../src/lib/model/address';

const should = chai.should();
const { Constants, Utils } = Common;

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

  it('should not offer transaction proposals while other chains still do', () => {
    ChainService.supportsTxProposals('trx').should.equal(false);
    ChainService.supportsTxProposals('btc').should.equal(true);
    ChainService.supportsTxProposals('xrp').should.equal(true);
  });

  it('should refuse to build transactions', async () => {
    let err;
    try {
      await ChainService.getFee({} as any, { chain: 'trx' } as any, {});
    } catch (e) {
      err = e;
    }
    should.exist(err);
    err.message.should.match(/not supported/i);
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

  it('should report the explorer balance read-only, with nothing locked', function(done) {
    const server = {
      walletId: '1',
      _getBlockchainExplorer: () => ({
        getBalance: (_wallet, cb) => cb(null, { balance: 7000000, confirmed: 6000000, unconfirmed: 1000000 })
      }),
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
});
