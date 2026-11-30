import type { PublicClient } from 'viem';
import type { ExchangeQuote } from '../packages/exchange/src/index.js';
import { HSK, quoteExactIn, readPool } from '../packages/chain/src/pool.js';

/**
 * One observation of both venues, stored as raw inputs so the edge can be recomputed later with the same
 * strategy code a live run uses. Nothing here decides anything.
 */
export interface SampleDeps {
  exchange: () => Promise<ExchangeQuote>;
  chain: Pick<PublicClient, 'getBlockNumber' | 'getGasPrice' | 'readContract' | 'simulateContract'>;
  now?: () => number;
  /** Trade sizes to quote, in whole USDT. */
  sizesUsdt?: bigint[];
}

export type ExchangeSample =
  | {
      bidWad: string;
      askWad: string;
      bidQty: string;
      askQty: string;
      bookChangedAtMs: number;
      fetchedAtMs: number;
      roundTripMs: number;
    }
  | { error: string };

export type ChainSample =
  | {
      block: string;
      gasPriceWei: string;
      poolPriceWad: string;
      tick: number;
      liquidity: string;
      /** For each size: what the pool gives for a BUY, and what selling that WHSK straight back returns. */
      quotes: { sizeUsdt: string; buyOutWhsk: string; sellBackUsdtRaw: string }[];
    }
  | { error: string };

export interface MarketSample {
  ts: string;
  exchange: ExchangeSample;
  chain: ChainSample;
  /** (exchange price - pool marginal price) / pool marginal price, whole bps; only when both halves worked. */
  gapBps?: { vsBid: number; vsMid: number; vsAsk: number };
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export const sampleFileName = (nowMs: number) => `market-${new Date(nowMs).toISOString().slice(0, 10)}.jsonl`;

export async function takeSample(deps: SampleDeps): Promise<MarketSample> {
  const sizes = deps.sizesUsdt ?? [25n, 50n];
  const ts = new Date((deps.now ?? Date.now)()).toISOString();

  const [ex, ch] = await Promise.all([
    deps
      .exchange()
      .then((q) => ({ ok: true as const, q }))
      .catch((e: unknown) => ({ ok: false as const, error: reason(e) })),
    (async () => {
      try {
        const block = await deps.chain.getBlockNumber();
        const [pool, gasPrice] = await Promise.all([readPool(deps.chain, block), deps.chain.getGasPrice()]);
        const quotes: { sizeUsdt: string; buyOutWhsk: string; sellBackUsdtRaw: string }[] = [];
        for (const usdt of sizes) {
          const raw = usdt * 1_000_000n;
          const buy = await quoteExactIn(deps.chain, HSK.USDT, HSK.WHSK, raw, block);
          const sell = await quoteExactIn(deps.chain, HSK.WHSK, HSK.USDT, buy.amountOut, block);
          quotes.push({ sizeUsdt: raw.toString(), buyOutWhsk: buy.amountOut.toString(), sellBackUsdtRaw: sell.amountOut.toString() });
        }
        return {
          ok: true as const,
          poolPriceWad: pool.priceWad,
          sample: {
            block: block.toString(),
            gasPriceWei: gasPrice.toString(),
            poolPriceWad: pool.priceWad.toString(),
            tick: pool.tick,
            liquidity: pool.liquidity.toString(),
            quotes,
          },
        };
      } catch (e) {
        return { ok: false as const, error: reason(e) };
      }
    })(),
  ]);

  const exchange: ExchangeSample = ex.ok
    ? {
        bidWad: ex.q.bidWad.toString(),
        askWad: ex.q.askWad.toString(),
        bidQty: ex.q.bidQty,
        askQty: ex.q.askQty,
        bookChangedAtMs: ex.q.bookChangedAtMs,
        fetchedAtMs: ex.q.fetchedAtMs,
        roundTripMs: ex.q.roundTripMs,
      }
    : { error: ex.error };
  const chain: ChainSample = ch.ok ? ch.sample : { error: ch.error };

  const sample: MarketSample = { ts, exchange, chain };
  if (ex.ok && ch.ok) {
    const pool = ch.poolPriceWad;
    const gap = (reference: bigint) => Number(((reference - pool) * 10_000n) / pool);
    sample.gapBps = {
      vsBid: gap(ex.q.bidWad),
      vsMid: gap((ex.q.bidWad + ex.q.askWad) / 2n),
      vsAsk: gap(ex.q.askWad),
    };
  }
  return sample;
}
