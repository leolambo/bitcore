import { TronWeb } from 'tronweb';
import type { IValidation } from '../../types/validation';

export class TrxValidation implements IValidation {
  /**
   * A Base58Check TRON address (T...): 0x41 prefix, 20 bytes and a valid checksum, per TronWeb. TronWeb also
   * takes the 41-prefixed hex form, which wallets and requests do not use, so anything not starting with T
   * (never a hex digit) is refused first. Every network uses the same addresses.
   */
  validateAddress(_network: string, address: string): boolean {
    return typeof address === 'string' && address.startsWith('T') && TronWeb.isAddress(address);
  }

  validateUri(addressUri: string): boolean {
    if (!addressUri) {
      return false;
    }
    const match = /^tron:([^?]+)(\?.*)?$/i.exec(addressUri);
    return !!match && this.validateAddress('mainnet', match[1]);
  }
}
