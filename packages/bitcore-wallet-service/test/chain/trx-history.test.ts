'use strict';

import { Readable } from 'stream';
import { BitcoreLib } from '@bitpay-labs/crypto-wallet-core';
import * as chai from 'chai';
import 'chai/register-should';
import { V8 } from '../../src/lib/blockchainexplorers/v8';
import { ChainService } from '../../src/lib/chain';
import { WalletService } from '../../src/lib/server';

const should = chai.should();

// Lines exactly as bitcore-node's TRX wallet history writes them (see bitcore-node
// test/unit/modules/tron/history.test.ts), for a wallet holding WALLET and WALLET2.
const WALLET = 'TT2EJzXYc2868EJDQgyDLYjh6QNb6MViHc';
const WALLET2 = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const OTHER = 'TKcEU8ekq2ZoFzLSGFYCUY6aocJBX9X31b';
const txid = (n: number) => n.toString(16).padStart(64, '0');
const time = (h: number) => new Date(1_700_000_000_000 + h * 3000).toISOString();
const line = (n: number, fields: object) =>
  JSON.stringify({ txid: txid(n), chain: 'TRX', network: 'regtest', height: 100 - n, blockTime: time(100 - n), ...fields }) + '\n';
const NODE_LINES = [
  line(1, { category: 'receive', satoshis: 1000000, fee: 0, from: OTHER, address: WALLET }),
  line(2, { category: 'send', satoshis: -2000000, fee: 1100000, from: WALLET, address: OTHER }),
  line(3, { category: 'move', satoshis: 3000000, fee: 0, from: WALLET, address: WALLET2 }),
  line(4, { category: 'send', satoshis: -4000000, fee: 5, from: WALLET, address: OTHER, error: 'OUT_OF_ENERGY' })
];

// Signs the (stubbed) request only; made fresh per run
const authKey = new BitcoreLib.PrivateKey();
const authWallet = { beAuthPrivateKey2: authKey.toString(), beAuthPublicKey2: authKey.toPublicKey().toString() };

