'use strict';

import * as chai from 'chai';
import 'chai/register-should';
import sinon from 'sinon';
import * as CWC from '@bitpay-labs/crypto-wallet-core';
import BWS from '@bitpay-labs/bitcore-wallet-service';
import log from '../src/lib/log';
import Client from '../src';
import { Utils } from '../src/lib/common';
import { Verifier } from '../src/lib/verifier';
import { helpers, blockchainExplorerMock } from './helpers';

const should = chai.should();
const Key = Client.Key;
const ExpressApp = BWS.ExpressApp;
const Storage = BWS.Storage;

// Public BIP39 test mnemonic (never real funds); its m/44'/195'/0'/0/0 address is FROM.
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const ROOT_PATH = "m/44'/195'/0'";
const FROM = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const TO = 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM';
const AMOUNT = 1500000;

// Injected inputs chosen so the proposal reproduces the synthetic fixture in
// crypto-wallet-core/test/trx-transactions.test.ts, which an independent implementation produced.
const NOW = 1793950715968; // creation timestamp
// The chain tip as the explorer height lookup reports it (height, hash, block time in ms)
const TIP = {
  height: 0xd156, // ref_block_bytes = height bytes [6, 8) = d156
  hash: '000000000000d156d46d1188196e3ee5' + '0'.repeat(32), // ref_block_hash = block id bytes [8, 16)
  time: 1793950713000 // + 60s default = expiration 1793950773000
};
const FEE_RATE = 1000000; // the explorer's bandwidth burn rate, sun per kB
const EXPIRATION = 1793950773000;
const UNSIGNED_TX = '0a85010a02d1562208d46d1188196e3ee54088deb1fe9a345a67080112630a2d747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e5472616e73666572436f6e747261637412320a1541c8599111f29c1e1e061265b4af93ea1f274ad78a121541d9eb1101ba37f55c436cc668ed1ac18d23d6c66318e0c65b70c0a0aefe9a34';
const SIGNATURE = '7b23fe2454e8ad5a37d236105b4d58cd400dcc0886beb64cd514e27861a958bb4a606d5e3fb63e0f019ce1fefa2e0dc0750152f04c6e796378111ab7e46f5d7101';
const SIGNED_TX = UNSIGNED_TX + '1241' + SIGNATURE;
const TXID = '3c7e8aeba5df9482c6c08928a61a669981f496bacec40ca65d997a8d5062784a';
// Activated recipient, no usable staked or free bandwidth: (203 signed bytes + 64) * 1000 sun
const CHAIN_PARAMETERS = {
  transactionFee: 1000,
  createAccountFee: 100000,
  createNewAccountFeeInSystemContract: 1000000,
  createNewAccountBandwidthRate: 1
};
const RESOURCES = {
  stakedNetRemaining: 0,
  freeNetRemaining: 0,
  publicNetRemaining: 0,
  recipientActivated: true
};
const FEE = 267000;
const BALANCE = 10000000;

