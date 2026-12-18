import BitcoreLib from '@bitpay-labs/bitcore-lib';
import { expect } from 'chai';
import { TronWeb as TronWebSDK } from 'tronweb';
import * as CWC from '../src';
import { Constants, Deriver, Validation } from '../src';

describe('TRX', function () {
  // Published TRON account example: private key -> base58check address.
  const privHex = 'da146374a75310b9666e834ee4ad0866d6f4035967bfc76217c5a495fff9f0d0';
  const expectedAddress = 'TPL66VK2gCXNCD7EJg9pgJRfqcRazjhUZY';

  it('should export the TronWeb SDK constructor from CWC', () => {
    expect(CWC).to.have.property('TronWeb', TronWebSDK);
  });

  describe('derivation', () => {
    it('should derive the base58check address from a public key', () => {
      const privBuf = Deriver.privateKeyToBuffer('TRX', privHex);
      try {
        const pubKey = Deriver.getPublicKey('TRX', 'mainnet', privBuf);
        expect(pubKey).to.match(/^(02|03)[0-9a-f]{64}$/);
        expect(Deriver.getAddress('TRX', 'mainnet', pubKey)).to.equal(expectedAddress);
      } finally {
        privBuf.fill(0);
      }
    });

    it('should use the SLIP-44 coin type 195 path', () => {
      expect(Deriver.pathFor('TRX', 'mainnet')).to.equal("m/44'/195'/0'");
      expect(Deriver.pathFor('TRX', 'testnet', 2)).to.equal("m/44'/195'/2'");
    });

    it('should derive the same address from xpub and xpriv', () => {
      const seed = Buffer.alloc(32, 7);
      const root = BitcoreLib.HDPrivateKey.fromSeed(seed, 'livenet');
      const account = root.deriveChild(Deriver.pathFor('TRX', 'mainnet'));
      const xpriv = account.toString();
      const xpub = account.hdPublicKey.toString();

      const fromXpub = Deriver.deriveAddress('TRX', 'mainnet', xpub, 0, false);
      const key = Deriver.derivePrivateKey('TRX', 'mainnet', xpriv, 0, false);

      expect(fromXpub).to.match(/^T/);
      expect(key.address).to.equal(fromXpub);
      expect(key.path).to.equal('m/0/0');
      expect(Deriver.getAddress('TRX', 'mainnet', key.pubKey)).to.equal(fromXpub);
      expect(Deriver.deriveAddress('TRX', 'mainnet', xpub, 0, true)).to.not.equal(fromXpub);
    });

    it('should round-trip the private key buffer', () => {
      const buf = Deriver.privateKeyToBuffer('TRX', privHex);
      expect(Deriver.bufferToPrivateKey_TEMP('TRX', 'mainnet', buf)).to.equal(privHex);
    });
  });

  describe('chain registry', () => {
    it('should list trx as a supported chain outside the EVM and multisig families', () => {
      expect(Constants.CHAINS).to.include('trx');
      expect(Constants.TRON_CHAINS).to.deep.equal(['trx']);
      expect(Constants.EVM_CHAINS).to.not.include('trx');
      expect(Constants.MULTISIG_CHAINS).to.not.include('trx');
    });

    it('should define TRX units as 6 decimals (1 TRX = 1,000,000 sun)', () => {
      expect(Constants.UNITS.trx).to.deep.equal({
        toSatoshis: 1e6,
        full: { maxDecimals: 6, minDecimals: 6 },
        short: { maxDecimals: 6, minDecimals: 2 }
      });
    });
  });

  describe('validation', () => {
    it('should accept a valid address', () => {
      expect(Validation.validateAddress('TRX', 'mainnet', expectedAddress)).to.equal(true);
    });

    it('should reject a bad checksum', () => {
      const tampered = expectedAddress.slice(0, -1) + (expectedAddress.endsWith('Y') ? 'Z' : 'Y');
      expect(Validation.validateAddress('TRX', 'mainnet', tampered)).to.equal(false);
    });

    it('should reject non-TRON addresses', () => {
      expect(Validation.validateAddress('TRX', 'mainnet', '0x928c9af0651632157ef27a2cf17ca72c575a4d21')).to.equal(false);
      expect(Validation.validateAddress('TRX', 'mainnet', '1BoatSLRHtKNngkdXEeobR76b53LETtpyT')).to.equal(false);
      expect(Validation.validateAddress('TRX', 'mainnet', '')).to.equal(false);
    });

    it('should reject the hex forms TronWeb also accepts, so only Base58 addresses pass', () => {
      const hex = TronWebSDK.address.toHex(expectedAddress);
      expect(TronWebSDK.isAddress(hex)).to.equal(true);
      for (const form of [hex, hex.toUpperCase(), '0x' + hex.slice(2), hex.slice(2)]) {
        expect(Validation.validateAddress('TRX', 'mainnet', form)).to.equal(false);
      }
    });

    it('should reject malformed strings and non-strings', () => {
      for (const bad of [
        expectedAddress.slice(1),
        expectedAddress + '1',
        ` ${expectedAddress}`,
        expectedAddress.slice(0, -1) + '0', // not in the Base58 alphabet
        expectedAddress.replace(/^T/, 't'),
        undefined, null, 41, [expectedAddress], { address: expectedAddress }
      ] as any[]) {
        expect(Validation.validateAddress('TRX', 'mainnet', bad)).to.equal(false);
      }
    });

    it('should not depend on the network', () => {
      for (const network of ['mainnet', 'testnet', 'regtest', 'nile']) {
        expect(Validation.validateAddress('TRX', network, expectedAddress)).to.equal(true);
      }
    });

    it('should validate a tron URI', () => {
      expect(Validation.validateUri('TRX', `tron:${expectedAddress}`)).to.equal(true);
      expect(Validation.validateUri('TRX', `tron:${expectedAddress}?amount=1.5`)).to.equal(true);
      expect(Validation.validateUri('TRX', expectedAddress)).to.equal(false);
    });
  });
});
