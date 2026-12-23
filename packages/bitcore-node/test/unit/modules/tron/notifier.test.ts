import { expect } from 'chai';
import sinon from 'sinon';
import { ObjectId } from 'mongodb';
import { notificationSettings, TrxBlockEvent, TrxNotifier, TrxNotifierDeps, TrxTransferEvent } from '../../../../src/modules/tron/p2p/notifier';
import type { TrxBlockTransfer, TrxBlockTransfers } from '@bitpay-labs/crypto-rpc/lib/trx/TrxRpc';

// Public test-vector addresses and public contract addresses used only as strings; nothing is fetched
const WALLET = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const WALLET2 = 'TT2EJzXYc2868EJDQgyDLYjh6QNb6MViHc';
const OTHER = 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM';
const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
const TOKEN2 = 'TJgAny6Sy7zSZVucYpCf4ZhkCkHW1nhfrh';
const W1 = new ObjectId('5f1d7f1d7f1d7f1d7f1d7f11');
const W2 = new ObjectId('5f1d7f1d7f1d7f1d7f1d7f22');
const txid = (n: number) => n.toString(16).padStart(64, '0');
const hash = (height: number) => height.toString(16).padStart(16, '0') + 'cd'.repeat(24);
const time = (height: number) => 1_700_000_000_000 + height * 3000;

