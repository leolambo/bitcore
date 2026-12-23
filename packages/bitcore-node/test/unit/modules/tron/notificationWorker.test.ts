import { expect } from 'chai';
import sinon from 'sinon';
import { ObjectId } from 'mongodb';
import { EventStorage } from '../../../../src/models/events';
import { StateStorage } from '../../../../src/models/state';
import { TrxNotificationWorker } from '../../../../src/modules/tron/p2p/worker';
import { BaseP2PWorker, P2pManager } from '../../../../src/services/p2p';
import { Config } from '../../../../src/services/config';
import * as utils from '../../../../src/utils';

// No database: every storage call these tests reach is stubbed
const provider = { host: '127.0.0.1', protocol: 'http' as const, port: 1 };
const chainConfig = { chainSource: 'external' as const, provider, notifications: { enabled: true, provider } };

describe('TRX notification worker', function() {
  const sandbox = sinon.createSandbox();
  afterEach(() => sandbox.restore());

  const event = {
    chain: 'TRX', network: 'nile', txid: 'ab'.repeat(32), blockHeight: 100, blockHash: 'cd'.repeat(32), blockTime: new Date(1),
    from: 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM', to: 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH', value: '5',
    tokenAddress: 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf', wallets: [new ObjectId('5f1d7f1d7f1d7f1d7f1d7f11')]
  };
  // A worker that holds the syncing node lease, or not
  const worker = (leader: boolean) => {
    const w = new TrxNotificationWorker({ chain: 'TRX', network: 'nile', chainConfig });
    sandbox.stub(w as any, 'canWrite').returns(leader);
    return w;
  };

  it('signals events and moves the checkpoint only while it may write', async function() {
    const signalTx = sandbox.stub(EventStorage, 'signalTx').resolves();
    const setHeight = sandbox.stub(StateStorage, 'setTrxNotifiedHeight').resolves();
    const deps = worker(true).deps();
    await deps.signal([event]);
    await deps.setCheckpoint(100);
    expect(signalTx.firstCall.args[0]).to.deep.include({ txid: event.txid, value: '5', tokenAddress: event.tokenAddress });
    expect(setHeight.firstCall.args[0]).to.deep.equal({ chain: 'TRX', network: 'nile', height: 100 });
  });

  it('signals a solidified block as a block event, under the lease', async function() {
    const signalBlock = sandbox.stub(EventStorage, 'signalBlock').resolves();
    const block = { chain: 'TRX', network: 'nile', hash: 'cd'.repeat(32), height: 100, time: new Date(1), txids: ['ab'.repeat(32)] };
    await worker(true).deps().signalBlock(block);
    expect(signalBlock.firstCall.args[0]).to.deep.equal(block);
    let err;
    await worker(false).deps().signalBlock(block).catch(e => (err = e));
    expect(err?.message).to.match(/lease/);
    expect(signalBlock.calledOnce).to.equal(true);
  });

  it('refuses to signal or move the checkpoint without the lease, so the block is read again by whoever holds it', async function() {
    const signalTx = sandbox.stub(EventStorage, 'signalTx').resolves();
    const setHeight = sandbox.stub(StateStorage, 'setTrxNotifiedHeight').resolves();
    const deps = worker(false).deps();
    let signalErr, checkpointErr;
    await deps.signal([event]).catch(err => (signalErr = err));
    await deps.setCheckpoint(100).catch(err => (checkpointErr = err));
    expect(signalErr?.message).to.match(/lease/);
    expect(checkpointErr?.message).to.match(/lease/);
    expect(signalTx.called).to.equal(false);
    expect(setHeight.called).to.equal(false);
  });

  it('reads the checkpoint for its own chain and network', async function() {
    const getHeight = sandbox.stub(StateStorage, 'getTrxNotifiedHeight').resolves(42);
    expect(await worker(true).deps().getCheckpoint()).to.equal(42);
    expect(getHeight.firstCall.args[0]).to.deep.equal({ chain: 'TRX', network: 'nile' });
  });

  it('refuses to start without its own notification node', function() {
    expect(() => new TrxNotificationWorker({ chain: 'TRX', network: 'nile', chainConfig: { ...chainConfig, notifications: { enabled: true } } }))
      .to.throw(/notifications.provider/);
  });

  it('runs one pass at a time, waiting the poll interval after each, failed or not, until it stops', async function() {
    const w = new TrxNotificationWorker({ chain: 'TRX', network: 'nile', chainConfig: { ...chainConfig, notifications: { enabled: true, provider, pollIntervalMs: 1500 } } });
    const log: string[] = [];
    let passes = 0;
    (w as any).notifier = { pass: async () => {
      passes++;
      log.push(`pass ${passes}`);
      if (passes === 2) throw new Error('TRX node getblockbynum failed: HTTP 503');
    } };
    sandbox.stub(utils, 'wait').callsFake(async (ms: number) => {
      log.push(`wait ${ms}`);
      if (passes === 3) (w as any).stopping = true;
    });
    w.isSyncingNode = true;
    await w.sync();
    expect(log).to.deep.equal(['pass 1', 'wait 1500', 'pass 2', 'wait 1500', 'pass 3', 'wait 1500']);
  });

  it('stops passing once it is no longer the syncing node', async function() {
    const w = worker(true);
    let passes = 0;
    (w as any).notifier = { pass: async () => {
      passes++;
      w.isSyncingNode = false;
    } };
    sandbox.stub(utils, 'wait').resolves();
    w.isSyncingNode = true;
    await w.sync();
    expect(passes).to.equal(1);
  });

  describe('P2P manager', function() {
    const start = async (config: any, workers: { [network: string]: any }) => {
      sandbox.stub(Config, 'chainNetworks').returns([{ chain: 'TRX', network: 'nile' }]);
      sandbox.stub(Config, 'chainConfig').returns(config);
      const manager = new P2pManager({ configService: { isDisabled: () => false } as any });
      for (const [network, cls] of Object.entries(workers)) manager.register('TRX', network, cls);
      const started = sandbox.stub(TrxNotificationWorker.prototype, 'start').resolves();
      await manager.start();
      return { manager, started };
    };

    it('starts a worker that runs beside an external chain source', async function() {
      const { manager, started } = await start(chainConfig, { nile: TrxNotificationWorker });
      expect(manager.workers).to.have.length(1);
      expect(started.calledOnce).to.equal(true);
    });

    it('still skips other workers of an external chain source, and external chains without a worker', async function() {
      class Other extends BaseP2PWorker {}
      expect((await start(chainConfig, { nile: Other })).manager.workers).to.have.length(0);
      sandbox.restore();
      expect((await start(chainConfig, {})).manager.workers).to.have.length(0);
    });
  });
});
