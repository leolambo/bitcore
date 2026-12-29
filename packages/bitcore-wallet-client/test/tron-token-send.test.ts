'use strict';

import * as chai from 'chai';
import 'chai/register-should';
import sinon from 'sinon';
import * as CWC from '@bitpay-labs/crypto-wallet-core';
import BWS from '@bitpay-labs/bitcore-wallet-service';
import log from '../src/lib/log';
import Client from '../src';
import { Utils } from '../src/lib/common';
import { helpers, blockchainExplorerMock } from './helpers';

const should = chai.should();
const Key = Client.Key;
const ExpressApp = BWS.ExpressApp;
const Storage = BWS.Storage;

/*
 * A TRC-20 transfer through a storage-backed wallet service: create, publish, sign, broadcast (to the explorer
 * mock), with the token and TRX reservations read back from storage at each step. Needs a Mongo (helpers.newDb);
 * the explorer is the in-process mock, so nothing leaves the machine.
 */
// Public BIP39 test mnemonic (never real funds); its m/44'/195'/0'/0/0 address is FROM.
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const ROOT_PATH = "m/44'/195'/0'";
const FROM = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const TO = 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM';
// A public mainnet contract address used only as a string; nothing is fetched
const TOKEN = 'TJgAny6Sy7zSZVucYpCf4ZhkCkHW1nhfrh';
// Past 2^53, so a rounded number anywhere on the way would show
const AMOUNT = (2n ** 80n + 3n).toString();

const NOW = 1793950715968;
const TIP = { height: 0xd156, hash: '000000000000d156d46d1188196e3ee5' + '0'.repeat(32), time: 1793950713000 };
const REF_FIELDS = { refBlockBytes: 'd156', refBlockHash: 'd46d1188196e3ee5', expiration: 1793950773000, timestamp: NOW };
const CHAIN_PARAMETERS = { transactionFee: 1000, createAccountFee: 100000, createNewAccountFeeInSystemContract: 1000000, createNewAccountBandwidthRate: 1 };
const RESOURCES = { stakedNetRemaining: 0, freeNetRemaining: 0, publicNetRemaining: 0 };
const ENERGY = { energyUsed: 64285, energyPenalty: 0, stakedEnergyRemaining: 0, energyFee: 100, maxFeeLimit: 15000000000 };
// 64285 Energy + 20%, rounded up, x 100 sun
const FEE_LIMIT = 7714200;
const TRX_BALANCE = 50000000;
// Enough for one transfer of AMOUNT, not two
const TOKEN_BALANCE = (2n * BigInt(AMOUNT) - 1n).toString();

const tokenTx = (feeLimit: number) => CWC.Transactions.create({
  chain: 'TRXTRC20', from: FROM, recipients: [{ address: TO, amount: AMOUNT }], tokenAddress: TOKEN, feeLimit, ...REF_FIELDS
});
// The most the transfer can burn: its fee limit and all of its bandwidth, sized with the largest fee limit
const FEE = FEE_LIMIT + (tokenTx(ENERGY.maxFeeLimit).length / 2 + 67 + 64) * CHAIN_PARAMETERS.transactionFee;

