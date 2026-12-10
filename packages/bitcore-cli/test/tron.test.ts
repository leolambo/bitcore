import { spawn } from 'child_process';
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { Transform } from 'stream';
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
});
