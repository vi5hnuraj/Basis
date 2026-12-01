import { describe, expect, it } from 'vitest';
import { GUARD_EXECUTE_GAS_ESTIMATE, evaluateEdge, type EdgeInput } from '../../packages/strategy/src/edge.js';

const E18 = 10n ** 18n;
const wad = (usdtPerHsk: string) => BigInt(Math.round(Number(usdtPerHsk) * 1e12)) * 10n ** 6n; // exact for 4 decimals

// Live numbers (30 Nov 2026): pool gives 312.8677 WHSK for 25 USDT and 24.8473 USDT for selling them back.
const BUY_25_OUT = 312_867_708_710_714_727_140n;
const SELL_BACK_OUT = 24_847_255n;
const GAS_PRICE = 500_001_000_000n; // 500.001 gwei

const base = (over: Partial<EdgeInput> = {}): EdgeInput => ({
  direction: 'BUY',
  amountInRaw: 25_000_000n,
  poolOutRaw: BUY_25_OUT,
  exchange: { bidWad: wad('0.0810'), askWad: wad('0.0814') },
  gasPriceWei: GAS_PRICE,
  params: { minNetEdgeBps: 50, safetyBufferBps: 10, maxQuoteSlippageBps: 100 },
  ...over,
});

describe('BUY: pool compared with the exchange bid', () => {
  it('measures the gross edge against what the same USDT is worth at the bid', () => {
    const r = evaluateEdge(base());
    // implied = 25 USDT / 0.0810 = 308.6419... WHSK; the pool gives 312.8677 -> +136 bps
    expect(r.impliedOutRaw).toBe(308_641_975_308_641_975_309n);
    expect(r.grossBps).toBe(136n);
  });

  it('prices gas in USDT from the exchange mid, and rounds the cost up', () => {
    const r = evaluateEdge(base());
    // 290,000 gas * 500.001 gwei = 0.14500029 HSK; mid 0.0812 -> 0.0117740 USDT, rounded up to 11,775 raw
    expect(GUARD_EXECUTE_GAS_ESTIMATE).toBe(290_000n);
    expect(r.gasQuoteRaw).toBe(11_775n);
    expect(r.gasBps).toBe(5n); // 11,775 / 25,000,000 = 4.7 bps, rounded up
  });

  it('trades when the net edge clears the minimum, and signs a floor below the quote', () => {
    const r = evaluateEdge(base());
    expect(r.netBps).toBe(121n); // 136 - 5 gas - 10 buffer
    expect(r.action).toBe('TRADE');
    expect(r.reason).toBe('OK');
    // floor = implied * (1 + (50 + 5) bps) = 310.339... WHSK, which is under the 312.87 quote
    expect(r.minOutRaw).toBe(310_339_506_172_839_506_174n);
    expect(r.minOutRaw! < BUY_25_OUT).toBe(true);
  });

  it('holds when the pool is not cheaper than the bid', () => {
    const r = evaluateEdge(base({ exchange: { bidWad: wad('0.0796'), askWad: wad('0.0802') } }));
    expect(r.grossBps < 0n).toBe(true);
    expect(r.action).toBe('HOLD');
    expect(r.reason).toBe('EDGE_BELOW_MINIMUM');
    expect(r.minOutRaw).toBeNull();
  });

  it('holds when the edge is positive but smaller than the minimum plus costs', () => {
    // bid 0.0802 -> implied 311.72 WHSK; the pool's 312.87 is only +36 bps better
    const r = evaluateEdge(base({ exchange: { bidWad: wad('0.0802'), askWad: wad('0.0806') } }));
    expect(r.grossBps).toBe(36n);
    expect(r.netBps).toBe(21n); // 36 - 5 gas - 10 buffer, under the 50 bps minimum
    expect(r.action).toBe('HOLD');
    expect(r.reason).toBe('EDGE_BELOW_MINIMUM');
  });
});

