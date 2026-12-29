# Description
Crypto-RPC is a library that wraps other RPC libraries to create a normalized interface with RPCs.

## Local TRON regtest

From the repository root, run `docker compose -p bitcore-tron-regtest -f packages/crypto-rpc/docker-compose.tron-regtest.yml up -d` to start a private TronBox chain. The service exposes the raw TRON HTTP API at `http://tron:9090` to containers on the `bitcore-tron-regtest_tron-regtest` network. It publishes no host ports and has no route to public TRON networks. Use disposable test keys only.

For local wallet creation, select `trx` and `regtest` in the CLI against a local BWS with `allowRegtest: true`. Keep local BWS storage separate from public testnet storage. The raw node URL is not a BWS explorer URL: the Bitcore TRON RPC and explorer integration is required before BWS can use the private node for balances or sends.

# Usage

### Install
```sh
npm install @bitpay-labs/crypto-rpc
```

### Instantiation 

```javascript
import { CryptoRpc } from '@bitpay-labs/crypto-rpc';

const rpc = new CryptoRpc({
  chain: 'BTC',
  protocol: 'http',
  host: 'localhost',
  port: 8332,
  user: 'my-user',
  pass: 'my-password'
});
```

### Multiple Ways of Calling

```javascript
// Pass in the chain to the method to then call the chain's RPC instance
const tx = rpc.getTransaction({
  chain: 'BTC',
  txid: 'txid1'
});
```

OR

```javascript
// Gets the chain's specific RPC instance
const btc = rpc.get('BTC');
// Call the method on the instance
const tx = btc.getTransaction('txid1');
```