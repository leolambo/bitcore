import * as http from 'http';
import { TronWeb } from '@bitpay-labs/crypto-wallet-core';
import { expect } from 'chai';
import sinon from 'sinon';
import config from '../../../src/config';
import { AdapterError, AdapterErrorCode } from '../../../src/providers/chain-state/external/adapters/errors';
import { TronGridAdapter, TrxTransfer } from '../../../src/providers/chain-state/external/adapters/trongrid';

// Synthetic transactions in TronGrid's v1 shape (GET /v1/accounts/{address}/transactions). Addresses are public
// test-vector addresses; no value here comes from a live chain.
const WALLET = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const OTHER = 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM';
const hex = (address: string) => TronWeb.address.toHex(address);
const txid = (n: number) => n.toString(16).padStart(64, '0');

function transfer(n: number, opts: { from?: string; to?: string; amount?: any; block?: number; fee?: number; ret?: string; type?: string } = {}) {
  const { from = OTHER, to = WALLET, amount = 1_000_000, block = 1000 - n, fee, ret = 'SUCCESS', type = 'TransferContract' } = opts;
  return {
    ret: [{ contractRet: ret, ...(fee === undefined ? {} : { fee }) }],
    signature: ['00'],
    txID: txid(n),
    blockNumber: block,
    block_timestamp: 1_700_000_000_000 + block * 3000,
    raw_data: {
      contract: [{
        parameter: { value: { amount, owner_address: hex(from), to_address: hex(to) }, type_url: `type.googleapis.com/protocol.${type}` },
        type
      }],
      timestamp: 1_700_000_000_000
    },
    internal_transactions: []
  };
}
const page = (data: any[], fingerprint?: string) => ({ data, success: true, meta: { at: 1, page_size: data.length, ...(fingerprint ? { fingerprint } : {}) } });