describe('SELL: pool compared with the exchange ask', () => {
  const sell = (askWad: bigint, minNetEdgeBps = 50): EdgeInput =>
    base({
      direction: 'SELL',
      amountInRaw: BUY_25_OUT,
      poolOutRaw: SELL_BACK_OUT,
      exchange: { bidWad: askWad - wad('0.0004'), askWad },
      params: { minNetEdgeBps, safetyBufferBps: 10, maxQuoteSlippageBps: 100 },
    });

  it('holds when selling to the pool pays less than rebuying at the ask would cost', () => {
    const r = evaluateEdge(sell(wad('0.0802')));
    // implied = 312.8677 WHSK * 0.0802 = 25.09 USDT; the pool pays 24.85
    expect(r.grossBps < 0n).toBe(true);
    expect(r.action).toBe('HOLD');
  });

  it('trades when the pool pays well above the ask', () => {
    const r = evaluateEdge(sell(wad('0.0790'), 30));
    // implied = 312.8677 * 0.0790 = 24.7165 USDT; the pool pays 24.8473 -> +52 bps
    expect(r.impliedOutRaw).toBe(24_716_549n);
    expect(r.grossBps).toBe(52n);
    expect(r.netBps).toBe(37n); // 52 - 5 gas - 10 buffer
    expect(r.action).toBe('TRADE');
    expect(r.minOutRaw).toBe(24_803_057n); // implied * (1 + (30 + 5) bps)
    expect(r.minOutRaw! <= SELL_BACK_OUT).toBe(true);
  });
});

describe('the floor respects the Guard lower bound', () => {
  it('never signs a minOut below reference * (1 - maxQuoteSlippage)', () => {
    // a huge edge (bid 0.10 vs a pool near 0.08) would allow a very low floor; the Guard still demands 99% of the quote
    const r = evaluateEdge(base({ exchange: { bidWad: wad('0.1000'), askWad: wad('0.1004') } }));
    expect(r.grossBps).toBe(2514n);
    expect(r.action).toBe('TRADE');
    expect(r.minOutRaw).toBe((BUY_25_OUT * 9_900n) / 10_000n);
  });

  it('is exactly the Guard formula (floor of reference * (10000 - slippage) / 10000)', () => {
    const r = evaluateEdge(base({ poolOutRaw: 1_000_000_000_000_000_001n, exchange: { bidWad: wad('100'), askWad: wad('101') } }));
    expect(r.minOutRaw).toBe((1_000_000_000_000_000_001n * 9_900n) / 10_000n);
  });
});

describe('input validation', () => {
  it.each([
    ['zero amount', { amountInRaw: 0n }],
    ['zero quote', { poolOutRaw: 0n }],
    ['zero bid', { exchange: { bidWad: 0n, askWad: wad('0.0802') } }],
    ['crossed book', { exchange: { bidWad: wad('0.0810'), askWad: wad('0.0802') } }],
    ['zero gas price', { gasPriceWei: 0n }],
    ['negative minimum', { params: { minNetEdgeBps: -1, safetyBufferBps: 10, maxQuoteSlippageBps: 100 } }],
    ['slippage over 100%', { params: { minNetEdgeBps: 50, safetyBufferBps: 10, maxQuoteSlippageBps: 10_001 } }],
  ])('rejects %s', (_name, patch) => {
    expect(() => evaluateEdge(base(patch as Partial<EdgeInput>))).toThrow('EDGE_INPUT_INVALID');
  });
});

describe('rounding is conservative', () => {
  it('rounds the benchmark up and the gross edge down, so a rounding error can only block a trade', () => {
    const r = evaluateEdge(base({ amountInRaw: 7n, poolOutRaw: 87n * 10n ** 12n, exchange: { bidWad: wad('0.0810'), askWad: wad('0.0811') } }));
    const exact = (7n * 10n ** 12n * E18) / wad('0.0810'); // floor
    expect(r.impliedOutRaw === exact || r.impliedOutRaw === exact + 1n).toBe(true);
    expect(r.impliedOutRaw >= exact).toBe(true);
  });
});
