import * as http from 'http';
import { TronWeb, Validation } from '@bitpay-labs/crypto-wallet-core';
import { expect } from 'chai';
import sinon from 'sinon';
import config from '../../../src/config';
import { AdapterError, AdapterErrorCode } from '../../../src/providers/chain-state/external/adapters/errors';
import { TransientReceiptError, TronGridAdapter, TronGridTokenTransferStream, TrxTokenReceipt, TrxTokenTransferRecord, TrxTransfer } from '../../../src/providers/chain-state/external/adapters/trongrid';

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

    it('takes native addresses in either form TronGrid may use: 41-prefixed hex (any case) or Base58', async function() {
      const t = transfer(1);
      t.raw_data.contract[0].parameter.value.owner_address = OTHER;
      t.raw_data.contract[0].parameter.value.to_address = hex(WALLET).toUpperCase().replace(/^41/, '41');
      respond = pages(page([t]));
      const [out] = await read();
      expect(out).to.include({ from: OTHER, to: WALLET });
    });

    it('leaves out everything that is not a native transfer', async function() {
      respond = pages(page([transfer(1, { type: 'TransferAssetContract' }), transfer(2, { type: 'TriggerSmartContract' }), transfer(3)]));
      expect((await read()).map(t => t.txid)).to.deep.equal([txid(3)]);
    });

    it('ignores the internal transactions nested in a transaction, as TronGrid documents them', async function() {
      // A contract call that sent TRX to the wallet from inside the contract: not a TransferContract
      const call = transfer(1, { type: 'TriggerSmartContract' });
      call.internal_transactions = [{
        internal_tx_id: txid(99), from_address: hex(OTHER), to_address: hex(WALLET), data: { call_value: { _: 5_000_000 } }
      }] as any;
      respond = pages(page([call, transfer(2)]));
      expect((await read()).map(t => t.txid)).to.deep.equal([txid(2)]);
    });

    it('reads on past a page with no native transfer, rather than wait forever', async function() {
      respond = pages(page([transfer(1, { type: 'TriggerSmartContract' })], 'fp-1'), page([transfer(2)]));
      expect((await read()).map(t => t.txid)).to.deep.equal([txid(2)]);
      expect(requests).to.have.length(2);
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
      // Native addresses: 41-prefixed hex or Base58 only
      ['owner address as 0x hex', t => (t.raw_data.contract[0].parameter.value.owner_address = '0x' + hex(OTHER).slice(2))],
      ['owner address with a non-hex character', t => (t.raw_data.contract[0].parameter.value.owner_address = hex(OTHER).slice(0, -1) + 'g')],
      ['owner address in Base58 with a wrong checksum', t => (t.raw_data.contract[0].parameter.value.owner_address = OTHER.slice(0, -1) + 'N')],
      ['owner address with another prefix', t => (t.raw_data.contract[0].parameter.value.owner_address = '42' + hex(OTHER).slice(2))],
      ['recipient address of the wrong length', t => (t.raw_data.contract[0].parameter.value.to_address = hex(WALLET) + '00')],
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
  describe('TRC-20 transfers', function() {
    // A public mainnet contract address used only as a string here; nothing is fetched
    const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
    const TIME = (n: number) => 1_700_000_000_000 + (1000 - n) * 3000;
    const item = (n: number, opts: { from?: string; to?: string; value?: any; type?: string; token?: string; time?: number } = {}) => ({
      transaction_id: txid(n),
      token_info: { symbol: 'USDT', address: opts.token ?? TOKEN, decimals: 6, name: 'Tether USD' },
      block_timestamp: opts.time ?? TIME(n),
      from: opts.from ?? OTHER,
      to: opts.to ?? WALLET,
      type: opts.type ?? 'Transfer',
      value: opts.value ?? '1000000'
    });
    // The node's receipts, by txid; a test edits them
    let receipts: { [txid: string]: TrxTokenReceipt | null };
    let receiptCalls: string[];
    const receipt = (n: number, transfers: Array<{ from?: string; to?: string; value?: string }> = [{}], extra: Partial<TrxTokenReceipt> = {}): TrxTokenReceipt => ({
      txid: txid(n),
      blockHeight: 1000 - n,
      blockTime: TIME(n),
      fee: 345_000,
      result: 'SUCCESS',
      transfers: transfers.map(t => ({ from: t.from ?? OTHER, to: t.to ?? WALLET, value: t.value ?? '1000000' })),
      ...extra
    });
    const getReceipt = async (id: string) => {
      receiptCalls.push(id);
      if (!(id in receipts)) throw new Error('unexpected receipt lookup');
      return receipts[id];
    };
    const readTokens = (args: any = {}, tokenAddress = TOKEN, address = WALLET) => new Promise<TrxTokenTransferRecord[]>((resolve, reject) => {
      const out: TrxTokenTransferRecord[] = [];
      adapter().streamTokenTransfers({ chain: 'TRX', network: 'nile', address, tokenAddress, args }, getReceipt)
        .on('data', d => out.push(d))
        .on('error', reject)
        .on('end', () => resolve(out));
    });
    const readTokensError = async (args: any = {}, tokenAddress = TOKEN) => {
      try {
        await readTokens(args, tokenAddress);
      } catch (err) {
        return err as AdapterError;
      }
      throw new Error('expected the stream to fail');
    };

    // The default waits between receipt lookups; every test here retries without them
    let delays: number[];
    beforeEach(function() {
      receipts = {};
      receiptCalls = [];
      delays = TronGridTokenTransferStream.RECEIPT_RETRY_DELAYS_MS;
      TronGridTokenTransferStream.RECEIPT_RETRY_DELAYS_MS = [0, 0];
    });

    afterEach(function() {
      TronGridTokenTransferStream.RECEIPT_RETRY_DELAYS_MS = delays;
    });

    it('asks TronGrid for confirmed transfers of that one contract, newest first', async function() {
      respond = pages(page([]));
      await readTokens();
      const { url } = requests[0];
      expect(url.pathname).to.equal(`/v1/accounts/${WALLET}/transactions/trc20`);
      expect(url.searchParams.get('only_confirmed')).to.equal('true');
      expect(url.searchParams.get('contract_address')).to.equal(TOKEN);
      expect(url.searchParams.get('order_by')).to.equal('block_timestamp,desc');
      expect(url.searchParams.get('limit')).to.equal('200');
      expect(Number(url.searchParams.get('max_timestamp'))).to.be.a('number').and.be.greaterThan(0);
    });

    it('takes block, fee and the exact amounts from the receipt, and leaves out approvals', async function() {
      const big = (2n ** 80n + 7n).toString();
      receipts[txid(1)] = receipt(1, [{ from: WALLET, to: OTHER, value: big }]);
      receipts[txid(2)] = receipt(2);
      respond = pages(page([item(1, { from: WALLET, to: OTHER, value: big }), item(3, { type: 'Approval' }), item(2)]));
      expect(await readTokens()).to.deep.equal([
        { chain: 'TRX', network: 'nile', tokenAddress: TOKEN, txid: txid(1), blockHeight: 999, blockTime: new Date(TIME(1)), fee: 345_000, transfers: [{ from: WALLET, to: OTHER, value: big }] },
        { chain: 'TRX', network: 'nile', tokenAddress: TOKEN, txid: txid(2), blockHeight: 998, blockTime: new Date(TIME(2)), fee: 345_000, transfers: [{ from: OTHER, to: WALLET, value: '1000000' }] }
      ]);
      expect(receiptCalls).to.deep.equal([txid(1), txid(2)]);
    });

    it('keeps every event of a transaction, identical ones included, and reads its receipt once', async function() {
      receipts[txid(1)] = receipt(1, [{ value: '5' }, { value: '5' }]);
      receipts[txid(2)] = receipt(2);
      // TronGrid lists one item per event; items of one block can interleave
      respond = pages(page([item(1, { value: '5' }), item(2), item(1, { value: '5' })]));
      const out = await readTokens();
      expect(out.map(r => [r.txid, r.transfers.length])).to.deep.equal([[txid(1), 2], [txid(2), 1]]);
      expect(receiptCalls).to.deep.equal([txid(1), txid(2)]);
    });

    it('stops once a receipt is before startBlock, skips blocks after endBlock, and stops at the limit', async function() {
      for (const n of [1, 2, 3, 4]) receipts[txid(n)] = receipt(n);
      respond = (_i, _u, res) => send(res, 200, page([item(1), item(2), item(3), item(4)]));
      expect((await readTokens({ startBlock: 997, endBlock: 998 })).map(r => r.txid)).to.deep.equal([txid(2), txid(3)]);
      expect(receiptCalls).to.deep.equal([txid(1), txid(2), txid(3), txid(4)]);
      expect((await readTokens({ limit: 1 })).map(r => r.txid)).to.deep.equal([txid(1)]);
    });

    it('asks for one page at a time while a page waits on its receipts, so no page is read twice or cut short', async function() {
      const many = Array.from({ length: 40 }, (_, n) => n + 1);
      respond = pages(page(many.slice(0, 20).map(n => item(n)), 'fp-1'), page(many.slice(20).map(n => item(n))));
      const slow = async (id: string) => {
        receiptCalls.push(id);
        // A node answers later than TronGrid's next page would
        await new Promise(resolve => setTimeout(resolve, 2));
        return receipt(many.find(n => txid(n) === id)!);
      };
      const out = await new Promise<TrxTokenTransferRecord[]>((resolve, reject) => {
        const got: TrxTokenTransferRecord[] = [];
        adapter().streamTokenTransfers({ chain: 'TRX', network: 'nile', address: WALLET, tokenAddress: TOKEN, args: {} }, slow)
          .on('data', d => got.push(d))
          .on('error', reject)
          .on('end', () => resolve(got));
      });
      expect(out.map(r => r.txid)).to.deep.equal(many.map(txid));
      expect(requests.map(r => r.url.searchParams.get('fingerprint'))).to.deep.equal([null, 'fp-1']);
    });

    it('follows the fingerprint across pages', async function() {
      receipts[txid(1)] = receipt(1);
      receipts[txid(2)] = receipt(2);
      respond = pages(page([item(1)], 'fp-1'), page([item(2)]));
      expect((await readTokens()).map(r => r.txid)).to.deep.equal([txid(1), txid(2)]);
      expect(requests[1].url.searchParams.get('fingerprint')).to.equal('fp-1');
    });

    it('validates the token address with CWC for the stream\'s network', async function() {
      const validate = sandbox.spy(Validation, 'validateAddress');
      respond = pages(page([]));
      await readTokens();
      expect(validate.calledWith('TRX', 'nile', TOKEN)).to.equal(true);
    });

    it('refuses a token address that is not a Base58 TRON address, without asking TronGrid', async function() {
      respond = pages(page([]));
      for (const bad of ['41' + 'ab'.repeat(20), 'not-an-address', TronWeb.address.toHex(TOKEN), TOKEN.slice(0, -1) + 'g', 123, [TOKEN]] as any[]) {
        const err = await readTokensError({}, bad);
        expect(err.code).to.equal(AdapterErrorCode.INVALID_REQUEST);
      }
      expect(requests).to.have.length(0);
    });

    const failures: Array<[string, () => void, RegExp]> = [
      ['an item of another contract', () => respond = pages(page([item(1, { token: OTHER })])), /another contract/],
      ...['1.5', '-1', '0x10', '', '01', (2n ** 256n).toString()].map(value =>
        [`value ${JSON.stringify(value)}`, () => respond = pages(page([item(1, { value })])), /value/] as [string, () => void, RegExp]),
      ['a numeric value', () => respond = pages(page([item(1, { value: 5 })])), /value/],
      ['a bad transaction_id', () => respond = pages(page([{ ...item(1), transaction_id: 'xyz' }])), /transaction_id/],
      ['a bad from address', () => respond = pages(page([item(1, { from: 'zz' })])), /from/],
      // TRC-20 items give Base58 addresses; any other form is not TronGrid's answer
      ['a from address in hex', () => respond = pages(page([item(1, { from: hex(OTHER) })])), /from/],
      ['a to address with a wrong checksum', () => respond = pages(page([item(1, { to: WALLET.slice(0, -1) + 'J' })])), /to/],
      ['an item the receipt does not have', () => {
        receipts[txid(1)] = receipt(1, [{ value: '999' }]);
        respond = pages(page([item(1)]));
      }, /receipt/],
      ['a transaction the node has no block for', () => {
        receipts[txid(1)] = null;
        respond = pages(page([item(1)]));
      }, /not in a block/],
      ['a receipt from another block time', () => {
        receipts[txid(1)] = receipt(1, [{}], { blockTime: TIME(1) + 3000 });
        respond = pages(page([item(1)]));
      }, /block time/],
      ['a reverted receipt', () => {
        receipts[txid(1)] = receipt(1, [{}], { result: 'REVERT' });
        respond = pages(page([item(1)]));
      }, /REVERT/]
    ];
    for (const [name, setup, message] of failures) {
      it(`fails on ${name}`, async function() {
        setup();
        const err = await readTokensError();
        expect(err).to.be.instanceOf(AdapterError);
        expect(err.code).to.equal(AdapterErrorCode.UPSTREAM);
        expect(err.message).to.match(message);
      });
    }

    describe('receipt lookups', function() {
      // The lookup's answers for txid(1), in order; an Error is thrown
      const answers = (...xs: Array<TrxTokenReceipt | null | Error>) => {
        let i = 0;
        return async (id: string) => {
          receiptCalls.push(id);
          const x = xs[Math.min(i++, xs.length - 1)];
          if (x instanceof Error) throw x;
          return x;
        };
      };
      const readWith = (lookup: (id: string) => Promise<TrxTokenReceipt | null>) => new Promise<TrxTokenTransferRecord[]>((resolve, reject) => {
        const out: TrxTokenTransferRecord[] = [];
        adapter().streamTokenTransfers({ chain: 'TRX', network: 'nile', address: WALLET, tokenAddress: TOKEN, args: {} }, lookup)
          .on('data', d => out.push(d))
          .on('error', reject)
          .on('end', () => resolve(out));
      });
      const readWithError = async (lookup: (id: string) => Promise<TrxTokenReceipt | null>) => {
        try {
          await readWith(lookup);
        } catch (err) {
          return err as AdapterError;
        }
        throw new Error('expected the stream to fail');
      };

      beforeEach(function() {
        // Every walk, the same page
        respond = (_i, _u, res) => send(res, 200, page([item(1)]));
      });

      it('waits a little between at most three lookups by default', function() {
        expect(delays).to.have.length(2);
        expect(delays.every(d => d > 0 && d <= 2000)).to.equal(true);
      });

      // The receipt lookup marks the failures that may pass (bitcore-node's TRX module does, from TrxRpc's status)
      const passing = (code: AdapterErrorCode) => new TransientReceiptError('TRX node', code, 'receipt lookup failed');
      for (const [name, transient] of [
        ['a server error', passing(AdapterErrorCode.UPSTREAM)],
        ['a timeout', passing(AdapterErrorCode.TIMEOUT)],
        ['throttling', passing(AdapterErrorCode.RATE_LIMIT)],
        ['a node that has not reached the block yet', null]
      ] as Array<[string, AdapterError | null]>) {
        it(`retries after ${name}`, async function() {
          const out = await readWith(answers(transient, receipt(1)));
          expect(out.map(r => r.txid)).to.deep.equal([txid(1)]);
          expect(receiptCalls).to.deep.equal([txid(1), txid(1)]);
        });
      }

      it('gives up after three lookups, with the history failed rather than shortened', async function() {
        const err = await readWithError(answers(passing(AdapterErrorCode.UPSTREAM)));
        expect(err.code).to.equal(AdapterErrorCode.UPSTREAM);
        expect(receiptCalls).to.have.length(3);
      });

      it('fails at once on a failure not marked as passing: a malformed answer, or a lookup that is not an AdapterError', async function() {
        expect((await readWithError(answers(new AdapterError('TRX node', AdapterErrorCode.UPSTREAM, 'malformed'), receipt(1)))).code).to.equal(AdapterErrorCode.UPSTREAM);
        expect(receiptCalls).to.have.length(1);
        receiptCalls = [];
        expect((await readWithError(answers(new Error('boom'), receipt(1)))).code).to.equal(AdapterErrorCode.UPSTREAM);
        expect(receiptCalls).to.have.length(1);
      });

      it('fails at once on an authentication failure', async function() {
        const err = await readWithError(answers(new AdapterError('TRX node', AdapterErrorCode.AUTH), receipt(1)));
        expect(err.code).to.equal(AdapterErrorCode.AUTH);
        expect(receiptCalls).to.have.length(1);
      });

      it('never retries a receipt that was read: a reverted one or one that does not match TronGrid', async function() {
        expect((await readWithError(answers(receipt(1, [{}], { result: 'REVERT' }), receipt(1)))).message).to.match(/REVERT/);
        expect(receiptCalls).to.have.length(1);
        receiptCalls = [];
        expect((await readWithError(answers(receipt(1, [{ value: '999' }]), receipt(1)))).message).to.match(/receipt/);
        expect(receiptCalls).to.have.length(1);
      });

      it('retries within a budget for the whole walk, so a busy wallet cannot multiply its lookups', async function() {
        const many = Array.from({ length: 20 }, (_, n) => n + 1);
        respond = pages(page(many.map(n => item(n))));
        const failedOnce = new Set<string>();
        const err = await readWithError(async id => {
          receiptCalls.push(id);
          if (!failedOnce.has(id)) {
            failedOnce.add(id);
            throw passing(AdapterErrorCode.UPSTREAM);
          }
          return receipt(many.find(n => txid(n) === id)!);
        });
        expect(err.code).to.equal(AdapterErrorCode.UPSTREAM);
        const retries = receiptCalls.length - new Set(receiptCalls).size;
        expect(retries).to.equal(TronGridTokenTransferStream.RECEIPT_RETRY_BUDGET);
      });
    });

    it('fails when the receipt lookup fails, with an error from the lookup', async function() {
      respond = pages(page([item(1)]));
      const err = await readTokensError();
      expect(err).to.be.instanceOf(AdapterError);
      expect(err.code).to.equal(AdapterErrorCode.UPSTREAM);
    });

    it('fails on throttling like native history', async function() {
      respond = (_i, _u, res) => send(res, 429, {});
      expect((await readTokensError()).code).to.equal(AdapterErrorCode.RATE_LIMIT);
    });
  });
});