describe('TRX notifier', function() {
  // The node's solidified blocks, by height; a test edits them
  let blocks: { [height: number]: TrxBlockTransfer[] | Error };
  // The sender of each transaction in a block, by height; transactions with transfers are added from those
  let owners: { [height: number]: Array<{ txid: string; owner: string | null }> };
  let blockEvents: TrxBlockEvent[];
  let order: string[];
  let tip: number;
  let checkpoint: number | undefined;
  let signalled: TrxTransferEvent[][];
  let deps: TrxNotifierDeps;
  let blockCalls: number[];

  beforeEach(function() {
    blocks = {};
    owners = {};
    blockEvents = [];
    order = [];
    tip = 100;
    checkpoint = 95;
    signalled = [];
    blockCalls = [];
    deps = {
      rpc: {
        getSolidifiedTip: async () => ({ height: tip, hash: hash(tip), time: time(tip) }),
        getSolidifiedBlockTransfers: async ({ height }): Promise<TrxBlockTransfers> => {
          blockCalls.push(height);
          const b = blocks[height] ?? [];
          if (b instanceof Error) throw b;
          const transactions = [...(owners[height] || [])];
          for (const t of b) if (!transactions.some(x => x.txid === t.txid)) transactions.push({ txid: t.txid, owner: t.from });
          return { height, hash: hash(height), time: time(height), transfers: b, transactions };
        }
      },
      getCheckpoint: async () => checkpoint,
      setCheckpoint: async height => {
        order.push(`checkpoint ${height}`);
        checkpoint = height;
      },
      // The registered wallets of each address, as WalletAddressStorage would answer
      findWallets: async addresses => {
        const registered = { [WALLET]: [W1], [WALLET2]: [W1, W2] };
        return new Map(addresses.filter(a => registered[a]).map(a => [a, registered[a]]));
      },
      signal: async events => {
        order.push(`tx ${events[0].blockHeight}`);
        signalled.push(events);
      },
      signalBlock: async block => {
        order.push(`block ${block.height}`);
        blockEvents.push(block);
      }
    };
  });

  const notifier = (opts = {}) => new TrxNotifier('TRX', 'nile', deps, { maxBlocksPerPass: 20, ...opts });
  const all = () => signalled.flat();

  describe('checkpoint', function() {
    it('starts at the solidified tip the first time, without reading back history', async function() {
      checkpoint = undefined;
      await notifier().pass();
      expect(checkpoint).to.equal(100);
      expect(blockCalls).to.deep.equal([]);
    });

    it('reads every solidified block after the checkpoint in order, moving it after each block', async function() {
      const seen: Array<[number, number | undefined]> = [];
      const getBlock = deps.rpc.getSolidifiedBlockTransfers;
      deps.rpc.getSolidifiedBlockTransfers = async args => {
        seen.push([args.height, checkpoint]);
        return getBlock(args);
      };
      await notifier().pass();
      expect(seen).to.deep.equal([[96, 95], [97, 96], [98, 97], [99, 98], [100, 99]]);
      expect(checkpoint).to.equal(100);
    });

    it('reads nothing when no new block is solidified', async function() {
      checkpoint = 100;
      await notifier().pass();
      expect(blockCalls).to.deep.equal([]);
    });

    it('reads at most maxBlocksPerPass blocks a pass, and the rest on the next', async function() {
      checkpoint = 50;
      await notifier({ maxBlocksPerPass: 20 }).pass();
      expect(blockCalls).to.have.length(20);
      expect(checkpoint).to.equal(70);
      await notifier({ maxBlocksPerPass: 20 }).pass();
      expect(checkpoint).to.equal(90);
    });

    it('stops at a block it cannot read, keeps the checkpoint before it, and starts there next time: no block is skipped', async function() {
      blocks[97] = new Error('TRX node getblockbynum failed: HTTP 503');
      blocks[96] = [{ txid: txid(1), from: OTHER, to: WALLET, value: 5 }];
      let failure;
      await notifier().pass().catch(err => (failure = err));
      expect(failure?.message).to.match(/HTTP 503/);
      expect(checkpoint).to.equal(96);
      expect(blockCalls).to.deep.equal([96, 97]);
      delete blocks[97];
      blockCalls = [];
      await notifier().pass();
      expect(blockCalls).to.deep.equal([97, 98, 99, 100]);
      expect(checkpoint).to.equal(100);
    });

    it('keeps the checkpoint before a block whose events could not be signalled', async function() {
      blocks[96] = [{ txid: txid(1), from: OTHER, to: WALLET, value: 5 }];
      deps.signal = async () => {
        throw new Error('write refused');
      };
      let failure;
      await notifier().pass().catch(err => (failure = err));
      expect(failure?.message).to.equal('write refused');
      expect(checkpoint).to.equal(95);
    });

    it('refuses a solidified tip behind the checkpoint rather than go back', async function() {
      checkpoint = 120;
      let failure;
      await notifier().pass().catch(err => (failure = err));
      expect(failure?.message).to.match(/behind/);
      expect(checkpoint).to.equal(120);
      expect(blockCalls).to.deep.equal([]);
    });
  });

  describe('events', function() {
    beforeEach(function() {
      checkpoint = 99;
    });

    it('signals a native transfer to a registered address, with the amount in sun and its wallets', async function() {
      blocks[100] = [{ txid: txid(1), from: OTHER, to: WALLET, value: 1_500_000 }];
      await notifier().pass();
      expect(all()).to.deep.equal([{
        chain: 'TRX', network: 'nile', txid: txid(1), blockHeight: 100, blockHash: hash(100), blockTime: new Date(time(100)),
        from: OTHER, to: WALLET, value: 1_500_000, wallets: [W1]
      }]);
    });

    it('signals a TRC-20 transfer with its token and exact amount', async function() {
      const big = (2n ** 80n + 3n).toString();
      blocks[100] = [{ txid: txid(1), tokenAddress: TOKEN, from: OTHER, to: WALLET2, value: big }];
      await notifier().pass();
      expect(all()).to.have.length(1);
      expect(all()[0]).to.deep.include({ to: WALLET2, tokenAddress: TOKEN, value: big, wallets: [W1, W2] });
    });

    it('leaves out transfers to addresses no wallet registered', async function() {
      blocks[100] = [{ txid: txid(1), from: WALLET, to: OTHER, value: 5 }, { txid: txid(2), tokenAddress: TOKEN, from: WALLET, to: OTHER, value: '5' }];
      await notifier().pass();
      expect(all()).to.deep.equal([]);
      expect(checkpoint).to.equal(100);
    });

    it('signals one event per transaction, recipient and token, adding up repeated transfers exactly', async function() {
      blocks[100] = [
        { txid: txid(1), tokenAddress: TOKEN, from: OTHER, to: WALLET, value: '9007199254740993' },
        { txid: txid(1), tokenAddress: TOKEN, from: OTHER, to: WALLET, value: '2' },
        { txid: txid(1), tokenAddress: TOKEN2, from: OTHER, to: WALLET, value: '7' },
        { txid: txid(1), tokenAddress: TOKEN, from: OTHER, to: WALLET2, value: '1' }
      ];
      await notifier().pass();
      expect(all().map(e => [e.to, e.tokenAddress, e.value])).to.deep.equal([
        [WALLET, TOKEN, '9007199254740995'],
        [WALLET, TOKEN2, '7'],
        [WALLET2, TOKEN, '1']
      ]);
    });

    it('asks about each address of a block once', async function() {
      const findWallets = sinon.spy(deps, 'findWallets');
      blocks[100] = [{ txid: txid(1), from: OTHER, to: WALLET, value: 5 }, { txid: txid(2), from: OTHER, to: WALLET, value: 6 }];
      await notifier().pass();
      // Recipients, then senders
      expect(findWallets.firstCall.args[0]).to.deep.equal([WALLET, OTHER]);
      expect(all().map(e => e.txid)).to.deep.equal([txid(1), txid(2)]);
    });
  });

  describe('block events', function() {
    beforeEach(function() {
      checkpoint = 98;
    });

    it('signals each solidified block after its transfers and before its checkpoint, so a confirmation follows its payment', async function() {
      blocks[99] = [{ txid: txid(1), from: OTHER, to: WALLET, value: 5 }];
      await notifier().pass();
      expect(order).to.deep.equal(['tx 99', 'block 99', 'checkpoint 99', 'block 100', 'checkpoint 100']);
    });

    it('lists the transactions a registered address sent or received in, for confirmations; others stay out', async function() {
      blocks[99] = [
        { txid: txid(1), from: OTHER, to: WALLET, value: 5 },
        { txid: txid(2), tokenAddress: TOKEN, from: WALLET2, to: OTHER, value: '5' },
        { txid: txid(3), from: OTHER, to: OTHER, value: 5 }
      ];
      // A failed transfer and a contract call the wallet sent move nothing, and still confirm
      owners[99] = [{ txid: txid(4), owner: WALLET }, { txid: txid(5), owner: OTHER }, { txid: txid(6), owner: null }];
      await notifier().pass();
      expect(blockEvents[0]).to.deep.equal({
        chain: 'TRX', network: 'nile', hash: hash(99), height: 99, time: new Date(time(99)),
        txids: [txid(4), txid(1), txid(2)]
      });
      expect(blockEvents[1].txids).to.deep.equal([]);
    });

    it('keeps the checkpoint before a block whose block event could not be signalled, and signals it again next pass', async function() {
      let fail = true;
      const signalBlock = deps.signalBlock;
      deps.signalBlock = async b => {
        if (fail) throw new Error('write refused');
        return signalBlock(b);
      };
      await notifier().pass().catch(() => {});
      expect(checkpoint).to.equal(98);
      fail = false;
      await notifier().pass();
      expect(blockEvents.map(b => b.height)).to.deep.equal([99, 100]);
    });
  });

  describe('settings', function() {
    const provider = { host: '127.0.0.1', protocol: 'http', port: 9090 };

    it('is off unless the network opts in', function() {
      expect(notificationSettings({})).to.equal(undefined);
      expect(notificationSettings({ notifications: { enabled: false, provider } } as any)).to.equal(undefined);
    });

    it('needs its own explicit node: it never falls back to the network provider or an indexed API', function() {
      expect(() => notificationSettings({ provider, notifications: { enabled: true } } as any)).to.throw(/notifications.provider/);
    });

    it('bounds the polling interval and blocks per pass', function() {
      expect(notificationSettings({ notifications: { enabled: true, provider } } as any)).to.deep.equal({ provider, pollIntervalMs: 3000, maxBlocksPerPass: 20 });
      expect(notificationSettings({ notifications: { enabled: true, provider, pollIntervalMs: 10, maxBlocksPerPass: 10_000 } } as any))
        .to.include({ pollIntervalMs: 1000, maxBlocksPerPass: 100 });
      expect(notificationSettings({ notifications: { enabled: true, provider, pollIntervalMs: 'x', maxBlocksPerPass: 0 } } as any))
        .to.include({ pollIntervalMs: 3000, maxBlocksPerPass: 1 });
    });
  });
});
