'use strict';

import * as chai from 'chai';
import 'chai/register-should';
import sinon from 'sinon';
import Client from '../src';
import * as TrxChain from '../src/lib/chain/trx';
import { Utils } from '../src/lib/common';
import log from '../src/lib/log';
import { Verifier } from '../src/lib/verifier';

const should = chai.should();
const Key = Client.Key;

/*
 * A TRC-20 transfer proposal as BWS creates it. Bytes and txid are the java-tron golden vector of
 * crypto-wallet-core/test/trx-trc20-transactions.test.ts (SMALL), built by /wallet/triggersmartcontract on a
 * private TronBox and never broadcast. The key is the public BIP39 test mnemonic (never real funds); its
 * m/44'/195'/0'/0/0 address is FROM. SIGNATURE is TronWeb's signature of the vector, with v as 0/1.
 */
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const ROOT_PATH = "m/44'/195'/0'";
const FROM = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const TO = 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM';
const TOKEN = 'TJgAny6Sy7zSZVucYpCf4ZhkCkHW1nhfrh';
const UNSIGNED_TX = '0ad3010a020002220867746c15a15d3fc240bb9085eea8345aae01081f12a9010a31747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e54726967676572536d617274436f6e747261637412740a1541c8599111f29c1e1e061265b4af93ea1f274ad78a1215415f8037985eebfefb1331e448a9b6ae5ecf6b6ead2244a9059cbb000000000000000000000000d9eb1101ba37f55c436cc668ed1ac18d23d6c663000000000000000000000000000000000000000000000000000000000016e36070bdb5b8d9a83490018087a70e';
const SIGNATURE = 'ba804758dc4a089536cd85016a1edc21195674209685cabf44e97896a956e4c97a11481694dc9e6ac7e05b9e7970b0f38eb47c1b934fce0eaf251bf1373dd86601';
const FEE_LIMIT = 30000000;

const txp = (extra = {}) => ({
  id: 'txp-1',
  chain: 'trx',
  coin: 'trx',
  network: 'livenet',
  from: FROM,
  tokenAddress: TOKEN,
  feeLimit: FEE_LIMIT,
  // the most it can burn: fee limit plus the whole bandwidth
  fee: FEE_LIMIT + 345000,
  outputs: [{ toAddress: TO, amount: '1500000' }],
  amount: '1500000',
  refBlockBytes: '0002',
  refBlockHash: '67746c15a15d3fc2',
  expiration: 1797674584123,
  timestamp: 1797631384253,
  ...extra
});

describe('TRX TRC-20 proposals', function() {
  let key, credentials, sandbox;
  beforeEach(function() {
    sandbox = sinon.createSandbox();
    sandbox.stub(log, 'warn');
    key = new Key({ seedType: 'mnemonic', seedData: MNEMONIC });
    credentials = key.createCredentials(null, { chain: 'trx', coin: 'trx', network: 'livenet', account: 0, n: 1 });
  });
  afterEach(() => sandbox.restore());

  it('should build exactly the bytes java-tron builds, as BWS does', function() {
    Utils.buildTx(txp()).uncheckedSerialize().should.deep.equal([UNSIGNED_TX]);
  });

  it('should sign them with the wallet key as TronWeb does', async function() {
    (await key.sign(ROOT_PATH, txp())).should.deep.equal([SIGNATURE]);
  });

  // Through the verifier's per-chain dispatch, as checkTxProposal reaches it
  const check = (proposal: object, chain = 'trx') => Verifier.checkProposalAddresses(credentials, chain, proposal);
  const nativeTxp = (extra = {}) => txp({ tokenAddress: undefined, feeLimit: undefined, outputs: [{ toAddress: TO, amount: 1500000 }], amount: 1500000, fee: 267000, ...extra });

  it('should accept the transfer it builds from this wallet', function() {
    check(txp()).should.equal(true);
  });

  const refused: Array<[string, object]> = [
    ['a transfer from another account', { from: TO }],
    ['a fee that does not cover the fee limit it signs', { fee: FEE_LIMIT - 1 }],
    ['no fee limit', { feeLimit: undefined }],
    ['a payment protocol proposal, which would build a native transfer', { payProUrl: 'https://example.invalid/i/1' }],
    ['a token swap, which would build a native transfer', { isTokenSwap: true }],
    ['a multisend proposal, which BWC builds another way', { multiSendContractAddress: TO }],
    ['a multisig proposal, which BWC builds another way', { multisigContractAddress: TO }],
    ['more than one output', { outputs: [{ toAddress: TO, amount: '1' }, { toAddress: TO, amount: '1' }] }],
    ['a change address', { changeAddress: { address: FROM } }]
  ];
  for (const [name, extra] of refused) {
    it(`should refuse ${name}`, function() {
      check(txp(extra)).should.equal(false);
    });
  }

  it('should keep verifying native transfers as before', function() {
    check(nativeTxp()).should.equal(true);
    should.exist(credentials.xPubKey);
  });

  const nativeRefused: Array<[string, object]> = [
    ['a native transfer from another account', { from: TO }],
    ['a native transfer with more than one output', { outputs: [{ toAddress: TO, amount: 1 }, { toAddress: TO, amount: 1 }] }],
    ['a native transfer with an escrow address', { escrowAddress: { address: FROM } }],
    ['a native transfer whose amount does not encode', { outputs: [{ toAddress: TO, amount: 2 ** 53 }], amount: 2 ** 53 }]
  ];
  for (const [name, extra] of nativeRefused) {
    it(`should refuse ${name}`, function() {
      check(nativeTxp(extra)).should.equal(false);
    });
  }

  it('should give the same answer from the TRX chain module as from the verifier dispatch', function() {
    const cases = [txp(), nativeTxp(), ...refused.map(([, extra]) => txp(extra)), ...nativeRefused.map(([, extra]) => nativeTxp(extra))];
    cases.map(c => TrxChain.checkTronTransfer(credentials, c)).should.deep.equal(cases.map(c => check(c)));
  });
});
