import { ChainStateProvider } from '../../providers/chain-state';
import { Api } from '../../services/api';
import { RegisterModule } from '../../types/Module';
import { TRXStateProvider } from './api/csp';
import { TRXRouter } from './api/routes';

// No P2P worker: TRX is read live from the node, so configure it with chainSource 'external'
const registerModule: RegisterModule = ({ chain, network }) => {
  const csp = new TRXStateProvider(chain);
  ChainStateProvider.registerService(chain, network, csp);
  Api.app.use(new TRXRouter(csp, chain).getRouter());
};

export default registerModule;
