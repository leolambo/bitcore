import { Readable } from 'stream';
import { TrxRpc, TrxRpcError } from '@bitpay-labs/crypto-rpc/lib/trx/TrxRpc';
import { expect } from 'chai';
import express from 'express';
import { createServer } from 'http';
import { ObjectId } from 'mongodb';
import sinon from 'sinon';
import supertest from 'supertest';
import { TRXStateProvider } from '../../../../src/modules/tron/api/csp';
import { AdapterError, AdapterErrorCode, AllProvidersUnavailableError } from '../../../../src/providers/chain-state/external/adapters/errors';
import { TransientReceiptError, TronGridAdapter, TrxTokenTransferRecord, TrxTransfer } from '../../../../src/providers/chain-state/external/adapters/trongrid';
import { respondWithError, streamJsonArray } from '../../../../src/routes/apiUtils';
import { Config } from '../../../../src/services/config';

const WALLET = 'TT2EJzXYc2868EJDQgyDLYjh6QNb6MViHc';
const WALLET2 = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const OTHER = 'TKcEU8ekq2ZoFzLSGFYCUY6aocJBX9X31b';
const txid = (n: number) => n.toString(16).padStart(64, '0');
const at = (height: number) => new Date(1_700_000_000_000 + height * 3000);
const transfer = (n: number, from: string, to: string, extra: Partial<TrxTransfer> = {}): TrxTransfer => ({
  chain: 'TRX', network: 'regtest', txid: txid(n), blockHeight: 100 - n, blockTime: at(100 - n), from, to, value: 1_000_000 * n, fee: 0, ...extra
});
// A source that yields `items` when read, then fails with `error` if given (as a provider page would)
const source = (items: TrxTransfer[], error?: Error) => {
  const queue = [...items];
  return new Readable({
    objectMode: true,
    read() {
      if (queue.length) return void this.push(queue.shift());
      if (error) return void setImmediate(() => this.emit('error', error));
      this.push(null);
    }
  });
};
const collect = (stream: Readable) => new Promise<any[]>((resolve, reject) => {
  const out: any[] = [];
  stream.on('data', d => out.push(typeof d === 'string' ? JSON.parse(d) : d)).on('error', reject).on('end', () => resolve(out));
});

