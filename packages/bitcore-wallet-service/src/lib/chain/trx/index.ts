import { Validation } from '@bitpay-labs/crypto-wallet-core';
import { IChain } from '../../../types/chain';
import { ClientError } from '../../errors/clienterror';
import { Errors } from '../../errors/errordefinitions';

/**
 * TRON wallet identity only: wallet creation, receive-address derivation,
 * address validation and a read-only explorer balance. Fees and transaction
 * building are refused until the TRON provider and signing work lands.
 */
export class TrxChain implements IChain {
  private notSupported() {
    return new ClientError('NOT_SUPPORTED', 'TRX transactions are not supported yet');
  }

  supportsMultisig() {
    return false;
  }

  supportsThresholdsig() {
    return false;
  }

  supportsTxProposals() {
    return false;
  }

  getMissingExplorerError() {
    return new ClientError('NOT_SUPPORTED', 'TRX balance is unavailable: no TRX explorer is configured');
  }

  isUTXOChain() {
    return false;
  }

  isSingleAddress() {
    return true;
  }

  notifyConfirmations() {
    return false;
  }

  getSizeSafetyMargin() {
    return 0;
  }

  getInputSizeSafetyMargin() {
    return 0;
  }

  getDustAmountValue() {
    return 0;
  }

  addressFromStorageTransform(network, address): void {
    if (network != 'livenet') {
      const x = address.address.indexOf(':' + network);
      if (x >= 0) {
        address.address = address.address.substr(0, x);
      }
    }
  }

  addressToStorageTransform(network, address): void {
    if (network != 'livenet') address.address += ':' + network;
  }

  validateAddress(wallet, inaddr, opts) {
    if (!Validation.validateAddress('trx', wallet.network, inaddr)) {
      throw Errors.INVALID_ADDRESS;
    }
    if (opts?.from && !Validation.validateAddress('trx', wallet.network, opts.from)) {
      throw Errors.INVALID_ADDRESS;
    }
  }

  onCoin(_coin) {
    return null;
  }

  onTx(_tx) {
    return null;
  }

  // Read-only: TRX proposals cannot be created yet, so nothing is ever locked.
  getWalletBalance(server, wallet, _opts, cb) {
    const bc = server._getBlockchainExplorer(wallet.chain || wallet.coin, wallet.network);
    if (!bc) {
      return cb(this.getMissingExplorerError());
    }
    bc.getBalance(wallet, (err, bcBalance) => {
      if (err) return cb(err);
      const { balance, confirmed } = bcBalance;
      const result = {
        totalAmount: balance,
        totalConfirmedAmount: confirmed,
        lockedAmount: 0,
        lockedConfirmedAmount: 0,
        availableAmount: balance,
        availableConfirmedAmount: confirmed,
        byAddress: []
      };
      server.storage.fetchAddressesPage(server.walletId, { limit: 1 }, (err, addresses) => {
        if (err) return cb(err);
        if (addresses.length > 0) {
          const address = { ...addresses[0] };
          this.addressFromStorageTransform(wallet.network, address);
          result.byAddress = [{ address: address.address, path: address.path, amount: balance }];
        }
        return cb(null, result);
      });
    });
  }

  getWalletSendMaxInfo(_server, _wallet, _opts, cb) {
    return cb(this.notSupported());
  }

  getReserve(_server, _wallet, cb) {
    return cb(this.notSupported());
  }

  async getTransactionCount(): Promise<never> {
    throw this.notSupported();
  }

  async getChangeAddress(): Promise<never> {
    throw this.notSupported();
  }

  async getFee(): Promise<never> {
    throw this.notSupported();
  }

  checkDust() {
    return null;
  }

  checkScriptOutput() {
    return null;
  }

  checkValidTxAmount(output): boolean {
    return Number.isFinite(output?.amount) && output.amount >= 0;
  }

  getBitcoreTx(): never {
    throw this.notSupported();
  }

  isPrePublishRawBound(): boolean {
    return false;
  }

  convertFeePerKb(_p, feePerKb) {
    return [feePerKb];
  }

  checkTx() {
    return this.notSupported();
  }

  checkTxUTXOs(_server, _txp, _opts, cb) {
    return cb(this.notSupported());
  }

  selectTxInputs(_server, _txp, _wallet, _opts, cb) {
    return cb(this.notSupported());
  }

  checkUtxos() {
    return this.notSupported();
  }

  addSignaturesToBitcoreTx(): never {
    throw this.notSupported();
  }

  refreshTxData(_server, _txp, _opts, cb) {
    return cb(this.notSupported());
  }
}
