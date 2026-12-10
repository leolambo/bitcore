import { expect } from 'chai';
import { Transactions } from '../src';

/*
 * Fixture sources
 *
 * DOC_TRANSFER: "Unsigned TRX transfer" example from
 *   https://developers.tron.network/reference/createtransaction (fetched 2026-12-10).
 *   Addresses converted from the documented 41-hex form to base58check.
 * DOC_SIGNED: signed TransferAssetContract request example from
 *   https://developers.tron.network/reference/broadcasttransaction (fetched 2026-12-10).
 *   The docs give raw_data as JSON; the bytes below were re-encoded and checked to hash to the
 *   documented txID, and the documented signature recovers to the documented owner_address.
 * SYNTHETIC: key from the public BIP39 test mnemonic ("abandon" x11 + "about") at m/44'/195'/0'/0/0.
 *   Never use it for real funds. Bytes, txid and the RFC6979 low-s signature were produced by an
 *   independent stdlib-only Python implementation (own protobuf, sha256, secp256k1).
 */
const DOC_TRANSFER = {
  from: 'TUoHaVjx7n5xz8LwPRDckgFrDWhMhuSuJM', // 41ce8a0cf0c16d48bcf22825f6053248df653c89ca
  to: 'TVqTEPUPiTxhzaSnD9xXEvarUQooLibkXM', // 41d9eb1101ba37f55c436cc668ed1ac18d23d6c663
  amount: 1,
  refBlockBytes: 'd156',
  refBlockHash: 'd46d1188196e3ee5',
  expiration: 1793950773000,
  timestamp: 1793950715968,
  tx: '0a83010a02d1562208d46d1188196e3ee54088deb1fe9a345a65080112610a2d747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e5472616e73666572436f6e747261637412300a1541ce8a0cf0c16d48bcf22825f6053248df653c89ca121541d9eb1101ba37f55c436cc668ed1ac18d23d6c663180170c0a0aefe9a34',
  txid: '870a426171fa60e2b1ae8213e282806608435801085998090ee4c37450dcdcfe'
};

const DOC_SIGNED = {
  tx: '0a91010a026bdd22081616edaf3a57fe1940b0f8c3ff802d5a730802126f0a32747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e5472616e736665724173736574436f6e747261637412390a0754726f6e6963731215414a5fe0179f2dd9c900194e63d661863cd0ade7b01a1541718de6b323652d1257437ace160c4f4198aae4e1201070cfb4c0ff802d',
  txid: 'd0807adb3c5412aa150787b944c96ee898c997debdc27e2f6a643c771edb5933',
  signature: 'ffbf691a89d95f6ad8175611c7d334c8159b95ff9c1e83872e7670103b185e85faf0a394b23d99581385d38038ab5c4684759c864a5621009f6e95da0a5feab501',
  signer: 'TGkTrnr7aBVVJA4rFrA7XdzCGkyFSABGT4' // 414a5fe0179f2dd9c900194e63d661863cd0ade7b0
};

const SYNTHETIC = {
  privKey: 'b5a4cea271ff424d7c31dc12a3e43e401df7a40d7412a15750f3f0b6b5449a28',
  pubKey: '03ff21f8e64d3a3c0198edfbb7afdc79be959432e92e2f8a1984bb436a414b8edc',
  from: 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH',
  to: DOC_TRANSFER.to,
  amount: 1500000,
  refBlockBytes: 'd156',
  refBlockHash: 'd46d1188196e3ee5',
  expiration: 1793950773000,
  timestamp: 1793950715968,
  unsignedTx: '0a85010a02d1562208d46d1188196e3ee54088deb1fe9a345a67080112630a2d747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e5472616e73666572436f6e747261637412320a1541c8599111f29c1e1e061265b4af93ea1f274ad78a121541d9eb1101ba37f55c436cc668ed1ac18d23d6c66318e0c65b70c0a0aefe9a34',
  txid: '3c7e8aeba5df9482c6c08928a61a669981f496bacec40ca65d997a8d5062784a',
  signature: '7b23fe2454e8ad5a37d236105b4d58cd400dcc0886beb64cd514e27861a958bb4a606d5e3fb63e0f019ce1fefa2e0dc0750152f04c6e796378111ab7e46f5d7101',
  signedTx: '0a85010a02d1562208d46d1188196e3ee54088deb1fe9a345a67080112630a2d747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e5472616e73666572436f6e747261637412320a1541c8599111f29c1e1e061265b4af93ea1f274ad78a121541d9eb1101ba37f55c436cc668ed1ac18d23d6c66318e0c65b70c0a0aefe9a3412417b23fe2454e8ad5a37d236105b4d58cd400dcc0886beb64cd514e27861a958bb4a606d5e3fb63e0f019ce1fefa2e0dc0750152f04c6e796378111ab7e46f5d7101'
};

