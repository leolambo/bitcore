import crypto from 'crypto';
import { Deriver, Transactions } from '@bitpay-labs/crypto-wallet-core';
import { expect } from 'chai';
import { TrxRpc } from '../lib/trx/TrxRpc';

/**
 * Runs against a private TronBox (tronbox/tre) only, e.g. the one in docker-compose.tron-regtest.yml:
 *   TRX_TRONBOX_URL=http://127.0.0.1:<port> npx mocha ts_build/test/trx.tronbox.test.js
 * Skipped without TRX_TRONBOX_URL. Refuses any host but loopback, so it can never reach a public network.
 * The funded account is TronBox's own disposable dev account; its key is read here and never printed.
 */
const URL_ENV = process.env.TRX_TRONBOX_URL;

describe('TRX RPC on a private TronBox', function() {
  this.timeout(60000);
  let rpc: TrxRpc;
  let funderKey: string;
  let funder: string;

  before(async function() {
    if (!URL_ENV) return this.skip();
    const url = new URL(URL_ENV);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Error('TRX_TRONBOX_URL must point at a loopback TronBox');
    }
    rpc = new TrxRpc({ protocol: url.protocol.replace(':', ''), host: url.hostname, port: url.port });
    const accounts = await (await fetch(new URL('/admin/accounts-json', url))).json() as any;
    funderKey = accounts.privateKeys[0];
    funder = Deriver.getAddress('TRX', 'mainnet', publicKeyOf(funderKey));
  });

  const freshAddress = () => Deriver.getAddress('TRX', 'mainnet', crypto.createECDH('secp256k1').generateKeys('hex', 'compressed'));

  async function transfer(to: string, amount: number) {
    const tip = await rpc.getTip();
    const id = tip.hash;
    return Transactions.create({
      chain: 'TRX',
      from: funder,
      recipients: [{ address: to, amount }],
      refBlockBytes: id.slice(12, 16),
      refBlockHash: id.slice(16, 32),
      // TronBox makes blocks on demand, so its tip can be older than the usual window
      expiration: Math.max(tip.time, Date.now()) + 60_000,
      timestamp: Date.now()
    });
  }

  async function mined(txid: string) {
    for (let i = 0; i < 30; i++) {
      const tx = await rpc.getTransaction({ txid });
      if (tx?.blockHeight != null) return tx;
      await new Promise(r => setTimeout(r, 500));
    }
    throw new Error(`${txid} was not mined`);
  }

  it('reads the tip with its block time', async function() {
    const tip = await rpc.getTip();
    expect(tip.height).to.be.a('number');
    expect(tip.hash.slice(0, 16)).to.equal(tip.height.toString(16).padStart(16, '0'));
    expect(tip.time).to.be.greaterThan(1_500_000_000_000);
  });

  it('reads every fee parameter', async function() {
    const p = await rpc.getChainParameters();
    for (const v of Object.values(p)) expect(Number.isSafeInteger(v) && v >= 0).to.equal(true);
    expect(await rpc.estimateFee()).to.equal(p.transactionFee * 1000);
  });

  it('reads balances, activation and bandwidth', async function() {
    const info = await rpc.getAccountInfo({ address: funder });
    expect(info.activated).to.equal(true);
    expect(info.balance).to.be.greaterThan(0);
    expect(await rpc.getAccountInfo({ address: freshAddress() })).to.include({ balance: 0, activated: false });
    const res = await rpc.getAccountResources({ address: funder });
    expect(res.freeNetRemaining).to.be.a('number');
    expect(res.stakedNetRemaining).to.be.a('number');
  });

  it('broadcasts a signed transfer as is, and the recipient receives it', async function() {
    const to = freshAddress();
    const signed = Transactions.sign({ chain: 'TRX', tx: await transfer(to, 1_234_567), key: { privKey: funderKey } }) as string;
    const txid = await rpc.sendRawTransaction({ rawTx: signed });
    expect(txid).to.equal(Transactions.getHash({ chain: 'TRX', tx: signed }));
    const tx = await mined(txid);
    expect(tx.result).to.equal('SUCCESS');
    expect(await rpc.getAccountInfo({ address: to })).to.include({ balance: 1_234_567, activated: true });
    await expectReject(rpc.sendRawTransaction({ rawTx: signed }), /DUP_TRANSACTION_ERROR/);
  });

  it('surfaces a node rejection of a badly signed transfer', async function() {
    const tx = await transfer(freshAddress(), 1_000_000);
    const otherKey = crypto.randomBytes(32).toString('hex');
    const signature = Transactions.getSignature({ chain: 'TRX', tx, key: { privKey: otherKey } });
    // CWC refuses to apply a signature from a key that does not own the transfer, so append it by hand:
    // protobuf field 2 (signature), 65 bytes
    const signed = tx + '1241' + signature.replace(/^0x/, '');
    await expectReject(rpc.sendRawTransaction({ rawTx: signed }), /TRX broadcast rejected: SIGERROR/);
  });
});

function publicKeyOf(privKey: string) {
  const ecdh = crypto.createECDH('secp256k1');
  ecdh.setPrivateKey(Buffer.from(privKey, 'hex'));
  return ecdh.getPublicKey('hex', 'compressed');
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
