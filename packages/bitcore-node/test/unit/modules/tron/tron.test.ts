import { CryptoRpc } from '@bitpay-labs/crypto-rpc';
import { Validation } from '@bitpay-labs/crypto-wallet-core';
import { TrxRpc } from '@bitpay-labs/crypto-rpc/lib/trx/TrxRpc';
import { expect } from 'chai';
import express from 'express';
import { createServer } from 'http';
import { ObjectId } from 'mongodb';
import sinon from 'sinon';
import supertest from 'supertest';
import { loadModules } from '../../../../src/modules';
import { TRXStateProvider } from '../../../../src/modules/tron/api/csp';
import { TRXRouter } from '../../../../src/modules/tron/api/routes';
import { ChainStateProvider } from '../../../../src/providers/chain-state';
// Loaded with the real config before any test stubs it
import '../../../../src/services/api';
import { Config } from '../../../../src/services/config';
import { P2P } from '../../../../src/services/p2p';

const ADDRESS = 'TT2EJzXYc2868EJDQgyDLYjh6QNb6MViHc';
const OTHER = 'TKcEU8ekq2ZoFzLSGFYCUY6aocJBX9X31b';
const BLOCK_ID = '00000000000003e8' + 'ab'.repeat(24);
const provider = { protocol: 'http', host: '127.0.0.1', port: 19190 };

