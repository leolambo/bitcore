import { Validation } from '@bitpay-labs/crypto-wallet-core';
import { Response, Router } from 'express';
import logger from '../../../logger';
import { AdapterError, AdapterErrorCode } from '../../../providers/chain-state/external/adapters/errors';
import { TRXStateProvider, checkTokenTransferEnergyParams } from './csp';

/** TRX-only endpoints: what wallets need to quote fees (TRX and TRC-20), and TRC-20 token info. */
export class TRXRouter {
  private router = Router();

  constructor(private csp: TRXStateProvider, private chain = 'TRX') {
    this.router.get(`/api/${this.chain}/:network/chainparameters`, async (req, res) => {
      const network = req.params.network.toLowerCase();
      return this.respond(res, () => this.csp.getChainParameters({ network }));
    });

    this.router.get(`/api/${this.chain}/:network/resources/:address`, async (req, res) => {
      const network = req.params.network.toLowerCase();
      const { address } = req.params;
      const { to } = req.query;
      const valid = (a: unknown): a is string => typeof a === 'string' && Validation.validateAddress(this.chain, network, a);
      if (!valid(address) || (to !== undefined && !valid(to))) {
        return res.status(400).send('Invalid address');
      }
      return this.respond(res, () => this.csp.getResources({ network, address, to }));
    });

    this.router.get(`/api/${this.chain}/:network/token/:tokenAddress`, async (req, res) => {
      const network = req.params.network.toLowerCase();
      const { tokenAddress } = req.params;
      if (!Validation.validateAddress(this.chain, network, tokenAddress)) {
        return res.status(400).send('Invalid token address');
      }
      return this.respond(res, () => this.csp.getTokenInfo({ network, tokenAddress }));
    });

    // What an Energy quote for sending `amount` (exact base units) of the token from :from to `to` needs
    this.router.get(`/api/${this.chain}/:network/token/:tokenAddress/transferenergy/:from`, async (req, res) => {
      const params = {
        network: req.params.network.toLowerCase(),
        tokenAddress: req.params.tokenAddress,
        from: req.params.from,
        to: req.query.to as string,
        amount: req.query.amount as string
      };
      return this.respond(res, async () => {
        checkTokenTransferEnergyParams(params);
        return this.csp.getTokenTransferEnergy(params);
      });
    });
  }

  getRouter() {
    return this.router;
  }

  private async respond(res: Response, fn: () => Promise<unknown>) {
    try {
      return res.json(await fn());
    } catch (err: any) {
      // The state provider's own input checks, made before any node call
      if (err instanceof AdapterError && err.code === AdapterErrorCode.INVALID_REQUEST) {
        return res.status(400).send(err.message);
      }
      logger.error('TRX route error: %o', err.stack || err.message || err);
      return res.status(500).send(err.message || 'TRX request failed');
    }
  }
}
