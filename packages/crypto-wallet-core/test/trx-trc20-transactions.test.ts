import { expect } from 'chai';
import { Transactions, Utils } from '../src';

/*
 * Fixture source: java-tron itself. On a private, loopback TronBox (tronbox/tre@sha256:f4332e11df12a9f3...)
 * with a disposable TRC-20 deployed at TOKEN, POST /wallet/triggersmartcontract built each unsigned
 * transfer(address,uint256) (visible=true); tx is Transaction { raw_data = 1 } around its raw_data_hex, and
 * txid is its txID. Nothing was broadcast.
 * OWNER is the public BIP39 test-mnemonic address at m/44'/195'/0'/0/0 (SYNTHETIC in trx-transactions.test.ts);
 * tronWebSignature is TronWeb 6.5.2 utils.crypto.signTransaction with that key. Never use it for real funds.
 */
const OWNER = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH';
const OWNER_KEY = 'b5a4cea271ff424d7c31dc12a3e43e401df7a40d7412a15750f3f0b6b5449a28';
const TO = 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM';
const TOKEN = 'TJgAny6Sy7zSZVucYpCf4ZhkCkHW1nhfrh';

const SMALL = {
  amount: '1500000',
  feeLimit: 30000000,
  refBlockBytes: '0002',
  refBlockHash: '67746c15a15d3fc2',
  expiration: 1797674584123,
  timestamp: 1797631384253,
  data: 'a9059cbb000000000000000000000000d9eb1101ba37f55c436cc668ed1ac18d23d6c663000000000000000000000000000000000000000000000000000000000016e360',
  tx: '0ad3010a020002220867746c15a15d3fc240bb9085eea8345aae01081f12a9010a31747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e54726967676572536d617274436f6e747261637412740a1541c8599111f29c1e1e061265b4af93ea1f274ad78a1215415f8037985eebfefb1331e448a9b6ae5ecf6b6ead2244a9059cbb000000000000000000000000d9eb1101ba37f55c436cc668ed1ac18d23d6c663000000000000000000000000000000000000000000000000000000000016e36070bdb5b8d9a83490018087a70e',
  txid: 'b4ad20b99cb382c0c00796fad0a75b6a2977c438e8dbd320f4c794be517716a2',
  // TronWeb's r || s || v, with v as 27/28
  tronWebSignature: 'ba804758dc4a089536cd85016a1edc21195674209685cabf44e97896a956e4c97a11481694dc9e6ac7e05b9e7970b0f38eb47c1b934fce0eaf251bf1373dd8661c'
};

// 2^80 + 1 base units (about 1.2M of an 18-decimal token), at the largest fee limit mainnet allows (15000 TRX)
const LARGE = {
  amount: '1208925819614629174706177',
  feeLimit: 15000000000,
  refBlockBytes: '0002',
  refBlockHash: '67746c15a15d3fc2',
  expiration: 1797674584123,
  timestamp: 1797631384268,
  data: 'a9059cbb000000000000000000000000d9eb1101ba37f55c436cc668ed1ac18d23d6c6630000000000000000000000000000000000000000000100000000000000000001',
  tx: '0ad4010a020002220867746c15a15d3fc240bb9085eea8345aae01081f12a9010a31747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e54726967676572536d617274436f6e747261637412740a1541c8599111f29c1e1e061265b4af93ea1f274ad78a1215415f8037985eebfefb1331e448a9b6ae5ecf6b6ead2244a9059cbb000000000000000000000000d9eb1101ba37f55c436cc668ed1ac18d23d6c663000000000000000000000000000000000000000000010000000000000000000170ccb5b8d9a834900180acc7f037',
  txid: 'a5c890eb54925e681e5e36ba5a0638d1734ff11134b1b8b4d85d506314307a45',
  tronWebSignature: '96df0af89eb11f40d2f246bcfeab6139d980937d6d271e941c5254ebd3b0b3dd5b8949125abd64c9965b8c985b07c86083c3a0ad411bf8a4c7b4c2ac698b38f61c'
};

// The largest uint256 amount, with a 1 sun fee limit
const MAX = {
  amount: '115792089237316195423570985008687907853269984665640564039457584007913129639935',
  feeLimit: 1,
  refBlockBytes: '0002',
  refBlockHash: '67746c15a15d3fc2',
  expiration: 1797674584123,
  timestamp: 1797631384280,
  data: 'a9059cbb000000000000000000000000d9eb1101ba37f55c436cc668ed1ac18d23d6c663ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  tx: '0ad0010a020002220867746c15a15d3fc240bb9085eea8345aae01081f12a9010a31747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e54726967676572536d617274436f6e747261637412740a1541c8599111f29c1e1e061265b4af93ea1f274ad78a1215415f8037985eebfefb1331e448a9b6ae5ecf6b6ead2244a9059cbb000000000000000000000000d9eb1101ba37f55c436cc668ed1ac18d23d6c663ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff70d8b5b8d9a834900101',
  txid: '46faecf9785c479f4c5ec145487ce01322b36e6e53593b4fd56ca70a87648a76',
  tronWebSignature: '2d9e106027a613b608f2a8490c623d5448f8ca2252f140e806226370eb3fb33963b65d6360bf54c146f2ad1991220e3f80e57a80f6207b5cb1dcdddf3c7235381c'
};

