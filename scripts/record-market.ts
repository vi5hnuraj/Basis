import { appendFileSync, mkdirSync } from 'node:fs';
import { createPublicClient, http } from 'viem';
import { HSK } from '../packages/chain/src/pool.js';
import { fetchBookTicker, formatWad } from '../packages/exchange/src/index.js';
import { sampleFileName, takeSample } from './market-sample.js';

/**
 * Records the HashKey Global bid/ask and the HSKSwap pool (price, liquidity, real QuoterV2 quotes, gas)
 * to data/market-YYYY-MM-DD.jsonl, one JSON line per sample, so thresholds can be set from observed gaps.
 *
 *   pnpm record:market                    # every 10 s until Ctrl+C
 *   pnpm record:market --interval 15 --out data
 *   pnpm record:market --once             # one sample, prints it, exits
 *
 * Read-only: public market data and eth_call only. No keys, no wallet. At most one exchange request per
 * 5 seconds, and it backs off hard on HTTP 429/418 as HashKey asks.
 */
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : (process.argv[i + 1] ?? fallback);
};
const intervalSec = Math.max(5, Number(arg('interval', '10')) || 10);
const outDir = arg('out', 'data');
const once = process.argv.includes('--once');

const client = createPublicClient({ transport: http(arg('rpc', HSK.rpcPrimary), { timeout: 10_000, retryCount: 1 }) });

let backoffUntil = 0;
let backoffMs = 30_000;
const exchange = async () => {
  if (Date.now() < backoffUntil) throw Error('EXCHANGE_BACKOFF');
  try {
    const quote = await fetchBookTicker();
    backoffMs = 30_000;
    return quote;
  } catch (e) {
    const code = e instanceof Error ? e.message : '';
    if (code === 'EXCHANGE_HTTP_429' || code === 'EXCHANGE_HTTP_418') {
      backoffUntil = Date.now() + backoffMs;
      backoffMs = Math.min(backoffMs * 2, 15 * 60_000);
    }
    throw e;
  }
};

mkdirSync(outDir, { recursive: true });
let stop = false;
process.on('SIGINT', () => {
  stop = true;
});

let samples = 0;
let failures = 0;
console.log(`recording every ${intervalSec}s to ${outDir}/ (Ctrl+C to stop)`);
while (!stop) {
  const startedAt = Date.now();
  const s = await takeSample({ exchange, chain: client });
  appendFileSync(`${outDir}/${sampleFileName(startedAt)}`, `${JSON.stringify(s)}\n`);
  samples++;
  if ('error' in s.exchange || 'error' in s.chain) failures++;

  if (once || samples % 6 === 1) {
    const ex = 'error' in s.exchange ? `exchange ${s.exchange.error}` : `bid/ask ${formatWad(BigInt(s.exchange.bidWad), 4)}/${formatWad(BigInt(s.exchange.askWad), 4)}`;
    const pool = 'error' in s.chain ? `chain ${s.chain.error}` : `pool ${formatWad(BigInt(s.chain.poolPriceWad), 5)}`;
    const gap = s.gapBps ? `gap vs bid ${s.gapBps.vsBid} bps, vs ask ${s.gapBps.vsAsk} bps` : 'gap n/a';
    console.log(`${s.ts}  ${ex}  ${pool}  ${gap}  [samples ${samples}, with errors ${failures}]`);
  }
  if (once) break;
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, intervalSec * 1000 - (Date.now() - startedAt))));
}
console.log(`stopped after ${samples} samples`);
