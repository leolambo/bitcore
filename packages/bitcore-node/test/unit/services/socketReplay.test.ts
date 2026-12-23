import { BitcoreLib } from '@bitpay-labs/crypto-wallet-core';
import { Client } from '@bitpay-labs/bitcore-client';
import { expect } from 'chai';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { ObjectID } from 'mongodb';
import sinon from 'sinon';
import { io, Socket as ClientSocket } from 'socket.io-client';
import { WalletStorage } from '../../../src/models/wallet';
import { EventService } from '../../../src/services/event';
import { SocketService } from '../../../src/services/socket';

// Real Socket.IO messages; the events collection and wallets are in memory
describe('Socket replay of recent TRX events', function() {
  const sandbox = sinon.createSandbox();
  let server: Server;
  let service: SocketService;
  let client: ClientSocket;
  let queries: any[];
  // The events collection's recent documents, as the TRX producer stored them
  let events: any[];
  const key = new BitcoreLib.PrivateKey();
  const bwsKey = key.toPublicKey().toString();
  const W1 = new ObjectID();
  const W2 = new ObjectID();
  const tx = (n: number, network = 'mainnet', chain = 'TRX') => ({
    type: 'tx', emitTime: new Date(), payload: { chain, network, txid: n.toString(16).padStart(64, '0'), value: '5', wallets: [W1, W2] }
  });
  const block = (height: number, network = 'mainnet') => ({
    type: 'block', emitTime: new Date(), payload: { chain: 'TRX', network, hash: height.toString(16).padStart(64, '0'), height, txids: [] }
  });

  beforeEach(async () => {
    queries = [];
    events = [];
    const eventModel = {
      collection: {
        find: (query: any) => {
          queries.push(query);
          const matching = events.filter(e => e.type === query.type && e.payload.chain === query['payload.chain'] && e.payload.network === query['payload.network']);
          let limit = Infinity;
          const cursor = {
            sort: () => cursor,
            limit: (n: number) => {
              queries[queries.length - 1].limit = n;
              limit = n;
              return cursor;
            },
            toArray: async () => matching.slice(0, limit)
          };
          return cursor;
        }
      }
    };
    sandbox.stub(WalletStorage, 'collection').get(() => ({
      find: (q: any) => ({ toArray: async () => [{ _id: W1, pubKey: 'pub-1' }, { _id: W2, pubKey: 'pub-2' }].filter(w => q._id.$in.some(id => id.equals(w._id))) })
    }));
    server = createServer();
    service = new SocketService({ eventService: new EventService(), eventModel: eventModel as any });
    service.serviceConfig = { bwsKeys: [bwsKey] };
    service.start({ server });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    client = io(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false });
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('connect_error', reject);
    });
  });

  afterEach(async () => {
    sandbox.restore();
    client?.disconnect();
    await service.stop();
    await new Promise<void>(resolve => service.io!.close(() => resolve()));
  });

  const auth = () => {
    const signer = new Client({ apiUrl: 'http://localhost/api', authKey: key });
    const request = { method: 'socket', url: 'http://localhost/api' };
    return { pubKey: bwsKey, message: signer.getMessage(request), signature: signer.sign(request) };
  };
  const collect = (name: string, count: number) => new Promise<any[]>(resolve => {
    const got: any[] = [];
    client.on(name, x => {
      got.push(x);
      if (got.length === count) resolve(got);
    });
  });
  // A failure answer to a later message shows earlier ones were handled
  const flush = async () => {
    const failed = new Promise(resolve => client.once('failure', resolve));
    client.emit('room', '/TRX/mainnet/wallets');
    await failed;
  };

  it('sends a wallet service that joins TRX wallets the recent TRX transfer events of its network, per wallet', async function() {
    events.push(tx(1), tx(2), tx(3, 'nile'), tx(4, 'mainnet', 'BTC'));
    const got = collect('tx', 4);
    client.emit('room', '/TRX/mainnet/wallets', auth());
    const received = await got;
    expect(received.map(r => [r.pubKey, r.tx.txid.slice(-1)])).to.deep.equal([['pub-1', '1'], ['pub-2', '1'], ['pub-1', '2'], ['pub-2', '2']]);
    expect(received[0].tx.value).to.equal('5');
    const [q] = queries;
    expect(q).to.deep.include({ type: 'tx', 'payload.chain': 'TRX', 'payload.network': 'mainnet', limit: 1000 });
    // Within the events' own 5-minute lifetime
    expect(Date.now() - q.emitTime.$gte.getTime()).to.be.within(5 * 60 * 1000 - 1000, 5 * 60 * 1000 + 1000);
  });

  it('sends a TRX inv subscriber the recent solidified blocks of its network, marked as replayed', async function() {
    events.push(block(99), block(100), block(7, 'nile'));
    const got = collect('block', 2);
    client.emit('room', '/TRX/mainnet/inv');
    const received = await got;
    expect(received.map(b => [b.height, b.replayed])).to.deep.equal([[99, true], [100, true]]);
  });

  it('replays nothing to a wallets join that fails authentication', async function() {
    events.push(tx(1));
    client.on('tx', () => expect.fail('replayed without authentication'));
    client.emit('room', '/TRX/mainnet/wallets', { ...auth(), pubKey: new BitcoreLib.PrivateKey().toPublicKey().toString() });
    await flush();
    expect(queries).to.deep.equal([]);
  });

  it('replays nothing for other chains', async function() {
    events.push(tx(1, 'regtest', 'BTC'));
    client.emit('room', '/BTC/regtest/wallets', auth());
    client.emit('room', '/BTC/regtest/inv');
    await flush();
    expect(queries).to.deep.equal([]);
  });
});
