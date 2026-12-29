'use strict';

import * as chai from 'chai';
import 'chai/register-should';
import sinon from 'sinon';
import BWS from '@bitpay-labs/bitcore-wallet-service';
import log from '../src/lib/log';
import Client from '../src';
import { Utils } from '../src/lib/common';
import { helpers, blockchainExplorerMock } from './helpers';

const should = chai.should();
const Key = Client.Key;
const ExpressApp = BWS.ExpressApp;
const Storage = BWS.Storage;

// Public BIP39 test mnemonic. Expected address checked offline with an
// independent stdlib-only implementation (BIP39 -> BIP32 -> keccak -> base58check).
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TRX_ADDRESS_0_0 = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH'; // m/44'/195'/0'/0/0

const trxCredentialOpts = {
  coin: 'trx',
  chain: 'trx',
  network: 'livenet',
  account: 0,
  n: 1
};

describe('TRX wallet identity', function() {
  describe('Key', () => {
    it('should use the m/44\'/195\'/0\' root path for trx credentials', () => {
      const key = new Key({ seedData: MNEMONIC, seedType: 'mnemonic' });
      const cred = key.createCredentials(null, trxCredentialOpts);
      cred.rootPath.should.equal("m/44'/195'/0'");
      cred.chain.should.equal('trx');
      cred.coin.should.equal('trx');
    });
  });

  describe('offline proposal signing (no BWS)', () => {
    // Same synthetic transfer as crypto-wallet-core/test/trx-transactions.test.ts, checked there
    // against an independent implementation and the TRON developer docs.
    const txp = {
      chain: 'trx',
      coin: 'trx',
      network: 'livenet',
      from: TRX_ADDRESS_0_0,
      outputs: [{ toAddress: 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM', amount: 1500000 }],
      refBlockBytes: 'd156',
      refBlockHash: 'd46d1188196e3ee5',
      expiration: 1793950773000,
      timestamp: 1793950715968
    };
    const unsignedTx = '0a85010a02d1562208d46d1188196e3ee54088deb1fe9a345a67080112630a2d747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e5472616e73666572436f6e747261637412320a1541c8599111f29c1e1e061265b4af93ea1f274ad78a121541d9eb1101ba37f55c436cc668ed1ac18d23d6c66318e0c65b70c0a0aefe9a34';
    const signature = '7b23fe2454e8ad5a37d236105b4d58cd400dcc0886beb64cd514e27861a958bb4a606d5e3fb63e0f019ce1fefa2e0dc0750152f04c6e796378111ab7e46f5d7101';

    it('should build the native transfer from proposal fields', () => {
      Utils.buildTx(txp).uncheckedSerialize().should.deep.equal([unsignedTx]);
    });

    it('should sign with the m/44\'/195\'/0\'/0/0 key', async () => {
      const key = new Key({ seedData: MNEMONIC, seedType: 'mnemonic' });
      const signatures = await key.sign("m/44'/195'/0'", txp);
      signatures.should.deep.equal([signature]);
    });
  });

  describe('amount display', () => {
    it('should format sun as 6-decimal TRX', () => {
      Utils.formatAmount(1234567, 'trx', { fullPrecision: true }).should.equal('1.234567');
      Utils.formatAmount(1000000, 'trx', { fullPrecision: true }).should.equal('1.000000');
      Utils.formatAmount(1234567, 'trx').should.equal('1.234567');
      Utils.formatAmount(1000000, 'trx').should.equal('1.00');
    });
  });

  describe('against loopback BWS', function() {
    let app, storage, db, dbConnection, sandbox;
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
      // Every test reuses the same mnemonic, so start from an empty database.
      await db.dropDatabase();
      Storage.createIndexes(db);
      await helpers.finishIndexCreation(db);
    });

    beforeEach(function(done) {
      const expressApp = new ExpressApp();
      expressApp.start(
        {
          ignoreRateLimiter: true,
          storage,
          blockchainExplorer: blockchainExplorerMock,
          disableLogs: true,
          doNotCheckV8: true
        },
        () => {
          app = expressApp.app;
          blockchainExplorerMock.reset();
          sandbox = sinon.createSandbox();
          if (!process.env.BWC_SHOW_LOGS) {
            sandbox.stub(log, 'warn');
            sandbox.stub(log, 'info');
            sandbox.stub(log, 'error');
          }
          done();
        }
      );
    });

    afterEach(() => {
      sandbox.restore();
    });

    async function createTrxWallet(network: 'livenet' | 'testnet' = 'livenet') {
      const key = new Key({ seedData: MNEMONIC, seedType: 'mnemonic' });
      const client = helpers.newClient(app);
      client.fromObj(key.createCredentials(null, { ...trxCredentialOpts, network }));
      await client.createWallet('trx wallet', 'creator', 1, 1, { network, coin: 'trx', chain: 'trx' });
      return client;
    }

    it('should create a single-sig wallet whose receive address matches the vector', async () => {
      const client = await createTrxWallet();
      const address = await client.createAddress();
      address.address.should.equal(TRX_ADDRESS_0_0);
      address.path.should.equal('m/0/0');
      const again = await client.createAddress();
      again.address.should.equal(TRX_ADDRESS_0_0);
    });

    it('should restore the wallet from the mnemonic with the same receive address', async () => {
      const created = await createTrxWallet();
      await created.createAddress();

      const { clients } = await Client.serverAssistedImport({ words: MNEMONIC }, helpers.newClient(app));
      const trxClients = clients.filter(c => c.credentials.chain === 'trx');
      trxClients.should.have.length(1);
      trxClients[0].credentials.walletId.should.equal(created.credentials.walletId);
      const addresses = await trxClients[0].getMainAddresses({});
      addresses[0].address.should.equal(TRX_ADDRESS_0_0);
    });

    it('should discover TRX testnet wallets separately from livenet wallets', async () => {
      const main = await createTrxWallet();
      const test = await createTrxWallet('testnet');
      (await main.createAddress()).address.should.equal(TRX_ADDRESS_0_0);
      (await test.createAddress()).address.should.equal(TRX_ADDRESS_0_0);
      main.credentials.copayerId.should.not.equal(test.credentials.copayerId);
      // BWC keeps the generic testnet name; BWS stores the canonical Nile name
      test.credentials.network.should.equal('testnet');
      (await test.getStatus({})).wallet.network.should.equal('nile');

      const { clients } = await Client.serverAssistedImport(
        { words: MNEMONIC, includeTestnetWallets: true }, helpers.newClient(app)
      );
      const trxClients = clients.filter(c => c.credentials.chain === 'trx');
      trxClients.map(c => c.credentials.walletId).should.have.members([main.credentials.walletId, test.credentials.walletId]);
      const restored = trxClients.find(c => c.credentials.network === 'testnet');
      should.exist(restored);
      (await restored.getMainAddresses({}))[0].address.should.equal(TRX_ADDRESS_0_0);
    });

    it('should reject multisig trx wallets', async () => {
      const key = new Key({ seedData: MNEMONIC, seedType: 'mnemonic' });
      const client = helpers.newClient(app);
      client.fromObj(key.createCredentials(null, { ...trxCredentialOpts, m: 2, n: 2 }));
      let err;
      try {
        await client.createWallet('trx multisig', 'creator', 2, 2, { network: 'livenet', coin: 'trx', chain: 'trx' });
      } catch (e) {
        err = e;
      }
      should.exist(err);
      err.message.should.contain('Multisig wallets are not supported for this chain');
    });

    it('should reject threshold-signature (TSS) trx wallets', async () => {
      const key = new Key({ seedData: MNEMONIC, seedType: 'mnemonic' });
      const client = helpers.newClient(app);
      client.fromObj(key.createCredentials(null, trxCredentialOpts));
      let err;
      try {
        await client.createWallet('trx tss', 'creator', 1, 1, {
          network: 'livenet',
          coin: 'trx',
          chain: 'trx',
          tssKeyId: 'any-session-id',
          tssVersion: 1.3,
          tssKeygenCopayerId: 'any-copayer'
        });
      } catch (e) {
        err = e;
      }
      should.exist(err);
      err.message.should.contain('Threshold signature wallets are not supported for this chain');
    });

    it('should fail closed on trx proposals when the explorer has no TRX provider', async () => {
      const client = await createTrxWallet();
      await client.createAddress();
      let err;
      try {
        await client.createTxProposal({
          outputs: [{ toAddress: TRX_ADDRESS_0_0, amount: 1 }]
        });
      } catch (e) {
        err = e;
      }
      should.exist(err);
      err.message.should.match(/NOT_SUPPORTED/);
    });
  });
});