describe('TRX history', function() {
  const sandbox = sinon.createSandbox();
  let csp: TRXStateProvider;
  let streams: { [address: string]: Readable };
  let streamTransfers: sinon.SinonStub;
  const wallet = { _id: new ObjectId(), chain: 'TRX', network: 'regtest' } as any;

  function withRouting(routing: any[] | undefined) {
    const real = Config.get();
    const chains = { ...real.chains, TRX: { regtest: { chainSource: 'external', provider: { protocol: 'http', host: '127.0.0.1', port: 1 }, indexedProviderRouting: routing } } };
    sandbox.stub(Config, 'get').returns({ ...real, chains } as any);
  }

  beforeEach(function() {
    withRouting([{ name: 'TronGrid', priority: 1, baseUrl: 'http://127.0.0.1:1' }]);
    csp = new TRXStateProvider();
    streams = {};
    streamTransfers = sandbox.stub(TronGridAdapter.prototype, 'streamTransfers').callsFake(({ address }) => streams[address] as any);
  });
  afterEach(() => sandbox.restore());

  describe('wallet history', function() {
    beforeEach(function() {
      sandbox.stub(csp, 'getWalletAddresses').resolves([{ address: WALLET }, { address: WALLET2 }] as any);
    });

    it('writes one JSON line per transfer, from the wallet\'s side', async function() {
      streams[WALLET] = source([
        transfer(1, OTHER, WALLET),
        transfer(2, WALLET, OTHER, { fee: 1_100_000 }),
        transfer(3, WALLET, WALLET2),
        transfer(4, WALLET, OTHER, { error: 'OUT_OF_ENERGY', fee: 5 })
      ]);
      streams[WALLET2] = source([transfer(3, WALLET, WALLET2)]);
      const stream = await csp.streamWalletTransactions({ chain: 'TRX', network: 'regtest', wallet, args: {} } as any);
      expect((stream as any).jsonl).to.equal(true);
      const lines = await collect(stream);
      const base = (n: number) => ({ txid: txid(n), chain: 'TRX', network: 'regtest', height: 100 - n, blockTime: at(100 - n).toISOString() });
      expect(lines).to.deep.include.members([
        { ...base(1), category: 'receive', satoshis: 1_000_000, fee: 0, from: OTHER, address: WALLET },
        { ...base(2), category: 'send', satoshis: -2_000_000, fee: 1_100_000, from: WALLET, address: OTHER },
        { ...base(3), category: 'move', satoshis: 3_000_000, fee: 0, from: WALLET, address: WALLET2 },
        { ...base(4), category: 'send', satoshis: -4_000_000, fee: 5, from: WALLET, address: OTHER, error: 'OUT_OF_ENERGY' }
      ]);
      // the move came from both addresses but is listed once
      expect(lines).to.have.length(4);
    });

    it('asks for each wallet address from startBlock to endBlock', async function() {
      streams[WALLET] = source([]);
      streams[WALLET2] = source([]);
      await collect(await csp.streamWalletTransactions({ chain: 'TRX', network: 'regtest', wallet, args: { startBlock: '50', endBlock: '90', includeMempool: 'true' } } as any));
      expect(streamTransfers.args.map(a => a[0])).to.deep.equal([WALLET, WALLET2].map(address => ({
        chain: 'TRX', network: 'regtest', address, args: { startBlock: '50', endBlock: '90' }
      })));
    });

    it('fails when an address\'s history fails, even after other rows', async function() {
      streams[WALLET] = source([transfer(1, OTHER, WALLET)]);
      streams[WALLET2] = source([], new AdapterError('TronGrid', AdapterErrorCode.RATE_LIMIT, 'rate limited'));
      const stream = await csp.streamWalletTransactions({ chain: 'TRX', network: 'regtest', wallet, args: {} } as any);
      try {
        await collect(stream);
        expect.fail('expected the stream to fail');
      } catch (err: any) {
        expect(err.code).to.equal(AdapterErrorCode.RATE_LIMIT);
      }
    });

    it('refuses a wallet without addresses', async function() {
      (csp.getWalletAddresses as sinon.SinonStub).resolves([]);
      await expectReject(csp.streamWalletTransactions({ chain: 'TRX', network: 'regtest', wallet, args: {} } as any), err =>
        expect(err).to.include({ code: AdapterErrorCode.INVALID_REQUEST }));
    });
  });

  // TRC-20 history: TronGrid's index, completed from each transaction's receipt by the adapter
  describe('TRC-20 history', function() {
    // A public mainnet contract address used only as a string; nothing is fetched
    const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
    const record = (n: number, transfers: Array<[string, string, string]>, extra: Partial<TrxTokenTransferRecord> = {}): TrxTokenTransferRecord => ({
      chain: 'TRX', network: 'regtest', tokenAddress: TOKEN, txid: txid(n), blockHeight: 100 - n, blockTime: at(100 - n), fee: 345_000,
      transfers: transfers.map(([from, to, value]) => ({ from, to, value })), ...extra
    });
    let tokenStreams: { [address: string]: Readable };
    let streamTokenTransfers: sinon.SinonStub;

    beforeEach(function() {
      tokenStreams = {};
      streamTokenTransfers = sandbox.stub(TronGridAdapter.prototype, 'streamTokenTransfers').callsFake(({ address }) => tokenStreams[address] as any);
    });

    describe('wallet history', function() {
      beforeEach(function() {
        sandbox.stub(csp, 'getWalletAddresses').resolves([{ address: WALLET }, { address: WALLET2 }] as any);
      });
      const history = (args: any = { tokenAddress: TOKEN }) => csp.streamWalletTransactions({ chain: 'TRX', network: 'regtest', wallet, args } as any);

      it('writes one line per Transfer event that touches the wallet, identical events included', async function() {
        tokenStreams[WALLET] = source([
          record(1, [[OTHER, WALLET, '5'], [OTHER, WALLET, '5']]) as any,
          record(2, [[WALLET, OTHER, '2000000'], [OTHER, 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM', '7']]) as any,
          record(3, [[WALLET, WALLET2, '3']]) as any
        ]);
        tokenStreams[WALLET2] = source([record(3, [[WALLET, WALLET2, '3']]) as any]);
        const stream = await history();
        expect((stream as any).jsonl).to.equal(true);
        const lines = await collect(stream);
        const base = (n: number) => ({ txid: txid(n), chain: 'TRX', network: 'regtest', height: 100 - n, blockTime: at(100 - n).toISOString(), fee: 345_000, tokenAddress: TOKEN });
        expect(lines).to.deep.equal([
          { ...base(1), category: 'receive', satoshis: '5', from: OTHER, address: WALLET },
          { ...base(1), category: 'receive', satoshis: '5', from: OTHER, address: WALLET },
          { ...base(2), category: 'send', satoshis: '-2000000', from: WALLET, address: OTHER },
          { ...base(3), category: 'move', satoshis: '3', from: WALLET, address: WALLET2 }
        ]);
        expect(streamTransfers.called).to.equal(false);
      });

      it('asks for each wallet address\'s history of that token, from startBlock to endBlock', async function() {
        tokenStreams[WALLET] = source([]);
        tokenStreams[WALLET2] = source([]);
        await collect(await history({ tokenAddress: TOKEN, startBlock: '50', endBlock: '90' }));
        expect(streamTokenTransfers.args.map(a => a[0])).to.deep.equal([WALLET, WALLET2].map(address => ({
          chain: 'TRX', network: 'regtest', address, tokenAddress: TOKEN, args: { startBlock: '50', endBlock: '90' }
        })));
      });

      it('reads receipts from the TRX node for that token, and reports a failed lookup as an upstream error', async function() {
        const getTokenTransfers = sinon.stub();
        sandbox.stub(csp, 'getRpc').returns({ getTokenTransfers } as unknown as TrxRpc);
        tokenStreams[WALLET] = source([]);
        tokenStreams[WALLET2] = source([]);
        await collect(await history());
        const lookup = streamTokenTransfers.firstCall.args[1];
        const receipt = { txid: txid(1), blockHeight: 1, blockTime: 1, fee: 0, result: 'SUCCESS', transfers: [] };
        getTokenTransfers.resolves(receipt);
        expect(await lookup(txid(1))).to.equal(receipt);
        expect(getTokenTransfers.firstCall.args[0]).to.deep.equal({ txid: txid(1), tokenAddress: TOKEN });
        getTokenTransfers.rejects(new Error('TRX node returned a malformed Transfer event'));
        await expectReject(lookup(txid(1)), err => {
          expect(err).to.be.instanceOf(AdapterError);
          expect(err.code).to.equal(AdapterErrorCode.UPSTREAM);
          expect(err.message).to.match(/malformed/);
        });
      });

      it('classifies a failed receipt lookup by the node\'s status, and marks only the failures that may pass for a retry', async function() {
        const getTokenTransfers = sinon.stub();
        sandbox.stub(csp, 'getRpc').returns({ getTokenTransfers } as unknown as TrxRpc);
        tokenStreams[WALLET] = source([]);
        tokenStreams[WALLET2] = source([]);
        await collect(await history());
        const lookup = streamTokenTransfers.firstCall.args[1];
        const path = 'TRX node gettransactioninfobyid failed';
        // As TrxRpc reports them: a status, a network code, or neither
        const cases: Array<[Error, AdapterErrorCode, boolean]> = [
          [new TrxRpcError(`${path}: HTTP 401`, { status: 401 }), AdapterErrorCode.AUTH, false],
          [new TrxRpcError(`${path}: HTTP 403`, { status: 403 }), AdapterErrorCode.AUTH, false],
          [new TrxRpcError(`${path}: HTTP 429`, { status: 429 }), AdapterErrorCode.RATE_LIMIT, true],
          [new TrxRpcError(`${path}: HTTP 500`, { status: 500 }), AdapterErrorCode.UPSTREAM, true],
          [new TrxRpcError(`${path}: HTTP 503`, { status: 503 }), AdapterErrorCode.UPSTREAM, true],
          [new TrxRpcError(`${path}: timed out`, { code: 'ETIMEDOUT' }), AdapterErrorCode.TIMEOUT, true],
          [new TrxRpcError(`${path}: timed out`, { code: 'ECONNABORTED' }), AdapterErrorCode.TIMEOUT, true],
          [new TrxRpcError(`${path}: request failed (ECONNRESET)`, { code: 'ECONNRESET' }), AdapterErrorCode.UPSTREAM, true],
          [new TrxRpcError(`${path}: request failed (ECONNREFUSED)`, { code: 'ECONNREFUSED' }), AdapterErrorCode.UPSTREAM, true],
          [new TrxRpcError(`${path}: HTTP 400`, { status: 400 }), AdapterErrorCode.UPSTREAM, false],
          [new TrxRpcError(`${path}: HTTP 404`, { status: 404 }), AdapterErrorCode.UPSTREAM, false],
          [new TrxRpcError(`${path}: error response`), AdapterErrorCode.UPSTREAM, false],
          [new Error('TRX node answered for a different transaction'), AdapterErrorCode.UPSTREAM, false]
        ];
        for (const [thrown, code, transient] of cases) {
          getTokenTransfers.rejects(thrown);
          await expectReject(lookup(txid(1)), err => {
            expect(err, thrown.message).to.be.instanceOf(AdapterError);
            expect(err.code, thrown.message).to.equal(code);
            expect(err instanceof TransientReceiptError, thrown.message).to.equal(transient);
            // TrxRpc's own words, never the node's
            expect(err.message).to.include(thrown.message);
          });
        }
      });

      it('writes amounts as exact strings of base units, past 2^53 and up to uint256, with the TRX fee a number', async function() {
        const max = (2n ** 256n - 1n).toString();
        tokenStreams[WALLET] = source([
          record(1, [[OTHER, WALLET, '9007199254740993'], [OTHER, WALLET, max]]) as any,
          record(2, [[WALLET, OTHER, (2n ** 80n).toString()]], { fee: 7 }) as any
        ]);
        tokenStreams[WALLET2] = source([]);
        const lines = await collect(await history());
        expect(lines.map(l => [l.category, l.satoshis, l.fee])).to.deep.equal([
          ['receive', '9007199254740993', 345_000],
          ['receive', max, 345_000],
          ['send', '-' + (2n ** 80n).toString(), 7]
        ]);
        // As written on the wire: strings, never JSON numbers
        expect(JSON.stringify(lines[0])).to.include('"satoshis":"9007199254740993"');
      });
    });

    describe('address history', function() {
      it('lists the Transfer events that touch the address, with confirmations from the node tip', async function() {
        sandbox.stub(csp, 'getRpc').returns({ getTip: sinon.stub().resolves({ height: 100, hash: '', time: 0 }) } as unknown as TrxRpc);
        tokenStreams[WALLET] = source([record(1, [[OTHER, WALLET, '5'], [OTHER, WALLET2, '6'], [WALLET, OTHER, '7']]) as any]);
        const rows = await collect(await csp.streamAddressTransactions({ chain: 'TRX', network: 'regtest', address: WALLET, args: { tokenAddress: TOKEN, limit: '3' } }));
        const base = { chain: 'TRX', network: 'regtest', txid: txid(1), blockHeight: 99, blockTime: at(99), blockTimeNormalized: at(99), tokenAddress: TOKEN, fee: 345_000, confirmations: 2 };
        expect(rows).to.deep.equal([
          { ...base, from: OTHER, to: WALLET, value: '5' },
          { ...base, from: WALLET, to: OTHER, value: '7' }
        ]);
        expect(streamTokenTransfers.firstCall.args[0]).to.deep.include({ address: WALLET, tokenAddress: TOKEN, args: { limit: 3, startBlock: undefined, endBlock: undefined } });
        expect(streamTransfers.called).to.equal(false);
      });

      it('gives values as exact strings of base units past 2^53', async function() {
        sandbox.stub(csp, 'getRpc').returns({ getTip: sinon.stub().resolves({ height: 100, hash: '', time: 0 }) } as unknown as TrxRpc);
        tokenStreams[WALLET] = source([record(1, [[OTHER, WALLET, (2n ** 64n).toString()]]) as any]);
        const rows = await collect(await csp.streamAddressTransactions({ chain: 'TRX', network: 'regtest', address: WALLET, args: { tokenAddress: TOKEN } }));
        expect(rows.map(r => [r.value, r.fee])).to.deep.equal([[(2n ** 64n).toString(), 345_000]]);
      });
    });

    // An unusable token filter is a bad request, before any provider call; never native rows passed off as the token's
    describe('invalid token addresses', function() {
      for (const tokenAddress of ['', 'not-an-address', '41' + 'ab'.repeat(20), '0x' + 'ab'.repeat(20), 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBg', 5, [TOKEN]] as any[]) {
        it(`refuses tokenAddress=${JSON.stringify(tokenAddress)}`, async function() {
          const addresses = sandbox.stub(csp, 'getWalletAddresses').resolves([{ address: WALLET }] as any);
          const getRpc = sandbox.stub(csp, 'getRpc');
          for (const call of [
            () => csp.streamWalletTransactions({ chain: 'TRX', network: 'regtest', wallet, args: { tokenAddress } } as any),
            () => csp.streamAddressTransactions({ chain: 'TRX', network: 'regtest', address: WALLET, args: { tokenAddress } })
          ]) {
            await expectReject(call(), err => {
              expect(err).to.be.instanceOf(AdapterError);
              expect(err.code).to.equal(AdapterErrorCode.INVALID_REQUEST);
              expect(err.message).to.match(/invalid token address/);
            });
          }
          expect(addresses.called).to.equal(false);
          expect(getRpc.called).to.equal(false);
          expect(streamTransfers.called || streamTokenTransfers.called).to.equal(false);
        });
      }

      it('answers 400 through the shared error mapping', async function() {
        sandbox.stub(csp, 'getWalletAddresses').resolves([{ address: WALLET }] as any);
        const app = express();
        app.get('/history', async (req, res) => {
          try {
            await streamJsonArray(await csp.streamWalletTransactions({ chain: 'TRX', network: 'regtest', wallet, args: req.query } as any), req, res);
          } catch (err) {
            respondWithError(res, err);
          }
        });
        const res = await supertest(createServer(app)).get('/history?tokenAddress=not-an-address').expect(400);
        expect(res.body.message).to.match(/invalid token address/);
      });
    });
  });

  describe('indexed provider', function() {
    it('fails as unavailable without one, rather than serving an empty history', async function() {
      sandbox.restore();
      withRouting(undefined);
      const fresh = new TRXStateProvider();
      sandbox.stub(fresh, 'getWalletAddresses').resolves([{ address: WALLET }] as any);
      await expectReject(fresh.streamWalletTransactions({ chain: 'TRX', network: 'regtest', wallet, args: {} } as any), err =>
        expect(err).to.be.instanceOf(AllProvidersUnavailableError));
      await expectReject(fresh.streamAddressTransactions({ chain: 'TRX', network: 'regtest', address: WALLET, args: {} }), err =>
        expect(err).to.be.instanceOf(AllProvidersUnavailableError));
    });

    it('refuses a provider it has no adapter for', async function() {
      sandbox.restore();
      withRouting([{ name: 'Alchemy', priority: 1 }]);
      await expectReject(new TRXStateProvider().streamAddressTransactions({ chain: 'TRX', network: 'regtest', address: WALLET, args: {} }), err =>
        expect(err.message).to.match(/No TRX indexed provider adapter for Alchemy/));
    });
  });

  describe('address history', function() {
    it('lists transfers with confirmations from the node tip, 10 by default', async function() {
      sandbox.stub(csp, 'getRpc').returns({ getTip: sinon.stub().resolves({ height: 100, hash: '', time: 0 }) } as unknown as TrxRpc);
      streams[WALLET] = source([transfer(1, OTHER, WALLET, { error: 'REVERT' })]);
      const rows = await collect(await csp.streamAddressTransactions({ chain: 'TRX', network: 'regtest', address: WALLET, args: { limit: '10' } }));
      expect(rows).to.deep.equal([{
        chain: 'TRX', network: 'regtest', txid: txid(1), blockHeight: 99, blockTime: at(99), blockTimeNormalized: at(99),
        from: OTHER, to: WALLET, value: 1_000_000, fee: 0, error: 'REVERT', confirmations: 2
      }]);
      expect(streamTransfers.firstCall.args[0].args).to.deep.equal({ limit: 10, startBlock: undefined, endBlock: undefined });
    });
  });

  // What bitcore-node actually writes for GET /wallet/:pubKey/transactions, through the shared serializer
  describe('response framing', function() {
    const app = express();
    let current: () => Promise<Readable>;
    app.get('/history', async (req, res) => {
      try {
        await streamJsonArray(await current(), req, res);
      } catch (err: any) {
        res.status(500).send(err.message);
      }
    });
    const request = supertest(createServer(app));

    beforeEach(function() {
      sandbox.stub(csp, 'getWalletAddresses').resolves([{ address: WALLET }] as any);
      current = () => csp.streamWalletTransactions({ chain: 'TRX', network: 'regtest', wallet, args: {} } as any);
    });

    it('is newline-delimited JSON', async function() {
      streams[WALLET] = source([transfer(1, OTHER, WALLET), transfer(2, WALLET, OTHER)]);
      const res = await request.get('/history').buffer(true).parse((r, cb) => {
        let body = '';
        r.on('data', c => (body += c)).on('end', () => cb(null, body));
      }).expect(200);
      expect(res.headers['content-type']).to.match(/ndjson/);
      expect((res.body as string).trim().split('\n').map(l => JSON.parse(l).txid)).to.deep.equal([txid(1), txid(2)]);
    });

    it('is an error status when the provider fails before any row', async function() {
      streams[WALLET] = source([], new AdapterError('TronGrid', AdapterErrorCode.TIMEOUT, 'timed out'));
      await request.get('/history').expect(500);
    });

    it('ends with the error marker when the provider fails after rows', async function() {
      streams[WALLET] = source([transfer(1, OTHER, WALLET)], new AdapterError('TronGrid', AdapterErrorCode.UPSTREAM, 'HTTP 502'));
      const res = await request.get('/history').buffer(true).parse((r, cb) => {
        let body = '';
        r.on('data', c => (body += c)).on('end', () => cb(null, body));
      }).expect(200);
      const lines = (res.body as string).trim().split('\n');
      expect(JSON.parse(lines[0]).txid).to.equal(txid(1));
      expect(JSON.parse(lines[lines.length - 1])).to.deep.equal({ error: 'An error occurred during data stream' });
    });
  });
});

async function expectReject(promise: Promise<unknown>, check: (err: any) => void) {
  try {
    await promise;
  } catch (err) {
    check(err);
    return;
  }
  expect.fail('expected a rejection');
}