const chain = 'TRX';
const createParams = f => ({
  chain,
  from: f.from,
  recipients: [{ address: f.to, amount: f.amount }],
  refBlockBytes: f.refBlockBytes,
  refBlockHash: f.refBlockHash,
  expiration: f.expiration,
  timestamp: f.timestamp
});

describe('TRX Transactions', function() {
  describe('create', () => {
    it('should encode the documented TransferContract byte for byte', () => {
      const tx = Transactions.create(createParams(DOC_TRANSFER));
      expect(tx).to.equal(DOC_TRANSFER.tx);
      expect(Transactions.getHash({ chain, tx })).to.equal(DOC_TRANSFER.txid);
    });

    it('should encode the synthetic transfer', () => {
      expect(Transactions.create(createParams(SYNTHETIC))).to.equal(SYNTHETIC.unsignedTx);
    });

    it('should accept a single recipient only', () => {
      const params = createParams(SYNTHETIC);
      params.recipients.push({ address: DOC_TRANSFER.from, amount: 1 });
      expect(() => Transactions.create(params)).to.throw(/exactly one recipient/);
    });

    it('should reject non-positive or non-integer amounts', () => {
      for (const amount of [0, -1, 1.5, NaN]) {
        const params = createParams({ ...SYNTHETIC, amount });
        expect(() => Transactions.create(params)).to.throw(/amount/);
      }
    });

    it('should reject invalid addresses', () => {
      expect(() => Transactions.create(createParams({ ...SYNTHETIC, to: '0xd9eb1101ba37f55c436cc668ed1ac18d23d6c663' }))).to.throw(/address/);
      expect(() => Transactions.create(createParams({ ...SYNTHETIC, from: 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdJ' }))).to.throw(/address/);
    });

    it('should require the reference block and timing fields', () => {
      for (const field of ['refBlockBytes', 'refBlockHash', 'expiration', 'timestamp']) {
        const params = createParams(SYNTHETIC);
        delete params[field];
        expect(() => Transactions.create(params)).to.throw(field);
      }
      expect(() => Transactions.create(createParams({ ...SYNTHETIC, refBlockBytes: 'd1' }))).to.throw(/refBlockBytes/);
      expect(() => Transactions.create(createParams({ ...SYNTHETIC, refBlockHash: 'd46d' }))).to.throw(/refBlockHash/);
      expect(() => Transactions.create(createParams({ ...SYNTHETIC, expiration: SYNTHETIC.timestamp }))).to.throw(/expiration/);
    });
  });

  describe('decode', () => {
    it('should read back the transfer fields', () => {
      const decoded = Transactions.get({ chain }).decode(SYNTHETIC.signedTx);
      expect(decoded).to.deep.equal({
        contractType: 'TransferContract',
        from: SYNTHETIC.from,
        to: SYNTHETIC.to,
        amount: SYNTHETIC.amount,
        refBlockBytes: SYNTHETIC.refBlockBytes,
        refBlockHash: SYNTHETIC.refBlockHash,
        expiration: SYNTHETIC.expiration,
        timestamp: SYNTHETIC.timestamp,
        signatures: [SYNTHETIC.signature]
      });
    });

    it('should refuse contracts other than TransferContract', () => {
      expect(() => Transactions.get({ chain }).decode(DOC_SIGNED.tx)).to.throw(/TransferContract/);
    });
  });

  describe('hashing', () => {
    it('should hash raw_data with sha256 for both txid and sighash', () => {
      expect(Transactions.getHash({ chain, tx: SYNTHETIC.unsignedTx })).to.equal(SYNTHETIC.txid);
      expect(Transactions.getSighash({ chain, tx: SYNTHETIC.unsignedTx })).to.equal(SYNTHETIC.txid);
      expect(Transactions.getHash({ chain, tx: DOC_SIGNED.tx })).to.equal(DOC_SIGNED.txid);
    });

    it('should keep the txid unchanged by signing', () => {
      expect(Transactions.getHash({ chain, tx: SYNTHETIC.signedTx })).to.equal(SYNTHETIC.txid);
    });
  });

  describe('signing', () => {
    it('should produce the deterministic r||s||v signature', () => {
      const signature = Transactions.getSignature({ chain, tx: SYNTHETIC.unsignedTx, key: { privKey: SYNTHETIC.privKey } });
      expect(signature).to.equal(SYNTHETIC.signature);
    });

    it('should append the signature without touching raw_data', () => {
      expect(Transactions.applySignature({ chain, tx: SYNTHETIC.unsignedTx, signature: SYNTHETIC.signature })).to.equal(SYNTHETIC.signedTx);
      expect(Transactions.sign({ chain, tx: SYNTHETIC.unsignedTx, key: { privKey: SYNTHETIC.privKey } })).to.equal(SYNTHETIC.signedTx);
    });

    it('should recover the signer of the documented signed transaction', () => {
      expect(Transactions.get({ chain }).getSigner({ tx: DOC_SIGNED.tx, signature: DOC_SIGNED.signature })).to.equal(DOC_SIGNED.signer);
    });

    it('should accept a high-s signature from the owner and keep its bytes as given', () => {
      const n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
      const s = BigInt('0x' + SYNTHETIC.signature.slice(64, 128));
      const v = parseInt(SYNTHETIC.signature.slice(128), 16);
      const highS = SYNTHETIC.signature.slice(0, 64) + (n - s).toString(16).padStart(64, '0') + (1 - v).toString(16).padStart(2, '0');
      const signed = Transactions.applySignature({ chain, tx: SYNTHETIC.unsignedTx, signature: highS });
      expect(Transactions.get({ chain }).decode(signed).signatures).to.deep.equal([highS]);
      expect(Transactions.getHash({ chain, tx: signed })).to.equal(SYNTHETIC.txid);
    });

    it('should reject a signature from someone other than the owner', () => {
      const other = Transactions.getSignature({ chain, tx: DOC_TRANSFER.tx, key: { privKey: SYNTHETIC.privKey } });
      expect(() => Transactions.applySignature({ chain, tx: DOC_TRANSFER.tx, signature: other })).to.throw(/does not match the owner/);
    });

    it('should reject malformed signatures', () => {
      const bad = [
        SYNTHETIC.signature.slice(0, -2), // 64 bytes
        SYNTHETIC.signature.slice(0, -2) + '1b', // Ethereum-style v=27
        SYNTHETIC.signature.slice(0, -2) + '02'
      ];
      for (const signature of bad) {
        expect(() => Transactions.applySignature({ chain, tx: SYNTHETIC.unsignedTx, signature })).to.throw(/signature/);
      }
    });

    it('should refuse to sign an already signed transaction', () => {
      expect(() => Transactions.applySignature({ chain, tx: SYNTHETIC.signedTx, signature: SYNTHETIC.signature })).to.throw(/already signed/);
    });
  });
});
