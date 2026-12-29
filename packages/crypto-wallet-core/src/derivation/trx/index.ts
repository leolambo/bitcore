import BitcoreLib from '@bitpay-labs/bitcore-lib';
import Web3 from 'web3';
import type { IDeriver } from '../../types/derivation';

// TRON addresses are base58check(0x41 || last 20 bytes of keccak256(X || Y)).
export const TRX_ADDRESS_PREFIX = 0x41;

export class TrxDeriver implements IDeriver {
  addressFromPublicKeyBuffer(pubKey: Buffer): string {
    const point = new BitcoreLib.PublicKey.fromBuffer(pubKey).point;
    const xy = Buffer.concat([point.getX().toBuffer({ size: 32 }), point.getY().toBuffer({ size: 32 })]);
    const hash = Buffer.from(Web3.utils.keccak256(xy).slice(2), 'hex');
    const payload = Buffer.concat([Buffer.from([TRX_ADDRESS_PREFIX]), hash.subarray(-20)]);
    return BitcoreLib.encoding.Base58Check.encode(payload);
  }

  deriveAddress(network, xpubkey, addressIndex, isChange) {
    const changeNum = isChange ? 1 : 0;
    const path = `m/${changeNum}/${addressIndex}`;
    return this.deriveAddressWithPath(network, xpubkey, path);
  }

  derivePrivateKey(network, xPriv, addressIndex, isChange) {
    const changeNum = isChange ? 1 : 0;
    const path = `m/${changeNum}/${addressIndex}`;
    return this.derivePrivateKeyWithPath(network, xPriv, path);
  }

  deriveAddressWithPath(network: string, xpubKey: string, path: string) {
    const xpub = new BitcoreLib.HDPublicKey(xpubKey, network);
    return this.addressFromPublicKeyBuffer(xpub.derive(path).publicKey.toBuffer());
  }

  derivePrivateKeyWithPath(network: string, xprivKey: string, path: string) {
    const xpriv = new BitcoreLib.HDPrivateKey(xprivKey, network);
    const derived = xpriv.derive(path);
    const privKey = derived.privateKey.toString('hex');
    const pubKeyObj = derived.publicKey;
    const pubKey = pubKeyObj.toString('hex');
    const address = this.addressFromPublicKeyBuffer(pubKeyObj.toBuffer());
    return { address, privKey, pubKey, path };
  }

  getAddress(network: string, pubKey) {
    // TRON addresses do not encode the network.
    return this.addressFromPublicKeyBuffer(new BitcoreLib.PublicKey(pubKey).toBuffer());
  }

  getPublicKey(network: string, privKey: Buffer): string {
    if (!Buffer.isBuffer(privKey)) {
      throw new Error('Expected privKey to be a Buffer');
    }
    const bn = BitcoreLib.crypto.BN.fromBuffer(privKey);
    const key = new BitcoreLib.PrivateKey({ bn, network, compressed: true });
    return key.publicKey.toString('hex');
  }

  /**
   * @param {Buffer | string} privKey - hex string, as returned from TrxDeriver.derivePrivateKey
   */
  privateKeyToBuffer(privKey: Buffer | string): Buffer {
    if (Buffer.isBuffer(privKey)) return privKey;
    if (typeof privKey !== 'string') throw new Error(`Expected string, got ${typeof privKey}`);
    return Buffer.from(privKey, 'hex');
  }

  bufferToPrivateKey_TEMP(buf: Buffer, _network: string): string {
    return buf.toString('hex');
  }
}
