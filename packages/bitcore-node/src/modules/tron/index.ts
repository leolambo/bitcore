import { ChainStateProvider } from '../../providers/chain-state';
import { Api } from '../../services/api';
import { Config } from '../../services/config';
import { P2P } from '../../services/p2p';
import { RegisterModule } from '../../types/Module';
import { TRXStateProvider } from './api/csp';
import { TRXRouter } from './api/routes';
import { notificationSettings } from './p2p/notifier';
import { TrxNotificationWorker } from './p2p/worker';

// TRX is read live from the node, so configure it with chainSource 'external'. Its only P2P worker is the
// opt-in notification producer (notifications.enabled), which runs beside that source.
const registerModule: RegisterModule = ({ chain, network }) => {
  const csp = new TRXStateProvider(chain);
  ChainStateProvider.registerService(chain, network, csp);
  Api.app.use(new TRXRouter(csp, chain).getRouter());
  // Throws on a network that opts in without its own notification node
  if (notificationSettings(Config.chainConfig({ chain, network }) as any)) {
    P2P.register(chain, network, TrxNotificationWorker);
  }
};

export default registerModule;