describe('TRX native send', function() {
  let app, storage, db, dbConnection, sandbox, clock, balance;
  this.timeout(Math.max(this['_timeout'], 20000));

  before(function(done) {
    helpers.newDb('', (err, database, connection) => {
      dbConnection = connection;
      db = database;
      storage = new Storage({ db });
      return done(err);
    });
  });

  after(function(done) {
    dbConnection.close(done);
  });

  beforeEach(async function() {
    await db.dropDatabase();
    Storage.createIndexes(db);
    await helpers.finishIndexCreation(db);
  });

  beforeEach(function(done) {
    const expressApp = new ExpressApp();
    expressApp.start(
      { ignoreRateLimiter: true, storage, blockchainExplorer: blockchainExplorerMock, disableLogs: true, doNotCheckV8: true },
      () => {
        app = expressApp.app;
        blockchainExplorerMock.reset();
        blockchainExplorerMock.lastBroadcasted = null;
        sandbox = sinon.createSandbox();
        if (!process.env.BWC_SHOW_LOGS) {
          sandbox.stub(log, 'warn');
          sandbox.stub(log, 'info');
          sandbox.stub(log, 'error');
        }
        clock = sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
        const mock = blockchainExplorerMock as any;
        sandbox.stub(blockchainExplorerMock, 'getBlockchainHeight').callsArgWith(0, null, TIP.height, TIP.hash, TIP.time);
        sandbox.stub(blockchainExplorerMock, 'estimateFee').callsArgWith(1, null, FEE_RATE);
        mock.getTrxChainParameters = sinon.stub().callsArgWith(0, null, CHAIN_PARAMETERS);
        mock.getTrxResources = sinon.stub().callsArgWith(1, null, RESOURCES);
        balance = sandbox.stub(blockchainExplorerMock, 'getBalance').callsArgWith(1, null, { unconfirmed: 0, confirmed: BALANCE, balance: BALANCE });
        sandbox.stub(blockchainExplorerMock, 'broadcast').callsFake((raw, cb) => {
          blockchainExplorerMock.lastBroadcasted = raw;
          return cb(null, CWC.Transactions.getHash({ chain: 'TRX', tx: raw[0] }));
        });
        done();
      }
    );
  });

  afterEach(() => {
    clock.restore();
    sandbox.restore();
    delete (blockchainExplorerMock as any).getTrxResources;
    delete (blockchainExplorerMock as any).getTrxChainParameters;
  });

  async function setup() {
    const key = new Key({ seedData: MNEMONIC, seedType: 'mnemonic' });
    const client = helpers.newClient(app);
    client.fromObj(key.createCredentials(null, { coin: 'trx', chain: 'trx', network: 'livenet', account: 0, n: 1 }));
    await client.createWallet('trx wallet', 'creator', 1, 1, { network: 'livenet', coin: 'trx', chain: 'trx' });
    (await client.createAddress()).address.should.equal(FROM);
    return { key, client };
  }

  const expectError = async (promise: Promise<unknown>, pattern: RegExp) => {
    let err;
    try {
      await promise;
    } catch (e) {
      err = e;
    }
    should.exist(err, 'expected an error');
    err.message.should.match(pattern);
  };

  it('should create, publish, sign and broadcast the exact native transfer', async () => {
    const { key, client } = await setup();

    const txp = await client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }] });
    txp.should.include({ from: FROM, refBlockBytes: 'd156', refBlockHash: 'd46d1188196e3ee5', expiration: EXPIRATION, timestamp: NOW, fee: FEE });
    Utils.buildTx(txp).uncheckedSerialize().should.deep.equal([UNSIGNED_TX]);

    const published = await client.publishTxProposal({ txp });
    published.status.should.equal('pending');

    const signatures = await key.sign(ROOT_PATH, published);
    signatures.should.deep.equal([SIGNATURE]);
    const signed = await client.pushSignatures(published, signatures);
    signed.status.should.equal('accepted');
    signed.txid.should.equal(TXID);

    const { txp: broadcasted } = await client.broadcastTxProposal(signed);
    blockchainExplorerMock.lastBroadcasted.should.deep.equal([SIGNED_TX]);
    broadcasted.status.should.equal('broadcasted');
    broadcasted.txid.should.equal(TXID);
  });

  it('should refuse more than one recipient', async () => {
    const { client } = await setup();
    await expectError(
      client.createTxProposal({ outputs: [{ toAddress: TO, amount: 1 }, { toAddress: TO, amount: 2 }] }),
      /exactly one recipient/
    );
  });

  describe('fees', () => {
    it('should offer one fee level priced at the explorer burn rate', async () => {
      const { client } = await setup();
      (await client.getFeeLevels('trx', 'livenet')).should.deep.equal([{ level: 'normal', feePerKb: FEE_RATE, nbBlocks: 1 }]);
    });

    it('should fail explicitly rather than invent a rate when the explorer has none', async () => {
      (blockchainExplorerMock.estimateFee as sinon.SinonStub).callsArgWith(1, null, undefined);
      const { client } = await setup();
      await expectError(client.getFeeLevels('trx', 'livenet'), /FEE_RATE_UNAVAILABLE/);
    });

    it('should refuse to create a proposal from a tip without a block time', async () => {
      (blockchainExplorerMock.getBlockchainHeight as sinon.SinonStub).callsArgWith(0, null, TIP.height, TIP.hash, undefined);
      const { client } = await setup();
      await expectError(client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }] }), /no block time/);
    });

    it('should charge account creation when the recipient is not activated', async () => {
      (blockchainExplorerMock as any).getTrxResources = sinon.stub().callsArgWith(1, null, { ...RESOURCES, recipientActivated: false });
      const { client } = await setup();
      const txp = await client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }] });
      txp.fee.should.equal(1100000);
    });

    it('should refuse fee overrides', async () => {
      const { client } = await setup();
      await expectError(client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }], feePerKb: 1000 }), /fee/i);
      await expectError(client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }], feeLevel: 'priority' }), /fee level/i);
      await expectError(client.getSendMaxInfo({ feePerKb: 1000 }), /fee/i);
    });

    it('should refuse a transfer the balance cannot cover with its fee', async () => {
      const { client } = await setup();
      await expectError(client.createTxProposal({ outputs: [{ toAddress: TO, amount: BALANCE - FEE + 1 }] }), /insufficient funds/i);
    });
  });

  describe('send max', () => {
    it('should send everything but the fee to the chosen recipient', async () => {
      const { key, client } = await setup();
      const txp = await client.createTxProposal({ outputs: [{ toAddress: TO } as any], sendMax: true });
      txp.fee.should.equal(268000); // 4-byte amount varint: one byte more than the fixture
      txp.amount.should.equal(BALANCE - 268000);
      const published = await client.publishTxProposal({ txp });
      const signed = await client.pushSignatures(published, await key.sign(ROOT_PATH, published));
      const { txp: broadcasted } = await client.broadcastTxProposal(signed);
      broadcasted.status.should.equal('broadcasted');
    });

    it('should reserve for a regular or activating transfer when no recipient is given', async () => {
      const { client } = await setup();
      (await client.getSendMaxInfo()).should.include({ amount: BALANCE - 1100000, fee: 1100000 });
    });
  });

  describe('without a TRX provider', () => {
    beforeEach(() => {
      delete (blockchainExplorerMock as any).getTrxResources;
      delete (blockchainExplorerMock as any).getTrxChainParameters;
      (blockchainExplorerMock.estimateFee as sinon.SinonStub).callsArgWith(1, new Error('no TRX fee provider'));
    });

    it('should fail closed on every send endpoint', async () => {
      const { client } = await setup();
      await expectError(client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }] }), /NOT_SUPPORTED/);
      await expectError(client.getFeeLevels('trx', 'livenet'), /FEE_RATE_UNAVAILABLE/);
      await expectError(client.getSendMaxInfo(), /NOT_SUPPORTED/);
      // The send endpoints refuse before asking for the chain tip
      (blockchainExplorerMock.getBlockchainHeight as sinon.SinonStub).called.should.equal(false);
    });
  });

  describe('proposal verification', () => {
    async function published() {
      const { client } = await setup();
      const txp = await client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }] });
      return { client, txp: await client.publishTxProposal({ txp }) };
    }

    it('should accept the proposal it signs', async () => {
      const { client, txp } = await published();
      Verifier.checkProposalAddresses(client.credentials, 'trx', txp).should.equal(true);
    });

    it('should refuse a transfer that does not come from this wallet', async () => {
      const { client, txp } = await published();
      Verifier.checkProposalAddresses(client.credentials, 'trx', { ...txp, from: TO }).should.equal(false);
    });

    it('should refuse more than one output', async () => {
      const { client, txp } = await published();
      const outputs = [...txp.outputs, { toAddress: TO, amount: 1 }];
      Verifier.checkProposalAddresses(client.credentials, 'trx', { ...txp, outputs }).should.equal(false);
    });

    it('should refuse change or escrow addresses', async () => {
      const { client, txp } = await published();
      Verifier.checkProposalAddresses(client.credentials, 'trx', { ...txp, changeAddress: { address: FROM } }).should.equal(false);
    });
  });

  describe('expiration', () => {
    it('should refuse to publish an expired proposal', async () => {
      const { client } = await setup();
      const txp = await client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }] });
      clock.setSystemTime(EXPIRATION + 1);
      await expectError(client.publishTxProposal({ txp }), /expired/i);
    });

    it('should refuse signatures after expiration without changing the signed fields', async () => {
      const { key, client } = await setup();
      const txp = await client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }] });
      const published = await client.publishTxProposal({ txp });
      const signatures = await key.sign(ROOT_PATH, published);
      clock.setSystemTime(EXPIRATION + 1);
      await expectError(client.pushSignatures(published, signatures), /expired/i);
      const stored = await client.getTx(published.id);
      stored.should.include({ refBlockBytes: 'd156', refBlockHash: 'd46d1188196e3ee5', expiration: EXPIRATION, timestamp: NOW, status: 'pending' });
    });

    it('should stop reserving funds for an expired proposal in the balance and send max', async () => {
      const { client } = await setup();
      const txp = await client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }] });
      await client.publishTxProposal({ txp });
      (await client.getBalance()).should.include({ lockedAmount: AMOUNT + FEE, availableAmount: BALANCE - AMOUNT - FEE });
      (await client.getSendMaxInfo()).should.include({ amount: BALANCE - AMOUNT - FEE - 1100000 });

      clock.setSystemTime(EXPIRATION);
      (await client.getBalance()).should.include({ lockedAmount: 0, availableAmount: BALANCE });
      (await client.getSendMaxInfo()).should.include({ amount: BALANCE - 1100000 });
      // Still listed, so it can be seen and removed
      (await client.getTxProposals({})).map(x => x.id).should.deep.equal([txp.id]);
    });

    it('should refuse to broadcast after expiration', async () => {
      const { key, client } = await setup();
      const txp = await client.createTxProposal({ outputs: [{ toAddress: TO, amount: AMOUNT }] });
      const published = await client.publishTxProposal({ txp });
      const signed = await client.pushSignatures(published, await key.sign(ROOT_PATH, published));
      clock.setSystemTime(EXPIRATION + 1);
      await expectError(client.broadcastTxProposal(signed), /expired/i);
      should.not.exist(blockchainExplorerMock.lastBroadcasted);
    });
  });
});
