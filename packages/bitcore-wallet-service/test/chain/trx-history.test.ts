'use strict';

import { Readable } from 'stream';
import { BitcoreLib } from '@bitpay-labs/crypto-wallet-core';
import * as chai from 'chai';
import 'chai/register-should';
import { V8 } from '../../src/lib/blockchainexplorers/v8';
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
  const normalize = (txs: any[], bcHeight: number) => new Promise<any[]>((resolve, reject) =>
    WalletService.prototype._normalizeTxHistory.call(
      { storage: { fetchAddressesByWalletId: (_w, _a, cb) => cb(null, []) } },
      'w1', txs, 0, bcHeight, (err, out) => (err ? reject(err) : resolve(out))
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
    const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
    const tokenLine = (n: number, fields: object) => line(n, { fee: 345000, tokenAddress: TOKEN, ...fields });
    const txs = await getTransactions([
      tokenLine(1, { category: 'receive', satoshis: 5, from: OTHER, address: WALLET }),
      tokenLine(1, { category: 'receive', satoshis: 5, from: OTHER, address: WALLET }),
      tokenLine(2, { category: 'send', satoshis: -2000000, from: WALLET, address: OTHER }),
      tokenLine(2, { category: 'send', satoshis: -7, from: WALLET, address: OTHER })
    ]);
    const [received, sent] = await normalize(txs, 100);
    received.should.deep.include({ txid: txid(1), action: 'received', amount: 10, fees: 345000, confirmations: 2 });
    received.outputs.should.deep.equal([{ address: WALLET, amount: 5 }, { address: WALLET, amount: 5 }]);
    sent.should.deep.include({ txid: txid(2), action: 'sent', amount: 2000007, addressTo: OTHER });
    sent.outputs.should.have.length(2);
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
