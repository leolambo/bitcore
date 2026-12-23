'use strict';

import * as chai from 'chai';
import 'chai/register-should';
import { BlockchainMonitor } from '../../src/lib/blockchainmonitor';
import { PushNotificationsService } from '../../src/lib/pushnotificationsservice';
import { ChainService } from '../../src/lib/chain';
import config from '../../src/config';
import { Address } from '../../src/lib/model/address';
import { V8 } from '../../src/lib/blockchainexplorers/v8';
import { Storage } from '../../src/lib/storage';
import { EventEmitter } from 'events';
import sinon from 'sinon';

const should = chai.should();

// Public test-vector addresses and a public mainnet contract address used only as strings; nothing is fetched
const WALLET_ADDRESS = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const OTHER = 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM';
const TOKEN = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
const TXID = 'ab'.repeat(32);
const BIG = (2n ** 80n + 3n).toString();

/*
 * A TRX transfer to a wallet address, as bitcore-node signals it on the wallets socket ('tx'): one event per
 * transfer, native value in sun or a TRC-20 value as an exact decimal string.
 */
const event = (fields = {}) => ({ chain: 'TRX', network: 'mainnet', txid: TXID, from: OTHER, to: WALLET_ADDRESS, value: 1500000, ...fields });

describe('Chain TRX notifications', function() {
  describe('#onTx', function() {
    it('should read a native transfer as an incoming payment of sun', function() {
      ChainService.onTx('trx', event()).should.deep.equal({ txid: TXID, out: { address: WALLET_ADDRESS, amount: 1500000, tokenAddress: undefined } });
    });

    it('should read a TRC-20 transfer with its token and its exact amount', function() {
      ChainService.onTx('trx', event({ tokenAddress: TOKEN, value: BIG })).should.deep.equal({
        txid: TXID, out: { address: WALLET_ADDRESS, amount: BIG, tokenAddress: TOKEN }
      });
    });

    const bad: Array<[string, object]> = [
      ['no txid', { txid: undefined }],
      ['a txid that is not 32 bytes of hex', { txid: 'xyz' }],
      ['a recipient that is not a TRON address', { to: '0x' + '1'.repeat(40) }],
      ['a zero native amount', { value: 0 }],
      ['a native amount that is not a safe whole number of sun', { value: 2 ** 53 }],
      ['a native amount as a string', { value: '1500000' }],
      ['a token amount as a number, which may be rounded', { tokenAddress: TOKEN, value: 5 }],
      ['a token amount that is not plain digits', { tokenAddress: TOKEN, value: '1e6' }],
      ['a zero token amount', { tokenAddress: TOKEN, value: '0' }],
      ['a token address that is not a TRON address', { tokenAddress: 'not-an-address', value: '5' }]
    ];
    for (const [name, fields] of bad) {
      it(`should ignore an event with ${name}`, function() {
        should.not.exist(ChainService.onTx('trx', event(fields)));
      });
    }
  });


  /*
   * BWS storage and message broker in memory, with the TRX semantics the monitor relies on: once-only inserts by
   * a fixed key (a unique _id), subs inserted only if absent, atomic take of an active sub. fail.<method> = n
   * makes the next n calls of that method fail.
   */
  const memory = () => {
    const st = {
      subs: [] as any[],
      notes: [] as any[],
      keys: new Set<string>(),
      messages: [] as any[],
      fail: {} as { [method: string]: number },
      addresses: new Map<string, any>(),
      wallets: {
        w1: { copayers: [{ id: 'c1' }], chain: 'trx', network: 'livenet' },
        wnile: { copayers: [{ id: 'c1' }], chain: 'trx', network: 'nile' },
        ws: { chain: 'trx', network: 'livenet' },
        wbtc: { chain: 'btc', network: 'livenet' }
      } as { [id: string]: any }
    };
    const failing = (name: string, cb) => {
      if (!(st.fail[name] > 0)) return false;
      st.fail[name]--;
      cb(new Error(`${name} failed`));
      return true;
    };
    const find = (copayerId, txid) => st.subs.find(x => x.copayerId === copayerId && x.txid === txid);
    const storage = {
      fetchAddressByChain: (_chain, addr, cb) => {
        if (failing('fetchAddressByChain', cb)) return;
        cb(null, st.addresses.get(addr));
      },
      fetchWallet: (id, cb) => {
        if (failing('fetchWallet', cb)) return;
        cb(null, st.wallets[id]);
      },
      storeTrxNotificationOnce: (notification, key, cb) => {
        if (failing('storeTrxNotificationOnce', cb)) return;
        if (st.keys.has(key)) return cb(null, false);
        st.keys.add(key);
        st.notes.push(notification);
        cb(null, true);
      },
      storeNotification: (_walletId, notification, cb) => {
        st.notes.push(notification);
        cb();
      },
      // replaceOne upsert: what TRX must never use, since it brings a confirmed sub back
      storeTxConfirmationSub: (sub, cb) => {
        st.subs = st.subs.filter(x => !(x.copayerId === sub.copayerId && x.txid === sub.txid));
        st.subs.push({ ...sub });
        cb();
      },
      storeTrxTxConfirmationSubIfAbsent: (sub, cb) => {
        if (failing('storeTrxTxConfirmationSubIfAbsent', cb)) return;
        if (find(sub.copayerId, sub.txid)) return cb(null, false);
        st.subs.push({ ...sub });
        cb(null, true);
      },
      fetchActiveTxConfirmationSub: (copayerId, txid, cb) => {
        const x = find(copayerId, txid);
        cb(null, x?.isActive ? { ...x } : null);
      },
      takeActiveTxConfirmationSub: (copayerId, txid, cb) => {
        if (failing('takeActiveTxConfirmationSub', cb)) return;
        const x = find(copayerId, txid);
        if (!x?.isActive) return cb(null, null);
        x.isActive = false;
        cb(null, { ...x, isActive: true });
      },
      streamActiveTxConfirmationSubs: (_copayerId, txids: string[]) => {
        const found = st.subs.filter(x => x.isActive && txids.includes(x.txid)).map(x => ({ ...x }));
        return { next: async () => found.shift() ?? null };
      },
      clearGlobalCache: (_key, cb) => cb(),
      fetchTxByHash: (_txid, cb) => cb()
    };
    return { st, storage };
  };
  const explorerCalls: string[] = [];
  const monitorOn = (mem: ReturnType<typeof memory>) => {
    const m = new BlockchainMonitor();
    m.N = 100;
    m.Ni = m.Nix = 0;
    m.last = [];
    m.lastTx = [];
    m.storage = mem.storage as any;
    m.messageBroker = { send: n => mem.st.messages.push(n) } as any;
    const explorer = { getTxidsInBlock: (hash, cb) => {
      explorerCalls.push(hash);
      cb(null, []);
    } };
    m.explorers = { trx: { livenet: explorer, nile: explorer }, btc: { livenet: explorer } } as any;
    return m;
  };
  // Let the monitor's async storage callbacks run
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));
  const types = (xs: any[]) => xs.map(n => n.type);

  describe('incoming payments', function() {
    const WALLET_ID = 'w1';
    let mem: ReturnType<typeof memory>;
    let trxConfig;

    // A registered TRX address, stored as BWS stores it: off livenet, with the network appended
    const register = (network: string, walletId = network === 'livenet' ? WALLET_ID : 'wnile') => {
      const address = Address.create({ address: WALLET_ADDRESS, walletId, isChange: false, path: 'm/0/0', publicKeys: [], chain: 'trx', network });
      ChainService.addressToStorageTransform('trx', network, address);
      mem.st.addresses.set(address.address, address);
    };
    const receive = (m: BlockchainMonitor, network: string, tx: object) => {
      const notification = ChainService.onTx('trx', tx);
      should.exist(notification);
      m._handleIncomingPayments('trx', network, notification);
    };
    const incoming = () => mem.st.notes.filter(n => n.type === 'NewIncomingTx').map(n => n.data);
    const confirmations = () => mem.st.notes.filter(n => n.type === 'TxConfirmation');

    beforeEach(function() {
      mem = memory();
      register('livenet');
      register('nile');
      trxConfig = (config as any).trx;
    });
    afterEach(function() {
      (config as any).trx = trxConfig;
    });

    it('should notify the wallet of a native transfer, with the amount in sun', async function() {
      receive(monitorOn(mem), 'livenet', event());
      await settle();
      incoming().should.deep.equal([{ txid: TXID, address: WALLET_ADDRESS, amount: 1500000, tokenAddress: undefined, multisigContractAddress: undefined, network: 'livenet' }]);
    });

    it('should notify a TRC-20 transfer with its token and exact amount', async function() {
      receive(monitorOn(mem), 'livenet', event({ tokenAddress: TOKEN, value: BIG }));
      await settle();
      incoming().map(n => [n.tokenAddress, n.amount]).should.deep.equal([[TOKEN, BIG]]);
    });

    it('should notify every transfer to the wallet\'s single address', async function() {
      const m = monitorOn(mem);
      receive(m, 'livenet', event());
      receive(m, 'livenet', event({ txid: 'cd'.repeat(32) }));
      await settle();
      incoming().map(n => n.txid).should.deep.equal([TXID, 'cd'.repeat(32)]);
    });

    it('should notify each asset a transaction sends the wallet, and each once', async function() {
      const m = monitorOn(mem);
      receive(m, 'livenet', event({ tokenAddress: TOKEN, value: '5' }));
      receive(m, 'livenet', event({ tokenAddress: 'TJgAny6Sy7zSZVucYpCf4ZhkCkHW1nhfrh', value: '7' }));
      receive(m, 'livenet', event({ tokenAddress: TOKEN, value: '5' }));
      await settle();
      incoming().map(n => [n.tokenAddress, n.amount]).should.deep.equal([[TOKEN, '5'], ['TJgAny6Sy7zSZVucYpCf4ZhkCkHW1nhfrh', '7']]);
    });

    it('should not notify a transfer again after a restart, or from another monitor at the same time', async function() {
      receive(monitorOn(mem), 'livenet', event());
      receive(monitorOn(mem), 'livenet', event());
      await settle();
      receive(monitorOn(mem), 'livenet', event());
      await settle();
      incoming().should.have.length(1);
      types(mem.st.messages).filter(t => t === 'NewIncomingTx').should.have.length(1);
    });

    it('should find a nile wallet\'s address as BWS stores it, notify it without the suffix, and not subscribe', async function() {
      receive(monitorOn(mem), 'nile', event({ network: 'nile' }));
      await settle();
      incoming().map(n => [n.address, n.network]).should.deep.equal([[WALLET_ADDRESS, 'nile']]);
      mem.st.subs.should.have.length(0);
    });

    it('should confirm an incoming payment right after its notice: it comes from a solidified block', async function() {
      receive(monitorOn(mem), 'livenet', event());
      await settle();
      types(mem.st.messages).should.deep.equal(['NewIncomingTx', 'TxConfirmation']);
      confirmations()[0].should.deep.include({ walletId: WALLET_ID, creatorId: 'c1', isCreator: false });
      confirmations()[0].data.should.deep.equal({ txid: TXID, chain: 'trx', network: 'livenet', amount: 1500000, tokenAddress: undefined });
      mem.st.subs.map(s => [s.copayerId, s.isActive, s.isCreator, s.chain, s.network]).should.deep.equal([['c1', false, false, 'trx', 'livenet']]);
    });

    it('should confirm a sub made before the payment once, as made, without replacing it', async function() {
      mem.st.subs.push({ copayerId: 'c1', walletId: WALLET_ID, txid: TXID, isActive: true, isCreator: true });
      const m = monitorOn(mem);
      receive(m, 'livenet', event());
      await settle();
      m._handleNewBlock('trx', 'livenet', 'ef'.repeat(32), { txids: [TXID] });
      await settle();
      confirmations().map(n => [n.creatorId, n.isCreator]).should.deep.equal([['c1', true]]);
      mem.st.subs.should.have.length(1);
      mem.st.subs[0].should.include({ isActive: false, isCreator: true });
    });

    it('should never bring back a sub that was already confirmed', async function() {
      mem.st.subs.push({ copayerId: 'c1', walletId: WALLET_ID, txid: TXID, isActive: false, isCreator: true });
      receive(monitorOn(mem), 'livenet', event());
      await settle();
      mem.st.subs.should.have.length(1);
      mem.st.subs[0].should.include({ isActive: false, isCreator: true });
      confirmations().should.have.length(0);
    });

    it('should confirm the payment whichever comes first, its block or its transfer event', async function() {
      const m = monitorOn(mem);
      m._handleNewBlock('trx', 'livenet', 'ef'.repeat(32), { txids: [TXID] });
      await settle();
      receive(m, 'livenet', event());
      await settle();
      confirmations().should.have.length(1);
    });

    describe('delivery', function() {
      it('should process a transfer redelivered after a failed lookup, not drop it as seen', async function() {
        mem.st.fail.fetchAddressByChain = 1;
        const m = monitorOn(mem);
        receive(m, 'livenet', event());
        await settle();
        incoming().should.have.length(0);
        receive(m, 'livenet', event());
        await settle();
        incoming().should.have.length(1);
      });

      it('should publish a notice only once it is durably stored, and take a redelivery after a failed store', async function() {
        mem.st.fail.storeTrxNotificationOnce = 1;
        const m = monitorOn(mem);
        receive(m, 'livenet', event());
        await settle();
        mem.st.messages.should.have.length(0);
        receive(m, 'livenet', event());
        await settle();
        types(mem.st.messages).should.deep.equal(['NewIncomingTx', 'TxConfirmation']);
      });

      it('should ignore a redelivery while the first delivery of the transfer is still in flight', async function() {
        const m = monitorOn(mem);
        receive(m, 'livenet', event());
        receive(m, 'livenet', event());
        await settle();
        types(mem.st.messages).should.deep.equal(['NewIncomingTx', 'TxConfirmation']);
      });

      it('should resume a missing confirmation when the notice was stored before a crash', async function() {
        mem.st.fail.fetchWallet = 1;
        receive(monitorOn(mem), 'livenet', event());
        await settle();
        incoming().should.have.length(1);
        mem.st.subs.should.have.length(0);
        // Redelivered after a restart: the notice exists, its confirmation does not
        receive(monitorOn(mem), 'livenet', event());
        await settle();
        incoming().should.have.length(1);
        confirmations().should.have.length(1);
        types(mem.st.messages).should.deep.equal(['NewIncomingTx', 'TxConfirmation']);
      });

      it('should store the confirmation before deactivating its sub, and publish it once', async function() {
        mem.st.fail.takeActiveTxConfirmationSub = 1;
        receive(monitorOn(mem), 'livenet', event());
        await settle();
        confirmations().should.have.length(1);
        mem.st.subs[0].isActive.should.equal(true);
        types(mem.st.messages).should.deep.equal(['NewIncomingTx']);
        // The block, or a redelivery, finishes it without a second stored confirmation
        monitorOn(mem)._handleNewBlock('trx', 'livenet', 'ef'.repeat(32), { txids: [TXID] });
        await settle();
        confirmations().should.have.length(1);
        mem.st.subs[0].isActive.should.equal(false);
        types(mem.st.messages).filter(t => t !== 'NewBlock').should.deep.equal(['NewIncomingTx', 'TxConfirmation']);
      });
    });

    describe('supported tokens', function() {
      const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';

      it('should subscribe to and confirm USDT, with its exact amount', async function() {
        receive(monitorOn(mem), 'livenet', event({ tokenAddress: USDT, value: BIG }));
        await settle();
        confirmations().map(n => n.data).should.deep.equal([{ txid: TXID, chain: 'trx', network: 'livenet', amount: BIG, tokenAddress: USDT }]);
      });

      it('should subscribe to a token listed in config.trx.supportedTokens, and to no other', async function() {
        (config as any).trx = { supportedTokens: [{ address: TOKEN, symbol: 'TST', decimals: 18 }] };
        receive(monitorOn(mem), 'livenet', event({ tokenAddress: TOKEN, value: '7' }));
        receive(monitorOn(mem), 'livenet', event({ txid: 'cd'.repeat(32), tokenAddress: 'TJgAny6Sy7zSZVucYpCf4ZhkCkHW1nhfrh', value: '7' }));
        await settle();
        confirmations().map(n => n.data.txid).should.deep.equal([TXID]);
      });

      it('should match a supported token exactly: TRON addresses are case-sensitive', async function() {
        // Straight to the monitor: onTx already refuses it, since its checksum no longer holds
        monitorOn(mem)._handleIncomingPayments('trx', 'livenet', { txid: TXID, out: { address: WALLET_ADDRESS, amount: '7', tokenAddress: USDT.toLowerCase() } });
        await settle();
        mem.st.subs.should.have.length(0);
      });
    });
  });

  describe('confirmations', function() {
    const BLOCK = 'ef'.repeat(32);
    let mem: ReturnType<typeof memory>;

    const add = (fields: object) =>
      mem.st.subs.push({ copayerId: 'c1', walletId: 'w1', txid: TXID, amount: 1500000, isActive: true, isCreator: false, chain: 'trx', network: 'livenet', ...fields });
    const sub = (copayerId: string) => mem.st.subs.find(x => x.copayerId === copayerId);
    const confirmations = () => mem.st.notes.filter(n => n.type === 'TxConfirmation');
    // The block event bitcore-node's TRX producer signals once a block is solidified
    const block = (txids: any, network = 'mainnet') => ({ chain: 'TRX', network, hash: BLOCK, height: 100, time: new Date(1), txids });

    beforeEach(function() {
      mem = memory();
      explorerCalls.length = 0;
    });

    it('should confirm on livenet only, like BTC and ETH', function() {
      ChainService.notifyConfirmations('trx', 'livenet').should.equal(true);
      ChainService.notifyConfirmations('trx', 'nile').should.equal(false);
      ChainService.notifyConfirmations('trx', 'regtest').should.equal(false);
    });

    it('should confirm the sender\'s outgoing transfer and the receiver\'s incoming one from the solidified block\'s txids', async function() {
      add({ copayerId: 'sender', walletId: 'ws', isCreator: true });
      add({ copayerId: 'receiver', walletId: 'wr', isCreator: false, tokenAddress: TOKEN, amount: BIG });
      monitorOn(mem)._handleNewBlock('trx', 'livenet', BLOCK, block([TXID]));
      await settle();
      confirmations().map(n => [n.walletId, n.creatorId, n.isCreator, n.data]).should.deep.equal([
        ['ws', 'sender', true, { txid: TXID, chain: 'trx', network: 'livenet', amount: 1500000, tokenAddress: undefined }],
        ['wr', 'receiver', false, { txid: TXID, chain: 'trx', network: 'livenet', amount: BIG, tokenAddress: TOKEN }]
      ]);
      mem.st.subs.every(x => !x.isActive).should.equal(true);
      types(mem.st.messages).should.deep.equal(['NewBlock', 'TxConfirmation', 'TxConfirmation']);
      // The txids come with the block: no node is asked
      explorerCalls.should.deep.equal([]);
    });

    it('should confirm only subscriptions of TRX on this network, read from the sub or else from its wallet', async function() {
      add({ copayerId: 'trx', walletId: 'w1' });
      add({ copayerId: 'other-chain', walletId: 'w2', chain: 'btc' });
      add({ copayerId: 'other-network', walletId: 'w3', network: 'nile' });
      const unscoped = { isCreator: true, chain: undefined, network: undefined };
      add({ copayerId: 'subscribed', walletId: 'ws', ...unscoped });
      add({ copayerId: 'subscribed-btc', walletId: 'wbtc', ...unscoped });
      add({ copayerId: 'subscribed-nile', walletId: 'wnile', ...unscoped });
      add({ copayerId: 'no-wallet', walletId: 'gone', ...unscoped });
      monitorOn(mem)._handleNewBlock('trx', 'livenet', BLOCK, block([TXID]));
      await settle();
      confirmations().map(n => n.creatorId).should.deep.equal(['trx', 'subscribed']);
      for (const id of ['other-chain', 'other-network', 'subscribed-btc', 'subscribed-nile', 'no-wallet']) {
        sub(id).isActive.should.equal(true, id);
      }
    });

    it('should confirm from a block replayed after a reconnect, without announcing the block again', async function() {
      add({});
      monitorOn(mem)._handleNewBlock('trx', 'livenet', BLOCK, { ...block([TXID]), replayed: true });
      await settle();
      confirmations().should.have.length(1);
      mem.st.notes.filter(n => n.type === 'NewBlock').should.have.length(0);
      monitorOn(mem)._handleNewBlock('trx', 'livenet', BLOCK, block([]));
      await settle();
      mem.st.notes.filter(n => n.type === 'NewBlock').should.have.length(1);
    });

    it('should not confirm twice when a block is signalled again, by two monitors or after a restart', async function() {
      add({});
      monitorOn(mem)._handleNewBlock('trx', 'livenet', BLOCK, block([TXID]));
      monitorOn(mem)._handleNewBlock('trx', 'livenet', BLOCK, block([TXID]));
      await settle();
      monitorOn(mem)._handleNewBlock('trx', 'livenet', BLOCK, block([TXID]));
      await settle();
      confirmations().should.have.length(1);
      types(mem.st.messages).filter(t => t === 'TxConfirmation').should.have.length(1);
    });

    it('should confirm nothing from a block without a valid txid list, rather than guess', async function() {
      add({});
      for (const txids of [undefined, 'x', [TXID, 'nope'], [5]]) {
        monitorOn(mem)._handleNewBlock('trx', 'livenet', BLOCK, block(txids));
        monitorOn(mem)._handleNewBlock('trx', 'livenet', BLOCK);
      }
      await settle();
      confirmations().should.have.length(0);
      sub('c1').isActive.should.equal(true);
      explorerCalls.should.deep.equal([]);
    });

    it('should leave transactions not in the block unconfirmed', async function() {
      add({});
      monitorOn(mem)._handleNewBlock('trx', 'livenet', BLOCK, block(['cd'.repeat(32)]));
      await settle();
      confirmations().should.have.length(0);
      sub('c1').isActive.should.equal(true);
    });

    it('should not confirm off livenet', async function() {
      add({ network: 'nile' });
      monitorOn(mem)._handleNewBlock('trx', 'nile', BLOCK, block([TXID], 'nile'));
      await settle();
      confirmations().should.have.length(0);
    });

    it('should still confirm other chains by asking their explorer for the block\'s txids', async function() {
      monitorOn(mem)._handleNewBlock('btc', 'livenet', BLOCK, { txids: [TXID] });
      await settle();
      explorerCalls.should.deep.equal([BLOCK]);
    });
  });

  describe('storage', function() {
    // The TRX storage methods against a collection in memory: what they send to Mongo, and how they read its answers
    const storageWith = (collection: any) => {
      const s = new Storage();
      (s as any).db = { collection: () => collection };
      return s;
    };
    const duplicate = Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });

    it('should store a notification once under its fixed key, and report a duplicate as not stored', function(done) {
      const inserted: any[] = [];
      let fail: any;
      const s = storageWith({ insertOne: (doc, _opts, cb) => (fail ? cb(fail) : (inserted.push(doc), cb(null, {}))) });
      const notification = { id: '1', type: 'TxConfirmation', walletId: 'w1' };
      s.storeTrxNotificationOnce(notification, 'trx:conf:c1:' + TXID, (err, stored) => {
        should.not.exist(err);
        stored.should.equal(true);
        inserted.should.deep.equal([{ ...notification, _id: 'trx:conf:c1:' + TXID }]);
        fail = duplicate;
        s.storeTrxNotificationOnce(notification, 'trx:conf:c1:' + TXID, (err, stored) => {
          should.not.exist(err);
          stored.should.equal(false);
          fail = new Error('down');
          s.storeTrxNotificationOnce(notification, 'k', err => {
            err.message.should.equal('down');
            done();
          });
        });
      });
    });

    it('should insert a TRX sub only if absent, under a fixed _id, so two monitors cannot both insert one', function(done) {
      const calls: any[] = [];
      let answer: any = { upsertedCount: 1 };
      const s = storageWith({ updateOne: (filter, update, opts, cb) => {
        calls.push({ filter, update, opts });
        return answer instanceof Error ? cb(answer) : cb(null, answer);
      } });
      const sub = { copayerId: 'c1', txid: TXID, isActive: true, chain: 'trx' };
      s.storeTrxTxConfirmationSubIfAbsent(sub, (err, inserted) => {
        should.not.exist(err);
        inserted.should.equal(true);
        calls[0].filter.should.deep.equal({ copayerId: 'c1', txid: TXID });
        calls[0].update.should.deep.equal({ $setOnInsert: { ...sub, _id: 'trx:sub:c1:' + TXID } });
        calls[0].opts.should.include({ upsert: true });
        answer = duplicate;
        s.storeTrxTxConfirmationSubIfAbsent(sub, (err, inserted) => {
          should.not.exist(err);
          inserted.should.equal(false);
          answer = { upsertedCount: 0 };
          s.storeTrxTxConfirmationSubIfAbsent(sub, (err, inserted) => {
            inserted.should.equal(false);
            done(err);
          });
        });
      });
    });

    it('should read a copayer\'s active sub for a txid', function(done) {
      const s = storageWith({ findOne: (filter, cb) => cb(null, { ...filter, walletId: 'w1' }) });
      s.fetchActiveTxConfirmationSub('c1', TXID, (err, sub) => {
        sub.should.deep.equal({ copayerId: 'c1', txid: TXID, isActive: true, walletId: 'w1' });
        done(err);
      });
    });
  });

  describe('V8 block socket', function() {
    afterEach(() => sinon.restore());

    it('should hand the monitor the whole block event, so TRX can confirm from its txids', function() {
      const sockets: EventEmitter[] = [];
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      sinon.stub(require('socket.io-client'), 'connect').callsFake(() => {
        const socket = new EventEmitter();
        sockets.push(socket);
        return socket;
      });
      const be = new V8({ chain: 'trx', network: 'livenet', url: 'http://127.0.0.1:9/', apiPrefix: 'api' } as any);
      const blocks: any[] = [];
      be.initSocket({ onBlock: (...args) => blocks.push(args), onIncomingPayments: () => {} });
      const data = { hash: 'ef'.repeat(32), txids: [TXID] };
      // initSocket opens the wallets socket, then the block socket
      sockets[1].emit('block', data);
      blocks.should.deep.equal([[data.hash, data]]);
    });
  });

  describe('push amounts', function() {
    const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
    let trxConfig;
    beforeEach(function() {
      trxConfig = (config as any).trx;
    });
    afterEach(function() {
      (config as any).trx = trxConfig;
      sinon.restore();
    });

    const templateData = (tokenAddress: string | undefined, amount: string | number = '1500000', unit = 'trx') => new Promise<any>((resolve, reject) => {
      const service = new PushNotificationsService();
      service.subjectPrefix = '';
      service.storage = { fetchWallet: (id, cb) => cb(null, { id, name: 'w', m: 1, n: 1, copayers: [] }) } as any;
      // A TRX token is never looked up elsewhere
      sinon.stub(service, 'getTokenData').rejects(new Error('external token lookup'));
      const notification = { type: 'NewIncomingTx', walletId: 'w1', data: { txid: TXID, address: WALLET_ADDRESS, amount, tokenAddress } } as any;
      // A TRX wallet's recipients get its coin as their unit
      service._getDataForTemplate(notification, { unit }, (err, data) => (err ? reject(err) : resolve(data)));
    });

    it('should show native TRX with its label', async function() {
      (await templateData(undefined, 1500000)).amount.should.equal('1.50 TRX');
    });

    it('should show a TRC-20 amount past 2^53 exactly, in the token\'s decimals', async function() {
      // 2^80 + 3 base units of a 6-decimal token
      (await templateData(USDT, BIG)).amount.should.equal('1,208,925,819,614,629,174.706179 USDT');
      (await templateData(USDT, '1000000')).amount.should.equal('1.00 USDT');
      (await templateData(USDT, '5')).amount.should.equal('0.000005 USDT');
    });

    it('should leave other chains\' push amounts as they were', async function() {
      (await templateData(undefined, 150000000, 'btc')).amount.should.equal('1.50 BTC');
    });

    it('should show USDT in its own unit and decimals', async function() {
      (await templateData(USDT)).amount.should.equal('1.50 USDT');
    });

    it('should show a token from config.trx.supportedTokens in its symbol and decimals', async function() {
      (config as any).trx = { supportedTokens: [{ address: TOKEN, symbol: 'TST', decimals: 3 }] };
      (await templateData(TOKEN, '2500')).amount.should.equal('2.50 TST');
    });

    it('should refuse a push for any other TRX token, without looking it up anywhere', async function() {
      let err;
      await templateData(TOKEN).catch(e => (err = e));
      should.exist(err);
      err.message.should.match(/unsupported tokens are not allowed/);
    });
  });
});