describe('TRX module', function() {
  const sandbox = sinon.createSandbox();
  afterEach(() => sandbox.restore());

  function withConfig(trx: object | undefined) {
    const real = Config.get();
    const chains = { ...real.chains, TRX: trx };
    if (!trx) delete (chains as any).TRX;
    sandbox.stub(Config, 'get').returns({ ...real, chains } as any);
  }

  describe('registration', function() {
    it('registers a state provider for each configured network, without a P2P worker', function() {
      withConfig({ regtest: { chainSource: 'external', provider } });
      loadModules({ chain: 'TRX' });
      expect(ChainStateProvider.get({ chain: 'TRX', network: 'regtest' })).to.be.instanceOf(TRXStateProvider);
      expect(P2P.workerClasses['TRX']).to.equal(undefined);
    });
  });

  describe('state provider', function() {
    let csp: TRXStateProvider;
    let rpc: sinon.SinonStubbedInstance<TrxRpc>;

    beforeEach(function() {
      withConfig({ regtest: { chainSource: 'external', provider } });
      csp = new TRXStateProvider();
      rpc = sandbox.createStubInstance(TrxRpc);
      sandbox.stub(csp, 'getRpc').returns(rpc as any);
    });

    it('builds its RPC client from the configured provider only', function() {
      (csp.getRpc as sinon.SinonStub).restore();
      const client = csp.getRpc('regtest');
      expect(client).to.be.instanceOf(TrxRpc);
      expect(client.config).to.include(provider);
      expect(csp.getRpc('regtest')).to.equal(client);
    });

    it('fails without a configured provider rather than using a default endpoint', function() {
      (csp.getRpc as sinon.SinonStub).restore();
      sandbox.restore();
      withConfig({ regtest: { chainSource: 'external' } });
      const built = sandbox.spy(CryptoRpc.prototype, 'get');
      expect(() => new TRXStateProvider().getRpc('regtest')).to.throw(/No TRX provider configured for regtest/);
      expect(built.called).to.equal(false);
    });

    it('serves the tip with its block time', async function() {
      rpc.getTip.resolves({ height: 1000, hash: BLOCK_ID, time: 1_700_000_000_123 });
      const tip = await csp.getLocalTip({ chain: 'TRX', network: 'regtest' });
      expect(tip).to.include({ chain: 'TRX', network: 'regtest', height: 1000, hash: BLOCK_ID });
      expect(tip.time.getTime()).to.equal(1_700_000_000_123);
      expect(JSON.parse(JSON.stringify(tip)).time).to.equal('2023-11-14T22:13:20.123Z');
    });

    it('gives the bandwidth price as the fee rate for any target', async function() {
      rpc.estimateFee.resolves(1_000_000);
      expect(await csp.getFee({ chain: 'TRX', network: 'regtest', target: 2 })).to.deep.equal({ feerate: 1_000_000, blocks: 2 });
    });

    it('broadcasts each raw transaction as given', async function() {
      rpc.sendRawTransaction.onFirstCall().resolves('aa'.repeat(32)).onSecondCall().resolves('bb'.repeat(32));
      expect(await csp.broadcastTransaction({ chain: 'TRX', network: 'regtest', rawTx: 'ab' })).to.equal('aa'.repeat(32));
      expect(rpc.sendRawTransaction.firstCall.args[0]).to.deep.equal({ rawTx: 'ab' });
      expect(await csp.broadcastTransaction({ chain: 'TRX', network: 'regtest', rawTx: ['cd'] })).to.deep.equal(['bb'.repeat(32)]);
    });

    // BWS reconciles a broadcast whose answer was lost (or a rebroadcast the node calls a duplicate) by looking
    // the txid up here. TRX is not synced, so the lookup must go to the node.
    it('looks a transaction up on the node', async function() {
      const txid = 'cd'.repeat(32);
      rpc.getTransaction.resolves({ txid, blockHeight: 1000, blockTime: 1_700_000_000_123, fee: 0, result: 'SUCCESS' });
      expect(await csp.getTransaction({ chain: 'TRX', network: 'regtest', txId: txid })).to.deep.equal({
        chain: 'TRX', network: 'regtest', txid, blockHeight: 1000, blockTime: '2023-11-14T22:13:20.123Z', fee: 0, result: 'SUCCESS'
      });
      expect(rpc.getTransaction.firstCall.args[0]).to.deep.equal({ txid });
    });

    it('reports a known transaction that is not mined yet with block height -1', async function() {
      const txid = 'cd'.repeat(32);
      rpc.getTransaction.resolves({ txid, blockHeight: null, blockTime: null, fee: null, result: null });
      expect(await csp.getTransaction({ chain: 'TRX', network: 'regtest', txId: txid })).to.include({ txid, blockHeight: -1, blockTime: null });
    });

    it('returns nothing for a transaction the node does not know', async function() {
      rpc.getTransaction.resolves(null);
      expect(await csp.getTransaction({ chain: 'TRX', network: 'regtest', txId: 'cd'.repeat(32) })).to.equal(undefined);
    });

    it('passes on a failed lookup rather than reporting the transaction unknown', async function() {
      rpc.getTransaction.rejects(new Error('TRX node gettransactionbyid failed: rate limit exceeded'));
      await expectReject(csp.getTransaction({ chain: 'TRX', network: 'regtest', txId: 'cd'.repeat(32) }), /rate limit/);
    });

    it('returns an address balance as confirmed', async function() {
      rpc.getBalance.resolves(42);
      expect(await csp.getBalanceForAddress({ chain: 'TRX', network: 'regtest', address: ADDRESS, args: {} }))
        .to.deep.equal({ confirmed: 42, unconfirmed: 0, balance: 42 });
    });

    it('refuses a balance at a past time', async function() {
      await expectReject(csp.getBalanceForAddress({ chain: 'TRX', network: 'regtest', address: ADDRESS, args: { time: '2024-01-01' } }), /not supported/);
      expect(rpc.getBalance.called).to.equal(false);
    });

    it('sums the balances of the wallet addresses', async function() {
      const wallet = { _id: new ObjectId(), chain: 'TRX', network: 'regtest' } as any;
      sandbox.stub(csp, 'getWalletAddresses').resolves([{ address: ADDRESS }, { address: OTHER }] as any);
      rpc.getBalance.withArgs({ address: ADDRESS }).resolves(5).withArgs({ address: OTHER }).resolves(7);
      expect(await csp.getWalletBalance({ chain: 'TRX', network: 'regtest', wallet, args: {} }))
        .to.deep.equal({ confirmed: 12, unconfirmed: 0, balance: 12 });
    });

    it('keeps the wallet balance a number up to the largest exact one, and refuses a total past it', async function() {
      const wallet = { _id: new ObjectId(), chain: 'TRX', network: 'regtest' } as any;
      sandbox.stub(csp, 'getWalletAddresses').resolves([{ address: ADDRESS }, { address: OTHER }] as any);
      rpc.getBalance.withArgs({ address: ADDRESS }).resolves(Number.MAX_SAFE_INTEGER - 1).withArgs({ address: OTHER }).resolves(1);
      expect(await csp.getWalletBalance({ chain: 'TRX', network: 'regtest', wallet, args: {} }))
        .to.deep.equal({ confirmed: Number.MAX_SAFE_INTEGER, unconfirmed: 0, balance: Number.MAX_SAFE_INTEGER });
      rpc.getBalance.withArgs({ address: OTHER }).resolves(2);
      await expectReject(csp.getWalletBalance({ chain: 'TRX', network: 'regtest', wallet, args: {} }), /exact/);
    });

    it('fails the wallet balance when any address lookup fails, rather than leaving it out', async function() {
      const wallet = { _id: new ObjectId(), chain: 'TRX', network: 'regtest' } as any;
      sandbox.stub(csp, 'getWalletAddresses').resolves([{ address: ADDRESS }, { address: OTHER }] as any);
      rpc.getBalance.withArgs({ address: ADDRESS }).resolves(5).withArgs({ address: OTHER }).rejects(new Error('TRX node getaccount failed: 429'));
      await expectReject(csp.getWalletBalance({ chain: 'TRX', network: 'regtest', wallet, args: {} }), /429/);
    });

    describe('TRC-20 balances', function() {
      // A public mainnet contract address used only as a string; nothing is fetched
      const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';

      it('returns an address token balance from balanceOf', async function() {
        rpc.getTokenBalance.resolves(1_500_000n);
        expect(await csp.getBalanceForAddress({ chain: 'TRX', network: 'regtest', address: ADDRESS, args: { tokenAddress: TOKEN } }))
          .to.deep.equal({ confirmed: '1500000', unconfirmed: '0', balance: '1500000' });
        expect(rpc.getTokenBalance.firstCall.args[0]).to.deep.equal({ address: ADDRESS, tokenAddress: TOKEN });
        expect(rpc.getBalance.called).to.equal(false);
      });

      it('gives a token balance past 2^53 as an exact string', async function() {
        rpc.getTokenBalance.resolves(2n ** 70n + 1n);
        expect(await csp.getBalanceForAddress({ chain: 'TRX', network: 'regtest', address: ADDRESS, args: { tokenAddress: TOKEN } }))
          .to.deep.equal({ confirmed: (2n ** 70n + 1n).toString(), unconfirmed: '0', balance: (2n ** 70n + 1n).toString() });
      });

      it('sums the wallet token balance exactly, as a string', async function() {
        const wallet = { _id: new ObjectId(), chain: 'TRX', network: 'regtest' } as any;
        sandbox.stub(csp, 'getWalletAddresses').resolves([{ address: ADDRESS }, { address: OTHER }] as any);
        rpc.getTokenBalance.withArgs({ address: ADDRESS, tokenAddress: TOKEN }).resolves(BigInt(Number.MAX_SAFE_INTEGER))
          .withArgs({ address: OTHER, tokenAddress: TOKEN }).resolves(2n);
        expect(await csp.getWalletBalance({ chain: 'TRX', network: 'regtest', wallet, args: { tokenAddress: TOKEN } }))
          .to.deep.equal({ confirmed: '9007199254740993', unconfirmed: '0', balance: '9007199254740993' });
        expect(rpc.getBalance.called).to.equal(false);
      });

      it('refuses an invalid token address as a bad request, without asking the node', async function() {
        for (const tokenAddress of ['', 'nope', '41' + 'ab'.repeat(20), TOKEN.slice(0, -1) + 'g', 5, [TOKEN]] as any[]) {
          await expectReject(csp.getBalanceForAddress({ chain: 'TRX', network: 'regtest', address: ADDRESS, args: { tokenAddress } }), /invalid token address/);
        }
        expect(rpc.getTokenBalance.called).to.equal(false);
      });

      it('validates the token address with CWC for the request\'s network', async function() {
        const validate = sandbox.spy(Validation, 'validateAddress');
        rpc.getTokenBalance.resolves(1n);
        await csp.getBalanceForAddress({ chain: 'TRX', network: 'regtest', address: ADDRESS, args: { tokenAddress: TOKEN } });
        expect(validate.calledWith('TRX', 'regtest', TOKEN)).to.equal(true);
      });

      it('gathers the Energy quote inputs for a token transfer: simulation, staked Energy and prices', async function() {
        rpc.estimateTokenTransfer.resolves({ energyUsed: 64285, energyPenalty: 50000 });
        rpc.getAccountEnergy.resolves({ stakedEnergyRemaining: 1000 });
        rpc.getEnergyParameters.resolves({ energyFee: 100, maxFeeLimit: 15000000000 });
        const big = (2n ** 80n).toString();
        expect(await csp.getTokenTransferEnergy({ network: 'regtest', tokenAddress: TOKEN, from: ADDRESS, to: OTHER, amount: big }))
          .to.deep.equal({ energyUsed: 64285, energyPenalty: 50000, stakedEnergyRemaining: 1000, energyFee: 100, maxFeeLimit: 15000000000 });
        expect(rpc.estimateTokenTransfer.firstCall.args[0]).to.deep.equal({ from: ADDRESS, tokenAddress: TOKEN, to: OTHER, amount: big });
        expect(rpc.getAccountEnergy.firstCall.args[0]).to.deep.equal({ address: ADDRESS });
      });

      it('passes on a refused simulation rather than quoting it', async function() {
        rpc.estimateTokenTransfer.rejects(new Error('TRX token call transfer(address,uint256) reverted'));
        rpc.getAccountEnergy.resolves({ stakedEnergyRemaining: 0 });
        rpc.getEnergyParameters.resolves({ energyFee: 100, maxFeeLimit: 1 });
        await expectReject(csp.getTokenTransferEnergy({ network: 'regtest', tokenAddress: TOKEN, from: ADDRESS, to: OTHER, amount: '1' }), /reverted/);
      });

      it('refuses invalid inputs as bad requests, without asking the node', async function() {
        const ok = { network: 'regtest', tokenAddress: TOKEN, from: ADDRESS, to: OTHER, amount: '1' };
        for (const bad of [{ tokenAddress: 'Tnope' }, { from: 'Tnope' }, { to: '41' + 'ab'.repeat(20) }, { amount: '0' }, { amount: '01' }, { amount: '1.5' }, { amount: (2n ** 256n).toString() }, { amount: 5 }]) {
          await expectReject(csp.getTokenTransferEnergy({ ...ok, ...bad } as any), /invalid/);
        }
        expect(rpc.estimateTokenTransfer.called || rpc.getAccountEnergy.called || rpc.getEnergyParameters.called).to.equal(false);
      });

      it('returns the token\'s name, symbol and decimals', async function() {
        rpc.getTokenInfo.resolves({ name: 'Tether USD', symbol: 'USDT', decimals: 6 });
        expect(await csp.getTokenInfo({ network: 'regtest', tokenAddress: TOKEN })).to.deep.equal({ name: 'Tether USD', symbol: 'USDT', decimals: 6 });
        expect(rpc.getTokenInfo.firstCall.args[0]).to.deep.equal({ tokenAddress: TOKEN });
      });
    });

    it('returns the chain fee parameters', async function() {
      const params = { transactionFee: 10, createAccountFee: 100000, createNewAccountFeeInSystemContract: 0, createNewAccountBandwidthRate: 1 };
      rpc.getChainParameters.resolves(params);
      expect(await csp.getChainParameters({ network: 'regtest' })).to.deep.equal(params);
    });

    it('returns the sender bandwidth and whether the recipient is activated', async function() {
      rpc.getAccountResources.resolves({ freeNetRemaining: 4700, stakedNetRemaining: 0 });
      rpc.getAccountInfo.resolves({ address: OTHER, balance: 0, activated: false });
      expect(await csp.getResources({ network: 'regtest', address: ADDRESS, to: OTHER }))
        .to.deep.equal({ freeNetRemaining: 4700, stakedNetRemaining: 0, recipientActivated: false });
      expect(rpc.getAccountInfo.firstCall.args[0]).to.deep.equal({ address: OTHER });
    });

    it('omits recipient activation when there is no recipient', async function() {
      rpc.getAccountResources.resolves({ freeNetRemaining: 1, stakedNetRemaining: 2 });
      expect(await csp.getResources({ network: 'regtest', address: ADDRESS }))
        .to.deep.equal({ freeNetRemaining: 1, stakedNetRemaining: 2 });
      expect(rpc.getAccountInfo.called).to.equal(false);
    });
  });

  describe('routes', function() {
    const app = express();
    const csp = new TRXStateProvider();
    app.use(new TRXRouter(csp).getRouter());
    const server = createServer(app);
    const request = supertest(server);

    before(() => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)));
    after(() => new Promise<void>(resolve => server.close(() => resolve())));

    it('serves chain parameters', async function() {
      const stub = sandbox.stub(csp, 'getChainParameters').resolves({ transactionFee: 10 } as any);
      const res = await request.get('/api/TRX/regtest/chainparameters').expect(200);
      expect(res.body).to.deep.equal({ transactionFee: 10 });
      expect(stub.firstCall.args[0]).to.deep.equal({ network: 'regtest' });
    });

    it('serves resources for a sender and optional recipient', async function() {
      const stub = sandbox.stub(csp, 'getResources').resolves({ freeNetRemaining: 1, stakedNetRemaining: 0, recipientActivated: true });
      const res = await request.get(`/api/TRX/regtest/resources/${ADDRESS}?to=${OTHER}`).expect(200);
      expect(res.body).to.deep.equal({ freeNetRemaining: 1, stakedNetRemaining: 0, recipientActivated: true });
      expect(stub.firstCall.args[0]).to.deep.equal({ network: 'regtest', address: ADDRESS, to: OTHER });
    });

    it('rejects invalid addresses before asking the node', async function() {
      const stub = sandbox.stub(csp, 'getResources');
      await request.get('/api/TRX/regtest/resources/Tnope').expect(400);
      await request.get(`/api/TRX/regtest/resources/${ADDRESS}?to=Tnope`).expect(400);
      await request.get(`/api/TRX/regtest/resources/${ADDRESS}?to[]=x`).expect(400);
      expect(stub.called).to.equal(false);
    });

    it('serves token info, and refuses an invalid token address before asking the node', async function() {
      const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
      const stub = sandbox.stub(csp, 'getTokenInfo').resolves({ name: 'Tether USD', symbol: 'USDT', decimals: 6 });
      const res = await request.get(`/api/TRX/regtest/token/${TOKEN}`).expect(200);
      expect(res.body).to.deep.equal({ name: 'Tether USD', symbol: 'USDT', decimals: 6 });
      expect(stub.firstCall.args[0]).to.deep.equal({ network: 'regtest', tokenAddress: TOKEN });
      await request.get('/api/TRX/regtest/token/Tnope').expect(400);
      await request.get(`/api/TRX/regtest/token/41${'ab'.repeat(20)}`).expect(400);
      await request.get(`/api/TRX/regtest/token/${TOKEN.slice(0, -1)}g`).expect(400);
      expect(stub.calledOnce).to.equal(true);
    });

    it('serves the Energy quote inputs for a token transfer, and refuses bad input before asking the node', async function() {
      const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
      const body = { energyUsed: 64285, energyPenalty: 0, stakedEnergyRemaining: 0, energyFee: 100, maxFeeLimit: 15000000000 };
      const stub = sandbox.stub(csp, 'getTokenTransferEnergy').resolves(body);
      const big = (2n ** 80n).toString();
      const res = await request.get(`/api/TRX/regtest/token/${TOKEN}/transferenergy/${ADDRESS}?to=${OTHER}&amount=${big}`).expect(200);
      expect(res.body).to.deep.equal(body);
      expect(stub.firstCall.args[0]).to.deep.equal({ network: 'regtest', tokenAddress: TOKEN, from: ADDRESS, to: OTHER, amount: big });
      for (const bad of [
        `/api/TRX/regtest/token/Tnope/transferenergy/${ADDRESS}?to=${OTHER}&amount=1`,
        `/api/TRX/regtest/token/${TOKEN}/transferenergy/Tnope?to=${OTHER}&amount=1`,
        `/api/TRX/regtest/token/${TOKEN}/transferenergy/${ADDRESS}?amount=1`,
        `/api/TRX/regtest/token/${TOKEN}/transferenergy/${ADDRESS}?to=${OTHER}`,
        `/api/TRX/regtest/token/${TOKEN}/transferenergy/${ADDRESS}?to=${OTHER}&amount=0`,
        `/api/TRX/regtest/token/${TOKEN}/transferenergy/${ADDRESS}?to=${OTHER}&amount=1e6`,
        `/api/TRX/regtest/token/${TOKEN}/transferenergy/${ADDRESS}?to=${OTHER}&amount=1&amount=2`,
        `/api/TRX/regtest/token/${TOKEN}/transferenergy/${ADDRESS}?to[]=${OTHER}&amount=1`
      ]) {
        await request.get(bad).expect(400);
      }
      expect(stub.calledOnce).to.equal(true);
    });

    it('reports node failures as 500 without the stack', async function() {
      sandbox.stub(csp, 'getChainParameters').rejects(new Error('TRX node getchainparameters failed: boom'));
      const res = await request.get('/api/TRX/regtest/chainparameters').expect(500);
      expect(res.text).to.equal('TRX node getchainparameters failed: boom');
    });
  });
});

async function expectReject(promise: Promise<unknown>, pattern: RegExp) {
  try {
    await promise;
  } catch (err: any) {
    expect(err.message).to.match(pattern);
    return;
  }
  expect.fail(`expected rejection matching ${pattern}`);
}
