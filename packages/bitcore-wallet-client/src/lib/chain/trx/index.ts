import { Deriver, Transactions } from '@bitpay-labs/crypto-wallet-core';
import { Utils } from '../../common';
import log from '../../log';

/**
 * A TRX proposal is one transfer from this wallet: native, or with tokenAddress, a TRC-20 transfer. The
 * bytes this client will sign are rebuilt from the proposal and decoded, so the owner, recipient, amount
 * and (for a token) the token and fee limit checked here are the signed ones. A token transfer's fee must
 * cover its fee limit, so the TRX it can burn is never more than the fee shown.
 *
 * The verifier reaches this through checkProposalAddresses, after it has checked the proposal's signature.
 */
export function checkTronTransfer(credentials, txp): boolean {
  if (txp.changeAddress || txp.escrowAddress) {
    log.warn(`[TXP ${txp.id}] Unexpected change/escrow address on trx proposal`);
    return false;
  }
  if (!Array.isArray(txp.outputs) || txp.outputs.length !== 1) {
    log.warn(`[TXP ${txp.id}] TRX proposals must have exactly one output`);
    return false;
  }
  const isToken = !!txp.tokenAddress;
  if (isToken && (txp.payProUrl || txp.isTokenSwap || txp.multiSendContractAddress || txp.multisigContractAddress)) {
    // Utils.buildTx builds these another way: a native transfer of the token amount, or a multisend or multisig call
    log.warn(`[TXP ${txp.id}] TRC-20 payment protocol, swap, multisend or multisig proposals are not supported`);
    return false;
  }
  try {
    const xPubKey = credentials.xPubKey || credentials.publicKeyRing?.[0]?.xPubKey;
    const ownAddress = Deriver.deriveAddress('TRX', credentials.network, xPubKey, 0, false);
    const built = Utils.buildTx(txp).uncheckedSerialize();
    if (built.length !== 1) return false;
    const signed = Transactions.get({ chain: isToken ? 'TRXTRC20' : 'TRX' }).decode(built[0]);
    const [output] = txp.outputs;
    let ok = signed.from === ownAddress && txp.from === ownAddress
      && signed.to === output.toAddress
      && BigInt(signed.amount) === BigInt(output.amount);
    if (isToken) {
      ok = ok && signed.tokenAddress === txp.tokenAddress
        && signed.feeLimit === txp.feeLimit
        && Number.isSafeInteger(txp.fee) && txp.fee >= signed.feeLimit;
    }
    if (!ok) log.warn(`[TXP ${txp.id}] TRX transfer does not match this wallet's proposal`);
    return ok;
  } catch (err) {
    log.warn(`[TXP ${txp.id}] Could not verify TRX transfer: ${err.message}`);
    return false;
  }
}