describe('TRX TRC-20 send', function() {
  let app, storage, db, dbConnection, sandbox, clock;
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
        mock.getTrxChainParameters = sinon.stub().callsArgWith(0, null, CHAIN_PARAMETERS);
        mock.getTrxResources = sinon.stub().callsArgWith(1, null, RESOURCES);
        mock.getTrxTokenTransferEnergy = sinon.stub().callsArgWith(1, null, ENERGY);
        sandbox.stub(blockchainExplorerMock, 'getBalance').callsFake((wallet, cb) => cb(null, wallet.tokenAddress === TOKEN
          ? { unconfirmed: '0', confirmed: TOKEN_BALANCE, balance: TOKEN_BALANCE }
          : { unconfirmed: 0, confirmed: TRX_BALANCE, balance: TRX_BALANCE }));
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
    delete (blockchainExplorerMock as any).getTrxTokenTransferEnergy;
  });

  async function setup() {
    const key = new Key({ seedData: MNEMONIC, seedType: 'mnemonic' });
    const client = helpers.newClient(app);
    client.fromObj(key.createCredentials(null, { coin: 'trx', chain: 'trx', network: 'livenet', account: 0, n: 1 }));
    await client.createWallet('trx wallet', 'creator', 1, 1, { network: 'livenet', coin: 'trx', chain: 'trx' });
    (await client.createAddress()).address.should.equal(FROM);
    return { key, client };
  }

  const create = (client, amount = AMOUNT) => client.createTxProposal({ outputs: [{ toAddress: TO, amount }], tokenAddress: TOKEN });
  const balances = async client => ({ token: await client.getBalance({ tokenAddress: TOKEN }), trx: await client.getBalance({}) });

  it('should create, publish, sign and broadcast the exact transfer, holding the token amount and the TRX fee until it is sent', async () => {
    const { key, client } = await setup();

    const txp = await create(client);
    txp.should.include({ from: FROM, tokenAddress: TOKEN, feeLimit: FEE_LIMIT, fee: FEE, ...REF_FIELDS });
    txp.outputs[0].amount.toString().should.equal(AMOUNT);
    const unsigned = tokenTx(FEE_LIMIT);
    Utils.buildTx(txp).uncheckedSerialize().should.deep.equal([unsigned]);
    // A temporary proposal holds nothing
    (await balances(client)).token.should.include({ lockedAmount: '0', availableAmount: TOKEN_BALANCE });

    const published = await client.publishTxProposal({ txp });
    published.status.should.equal('pending');
    const held = await balances(client);
    held.token.should.include({ lockedAmount: AMOUNT, availableAmount: (BigInt(TOKEN_BALANCE) - BigInt(AMOUNT)).toString() });
    held.trx.should.include({ lockedAmount: FEE, availableAmount: TRX_BALANCE - FEE });

    // The token left after this one cannot fund another of the same size
    const err = await create(client).then(() => null, e => e);
    should.exist(err, 'a second transfer should be refused');
    err.message.should.match(/LOCKED_FUNDS|locked/i);

    const signatures = await key.sign(ROOT_PATH, published);
    signatures.should.have.length(1);
    const signed = await client.pushSignatures(published, signatures);
    signed.status.should.equal('accepted');
    const signedTx = unsigned + '1241' + signatures[0];
    signed.txid.should.equal(CWC.Transactions.getHash({ chain: 'TRX', tx: signedTx }));
    // Still held while accepted and not yet sent
    (await balances(client)).token.should.include({ lockedAmount: AMOUNT });

    const { txp: broadcasted } = await client.broadcastTxProposal(signed);
    blockchainExplorerMock.lastBroadcasted.should.deep.equal([signedTx]);
    broadcasted.status.should.equal('broadcasted');
    // The sender's confirmation subscription holds the exact token amount, not a rounded number
    const sub = await db.collection('tx_confirmation_subs').findOne({ txid: signed.txid });
    sub.should.include({ amount: AMOUNT, tokenAddress: TOKEN, isCreator: true, isActive: true });
    const released = await balances(client);
    released.token.should.include({ lockedAmount: '0', availableAmount: TOKEN_BALANCE });
    released.trx.should.include({ lockedAmount: 0, availableAmount: TRX_BALANCE });
  });

  it('should refuse a token transfer the TRX balance cannot pay the fee for', async () => {
    (blockchainExplorerMock.getBalance as sinon.SinonStub).callsFake((wallet, cb) => cb(null, wallet.tokenAddress === TOKEN
      ? { unconfirmed: '0', confirmed: TOKEN_BALANCE, balance: TOKEN_BALANCE }
      : { unconfirmed: 0, confirmed: FEE - 1, balance: FEE - 1 }));
    const { client } = await setup();
    const err = await create(client).then(() => null, e => e);
    should.exist(err, 'expected an error');
    err.message.should.match(/INSUFFICIENT_FUNDS_FOR_FEE|fee/i);
  });

  it('should stop holding an expired proposal\'s token and fee, and refuse to sign it', async () => {
    const { key, client } = await setup();
    const published = await client.publishTxProposal({ txp: await create(client) });
    (await balances(client)).token.should.include({ lockedAmount: AMOUNT });

    clock.tick(REF_FIELDS.expiration - NOW);
    const after = await balances(client);
    after.token.should.include({ lockedAmount: '0' });
    after.trx.should.include({ lockedAmount: 0 });
    const signatures = await key.sign(ROOT_PATH, published);
    const err = await client.pushSignatures(published, signatures).then(() => null, e => e);
    should.exist(err, 'expected an error');
    err.message.should.match(/expired/i);
  });
});
