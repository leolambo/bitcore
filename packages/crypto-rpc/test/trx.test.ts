import crypto from 'crypto';
import http from 'http';
import util from 'util';
import { AddressInfo } from 'net';
import { Deriver, Transactions, TronWeb } from '@bitpay-labs/crypto-wallet-core';
import { expect } from 'chai';
import { CryptoRpc } from '../index';
import { TrxRpc } from '../lib/trx/TrxRpc';

// Throwaway keys made per run; nothing here is a fixture secret
const randomAddress = () => Deriver.getAddress('TRX', 'mainnet', crypto.createECDH('secp256k1').generateKeys('hex', 'compressed'));
const FROM = randomAddress();
const TO = randomAddress();
const BLOCK_ID = '00000000000003e8' + 'ab'.repeat(24);

describe('TRX RPC', function() {
  this.timeout(5000);
  let server: http.Server;
  let port: number;
  let requests: Array<{ method: string; path: string; body: any; headers: http.IncomingHttpHeaders }>;
  // path -> [status, body], or 'hang' to never answer; replaced per test
  let routes: { [path: string]: [number, any] | 'hang' };

  const rpc = () => new TrxRpc({ chain: 'TRX', protocol: 'http', host: '127.0.0.1', port });
  const unsignedTx = () => Transactions.create({
    chain: 'TRX',
    from: FROM,
    recipients: [{ address: TO, amount: 1_000_000 }],
    refBlockBytes: '03e8',
    refBlockHash: 'abababababababab',
    expiration: 1_700_000_060_000,
    timestamp: 1_700_000_000_000
  });

  beforeEach(async function() {
    requests = [];
    routes = {};
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        requests.push({ method: req.method!, path: req.url!, body: raw ? JSON.parse(raw) : undefined, headers: req.headers });
        const route = routes[req.url!] || [404, { Error: 'no route' }];
        if (route === 'hang') return;
        const [status, body] = route;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async function() {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  describe('configuration', function() {
    for (const missing of ['protocol', 'host', 'port']) {
      it(`refuses to start without an explicit ${missing}`, function() {
        const config: any = { chain: 'TRX', protocol: 'http', host: '127.0.0.1', port: 1 };
        delete config[missing];
        expect(() => new TrxRpc(config)).to.throw(/explicit protocol, host and port/);
      });
    }

    it('refuses protocols other than http and https', function() {
      expect(() => new TrxRpc({ protocol: 'ws', host: '127.0.0.1', port: 1 })).to.throw(/http or https/);
    });

    it('is the TRX client of CryptoRpc', function() {
      const client = new CryptoRpc({ chain: 'TRX', protocol: 'http', host: '127.0.0.1', port }).get();
      expect(client).to.be.instanceOf(TrxRpc);
    });

    it('makes no request until asked', function() {
      rpc();
      expect(requests).to.deep.equal([]);
    });
  });

  describe('getTip', function() {
    it('returns the latest block height, id and block time', async function() {
      routes['/wallet/getnowblock'] = [200, { blockID: BLOCK_ID, block_header: { raw_data: { number: 1000, timestamp: 1_700_000_000_000 } } }];
      expect(await rpc().getTip()).to.deep.equal({ height: 1000, hash: BLOCK_ID, time: 1_700_000_000_000 });
      expect(requests[0]).to.include({ method: 'POST', path: '/wallet/getnowblock' });
    });

    it('rejects a block without a time', async function() {
      routes['/wallet/getnowblock'] = [200, { blockID: BLOCK_ID, block_header: { raw_data: { number: 1000 } } }];
      await expectReject(rpc().getTip(), /block time/);
    });

    it('rejects a block id that does not start with its number', async function() {
      routes['/wallet/getnowblock'] = [200, { blockID: BLOCK_ID, block_header: { raw_data: { number: 1001, timestamp: 1 } } }];
      await expectReject(rpc().getTip(), /block id/);
    });

    it('rejects a malformed block id', async function() {
      routes['/wallet/getnowblock'] = [200, { blockID: 'zz', block_header: { raw_data: { number: 1000, timestamp: 1 } } }];
      await expectReject(rpc().getTip(), /block id/);
    });
  });

  describe('accounts', function() {
    it('returns the balance in sun', async function() {
      routes['/wallet/getaccount'] = [200, { address: FROM, balance: 10_000_000_000 }];
      expect(await rpc().getBalance({ address: FROM })).to.equal(10_000_000_000);
      expect(requests[0].body).to.deep.equal({ address: FROM, visible: true });
    });

    it('returns zero for an account that does not exist on chain', async function() {
      routes['/wallet/getaccount'] = [200, {}];
      expect(await rpc().getBalance({ address: TO })).to.equal(0);
    });

    it('treats an existing account without a balance field as zero', async function() {
      routes['/wallet/getaccount'] = [200, { address: FROM }];
      expect(await rpc().getBalance({ address: FROM })).to.equal(0);
    });

    it('reports whether an account is activated', async function() {
      routes['/wallet/getaccount'] = [200, { address: FROM, balance: 5 }];
      expect(await rpc().getAccountInfo({ address: FROM })).to.deep.equal({ address: FROM, balance: 5, activated: true });
      routes['/wallet/getaccount'] = [200, {}];
      expect(await rpc().getAccountInfo({ address: TO })).to.deep.equal({ address: TO, balance: 0, activated: false });
    });

    it('rejects an invalid address without asking the node', async function() {
      await expectReject(rpc().getBalance({ address: 'Tnope' }), /Invalid TRX address/);
      expect(requests).to.deep.equal([]);
    });

    it('rejects a balance that is not a safe whole number', async function() {
      routes['/wallet/getaccount'] = [200, { address: FROM, balance: '12' }];
      await expectReject(rpc().getBalance({ address: FROM }), /balance/);
    });

    it('surfaces node errors without repeating the node\'s text', async function() {
      routes['/wallet/getaccount'] = [200, { Error: 'class org.tron.Something : boom' }];
      const err = await rejection(rpc().getBalance({ address: FROM }));
      expect(err.message).to.equal('TRX node getaccount failed: error response');
    });

    it('surfaces HTTP failures', async function() {
      routes['/wallet/getaccount'] = [500, 'down'];
      await expectReject(rpc().getBalance({ address: FROM }), /500/);
    });
  });

  describe('getAccountResources', function() {
    it('returns the remaining free and staked bandwidth', async function() {
      routes['/wallet/getaccountresource'] = [200, { freeNetLimit: 5000, freeNetUsed: 300, NetLimit: 2000, NetUsed: 500, TotalNetLimit: 43200000000 }];
      expect(await rpc().getAccountResources({ address: FROM })).to.deep.equal({ freeNetRemaining: 4700, stakedNetRemaining: 1500 });
    });

    it('counts omitted fields as zero, as the node omits zeros', async function() {
      routes['/wallet/getaccountresource'] = [200, { freeNetLimit: 5000 }];
      expect(await rpc().getAccountResources({ address: FROM })).to.deep.equal({ freeNetRemaining: 5000, stakedNetRemaining: 0 });
    });

    it('never reports more used than available as negative', async function() {
      routes['/wallet/getaccountresource'] = [200, { freeNetLimit: 5000, freeNetUsed: 6000 }];
      expect(await rpc().getAccountResources({ address: FROM })).to.deep.equal({ freeNetRemaining: 0, stakedNetRemaining: 0 });
    });

    it('rejects values that are not whole numbers', async function() {
      routes['/wallet/getaccountresource'] = [200, { freeNetLimit: 'lots' }];
      await expectReject(rpc().getAccountResources({ address: FROM }), /resource/);
    });
  });

  describe('getChainParameters', function() {
    const params = (extra: object[] = []) => ({
      chainParameter: [
        { key: 'getTransactionFee', value: 1000 },
        { key: 'getCreateAccountFee', value: 100000 },
        { key: 'getCreateNewAccountFeeInSystemContract', value: 1000000 },
        { key: 'getCreateNewAccountBandwidthRate', value: 1 },
        ...extra
      ]
    });

    it('returns the fee parameters', async function() {
      routes['/wallet/getchainparameters'] = [200, params()];
      expect(await rpc().getChainParameters()).to.deep.equal({
        transactionFee: 1000,
        createAccountFee: 100000,
        createNewAccountFeeInSystemContract: 1000000,
        createNewAccountBandwidthRate: 1
      });
    });

    it('reads a listed parameter without a value as zero', async function() {
      const body = params();
      delete (body.chainParameter[2] as any).value;
      routes['/wallet/getchainparameters'] = [200, body];
      expect((await rpc().getChainParameters()).createNewAccountFeeInSystemContract).to.equal(0);
    });

    it('rejects a missing parameter', async function() {
      const body = params();
      body.chainParameter.splice(0, 1);
      routes['/wallet/getchainparameters'] = [200, body];
      await expectReject(rpc().getChainParameters(), /getTransactionFee/);
    });

    it('gives the bandwidth price per kB as the fee rate', async function() {
      routes['/wallet/getchainparameters'] = [200, params()];
      expect(await rpc().estimateFee()).to.equal(1_000_000);
    });

    it('refuses a fee rate it cannot hold exactly', async function() {
      const body = params();
      (body.chainParameter[0] as any).value = Math.floor(Number.MAX_SAFE_INTEGER / 1000) + 1;
      routes['/wallet/getchainparameters'] = [200, body];
      await expectReject(rpc().estimateFee(), /exact/);
    });
  });

  describe('sendRawTransaction', function() {
    it('broadcasts the exact hex and returns its txid', async function() {
      const rawTx = unsignedTx();
      const txid = Transactions.getHash({ chain: 'TRX', tx: rawTx });
      routes['/wallet/broadcasthex'] = [200, { result: true, txid }];
      expect(await rpc().sendRawTransaction({ rawTx })).to.equal(txid);
      expect(requests[0]).to.deep.include({ method: 'POST', path: '/wallet/broadcasthex', body: { transaction: rawTx } });
    });

    it('rejects a txid that does not match the transaction', async function() {
      routes['/wallet/broadcasthex'] = [200, { result: true, txid: '00'.repeat(32) }];
      await expectReject(rpc().sendRawTransaction({ rawTx: unsignedTx() }), /txid/);
    });

    it('surfaces the node rejection by its code only', async function() {
      const message = Buffer.from('Validate signature error').toString('hex');
      routes['/wallet/broadcasthex'] = [200, { result: false, code: 'SIGERROR', message }];
      const err = await rejection(rpc().sendRawTransaction({ rawTx: unsignedTx() }));
      expect(err.message).to.equal('TRX broadcast rejected: SIGERROR');
      expect(err.code).to.equal('SIGERROR');
    });

    it('does not repeat a rejection code that is not a plain code', async function() {
      routes['/wallet/broadcasthex'] = [200, { result: false, code: 'key=synthetic-key', message: '' }];
      expect((await rejection(rpc().sendRawTransaction({ rawTx: unsignedTx() }))).message).to.equal('TRX broadcast rejected: UNKNOWN');
    });

    it('rejects input that is not a TRX transaction without asking the node', async function() {
      await expectReject(rpc().sendRawTransaction({ rawTx: 'not hex' }), /hex/);
      await expectReject(rpc().sendRawTransaction({ rawTx: 'abcd' }), /TRX transaction/);
      expect(requests).to.deep.equal([]);
    });
  });

  describe('getTransaction', function() {
    it('returns the block and result of a mined transaction', async function() {
      const txid = 'cd'.repeat(32);
      routes['/wallet/gettransactionbyid'] = [200, { txID: txid, ret: [{ contractRet: 'SUCCESS' }], raw_data_hex: 'aa' }];
      routes['/wallet/gettransactioninfobyid'] = [200, { id: txid, blockNumber: 1000, blockTimeStamp: 5, fee: 0 }];
      expect(await rpc().getTransaction({ txid })).to.deep.equal({ txid, blockHeight: 1000, blockTime: 5, fee: 0, result: 'SUCCESS' });
    });

    it('returns null for an unknown transaction', async function() {
      routes['/wallet/gettransactionbyid'] = [200, {}];
      expect(await rpc().getTransaction({ txid: 'cd'.repeat(32) })).to.equal(null);
    });

    it('reports a known but unmined transaction without a block', async function() {
      const txid = 'cd'.repeat(32);
      routes['/wallet/gettransactionbyid'] = [200, { txID: txid, ret: [{}] }];
      routes['/wallet/gettransactioninfobyid'] = [200, {}];
      expect(await rpc().getTransaction({ txid })).to.deep.equal({ txid, blockHeight: null, blockTime: null, fee: null, result: null });
    });

    it('rejects a malformed txid without asking the node', async function() {
      await expectReject(rpc().getTransaction({ txid: 'xyz' }), /txid/);
      expect(requests).to.deep.equal([]);
    });
  });

  describe('TRC-20 reads', function() {
    const TOKEN = randomAddress();
    const tokenHex = () => TronWeb.address.toHex(TOKEN).slice(2).toLowerCase();
    const word = (hexOrBig: string | bigint) => (typeof hexOrBig === 'bigint' ? hexOrBig.toString(16) : hexOrBig).padStart(64, '0');
    const addrWord = (base58: string) => word(TronWeb.address.toHex(base58).slice(2).toLowerCase());
    const abiString = (s: string) => {
      const bytes = Buffer.from(s, 'utf8').toString('hex');
      return word(32n) + word(BigInt(bytes.length / 2)) + bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0');
    };
    const constant = (hex: string) => [200, { result: { result: true }, energy_used: 300, constant_result: [hex], transaction: { ret: [{}] } }] as [number, any];
    const TRANSFER_TOPIC = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const transferLog = (from: string, to: string, value: bigint, contractHex = tokenHex()) =>
      ({ address: contractHex, topics: [TRANSFER_TOPIC, addrWord(from), addrWord(to)], data: word(value) });

    describe('getTokenBalance', function() {
      it('calls balanceOf read-only and returns the exact amount', async function() {
        const big = 2n ** 70n + 1n;
        routes['/wallet/triggerconstantcontract'] = constant(word(big));
        expect(await rpc().getTokenBalance({ address: FROM, tokenAddress: TOKEN })).to.equal(big);
        expect(requests[0].body).to.deep.equal({
          owner_address: FROM,
          contract_address: TOKEN,
          function_selector: 'balanceOf(address)',
          parameter: addrWord(FROM),
          visible: true
        });
      });

      it('rejects a call the node could not run, without its message', async function() {
        routes['/wallet/triggerconstantcontract'] = [200, { result: { code: 'CONTRACT_VALIDATE_ERROR', message: '736563726574' } }];
        await expectReject(rpc().getTokenBalance({ address: FROM, tokenAddress: TOKEN }), /^TRX node triggerconstantcontract failed: CONTRACT_VALIDATE_ERROR$/);
      });

      it('rejects a reverted call', async function() {
        routes['/wallet/triggerconstantcontract'] = [200, { result: { result: true }, constant_result: [word(5n)], transaction: { ret: [{ ret: 'FAILED' }] } }];
        await expectReject(rpc().getTokenBalance({ address: FROM, tokenAddress: TOKEN }), /reverted/);
      });

      it('rejects an answer that is not one uint256 (e.g. no contract at the address)', async function() {
        for (const out of [[''], [word(1n) + word(2n)], ['zz'.repeat(32)], []]) {
          routes['/wallet/triggerconstantcontract'] = [200, { result: { result: true }, constant_result: out, transaction: { ret: [{}] } }];
          await expectReject(rpc().getTokenBalance({ address: FROM, tokenAddress: TOKEN }), /unexpected balanceOf result/);
        }
      });

      it('refuses a token address that is not a Base58 TRON address, without asking the node', async function() {
        const wrongChecksum = TOKEN.slice(0, -1) + (TOKEN.endsWith('a') ? 'b' : 'a');
        for (const tokenAddress of ['41' + 'ab'.repeat(20), TronWeb.address.toHex(TOKEN), '0x' + 'ab'.repeat(20), 'T123', wrongChecksum, 123, null, [TOKEN]] as any[]) {
          await expectReject(rpc().getTokenBalance({ address: FROM, tokenAddress }), /Invalid TRX token address/);
        }
        expect(requests).to.deep.equal([]);
      });
    });

    describe('getTokenInfo', function() {
      // Answers each metadata call with the given raw output
      const metadata = (outs: { name?: string; symbol?: string; decimals?: string }) => {
        const out = { 'name()': abiString('Tether USD'), 'symbol()': abiString('USDT'), 'decimals()': word(6n) };
        if (outs.name !== undefined) out['name()'] = outs.name;
        if (outs.symbol !== undefined) out['symbol()'] = outs.symbol;
        if (outs.decimals !== undefined) out['decimals()'] = outs.decimals;
        server.removeAllListeners('request');
        server.on('request', (req, res) => {
          const chunks: Buffer[] = [];
          req.on('data', c => chunks.push(c));
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            requests.push({ method: req.method!, path: req.url!, body, headers: req.headers });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ result: { result: true }, constant_result: [out[body.function_selector]], transaction: { ret: [{}] } }));
          });
        });
      };

      it('reads name, symbol and decimals', async function() {
        metadata({});
        expect(await rpc().getTokenInfo({ tokenAddress: TOKEN })).to.deep.equal({ name: 'Tether USD', symbol: 'USDT', decimals: 6 });
        expect(requests.map(r => r.body.contract_address)).to.deep.equal([TOKEN, TOKEN, TOKEN]);
      });

      it('reads an empty name and one longer than a word, and decimals up to 255', async function() {
        const long = 'A token name that is longer than thirty-two bytes \u00e9';
        metadata({ name: abiString(long), symbol: abiString(''), decimals: word(255n) });
        expect(await rpc().getTokenInfo({ tokenAddress: TOKEN })).to.deep.equal({ name: long, symbol: '', decimals: 255 });
      });

      const malformed: Array<[string, { name?: string; symbol?: string; decimals?: string }]> = [
        ['a name with trailing data', { name: abiString('USDT') + word(0n) }],
        ['a name at a non-standard offset', { name: word(64n) + word(0n) + abiString('USDT').slice(64) }],
        ['a name with nonzero padding', { name: abiString('USDT').slice(0, -2) + 'ff' }],
        ['a name that is not UTF-8', { name: word(32n) + word(1n) + 'ff'.padEnd(64, '0') }],
        ['a name whose length runs past the data', { name: word(32n) + word(64n) + 'aa'.repeat(32) }],
        ['a name of only one word', { name: word(32n) }],
        ['decimals with high bits set', { decimals: 'ff'.repeat(31) + '06' }],
        ['decimals of two words', { decimals: word(6n) + word(6n) }]
      ];
      for (const [name, outs] of malformed) {
        it(`rejects ${name}`, async function() {
          metadata(outs);
          await expectReject(rpc().getTokenInfo({ tokenAddress: TOKEN }), /unexpected (name|symbol|decimals) result/);
        });
      }

      it('rejects decimals that do not fit a uint8', async function() {
        routes['/wallet/triggerconstantcontract'] = constant(word(256n));
        await expectReject(rpc().getTokenInfo({ tokenAddress: TOKEN }), /unexpected (decimals|name|symbol) result/);
      });
    });

    describe('estimateTokenTransfer', function() {
      const quote = (fields: object = {}) =>
        [200, { result: { result: true }, energy_used: 64285, energy_penalty: 50000, constant_result: [word(1n)], transaction: { ret: [{}] }, ...fields }] as [number, any];
      const ask = (extra: object = {}) => rpc().estimateTokenTransfer({ from: FROM, tokenAddress: TOKEN, to: TO, amount: '1500000', ...extra } as any);

      it('simulates transfer(address,uint256) read-only from the sender, with the exact amount', async function() {
        const big = 2n ** 80n + 1n;
        routes['/wallet/triggerconstantcontract'] = quote();
        expect(await ask({ amount: big.toString() })).to.deep.equal({ energyUsed: 64285, energyPenalty: 50000 });
        expect(requests).to.have.length(1);
        expect(requests[0].body).to.deep.equal({
          owner_address: FROM,
          contract_address: TOKEN,
          function_selector: 'transfer(address,uint256)',
          parameter: addrWord(TO) + word(big),
          visible: true
        });
      });

      it('takes the amount as a bigint or a safe number too', async function() {
        routes['/wallet/triggerconstantcontract'] = quote();
        await ask({ amount: 1500000n });
        await ask({ amount: 1500000 });
        expect(requests.map(r => r.body.parameter)).to.deep.equal([addrWord(TO) + word(1500000n), addrWord(TO) + word(1500000n)]);
      });

      it('reads an omitted penalty as zero, and accepts a token whose transfer returns nothing', async function() {
        routes['/wallet/triggerconstantcontract'] = quote({ energy_penalty: undefined, constant_result: [''] });
        expect(await ask()).to.deep.equal({ energyUsed: 64285, energyPenalty: 0 });
      });

      it('refuses a transfer the token says would fail (returns false)', async function() {
        routes['/wallet/triggerconstantcontract'] = quote({ constant_result: [word(0n)] });
        await expectReject(ask(), /would fail/);
      });

      it('refuses a reverted simulation, e.g. the sender lacks the tokens', async function() {
        routes['/wallet/triggerconstantcontract'] = quote({ transaction: { ret: [{ ret: 'FAILED' }] } });
        await expectReject(ask(), /reverted/);
      });

      it('refuses a call the node could not run, by code only', async function() {
        routes['/wallet/triggerconstantcontract'] = [200, { result: { code: 'CONTRACT_VALIDATE_ERROR', message: '736563726574' } }];
        await expectReject(ask(), /^TRX node triggerconstantcontract failed: CONTRACT_VALIDATE_ERROR$/);
      });

      for (const [name, fields] of [
        ['no energy_used', { energy_used: undefined }],
        ['a negative energy_used', { energy_used: -1 }],
        ['a fractional energy_used', { energy_used: 1.5 }],
        ['energy_used as a string', { energy_used: '64285' }],
        ['a penalty larger than the energy used', { energy_penalty: 70000 }],
        ['a malformed return value', { constant_result: [word(1n) + word(1n)] }],
        ['a return value that is not a canonical bool', { constant_result: [word(2n)] }]
      ] as Array<[string, object]>) {
        it(`refuses ${name}`, async function() {
          routes['/wallet/triggerconstantcontract'] = quote(fields);
          await expectReject(ask(), /unexpected (energy|transfer)/);
        });
      }

      it('refuses amounts that are not a positive uint256 of base units, and bad addresses, without asking the node', async function() {
        for (const amount of [0, '0', '01', '1.5', '1e6', -1, 1.5, 2 ** 53, (2n ** 256n).toString(), null]) {
          await expectReject(ask({ amount }), /Invalid TRC-20 amount/);
        }
        await expectReject(ask({ from: TronWeb.address.toHex(FROM) }), /Invalid TRX address/);
        await expectReject(ask({ to: TO.slice(0, -1) + (TO.endsWith('a') ? 'b' : 'a') }), /Invalid TRX address/);
        await expectReject(ask({ tokenAddress: 'Tnope' }), /Invalid TRX token address/);
        expect(requests).to.deep.equal([]);
      });
    });

    describe('getEnergyParameters', function() {
      const chainParameters = (extra: object[]) => [200, {
        chainParameter: [
          { key: 'getTransactionFee', value: 1000 },
          { key: 'getCreateAccountFee', value: 100000 },
          { key: 'getCreateNewAccountFeeInSystemContract', value: 1000000 },
          { key: 'getCreateNewAccountBandwidthRate', value: 1 },
          ...extra
        ]
      }] as [number, any];

      it('returns the Energy price and the largest fee limit, leaving the native parameters as they were', async function() {
        routes['/wallet/getchainparameters'] = chainParameters([{ key: 'getEnergyFee', value: 100 }, { key: 'getMaxFeeLimit', value: 15000000000 }]);
        expect(await rpc().getEnergyParameters()).to.deep.equal({ energyFee: 100, maxFeeLimit: 15000000000 });
        expect(Object.keys(await rpc().getChainParameters())).to.deep.equal(['transactionFee', 'createAccountFee', 'createNewAccountFeeInSystemContract', 'createNewAccountBandwidthRate']);
      });

      it('rejects a missing or invalid Energy parameter', async function() {
        routes['/wallet/getchainparameters'] = chainParameters([{ key: 'getMaxFeeLimit', value: 15000000000 }]);
        await expectReject(rpc().getEnergyParameters(), /getEnergyFee/);
        routes['/wallet/getchainparameters'] = chainParameters([{ key: 'getEnergyFee', value: 100 }, { key: 'getMaxFeeLimit', value: 'lots' }]);
        await expectReject(rpc().getEnergyParameters(), /getMaxFeeLimit/);
      });
    });

    describe('getAccountEnergy', function() {
      it('returns the staked or delegated Energy still available, leaving bandwidth resources as they were', async function() {
        routes['/wallet/getaccountresource'] = [200, { freeNetLimit: 5000, EnergyLimit: 100000, EnergyUsed: 30000, TotalEnergyLimit: 180000000000 }];
        expect(await rpc().getAccountEnergy({ address: FROM })).to.deep.equal({ stakedEnergyRemaining: 70000 });
        expect(await rpc().getAccountResources({ address: FROM })).to.deep.equal({ freeNetRemaining: 5000, stakedNetRemaining: 0 });
      });

      it('counts omitted fields as zero and never reports a negative remainder', async function() {
        routes['/wallet/getaccountresource'] = [200, {}];
        expect(await rpc().getAccountEnergy({ address: FROM })).to.deep.equal({ stakedEnergyRemaining: 0 });
        routes['/wallet/getaccountresource'] = [200, { EnergyLimit: 10, EnergyUsed: 20 }];
        expect(await rpc().getAccountEnergy({ address: FROM })).to.deep.equal({ stakedEnergyRemaining: 0 });
      });

      it('rejects values that are not whole numbers, and an invalid address without asking the node', async function() {
        routes['/wallet/getaccountresource'] = [200, { EnergyLimit: 'lots' }];
        await expectReject(rpc().getAccountEnergy({ address: FROM }), /resource/);
        const before = requests.length;
        await expectReject(rpc().getAccountEnergy({ address: 'Tnope' }), /Invalid TRX address/);
        expect(requests).to.have.length(before);
      });
    });

    describe('getTokenTransfers', function() {
      const txid = 'ef'.repeat(32);
      const info = (log: any[], extra = {}) =>
        [200, { id: txid, blockNumber: 1000, blockTimeStamp: 5000, fee: 345000, receipt: { result: 'SUCCESS' }, log, ...extra }] as [number, any];

      it('decodes every Transfer of the token from the receipt, exact and in order', async function() {
        const big = 2n ** 80n + 7n;
        routes['/wallet/gettransactioninfobyid'] = info([
          transferLog(FROM, TO, big),
          transferLog(FROM, TO, 1n, 'ab'.repeat(20)),
          { address: tokenHex(), topics: ['aa'.repeat(32), addrWord(FROM), addrWord(TO)], data: word(9n) },
          { address: tokenHex(), topics: [TRANSFER_TOPIC, addrWord(FROM), addrWord(TO), word(3n)], data: '' },
          transferLog(TO, FROM, 5n),
          transferLog(FROM, TO, big)
        ]);
        expect(await rpc().getTokenTransfers({ txid, tokenAddress: TOKEN })).to.deep.equal({
          txid,
          blockHeight: 1000,
          blockTime: 5000,
          fee: 345000,
          result: 'SUCCESS',
          transfers: [
            { from: FROM, to: TO, value: big.toString() },
            { from: TO, to: FROM, value: '5' },
            { from: FROM, to: TO, value: big.toString() }
          ]
        });
        expect(requests[0].body).to.deep.equal({ value: txid });
      });

      it('returns no transfers for a reverted transaction', async function() {
        routes['/wallet/gettransactioninfobyid'] = info([], { result: 'FAILED', receipt: { result: 'REVERT' } });
        const res = await rpc().getTokenTransfers({ txid, tokenAddress: TOKEN });
        expect(res).to.include({ result: 'REVERT' });
        expect(res!.transfers).to.deep.equal([]);
      });

      it('returns null for a transaction not in a block', async function() {
        routes['/wallet/gettransactioninfobyid'] = [200, {}];
        expect(await rpc().getTokenTransfers({ txid, tokenAddress: TOKEN })).to.equal(null);
      });

      it('rejects a receipt for another transaction', async function() {
        routes['/wallet/gettransactioninfobyid'] = [200, { id: 'aa'.repeat(32), blockNumber: 1, blockTimeStamp: 1, log: [] }];
        await expectReject(rpc().getTokenTransfers({ txid, tokenAddress: TOKEN }), /different transaction/);
      });

      it('rejects a malformed Transfer of the token', async function() {
        for (const bad of [
          { ...transferLog(FROM, TO, 1n), data: word(1n) + word(2n) },
          { ...transferLog(FROM, TO, 1n), topics: [TRANSFER_TOPIC, 'ff'.repeat(32), addrWord(TO)] }
        ]) {
          routes['/wallet/gettransactioninfobyid'] = info([bad]);
          await expectReject(rpc().getTokenTransfers({ txid, tokenAddress: TOKEN }), /malformed Transfer/);
        }
      });

      it('rejects a receipt without a valid block or fee', async function() {
        routes['/wallet/gettransactioninfobyid'] = info([], { blockTimeStamp: -1 });
        await expectReject(rpc().getTokenTransfers({ txid, tokenAddress: TOKEN }), /unexpected gettransactioninfobyid/);
      });
    });
  });

  describe('solidified blocks', function() {
    const TOKEN = randomAddress();
    const TOKEN2 = randomAddress();
    const TRANSFER_TOPIC = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const hex20 = (base58: string) => TronWeb.address.toHex(base58).slice(2).toLowerCase();
    const word = (x: string | bigint) => (typeof x === 'bigint' ? x.toString(16) : x).padStart(64, '0');
    const transferLog = (token: string, from: string, to: string, value: bigint) =>
      ({ address: hex20(token), topics: [TRANSFER_TOPIC, word(hex20(from)), word(hex20(to))], data: word(value) });
    const HEIGHT = 1000;
    const ID = (n: number) => n.toString(16).padStart(64, '0');
    // As java-tron answers without visible=true: addresses as 41-prefixed hex
    const native = (n: number, opts: { from?: string; to?: string; amount?: any; ret?: string; type?: string } = {}) => ({
      txID: ID(n),
      ret: [{ contractRet: opts.ret ?? 'SUCCESS' }],
      raw_data: {
        contract: [{
          type: opts.type ?? 'TransferContract',
          parameter: { value: { owner_address: TronWeb.address.toHex(opts.from ?? FROM), to_address: TronWeb.address.toHex(opts.to ?? TO), amount: opts.amount ?? 1_500_000 } }
        }]
      }
    });
    const call = (n: number) => native(n, { type: 'TriggerSmartContract' });
    const info = (n: number, log: any[], result = 'SUCCESS', blockNumber = HEIGHT) => ({ id: ID(n), blockNumber, blockTimeStamp: 5000, receipt: { result }, log });
    const block = (transactions: any[] | undefined, number = HEIGHT) =>
      ({ blockID: number.toString(16).padStart(16, '0') + 'cd'.repeat(24), block_header: { raw_data: { number, timestamp: 5000 } }, ...(transactions ? { transactions } : {}) });
    const serve = (b: any, infos: any) => {
      routes['/walletsolidity/getblockbynum'] = [200, b];
      routes['/walletsolidity/gettransactioninfobyblocknum'] = [200, infos];
    };

    describe('getSolidifiedTip', function() {
      it('returns the latest solidified block from the solidity API', async function() {
        routes['/walletsolidity/getnowblock'] = [200, block(undefined, 990)];
        expect(await rpc().getSolidifiedTip()).to.deep.equal({ height: 990, hash: block(undefined, 990).blockID, time: 5000 });
        expect(requests[0]).to.include({ method: 'POST', path: '/walletsolidity/getnowblock' });
      });

      it('asks the solidity API on solidityPort when one is set (java-tron serves it on its own port)', async function() {
        routes['/walletsolidity/getnowblock'] = [200, block(undefined, 990)];
        const split = new TrxRpc({ chain: 'TRX', protocol: 'http', host: '127.0.0.1', port: 1, solidityPort: port });
        expect((await split.getSolidifiedTip()).height).to.equal(990);
      });

      it('rejects a block id that does not start with its number', async function() {
        routes['/walletsolidity/getnowblock'] = [200, { ...block(undefined, 990), blockID: block(undefined, 991).blockID }];
        await expectReject(rpc().getSolidifiedTip(), /block id/);
      });
    });

    describe('getSolidifiedBlockTransfers', function() {
      it('returns the block\'s successful native and TRC-20 transfers, in block and log order, with exact token amounts', async function() {
        const big = 2n ** 80n + 7n;
        serve(block([
          native(1, { amount: 2_000_000 }),
          native(2, { ret: 'REVERT' }),
          native(3, { type: 'TransferAssetContract' }),
          call(4),
          call(5)
        ]), [
          info(1, []),
          info(2, []),
          info(3, []),
          info(4, [
            transferLog(TOKEN, FROM, TO, big),
            // TRC-721 Transfer: same signature, the token id as a fourth topic
            { address: hex20(TOKEN2), topics: [TRANSFER_TOPIC, word(hex20(FROM)), word(hex20(TO)), word(9n)], data: '' },
            { address: hex20(TOKEN2), topics: ['aa'.repeat(32), word(hex20(FROM)), word(hex20(TO))], data: word(1n) },
            transferLog(TOKEN, FROM, TO, 0n),
            transferLog(TOKEN2, TO, FROM, 3n)
          ]),
          info(5, [transferLog(TOKEN, FROM, TO, 5n)], 'REVERT')
        ]);
        expect(await rpc().getSolidifiedBlockTransfers({ height: HEIGHT })).to.deep.equal({
          height: HEIGHT,
          hash: block([]).blockID,
          time: 5000,
          transfers: [
            { txid: ID(1), from: FROM, to: TO, value: 2_000_000 },
            { txid: ID(4), tokenAddress: TOKEN, from: FROM, to: TO, value: big.toString() },
            { txid: ID(4), tokenAddress: TOKEN2, from: TO, to: FROM, value: '3' }
          ],
          // Every transaction and the account that sent it, failed ones and other contracts included
          transactions: [1, 2, 3, 4, 5].map(n => ({ txid: ID(n), owner: FROM }))
        });
        expect(requests.map(r => [r.path, r.body])).to.deep.equal([
          ['/walletsolidity/getblockbynum', { num: HEIGHT }],
          ['/walletsolidity/gettransactioninfobyblocknum', { num: HEIGHT }]
        ]);
      });

      it('lists a transaction without an owner (some system contracts) with none', async function() {
        const tx = call(4);
        delete (tx.raw_data.contract[0].parameter.value as any).owner_address;
        serve(block([tx]), [info(4, [])]);
        expect((await rpc().getSolidifiedBlockTransfers({ height: HEIGHT })).transactions).to.deep.equal([{ txid: ID(4), owner: null }]);
      });

      it('skips a log that is not a well-formed TRC-20 Transfer, from any contract, and keeps the block\'s real transfers', async function() {
        // Any contract can emit a log with the Transfer topic; one that does not decode is not a TRC-20 transfer
        serve(block([call(4)]), [info(4, [
          { ...transferLog(TOKEN, FROM, TO, 1n), data: word(1n) + word(2n) },
          { ...transferLog(TOKEN, FROM, TO, 1n), topics: [TRANSFER_TOPIC, 'ff'.repeat(32), word(hex20(TO))] },
          { ...transferLog(TOKEN, FROM, TO, 1n), address: 'zz' },
          { ...transferLog(TOKEN, FROM, TO, 1n), data: 'not hex' },
          transferLog(TOKEN, FROM, TO, 7n)
        ])]);
        const res = await rpc().getSolidifiedBlockTransfers({ height: HEIGHT });
        expect(res.transfers).to.deep.equal([{ txid: ID(4), tokenAddress: TOKEN, from: FROM, to: TO, value: '7' }]);
      });

      it('returns no transfers for an empty block', async function() {
        serve(block(undefined), []);
        expect((await rpc().getSolidifiedBlockTransfers({ height: HEIGHT })).transfers).to.deep.equal([]);
        serve(block(undefined), {});
        expect((await rpc().getSolidifiedBlockTransfers({ height: HEIGHT })).transfers).to.deep.equal([]);
      });

      it('rejects a height that is not a whole number, without asking the node', async function() {
        for (const height of [-1, 1.5, NaN, '5' as any]) {
          await expectReject(rpc().getSolidifiedBlockTransfers({ height }), /height/);
        }
        expect(requests).to.have.length(0);
      });

      const failures: Array<[string, () => void, RegExp]> = [
        ['a block the solidity API does not have yet', () => serve({}, []), /not solidified/],
        ['another block than asked for', () => serve(block([], HEIGHT + 1), []), /another block/],
        ['a native amount that is not a safe whole number of sun', () => serve(block([native(1, { amount: 2 ** 53 })]), [info(1, [])]), /amount/],
        ['a transaction with more than one contract', () => {
          const tx = native(1);
          tx.raw_data.contract.push(tx.raw_data.contract[0]);
          serve(block([tx]), [info(1, [])]);
        }, /one contract/],
        ['a transaction with an owner that is not an address', () => {
          const tx = call(4);
          (tx.raw_data.contract[0].parameter.value as any).owner_address = 'zz';
          serve(block([tx]), [info(4, [])]);
        }, /invalid address/],
        ['a contract call without its receipt', () => serve(block([call(4)]), []), /receipt/],
        ['a receipt of another block', () => serve(block([call(4)]), [info(4, [], 'SUCCESS', HEIGHT - 1)]), /receipt/],
        ['a receipt of a transaction not in the block', () => serve(block([call(4)]), [info(4, []), info(9, [])]), /receipt/],
        ['receipts that are not a list', () => serve(block([call(4)]), 'nope'), /unexpected/]
      ];
      for (const [name, setup, message] of failures) {
        it(`rejects ${name}`, async function() {
          setup();
          await expectReject(rpc().getSolidifiedBlockTransfers({ height: HEIGHT }), message);
        });
      }
    });
  });

  describe('provider failures', function() {
    const ACCOUNT = '/wallet/getaccount';

    it('rejects when throttled, and works again once the provider recovers', async function() {
      const client = rpc();
      routes[ACCOUNT] = [429, { Error: 'request rate exceeded the allowed_rps(15)' }];
      await expectReject(client.getBalance({ address: FROM }), /429/);
      routes[ACCOUNT] = [200, { address: FROM, balance: 7 }];
      expect(await client.getBalance({ address: FROM })).to.equal(7);
    });

    it('rejects an auth failure and sends configured headers', async function() {
      const client = new TrxRpc({ protocol: 'http', host: '127.0.0.1', port, headers: { 'TRON-PRO-API-KEY': 'test-key' } });
      routes[ACCOUNT] = [401, { Success: false, Error: 'ApiKey not exists', StatusCode: 401 }];
      await expectReject(client.getBalance({ address: FROM }), /401/);
      expect(requests[0].headers['tron-pro-api-key']).to.equal('test-key');
    });

    it('rejects an outage (HTTP 5xx and a non-JSON page)', async function() {
      routes[ACCOUNT] = [503, '<html>Service Unavailable</html>'];
      await expectReject(rpc().getBalance({ address: FROM }), /503/);
      routes['/wallet/getnowblock'] = [200, '<html>maintenance</html>'];
      await expectReject(rpc().getTip(), /unexpected getnowblock response/);
    });

    it('rejects when the node cannot be reached', async function() {
      const closed = new TrxRpc({ protocol: 'http', host: '127.0.0.1', port: await unusedPort() });
      await expectReject(closed.getTip(), /ECONNREFUSED/);
    });

    it('times out a request that never answers', async function() {
      routes[ACCOUNT] = 'hang';
      const client = new TrxRpc({ protocol: 'http', host: '127.0.0.1', port, timeout: 200 });
      await expectReject(client.getBalance({ address: FROM }), /timed out/);
    });

    // Gateways (TronGrid and others) can answer 200 with an error body. None of these may read as an
    // account with no balance, empty bandwidth, or an unknown transaction.
    const envelopes = [
      { Success: false, Error: 'ApiKey not exists', StatusCode: 401 },
      { error: 'rate limit exceeded' },
      { statusCode: 429, message: 'Too Many Requests' },
      { code: 'SERVER_BUSY', message: 'try again later' }
    ];
    for (const envelope of envelopes) {
      const name = JSON.stringify(envelope);
      it(`does not read ${name} as an account`, async function() {
        routes[ACCOUNT] = [200, envelope];
        await expectReject(rpc().getAccountInfo({ address: FROM }), /TRX node/);
      });

      it(`does not read ${name} as account resources`, async function() {
        routes['/wallet/getaccountresource'] = [200, envelope];
        await expectReject(rpc().getAccountResources({ address: FROM }), /TRX node/);
      });

      it(`does not read ${name} as an unknown transaction`, async function() {
        routes['/wallet/gettransactionbyid'] = [200, envelope];
        await expectReject(rpc().getTransaction({ txid: 'cd'.repeat(32) }), /TRX node/);
      });
    }

    // The node routes answer some failures with res.json(err), and anything may log the error: nothing on it
    // may carry the request (headers hold provider keys) or the provider's own text.
    describe('error hygiene', function() {
      const KEY = 'synthetic-key-0123456789';
      const keyed = (extra = {}) => new TrxRpc({ protocol: 'http', host: '127.0.0.1', port, headers: { 'TRON-PRO-API-KEY': KEY }, ...extra });
      const assertClean = (err: any) => {
        expect(err).to.be.instanceOf(Error);
        for (const view of [JSON.stringify(err), util.inspect(err, { depth: 10, showHidden: true }), String(err.stack), err.message]) {
          expect(view).to.not.include(KEY);
          expect(view).to.not.include('upstream-text');
        }
        for (const prop of ['config', 'request', 'response', 'cause', 'headers']) {
          expect(err).to.not.have.property(prop);
        }
      };

      for (const [name, status, body] of [
        ['auth', 401, { Error: `upstream-text ${KEY}` }],
        ['throttle', 429, `upstream-text ${KEY}`],
        ['outage', 503, '<html>upstream-text</html>']
      ] as Array<[string, number, any]>) {
        it(`keeps the request and body out of a ${name} error, but keeps its status`, async function() {
          routes[ACCOUNT] = [status, body];
          const err = await rejection(keyed().getBalance({ address: FROM }));
          assertClean(err);
          expect(err.message).to.equal(`TRX node getaccount failed: HTTP ${status}`);
          expect(err.status).to.equal(status);
        });
      }

      it('keeps the request out of a timeout error', async function() {
        routes[ACCOUNT] = 'hang';
        const err = await rejection(keyed({ timeout: 200 }).getBalance({ address: FROM }));
        assertClean(err);
        expect(err.message).to.equal('TRX node getaccount failed: timed out');
      });

      it('keeps the request out of a connection error', async function() {
        const closed = new TrxRpc({ protocol: 'http', host: '127.0.0.1', port: await unusedPort(), headers: { 'TRON-PRO-API-KEY': KEY } });
        const err = await rejection(closed.getTip());
        assertClean(err);
        expect(err.message).to.equal('TRX node getnowblock failed: request failed (ECONNREFUSED)');
      });

      it('keeps provider text out of a 200 error body', async function() {
        routes[ACCOUNT] = [200, { Success: false, Error: `upstream-text ${KEY}`, StatusCode: 401 }];
        const err = await rejection(keyed().getAccountInfo({ address: FROM }));
        assertClean(err);
        expect(err.message).to.equal('TRX node getaccount failed: error response');
      });

      it('keeps provider text out of a broadcast rejection', async function() {
        routes['/wallet/broadcasthex'] = [200, { result: false, code: 'CONTRACT_VALIDATE_ERROR', message: Buffer.from(`upstream-text ${KEY}`).toString('hex') }];
        const err = await rejection(keyed().sendRawTransaction({ rawTx: unsignedTx() }));
        assertClean(err);
        expect(err.message).to.equal('TRX broadcast rejected: CONTRACT_VALIDATE_ERROR');
      });
    });

    it('rejects an account answer for a different address', async function() {
      routes[ACCOUNT] = [200, { address: TO, balance: 5 }];
      await expectReject(rpc().getAccountInfo({ address: FROM }), /different account/);
    });

    it('rejects a transaction answer for a different txid', async function() {
      routes['/wallet/gettransactionbyid'] = [200, { txID: 'ab'.repeat(32), ret: [{}] }];
      await expectReject(rpc().getTransaction({ txid: 'cd'.repeat(32) }), /different transaction/);
    });
  });

  it('validates addresses', async function() {
    expect(await rpc().validateAddress({ address: FROM })).to.equal(true);
    expect(await rpc().validateAddress({ address: 'Tnope' })).to.equal(false);
  });
});

async function unusedPort() {
  const probe = http.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return expect.fail('expected a rejection');
}

async function expectReject(promise: Promise<unknown>, pattern: RegExp) {
  try {
    await promise;
  } catch (err: any) {
    expect(err.message).to.match(pattern);
    return;
  }
  expect.fail(`expected rejection matching ${pattern}`);
}