const chain = 'TRXTRC20';
const params = (v: typeof SMALL, extra = {}) => ({
  chain,
  from: OWNER,
  recipients: [{ address: TO, amount: v.amount as any }],
  tokenAddress: TOKEN,
  feeLimit: v.feeLimit as any,
  refBlockBytes: v.refBlockBytes,
  refBlockHash: v.refBlockHash,
  expiration: v.expiration,
  timestamp: v.timestamp,
  ...extra
});
// CWC writes the recovery byte as 0/1, as the native TRX codec does; TronWeb as 27/28
const cwcSignature = (v: typeof SMALL) =>
  v.tronWebSignature.slice(0, 128) + (parseInt(v.tronWebSignature.slice(128), 16) - 27).toString(16).padStart(2, '0');

describe('Utils.Trx.parseTokenAmount', function() {
  it('should read a positive uint256 exactly from plain decimal digits, a bigint or a safe number', () => {
    const max = 2n ** 256n - 1n;
    for (const [input, expected] of [['1', 1n], ['1500000', 1500000n], [max.toString(), max], [2n ** 80n, 2n ** 80n], [1500000, 1500000n], [Number.MAX_SAFE_INTEGER, BigInt(Number.MAX_SAFE_INTEGER)]] as Array<[any, bigint]>) {
      expect(Utils.Trx.parseTokenAmount(input), String(input)).to.equal(expected);
    }
  });

  it('should refuse anything else rather than guess', () => {
    for (const input of [0, '0', 0n, -1, '-1', -1n, 1.5, '1.5', '1e6', ' 1', '1 ', '+1', '0x10', '01', '', null, undefined, NaN, 2 ** 53,
      (2n ** 256n).toString(), 2n ** 256n, '1'.repeat(79), {}, ['1']]) {
      expect(Utils.Trx.parseTokenAmount(input), String(input)).to.equal(undefined);
    }
  });
});

