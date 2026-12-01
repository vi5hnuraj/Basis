import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type HttpTransport,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { HSK } from './pool.js';

/**
 * HSK Chain mainnet (177). A plain definition without the OP Stack formatters, so clients made from it stay
 * assignable to viem's default `PublicClient` type; OP-specific receipt fields such as `l1Fee` arrive as hex.
 */
export const hskChain = defineChain({
  id: 177,
  name: 'HashKey Chain',
  nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: [HSK.rpcPrimary] } },
  blockExplorers: { default: { name: 'Blockscout', url: 'https://hashkey.blockscout.com' } },
  blockTime: 2_000,
});

function transport(url: string): HttpTransport {
  // viem falls back to the chain's default RPC when the URL is empty: a fork run must never reach mainnet by accident.
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw Error('RPC_URL_INVALID');
  }
  if (protocol !== 'http:' && protocol !== 'https:') throw Error('RPC_URL_INVALID');
  return http(url, { timeout: 10_000, retryCount: 1 });
}

export function makePublicClient(url: string): PublicClient<HttpTransport, typeof hskChain> {
  return createPublicClient({ chain: hskChain, transport: transport(url) });
}

export function makeWalletClient(account: LocalAccount, url: string): WalletClient<HttpTransport, typeof hskChain, LocalAccount> {
  return createWalletClient({ account, chain: hskChain, transport: transport(url) });
}
