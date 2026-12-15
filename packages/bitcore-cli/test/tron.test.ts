import { spawn } from 'child_process';
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { Transform } from 'stream';
import sinon from 'sinon';
import * as CWC from '@bitpay-labs/crypto-wallet-core';
import { API } from '@bitpay-labs/bitcore-wallet-client';
import bwsConfig from '@bitpay-labs/bitcore-wallet-service/ts_build/src/config';
import config from './data/test-config';
import * as helpers from './helpers';

// Public BIP39 test mnemonic. Expected address checked offline with an
// independent stdlib-only implementation (BIP39 -> BIP32 -> keccak -> base58check).
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TRX_ADDRESS_0_0 = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH'; // m/44'/195'/0'/0/0

describe('TRX wallet (local BWS)', function() {
  this.timeout(Math.max(this['_timeout'] || 0, 20000));

  const { KEYSTROKES, WALLETS, OUTPUT_END_SEQ } = helpers.CONSTANTS;
  const { CLI_EXEC, CLI_OPTS, COMMON_OPTS, TEMP_DIR } = WALLETS;
  const commonOpts = [...COMMON_OPTS, '--dir', TEMP_DIR];
  let previousAllowRegtest: boolean | undefined;

  before(async function() {
    previousAllowRegtest = bwsConfig.allowRegtest;
    bwsConfig.allowRegtest = true;
    helpers.cleanupTempWallets();
    await helpers.startBws();
  });

  after(async function() {
    bwsConfig.allowRegtest = previousAllowRegtest;
    await helpers.stopBws();
  });

  /** Drives the interactive CLI; fails if it ever asks the multi-party question. */
  function runCli(walletName: string, stepInputs: string[][], viewsMnemonic: boolean) {
    return new Promise<void>((resolve, reject) => {
      let step = 0;
      const io = new Transform({
        encoding: 'utf-8',
        transform(chunk, _encoding, respond) {
          try {
            chunk = chunk.toString();
            if (process.env.BITCORE_CLI_TEST_OUTPUT) process.stdout.write(chunk);
            if (chunk.includes('multi-party')) {
              return respond(new Error('TRX must not offer multi-party (multisig/TSS) wallets'));
            }
            const isStep = chunk.endsWith(OUTPUT_END_SEQ) || (viewsMnemonic && step == stepInputs.length - 1);
            if (isStep && step < stepInputs.length) {
              for (const input of stepInputs[step]) {
                this.push(input);
              }
              step++;
            } else if (chunk.includes('Error:')) {
              return respond(new Error(chunk));
            } else if (chunk.endsWith(' created successfully!\n\n')) {
              child.stdin.end();
            }
            respond();
          } catch (e) {
            respond(e);
          }
        }
      });
      const child = spawn('node', [CLI_EXEC, walletName, ...commonOpts], CLI_OPTS);
      child.stderr.pipe(helpers.filterStderr()).pipe(process.stderr);
      child.stdout.pipe(io).pipe(child.stdin);
      io.on('error', reject);
      child.on('error', reject);
      child.on('close', code => (code === 0 ? resolve() : reject(new Error(`CLI exited with code ${code}`))));
    });
  }

  function readWalletFile(walletName: string) {
    return JSON.parse(fs.readFileSync(path.join(TEMP_DIR, walletName + '.json'), 'utf-8'));
  }

  it('should create a local TRX regtest wallet without offering multi-party', async function() {
    const walletName = 'trx-temp';
    await runCli(walletName, [
      [KEYSTROKES.ENTER], // Create Wallet
      ['trx', KEYSTROKES.ENTER], // Chain
      ['regtest', KEYSTROKES.ENTER], // Network
      ['testpassword', KEYSTROKES.ENTER], // Password
      ['testpassword', KEYSTROKES.ENTER], // Confirm password
      [KEYSTROKES.ENTER], // View mnemonic
      [':', 'q', KEYSTROKES.ENTER] // quit mnemonic viewer
    ], true);

    const wallet = readWalletFile(walletName);
    assert.strictEqual(wallet.credentials.chain, 'trx');
    assert.strictEqual(wallet.credentials.network, 'regtest');
    assert.strictEqual(wallet.credentials.rootPath, "m/44'/195'/0'");
    assert.strictEqual(wallet.credentials.n, 1);
    assert.ok(Object.hasOwn(wallet.key, 'mnemonicEncrypted'));
    assert.ok(!Object.hasOwn(wallet.key, 'mnemonic'));
  });

  it('should restore a TRX testnet wallet from a mnemonic with the vector receive address', async function() {
    const walletName = 'trx-restored-temp';
    await runCli(walletName, [
      [KEYSTROKES.ARROW_DOWN], // Create Wallet -> Join Wallet
      [KEYSTROKES.ARROW_DOWN], // Join Wallet -> Import Seed
      [KEYSTROKES.ENTER], // Import Seed
      [MNEMONIC, KEYSTROKES.ENTER], // Mnemonic
      ['trx', KEYSTROKES.ENTER], // Chain
      ['testnet', KEYSTROKES.ENTER], // Network
      ['testpassword', KEYSTROKES.ENTER], // Password
      ['testpassword', KEYSTROKES.ENTER] // Confirm password
    ], false);

    const wallet = readWalletFile(walletName);
    assert.strictEqual(wallet.credentials.chain, 'trx');
    assert.strictEqual(wallet.credentials.rootPath, "m/44'/195'/0'");

    // Ask the same loopback BWS for the wallet's receive address with the saved credentials.
    assert.strictEqual(wallet.credentials.network, 'testnet');
    const client = new API({ baseUrl: `http://localhost:${config.bws.port}/bws/api` });
    client.fromObj(wallet.credentials);
    const address = await client.createAddress();
    assert.strictEqual(address.address, TRX_ADDRESS_0_0);
    assert.strictEqual(address.path, 'm/0/0');
  });
  /** Runs one CLI command, answering the confirmation and password prompts; resolves with its output. */
  function runCommand(walletName: string, args: string[]) {
    return new Promise<string>((resolve, reject) => {
      let output = '';
      const io = new Transform({
        encoding: 'utf-8',
        transform(chunk, _encoding, respond) {
          chunk = chunk.toString();
          output += chunk;
          if (process.env.BITCORE_CLI_TEST_OUTPUT) process.stdout.write(chunk);
          if (chunk.includes('Txid:')) {
            child.stdin.end(); // done; let the CLI exit
          } else if (chunk.endsWith(OUTPUT_END_SEQ)) {
            const prompt = chunk.slice(chunk.lastIndexOf('◆'));
            this.push(/password/i.test(prompt) ? 'testpassword' + KEYSTROKES.ENTER : KEYSTROKES.ENTER);
          }
          respond();
        }
      });
      const child = spawn('node', [CLI_EXEC, walletName, ...args, ...commonOpts], CLI_OPTS);
      child.stderr.pipe(helpers.filterStderr()).pipe(process.stderr);
      child.stdout.pipe(io).pipe(child.stdin);
      child.on('error', reject);
      child.on('close', code => (code === 0 ? resolve(output) : reject(new Error(`CLI exited with code ${code}:\n${output}`))));
    });
  }

  describe('native send', function() {
    const TO = 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM';
    const mock = helpers.blockchainExplorerMock as any;
    let broadcasts: string[][];
    let sandbox: sinon.SinonSandbox;

    beforeEach(function() {
      broadcasts = [];
      sandbox = sinon.createSandbox();
      const number = 0x01a2b3c4;
      // Chain tip: height, block id, block time. The loopback BWS runs in this process, on real time.
      sandbox.stub(helpers.blockchainExplorerMock, 'getBlockchainHeight')
        .callsFake(cb => cb(null, number, number.toString(16).padStart(16, '0') + 'ab'.repeat(24), Date.now()));
      sandbox.stub(helpers.blockchainExplorerMock, 'estimateFee').callsArgWith(1, null, 1000000);
      mock.getTrxChainParameters = sinon.stub().callsArgWith(0, null, {
        transactionFee: 1000, createAccountFee: 100000, createNewAccountFeeInSystemContract: 1000000, createNewAccountBandwidthRate: 1
      });
      mock.getTrxResources = sinon.stub().callsArgWith(1, null, {
        stakedNetRemaining: 0, freeNetRemaining: 0, publicNetRemaining: 0, recipientActivated: true
      });
      sandbox.stub(helpers.blockchainExplorerMock, 'getBalance').callsArgWith(1, null, { unconfirmed: 0, confirmed: 10000000, balance: 10000000 });
      sandbox.stub(helpers.blockchainExplorerMock, 'broadcast').callsFake((raw, cb) => {
        broadcasts.push(raw);
        return cb(null, CWC.Transactions.getHash({ chain: 'TRX', tx: raw[0] }));
      });
    });

    afterEach(function() {
      sandbox.restore();
      delete mock.getTrxChainParameters;
      delete mock.getTrxResources;
    });

    it('should send TRX from the CLI through the local BWS', async function() {
      const walletName = 'trx-send-temp';
      await runCli(walletName, [
        [KEYSTROKES.ARROW_DOWN], // Create Wallet -> Join Wallet
        [KEYSTROKES.ARROW_DOWN], // Join Wallet -> Import Seed
        [KEYSTROKES.ENTER], // Import Seed
        [MNEMONIC, KEYSTROKES.ENTER], // Mnemonic
        ['trx', KEYSTROKES.ENTER], // Chain
        ['livenet', KEYSTROKES.ENTER], // Network
        ['testpassword', KEYSTROKES.ENTER], // Password
        ['testpassword', KEYSTROKES.ENTER] // Confirm password
      ], false);
      // Receive address first, as a user would before funding the wallet
      const client = new API({ baseUrl: `http://localhost:${config.bws.port}/bws/api` });
      client.fromObj(readWalletFile(walletName).credentials);
      assert.strictEqual((await client.createAddress()).address, TRX_ADDRESS_0_0);

      const output = await runCommand(walletName, ['transaction', '--to', TO, '--amount', '1.5', '--feeLevel', 'normal']);

      assert.strictEqual(broadcasts.length, 1);
      const [raw] = broadcasts[0];
      const sent = CWC.Transactions.get({ chain: 'TRX' }).decode(raw);
      assert.deepStrictEqual([sent.from, sent.to, sent.amount, sent.signatures.length], [TRX_ADDRESS_0_0, TO, 1500000, 1]);
      const txid = CWC.Transactions.getHash({ chain: 'TRX', tx: raw });
      assert.ok(output.includes(txid), 'CLI output shows the txid');
      assert.ok(output.includes('Fee: 0.267'), 'CLI preview shows the fee in TRX');
      assert.ok(!output.includes('NaN'), 'CLI preview has no NaN');
    });
  });
});