describe('TronGrid adapter', function() {
  this.timeout(5000);
  const sandbox = sinon.createSandbox();
  let server: http.Server;
  let baseUrl: string;
  let requests: Array<{ url: URL; headers: http.IncomingHttpHeaders }>;
  // Answers request number i (0-based); replaced per test
  let respond: (i: number, url: URL, res: http.ServerResponse) => void;

  const send = (res: http.ServerResponse, status: number, body: any) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const pages = (...bodies: any[]) => (i, _url, res) => send(res, 200, bodies[i] ?? page([]));
  const adapter = (extra = {}) => new TronGridAdapter({ name: 'TronGrid', priority: 1, baseUrl, requestTimeout: 1000, ...extra } as any, 'nile');
  const read = (args: any = {}, address = WALLET, a = adapter()) => new Promise<TrxTransfer[]>((resolve, reject) => {
    const out: TrxTransfer[] = [];
    a.streamTransfers({ chain: 'TRX', network: 'nile', address, args })
      .on('data', d => out.push(d))
      .on('error', reject)
      .on('end', () => resolve(out));
  });
  const readError = async (args: any = {}, address = WALLET, a = adapter()) => {
    try {
      await read(args, address, a);
    } catch (err) {
      return err as AdapterError;
    }
    throw new Error('expected the stream to fail');
  };

  beforeEach(async function() {
    requests = [];
    server = http.createServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      requests.push({ url, headers: req.headers });
      respond(requests.length - 1, url, res);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  });

  afterEach(async function() {
    sandbox.restore();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  describe('configuration', function() {
    it('uses TronGrid for mainnet and Nile, and needs an explicit URL anywhere else', function() {
      expect(new TronGridAdapter({ name: 'TronGrid', priority: 1 }, 'mainnet').baseUrl).to.equal('https://api.trongrid.io');
      expect(new TronGridAdapter({ name: 'TronGrid', priority: 1 }, 'nile').baseUrl).to.equal('https://nile.trongrid.io');
      expect(() => new TronGridAdapter({ name: 'TronGrid', priority: 1 }, 'regtest')).to.throw(/no TronGrid URL for regtest/);
    });

    it('takes a baseUrl override only over https, or plain http to loopback', function() {
      const make = (url: string) => () => new TronGridAdapter({ name: 'TronGrid', priority: 1, baseUrl: url }, 'nile');
      expect(make('https://tron-proxy.internal.example')).to.not.throw();
      expect(make('http://127.0.0.1:9000')).to.not.throw();
      expect(make('http://localhost:9000')).to.not.throw();
      expect(make('http://tron-proxy.internal.example')).to.throw(/https/);
      expect(make('ftp://127.0.0.1')).to.throw(/https/);
      expect(make('not a url')).to.throw(/https/);
    });

    it('sends the API key from config.externalProviders.trongrid', async function() {
      sandbox.stub(config, 'externalProviders').value({ trongrid: { apiKey: 'test-key' } });
      respond = pages(page([]));
      await read();
      expect(requests[0].headers['tron-pro-api-key']).to.equal('test-key');
    });

    it('sends no key header without one', async function() {
      sandbox.stub(config, 'externalProviders').value({});
      respond = pages(page([]));
      await read();
      expect(requests[0].headers).to.not.have.property('tron-pro-api-key');
    });
  });

  describe('transfers', function() {
    it('reads native transfers newest first, with direction fields, amount, fee, block and status', async function() {
      respond = pages(page([
        transfer(1, { from: WALLET, to: OTHER, amount: 2_500_000, fee: 1_100_000 }),
        transfer(2, { ret: 'OUT_OF_ENERGY' })
      ]));
      const [sent, failed] = await read();
      expect(sent).to.deep.equal({
        chain: 'TRX', network: 'nile', txid: txid(1), blockHeight: 999, blockTime: new Date(1_700_000_000_000 + 999 * 3000),
        from: WALLET, to: OTHER, value: 2_500_000, fee: 1_100_000
      });
      expect(failed).to.include({ txid: txid(2), fee: 0, error: 'OUT_OF_ENERGY' });
      const query = requests[0].url;
      expect(query.pathname).to.equal(`/v1/accounts/${WALLET}/transactions`);
      expect(query.searchParams.get('order_by')).to.equal('block_timestamp,desc');
      expect(query.searchParams.get('limit')).to.equal('200');
      // Only solidified transactions, so a mined but reversible one is never reported as final
      expect(query.searchParams.get('only_confirmed')).to.equal('true');
    });

    it('pins max_timestamp for the whole walk so new transactions cannot shift the pages', async function() {
      respond = pages(page([transfer(1)], 'fp-1'), page([transfer(2)]));
      await read();
      const [first, second] = requests.map(r => r.url.searchParams.get('max_timestamp'));
      expect(Number(first)).to.be.a('number').and.greaterThan(0);
      expect(second).to.equal(first);
    });

    it('leaves out everything that is not a native transfer', async function() {
      respond = pages(page([transfer(1, { type: 'TransferAssetContract' }), transfer(2, { type: 'TriggerSmartContract' }), transfer(3)]));
      expect((await read()).map(t => t.txid)).to.deep.equal([txid(3)]);
    });

    it('follows the fingerprint across pages and drops repeats', async function() {
      respond = pages(page([transfer(1), transfer(2)], 'fp-1'), page([transfer(2), transfer(3)]));
      expect((await read()).map(t => t.txid)).to.deep.equal([txid(1), txid(2), txid(3)]);
      expect(requests).to.have.length(2);
      expect(requests[0].url.searchParams.has('fingerprint')).to.equal(false);
      expect(requests[1].url.searchParams.get('fingerprint')).to.equal('fp-1');
    });

    it('stops paging once it passes startBlock, and skips blocks after endBlock', async function() {
      respond = pages(page([transfer(1, { block: 60 }), transfer(2, { block: 50 })], 'fp-1'), page([transfer(3, { block: 40 }), transfer(4, { block: 30 })], 'fp-2'));
      expect((await read({ startBlock: 40, endBlock: 55 })).map(t => t.blockHeight)).to.deep.equal([50, 40]);
      // the third page would only hold older blocks
      expect(requests).to.have.length(2);
    });

    it('stops at the limit', async function() {
      respond = pages(page([transfer(1), transfer(2), transfer(3)], 'fp-1'));
      expect((await read({ limit: 2 })).map(t => t.txid)).to.deep.equal([txid(1), txid(2)]);
      expect(requests).to.have.length(1);
    });

    it('rejects an invalid address without asking TronGrid', async function() {
      const err = await readError({}, '0xnot-a-tron-address');
      expect(err.code).to.equal(AdapterErrorCode.INVALID_REQUEST);
      expect(requests).to.have.length(0);
    });
  });

  describe('failures are errors, never an empty or shorter history', function() {
    const cases: Array<[string, (i: number, url: URL, res: http.ServerResponse) => void, AdapterErrorCode, RegExp?]> = [
      ['HTTP 429', (_i, _u, res) => send(res, 429, { success: false, error: 'rate limit' }), AdapterErrorCode.RATE_LIMIT],
      ['HTTP 401', (_i, _u, res) => send(res, 401, { success: false, error: 'ApiKey not exists' }), AdapterErrorCode.AUTH],
      ['HTTP 403', (_i, _u, res) => send(res, 403, 'Forbidden'), AdapterErrorCode.AUTH],
      ['HTTP 503', (_i, _u, res) => send(res, 503, '<html>down</html>'), AdapterErrorCode.UPSTREAM],
      ['a 200 error body', (_i, _u, res) => send(res, 200, { success: false, error: 'server busy', statusCode: 503 }), AdapterErrorCode.UPSTREAM, /error response/],
      ['a 200 body without data', (_i, _u, res) => send(res, 200, { success: true, meta: {} }), AdapterErrorCode.UPSTREAM],
      ['a 200 HTML page', (_i, _u, res) => send(res, 200, '<html>maintenance</html>'), AdapterErrorCode.UPSTREAM],
      ['no answer', () => {}, AdapterErrorCode.TIMEOUT]
    ];
    for (const [name, handler, code, message] of cases) {
      it(`fails on ${name}`, async function() {
        respond = handler;
        const err = await readError();
        expect(err).to.be.instanceOf(AdapterError);
        expect(err.code).to.equal(code);
        if (message) expect(err.message).to.match(message);
      });
    }

    it('fails when a later page fails, after earlier pages were read', async function() {
      respond = (i, _u, res) => (i === 0 ? send(res, 200, page([transfer(1)], 'fp-1')) : send(res, 429, {}));
      const a = adapter();
      const seen: string[] = [];
      const err = await new Promise<any>(resolve => {
        a.streamTransfers({ chain: 'TRX', network: 'nile', address: WALLET, args: {} })
          .on('data', d => seen.push(d.txid))
          .on('error', resolve)
          .on('end', () => resolve(null));
      });
      expect(seen).to.deep.equal([txid(1)]);
      expect(err?.code).to.equal(AdapterErrorCode.RATE_LIMIT);
    });

    it('never repeats provider text, which could echo the API key', async function() {
      sandbox.stub(config, 'externalProviders').value({ trongrid: { apiKey: 'secret-key-123' } });
      for (const [status, body] of [[200, { success: false, error: 'bad key secret-key-123' }], [500, { error: 'secret-key-123' }], [400, 'secret-key-123']] as Array<[number, any]>) {
        respond = (_i, _u, res) => send(res, status, body);
        const err = await readError();
        expect(err.message).to.not.include('secret-key-123');
        expect(err.stack).to.not.include('secret-key-123');
      }
    });

    it('does not follow redirects, so the key is never sent to another host', async function() {
      respond = (i, _u, res) => {
        if (i === 0) {
          res.writeHead(302, { Location: `${baseUrl}/elsewhere` });
          res.end();
        } else {
          send(res, 200, page([]));
        }
      };
      expect((await readError()).code).to.equal(AdapterErrorCode.UPSTREAM);
      expect(requests).to.have.length(1);
    });

    it('fails rather than loop when TronGrid repeats a fingerprint', async function() {
      respond = (_i, _u, res) => send(res, 200, page([transfer(1)], 'fp-1'));
      expect((await readError()).message).to.match(/repeated/);
    });

    it('fails on an amount it cannot hold exactly', async function() {
      respond = pages(page([transfer(1, { amount: 2 ** 53 })]));
      expect((await readError()).message).to.match(/amount/);
    });

    for (const [name, mutate] of [
      ['txID', t => delete t.txID],
      ['blockNumber', t => delete t.blockNumber],
      ['owner address', t => (t.raw_data.contract[0].parameter.value.owner_address = 'zz')],
      ['fee', t => (t.ret[0].fee = -1)]
    ] as Array<[string, (t: any) => void]>) {
      it(`fails on a transfer with a bad ${name}`, async function() {
        const t = transfer(1, { fee: 0 });
        mutate(t);
        respond = pages(page([t]));
        expect((await readError()).code).to.equal(AdapterErrorCode.UPSTREAM);
      });
    }
  });
});
