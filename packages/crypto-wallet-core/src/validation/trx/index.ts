import BitcoreLib from '@bitpay-labs/bitcore-lib';
import type { IValidation } from '../../types/validation';

const TRX_ADDRESS_REGEX = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

export class TrxValidation implements IValidation {
  validateAddress(_network: string, address: string): boolean {
    if (typeof address !== 'string' || !TRX_ADDRESS_REGEX.test(address)) {
      return false;
    }
    try {
      const payload = BitcoreLib.encoding.Base58Check.decode(address);
      return payload.length === 21 && payload[0] === 0x41;
    } catch {
      return false;
    }
  }

  validateUri(addressUri: string): boolean {
    if (!addressUri) {
      return false;
    }
    const match = /^tron:([^?]+)(\?.*)?$/i.exec(addressUri);
    return !!match && this.validateAddress('mainnet', match[1]);
  }
}