describe('TRX wallet history framing', function() {
  const explorer = (lines: string[]) => new V8({
    chain: 'trx',
    network: 'regtest',
    url: 'http://dummy/',
    apiPrefix: 'dummyPath',
    userAgent: 'testAgent',
    client: class { listTransactions() { return Readable.from(lines); } } as any
  });
  const getTransactions = (lines: string[]) => new Promise<any[]>((resolve, reject) =>
    explorer(lines).getTransactions(authWallet as any, 0, (err, txs) => (err ? reject(err) : resolve(txs))));
  const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
  // The amount policy as getTxHistoryV8 picks it: from the wallet's chain and the requested token, never from rows
  const tokenAmounts = () => ChainService.getHistoryAmounts('trx', { tokenAddress: TOKEN });
  const normalize = (txs: any[], bcHeight: number, amounts?: any) => new Promise<any[]>((resolve, reject) =>
    WalletService.prototype._normalizeTxHistory.call(
      { storage: { fetchAddressesByWalletId: (_w, _a, cb) => cb(null, []) } },
      'w1', txs, 0, bcHeight, (err, out) => (err ? reject(err) : resolve(out)), amounts
    ));

  it('turns node lines into wallet history entries', async function() {
    const txs = await getTransactions(NODE_LINES);
    // newest (highest block) first
    txs.map(t => t.txid).should.deep.equal([txid(1), txid(2), txid(3), txid(4)]);
    const [received, sent, moved, failed] = await normalize(txs, 100);

    received.should.deep.include({ txid: txid(1), action: 'received', amount: 1000000, fees: 0, blockheight: 99, confirmations: 2, chain: 'TRX' });
    received.outputs.should.deep.equal([{ address: WALLET, amount: 1000000 }]);
    received.time.should.equal(Date.parse(time(99)) / 1000);

    sent.should.deep.include({ txid: txid(2), action: 'sent', amount: 2000000, fees: 1100000, addressTo: OTHER, confirmations: 3 });
    moved.should.deep.include({ txid: txid(3), action: 'moved', amount: 3000000, addressTo: WALLET2 });
    failed.should.deep.include({ txid: txid(4), action: 'sent', error: 'OUT_OF_ENERGY', fees: 5 });
  });

  // bitcore-node's 400 for an unusable token filter (respondWithError's JSON). The V8 client reads the body
  // whatever the status, so it must come back as an error, with nothing to cache.
  it('fails on bitcore-node refusing a token filter, with no rows', async function() {
    try {
      await getTransactions(['{"error":"Invalid request","message":"TRX: invalid token address"}']);
    } catch (err) {
      err.message.should.match(/Invalid request/);
      return;
    }
    should.fail('expected an error');
  });

  // TRC-20 lines as bitcore-node writes them: one per Transfer event, so one transaction can have several
  it('keeps every TRC-20 event of a transaction as an output, identical ones included', async function() {
    const tokenLine = (n: number, fields: object) => line(n, { fee: 345000, tokenAddress: TOKEN, ...fields });
    const txs = await getTransactions([
      tokenLine(1, { category: 'receive', satoshis: '5', from: OTHER, address: WALLET }),
      tokenLine(1, { category: 'receive', satoshis: '5', from: OTHER, address: WALLET }),
      tokenLine(2, { category: 'send', satoshis: '-2000000', from: WALLET, address: OTHER }),
      tokenLine(2, { category: 'send', satoshis: '-7', from: WALLET, address: OTHER })
    ]);
    const [received, sent] = await normalize(txs, 100, tokenAmounts());
    received.should.deep.include({ txid: txid(1), action: 'received', amount: '10', fees: 345000, confirmations: 2 });
    received.outputs.should.deep.equal([{ address: WALLET, amount: '5' }, { address: WALLET, amount: '5' }]);
    sent.should.deep.include({ txid: txid(2), action: 'sent', amount: '2000007', addressTo: OTHER });
    sent.outputs.should.have.length(2);
  });

  it('keeps TRC-20 amounts exact strings of base units past 2^53, and the TRX fee a number', async function() {
    const big = 2n ** 80n + 3n;
    const txs = await getTransactions([
      line(1, { category: 'receive', satoshis: big.toString(), fee: 345000, tokenAddress: TOKEN, from: OTHER, address: WALLET }),
      line(1, { category: 'receive', satoshis: '9007199254740993', fee: 345000, tokenAddress: TOKEN, from: OTHER, address: WALLET }),
      line(2, { category: 'send', satoshis: '-' + big.toString(), fee: 7, tokenAddress: TOKEN, from: WALLET, address: OTHER }),
      line(3, { category: 'move', satoshis: '9007199254740995', fee: 1, tokenAddress: TOKEN, from: WALLET, address: WALLET2 })
    ]);
    const [received, sent, moved] = await normalize(txs, 100, tokenAmounts());
    received.should.deep.include({ action: 'received', amount: (big + 9007199254740993n).toString(), fees: 345000, dust: false });
    received.outputs.should.have.deep.members([{ address: WALLET, amount: big.toString() }, { address: WALLET, amount: '9007199254740993' }]);
    sent.should.deep.include({ action: 'sent', amount: big.toString(), fees: 7, addressTo: OTHER });
    sent.outputs.should.deep.equal([{ address: OTHER, amount: big.toString() }]);
    moved.should.deep.include({ action: 'moved', amount: '9007199254740995', addressTo: WALLET2 });
  });

  it('refuses a TRC-20 line whose amount is not an exact string of base units', async function() {
    // Every row of a TRC-20 history is held to the policy, whether or not it says what it is
    for (const fields of [{ satoshis: 5 }, { satoshis: '1.5' }, { satoshis: '' }, { satoshis: null }, { satoshis: '1e6' }, { satoshis: '5', tokenAddress: undefined }]) {
      const txs = await getTransactions([line(1, { category: 'receive', satoshis: '1', fee: 0, tokenAddress: TOKEN, from: OTHER, address: WALLET }),
        line(2, { category: 'receive', fee: 0, tokenAddress: TOKEN, from: OTHER, address: WALLET, ...fields })]);
      if (fields.tokenAddress === undefined && fields.satoshis === '5') {
        // A row without tokenAddress is still read exactly: the policy comes from the request, not the row
        (await normalize(txs, 100, tokenAmounts())).map(t => t.amount).should.deep.equal(['1', '5']);
        continue;
      }
      try {
        await normalize(txs, 100, tokenAmounts());
      } catch (err) {
        err.message.should.match(/Invalid TRC-20 amount/);
        continue;
      }
      should.fail(`expected ${JSON.stringify(fields)} to be refused`);
    }
  });

  it('picks the exact policy only for a TRX wallet\'s token history', function() {
    should.exist(ChainService.getHistoryAmounts('trx', { tokenAddress: TOKEN }));
    should.exist(ChainService.getHistoryAmounts('TRX', { tokenAddress: TOKEN }));
    for (const [chain, opts] of [['trx', {}], ['trx', { tokenAddress: undefined }], ['eth', { tokenAddress: '0x' + 'ab'.repeat(20) }], ['sol', { tokenAddress: TOKEN }], ['btc', {}]] as Array<[string, any]>) {
      should.not.exist(ChainService.getHistoryAmounts(chain, opts), `${chain} ${JSON.stringify(opts)}`);
    }
  });

  // Without the policy amounts stay numbers, as before, whatever the rows look like: bitcore-node already writes
  // EVM bigints as strings, and a row's own chain or tokenAddress fields never select exact amounts
  it('keeps the legacy number amounts without the policy, even for rows that look like TRC-20 rows', async function() {
    const txs = await getTransactions([
      JSON.stringify({ txid: txid(9), chain: 'ETH', network: 'regtest', height: 90, blockTime: time(90), category: 'receive', satoshis: '123', fee: 1, address: WALLET }) + '\n',
      line(8, { category: 'receive', satoshis: 456, fee: 0, from: OTHER, address: WALLET }),
      line(7, { category: 'receive', satoshis: '789', fee: 0, tokenAddress: TOKEN, from: OTHER, address: WALLET })
    ]);
    const out = await normalize(txs, 100);
    out.map(t => [t.chain, t.amount, t.outputs[0].amount]).should.deep.equal([['TRX', 789, 789], ['TRX', 456, 456], ['ETH', 123, 123]]);
  });

  it('keeps legacy ERC-20 rows as before: string satoshis read as numbers, abiType rebuilt from effects', async function() {
    const erc20 = (n: number, fields: object) => ({
      txid: txid(n), chain: 'ETH', network: 'mainnet', height: 90 - n, blockTime: time(90 - n), fee: 21000,
      effects: [{ type: 'ERC20:transfer', callStack: '', amount: '5000', contractAddress: '0x' + 'cd'.repeat(20) }], ...fields
    });
    const out = await normalize([
      erc20(1, { category: 'receive', satoshis: '5000', address: WALLET }),
      erc20(2, { category: 'send', satoshis: '-7000', address: OTHER }),
      erc20(3, { category: 'move', satoshis: '11', address: WALLET2 })
    ], 100);
    out.map(t => [t.action, t.amount, t.outputs.map(o => o.amount), t.fees, t.abiType]).should.deep.equal([
      ['received', 5000, [5000], 21000, { name: 'transfer' }],
      ['sent', 7000, [7000], 21000, { name: 'transfer' }],
      ['moved', 11, [11], 21000, { name: 'transfer' }]
    ]);
  });

  it('getTxHistoryV8 picks the policy once from the wallet chain and the requested token, and passes it on', async function() {
    const seen: any[] = [];
    const context = {
      syncWallet: (_w, cb) => cb(),
      _getBlockchainHeight: (_c, _n, cb) => cb(null, 100, 'hash'),
      storage: { getTxHistoryCacheStatusV8: (_k, cb) => cb(null, {}) },
      _normalizeTxHistory: (...args) => {
        seen.push(args[5]);
        args[4](new Error('stop'));
      }
    };
    const bc = { getTransactions: (_w, _s, cb) => cb(null, []) };
    const run = (wallet, opts) => new Promise(resolve => WalletService.prototype.getTxHistoryV8.call(context, bc, wallet, opts, 0, 10, resolve));
    await run({ id: 'w', chain: 'trx', network: 'livenet' }, { tokenAddress: TOKEN });
    await run({ id: 'w', chain: 'trx', network: 'livenet' }, {});
    await run({ id: 'w', chain: 'eth', network: 'livenet' }, { tokenAddress: '0x' + 'ab'.repeat(20) });
    should.exist(seen[0]);
    seen[0].should.equal(ChainService.getHistoryAmounts('trx', { tokenAddress: TOKEN }));
    should.not.exist(seen[1]);
    should.not.exist(seen[2]);
  });

  it('refuses history the node could not finish', async function() {
    try {
      await getTransactions([NODE_LINES[0], '{"error": "An error occurred during data stream"}']);
    } catch (err) {
      err.message.should.match(/Incomplete transaction history/);
      return;
    }
    should.fail('expected an error');
  });
});