describe('TRX TRC-20 Transactions', function() {
  describe('create', () => {
    for (const [name, v] of Object.entries({ SMALL, LARGE, MAX })) {
      it(`should encode java-tron's ${name} transfer byte for byte`, () => {
        const tx = Transactions.create(params(v));
        expect(tx).to.equal(v.tx);
        expect(Transactions.getHash({ chain, tx })).to.equal(v.txid);
      });
    }

    it('should take the amount as a decimal string, a bigint or a safe number', () => {
      expect(Transactions.create(params(LARGE, { recipients: [{ address: TO, amount: BigInt(LARGE.amount) }] }))).to.equal(LARGE.tx);
      expect(Transactions.create(params(SMALL, { recipients: [{ address: TO, amount: 1500000 }] }))).to.equal(SMALL.tx);
    });

    it('should reject amounts that are not a positive uint256 of base units', () => {
      for (const amount of [0, '0', -1, '-1', 1.5, '1.5', '1e6', ' 1', '0x10', '', null, undefined, 2 ** 53, (2n ** 256n).toString(), 2n ** 256n, '01']) {
        expect(() => Transactions.create(params(SMALL, { recipients: [{ address: TO, amount }] })), String(amount)).to.throw(/Invalid TRC-20 amount/);
      }
    });

    it('should reject a fee limit that is not a positive whole number of sun', () => {
      for (const feeLimit of [0, -1, 1.5, '30000000', undefined, 2 ** 53]) {
        expect(() => Transactions.create(params(SMALL, { feeLimit })), String(feeLimit)).to.throw(/feeLimit/);
      }
    });

    it('should accept a single recipient only', () => {
      expect(() => Transactions.create(params(SMALL, { recipients: [] }))).to.throw(/exactly one recipient/);
      expect(() => Transactions.create(params(SMALL, { recipients: [{ address: TO, amount: '1' }, { address: TO, amount: '1' }] })))
        .to.throw(/exactly one recipient/);
    });

    it('should reject invalid owner, recipient and token addresses, including the hex form', () => {
      expect(() => Transactions.create(params(SMALL, { from: OWNER.slice(0, -1) + 'J' }))).to.throw(/Invalid TRX from address/);
      expect(() => Transactions.create(params(SMALL, { recipients: [{ address: '41d9eb1101ba37f55c436cc668ed1ac18d23d6c663', amount: '1' }] })))
        .to.throw(/Invalid TRX recipient address/);
      expect(() => Transactions.create(params(SMALL, { tokenAddress: undefined }))).to.throw(/Invalid TRX token address/);
      expect(() => Transactions.create(params(SMALL, { tokenAddress: '0x' + 'ab'.repeat(20) }))).to.throw(/Invalid TRX token address/);
    });

    it('should require the reference block and timing fields, as native transfers do', () => {
      expect(() => Transactions.create(params(SMALL, { refBlockBytes: '02' }))).to.throw(/refBlockBytes/);
      expect(() => Transactions.create(params(SMALL, { refBlockHash: 'zz'.repeat(8) }))).to.throw(/refBlockHash/);
      expect(() => Transactions.create(params(SMALL, { expiration: SMALL.timestamp }))).to.throw(/expiration/);
    });
  });

  describe('decode', () => {
    it('should read back every field, with the amount as an exact string', () => {
      for (const v of [SMALL, LARGE, MAX]) {
        expect(Transactions.get({ chain }).decode(v.tx)).to.deep.equal({
          contractType: 'TriggerSmartContract',
          from: OWNER,
          tokenAddress: TOKEN,
          to: TO,
          amount: v.amount,
          feeLimit: v.feeLimit,
          refBlockBytes: v.refBlockBytes,
          refBlockHash: v.refBlockHash,
          expiration: v.expiration,
          timestamp: v.timestamp,
          signatures: []
        });
      }
    });

    it('should refuse a native TransferContract, and the native codec should refuse a TRC-20 transfer', () => {
      const native = Transactions.create({
        chain: 'TRX', from: OWNER, recipients: [{ address: TO, amount: 1 }],
        refBlockBytes: SMALL.refBlockBytes, refBlockHash: SMALL.refBlockHash, expiration: SMALL.expiration, timestamp: SMALL.timestamp
      });
      expect(() => Transactions.get({ chain }).decode(native)).to.throw(/Only TRC-20 transfer/);
      expect(() => Transactions.get({ chain: 'TRX' }).decode(SMALL.tx)).to.throw(/Only native TransferContract/);
    });

    // Contract calls that must not read as a plain transfer: another function, or a non-canonical call
    const swapData = (data: string) => SMALL.tx.replace(SMALL.data, data);
    const cases: Array<[string, string]> = [
      ['another function (approve)', swapData('095ea7b3' + SMALL.data.slice(8))],
      ['a recipient word with high bytes set', swapData(SMALL.data.slice(0, 8) + 'ff' + SMALL.data.slice(10))],
      ['a zero amount', swapData(SMALL.data.slice(0, 72) + '0'.repeat(64))]
    ];
    for (const [name, tx] of cases) {
      it(`should refuse ${name}`, () => {
        expect(() => Transactions.get({ chain }).decode(tx)).to.throw(/TRC-20/);
      });
    }

    it('should refuse a call that also sends TRX (call_value)', () => {
      // TriggerSmartContract field 3 (call_value) = 1 appended to the contract value, with every length patched
      const inner = '0a1541c8599111f29c1e1e061265b4af93ea1f274ad78a1215415f8037985eebfefb1331e448a9b6ae5ecf6b6ead2244' + SMALL.data;
      const patched = SMALL.tx
        .replace('1274' + inner, '1276' + inner + '1801')
        .replace('12a9010a31', '12ab010a31')
        .replace('5aae01081f', '5ab001081f')
        .replace(/^0ad301/, '0ad501');
      expect(patched).to.not.equal(SMALL.tx);
      expect(() => Transactions.get({ chain }).decode(patched)).to.throw(/call_value/);
    });
  });

  describe('signing', () => {
    it('should sign as TronWeb does (same r and s), keeping raw_data and the txid', () => {
      for (const v of [SMALL, LARGE, MAX]) {
        expect(Transactions.getSignature({ chain, tx: v.tx, key: { privKey: OWNER_KEY } })).to.equal(cwcSignature(v));
        const signed = Transactions.sign({ chain, tx: v.tx, key: { privKey: OWNER_KEY } }) as string;
        expect(signed).to.equal(v.tx + '1241' + cwcSignature(v));
        expect(Transactions.getHash({ chain, tx: signed })).to.equal(v.txid);
        expect(Transactions.get({ chain }).decode(signed).signatures).to.deep.equal([cwcSignature(v)]);
      }
    });

    it('should reject a signature from someone other than the owner', () => {
      const other = Transactions.getSignature({ chain, tx: SMALL.tx, key: { privKey: '11'.repeat(32) } });
      expect(() => Transactions.applySignature({ chain, tx: SMALL.tx, signature: other })).to.throw(/does not match the owner/);
    });
  });
});
