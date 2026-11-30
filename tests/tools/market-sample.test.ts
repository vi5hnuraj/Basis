import { describe, expect, it } from 'vitest';
import { sampleFileName, takeSample } from '../../scripts/market-sample.js';
import type { ExchangeQuote } from '../../packages/exchange/src/index.js';

const WAD = 10n ** 18n;
const isqrt = (n: bigint): bigint => {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
};
const sqrt = isqrt((79660000000000000n * (1n << 192n)) / 10n ** 30n); // pool at 0.07966

const exchange: ExchangeQuote = {
  venue: 'HASHKEY_GLOBAL',
  symbol: 'HSKUSDT',
  bidWad: 80100000000000000n, // 0.0801
  askWad: 80300000000000000n, // 0.0803
  bidQty: '137.37',
  askQty: '1988.93',
  bookChangedAtMs: 1_800_000_000_000,
  fetchedAtMs: 1_800_000_001_000,
  roundTripMs: 560,
  source: 'https://api-glb.hashkey.com/quote/v1/ticker/bookTicker?symbol=HSKUSDT',
  raw: [],
};

// Fake chain: BUY pays 0.0799 USDT per WHSK, SELL receives 0.0797 (fee included), like the real pool.
const chain = {
  getBlockNumber: async () => 30_856_395n,
  getGasPrice: async () => 500_001_000_000n,
  readContract: async (args: { functionName: string }) =>
    args.functionName === 'slot0' ? [sqrt, -301_625, 0, 1, 1, 0, true] : 1_475_813_786_831_558_685n,
  simulateContract: async (args: { args: [{ tokenIn: string; amountIn: bigint }] }) => {
    const { tokenIn, amountIn } = args.args[0];
    const isBuy = tokenIn.toLowerCase().startsWith('0xf1b50'); // USDT in
    const out = isBuy ? (amountIn * 10n ** 12n * WAD) / 79_900_000_000_000_000n : (amountIn * 79_700_000_000_000_000n) / WAD / 10n ** 12n;
    return { result: [out, 0n, 0, 82_000n] };
  },
};

describe('takeSample', () => {
  it('records raw exchange and chain inputs plus the quotes needed to recompute the edge', async () => {
    const s = await takeSample({ exchange: async () => exchange, chain: chain as never, now: () => 1_800_000_002_000, sizesUsdt: [25n, 50n] });
    expect(s.ts).toBe(new Date(1_800_000_002_000).toISOString());
    expect(s.exchange).toMatchObject({
      bidWad: '80100000000000000',
      askWad: '80300000000000000',
      bidQty: '137.37',
      askQty: '1988.93',
      bookChangedAtMs: 1_800_000_000_000,
      roundTripMs: 560,
    });
    const c = s.chain;
    if ('error' in c) throw Error('chain should have succeeded');
    expect(c.block).toBe('30856395');
    expect(c.gasPriceWei).toBe('500001000000');
    expect(c.tick).toBe(-301_625);
    expect(c.liquidity).toBe('1475813786831558685');
    expect(c.quotes.map((q) => q.sizeUsdt)).toEqual(['25000000', '50000000']);
    // 25 USDT at 0.0799 -> 312.89... WHSK; selling it back at 0.0797 returns a bit less than 25 USDT.
    expect(BigInt(c.quotes[0]!.buyOutWhsk)).toBeGreaterThan(312n * WAD);
    expect(BigInt(c.quotes[0]!.sellBackUsdtRaw)).toBeLessThan(25_000_000n);
  });

  it('derives the gap of the exchange over the pool marginal price in whole basis points', async () => {
    const s = await takeSample({ exchange: async () => exchange, chain: chain as never, now: () => 1 });
    // pool 0.07966: bid 0.0801 -> +55 bps, mid 0.0802 -> +67 bps, ask 0.0803 -> +80 bps (floored)
    expect(s.gapBps).toEqual({ vsBid: 55, vsMid: 67, vsAsk: 80 });
  });

  it('keeps the chain half when the exchange call fails, and says why', async () => {
    const s = await takeSample({
      exchange: async () => {
        throw Error('EXCHANGE_HTTP_429');
      },
      chain: chain as never,
      now: () => 1,
    });
    expect(s.exchange).toEqual({ error: 'EXCHANGE_HTTP_429' });
    expect('error' in s.chain).toBe(false);
    expect(s.gapBps).toBeUndefined();
  });

  it('keeps the exchange half when the chain call fails', async () => {
    const broken = { ...chain, getBlockNumber: async () => { throw Error('RPC 403'); } };
    const s = await takeSample({ exchange: async () => exchange, chain: broken as never, now: () => 1 });
    expect(s.chain).toEqual({ error: 'RPC 403' });
    expect('error' in s.exchange).toBe(false);
  });

  it('is JSON-serialisable (no bigint left over)', async () => {
    const s = await takeSample({ exchange: async () => exchange, chain: chain as never, now: () => 1 });
    expect(() => JSON.stringify(s)).not.toThrow();
  });
});

describe('sampleFileName', () => {
  it('names the file after the UTC day so a long run rolls over cleanly', () => {
    expect(sampleFileName(Date.UTC(2026, 11, 3, 23, 59, 59))).toBe('market-2026-12-03.jsonl');
    expect(sampleFileName(Date.UTC(2026, 11, 4, 0, 0, 0))).toBe('market-2026-12-04.jsonl');
  });
});
