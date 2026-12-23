import { ClientError } from 'src/lib/errors/clienterror';
import { ITxProposal, IWallet, TxProposal } from 'src/lib/model';
import { WalletService } from 'src/lib/server';

export interface INotificationData {
  out: {
    address: any;
    amount: any;
    tokenAddress?: any;
  };
  txid: any;
}

/**
 * How a transaction history's amounts are read and added up, for chains whose amounts JavaScript numbers cannot
 * hold. Without one, history amounts are numbers, as they always were.
 */
export interface IHistoryAmounts {
  /** Throws for a row whose satoshis this policy cannot read exactly */
  check(tx: { txid: string; satoshis: unknown }): void;
  /** |satoshis| */
  abs(satoshis: any): number | string;
  /** The sum of a transaction's output amounts */
  sum(amounts: Array<number | string>): number | string;
  isDust(amount: any, dustThreshold: number): boolean;
}

export interface IChain {
  getWalletBalance(server: WalletService, wallet: IWallet, opts: { coin: string; addresses: string[] } & any, cb);
  getWalletSendMaxInfo(
    server: WalletService,
    wallet: IWallet,
    opts: {
      excludeUnconfirmedUtxos: string;
      returnInputs: string;
      from: string;
      feePerKb: number;
      useProUrl: boolean;
    } & any,
    cb
  );
  getInputSizeSafetyMargin(opts: any): number;
  getSizeSafetyMargin(opts: any): number;
  getDustAmountValue();
  getTransactionCount(server: WalletService, wallet: IWallet, from: string);
  getChangeAddress(server: WalletService, wallet: IWallet, opts: { changeAddress: string } & any);
  checkDust(output: { amount: number; toAddress: string; valid: boolean }, opts: { outputs: any[] } & any);
  checkScriptOutput(output: { script: string; amount: number });
  getFee(server: WalletService, wallet: IWallet, opts: { fee: number; feePerKb: number; signatures?: number } & any);
  getBitcoreTx(txp: TxProposal, opts: { signed: boolean });
  isPrePublishRawBound(txp: TxProposal): boolean;
  convertFeePerKb(p: number, feePerKb: number);
  checkTx(server: WalletService, txp: ITxProposal);
  checkTxUTXOs(server: WalletService, txp: ITxProposal, opts: { noCashAddr: boolean } & any, cb);
  selectTxInputs(server: WalletService, txp: ITxProposal, wallet: IWallet, opts: { utxosToExclude: any[] } & any, cb);
  checkUtxos(opts: { fee: number; inputs: any[] });
  checkValidTxAmount(output, opts?: { tokenAddress?: string }): boolean;
  isUTXOChain(): boolean;
  isSingleAddress(): boolean;
  supportsMultisig(): boolean;
  supportsThresholdsig(): boolean;
  /** Error to return when the chain has no explorer configured. Chains without it keep the generic error. */
  getMissingExplorerError?(): ClientError | undefined;
  /** The amount policy for a history of this chain (opts.tokenAddress: a token's history). None: numbers. */
  getHistoryAmounts?(opts: { tokenAddress?: string }): IHistoryAmounts | undefined;
  /** Chain-specific fields fixed at proposal creation and signed, e.g. TRON's reference block. */
  getTxCreateFields?(server: WalletService, wallet: IWallet, opts: any): Promise<Record<string, unknown>>;
  notifyConfirmations(network: string): boolean;
  addSignaturesToBitcoreTx(
    tx: string,
    inputs: any[],
    inputPaths: any[],
    signatures: any[],
    xpub: string,
    signingMethod?: string
  );
  addressToStorageTransform(network: string, address: object): void;
  addressFromStorageTransform(network: string, address: object): void;
  validateAddress(wallet: IWallet, inaddr: string, opts: { noCashAddr: boolean } & any);
  onCoin(coin: any): INotificationData | null;
  onTx(tx: any): INotificationData | null;
  getReserve(server: WalletService, wallet: IWallet, cb: (err?, reserve?: number) => void);
  refreshTxData(server: WalletService, txp: TxProposal, opts: any, cb);
}