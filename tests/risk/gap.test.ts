import { describe, expect, it } from 'vitest';
import { assessGap, type GapRiskDeps, type GapRiskInput, type GapRiskParams } from '../../packages/risk/src/gap.js';
import { buildGapCandidate, type GapCandidate, type GapContext, type GapPolicy } from '../../packages/strategy/src/gap.js';
import { evaluateEdge } from '../../packages/strategy/src/edge.js';
import type { Quote, Snapshot } from '../../packages/strategy/src/index.js';
import type { SessionPolicy } from '../../packages/shared/src/index.js';
import type { ExchangeQuote } from '../../packages/exchange/src/index.js';

const E12 = 10n ** 12n;
const E18 = 10n ** 18n;
const USDT = (n: number) => BigInt(Math.round(n * 1e6));
const wad = (s: string) => BigInt(Math.round(Number(s) * 1e12)) * 10n ** 6n;

const BUY_PRICE = wad('0.0799');
const SELL_PRICE = wad('0.0797');
const poolQuote: Quote = async (d, a) => (d === 'BUY' ? (a * E12 * E18) / BUY_PRICE : (a * SELL_PRICE) / 10n ** 30n);

const NOW = 1_800_000_000;
const policy: SessionPolicy = {
  version: '3',
  mode: 'BOUNDED_EXECUTION',
  status: 'ACTIVE',
  maxBuyPerTradeQuoteRaw: USDT(50).toString(),
  maxSessionGrossBuyQuoteRaw: USDT(200).toString(),
  maxUtcDayGrossBuyQuoteRaw: USDT(100).toString(),
  maxRiskInventoryRaw: (100_000n * E18).toString(),
  maxSellPerTradeRiskRaw: (10_000n * E18).toString(),
  exitMaxPerTradeRiskRaw: (10_000n * E18).toString(),
  minTradeIntervalSec: 60,
  exitMinIntervalSec: 10,
  maxQuoteSlippageBps: 100,
  maxQuoteAgeSec: 30,
  maxIntentTtlSec: 30,
  validAfter: 0,
  validUntil: NOW + 86_400,
  exitValidUntil: NOW + 90_000,
};
const snapshot: Snapshot = {
  hash: 'snap-1',
  policyHash: 'policy-3',
  now: NOW,
  observedAt: NOW,
  quoteBalanceRaw: USDT(100).toString(),
  riskBalanceRaw: '0',
  indicativeRiskValueQuoteRaw: '0',
  sessionGrossBuyRaw: '0',
  dayGrossBuyRaw: '0',
  lastTradeAt: 0,
  lastExitAt: 0,
};
const gap: GapPolicy = {
  minNetEdgeBps: 50,
  safetyBufferBps: 10,
  targetTradeQuoteRaw: USDT(25).toString(),
  minTradeQuoteRaw: USDT(1).toString(),
  maxExchangeAgeSec: 20,
  maxExchangeSpreadBps: 100,
  riskEnabled: true,
};
const riskParams: GapRiskParams = { maxExchangeDivergenceBps: 30, crossCheckBandBps: 300, requireCrossCheck: false };

const exchangeQuote = (bid: string, ask: string, ageMs = 1_000): ExchangeQuote => ({
  venue: 'HASHKEY_GLOBAL',
  symbol: 'HSKUSDT',
  bidWad: wad(bid),
  askWad: wad(ask),
  bidQty: '100',
  askQty: '100',
  bookChangedAtMs: NOW * 1000 - ageMs - 500,
  fetchedAtMs: NOW * 1000 - ageMs,
  roundTripMs: 300,
  source: 'https://api-glb.hashkey.com/quote/v1/ticker/bookTicker?symbol=HSKUSDT',
  raw: [],
});

// The strategy saw bid 0.0810 / ask 0.0814 and built this candidate.
const strategyView = { bidWad: wad('0.0810'), askWad: wad('0.0814') };
const strategyCtx: GapContext = {
  snapshot,
  nowMs: NOW * 1000,
  exchange: { ...strategyView, fetchedAtMs: NOW * 1000 - 2_000 },
  gasPriceWei: 500_001_000_000n,
  gap,
};
const candidate = async (): Promise<GapCandidate> => {
  const d = await buildGapCandidate(strategyCtx, policy, poolQuote);
  if (d.action !== 'TRADE') throw Error('fixture should trade');
  return d.candidate;
};

const deps = (over: Partial<GapRiskDeps> = {}): GapRiskDeps => ({
  fetchExchange: async () => exchangeQuote('0.0810', '0.0814'),
  quoteAtBlock: poolQuote,
  gasPriceWei: async () => 500_001_000_000n,
  nowMs: () => NOW * 1000,
  ...over,
});
const input = async (over: Partial<GapRiskInput> = {}): Promise<GapRiskInput> => ({
  candidate: await candidate(),
  candidateExchange: strategyView,
  snapshot,
  policy,
  gap,
  riskParams,
  ...over,
});

describe('assessGap: an honest candidate', () => {
  it('is allowed, and the risk check decides the floor from its own data', async () => {
    const c = await candidate();
    const a = await assessGap(await input({ candidate: c }), deps());
    expect(a.allowed).toBe(true);
    if (!a.allowed) return;
    const edge = evaluateEdge({
      direction: 'BUY',
      amountInRaw: BigInt(c.amountInRaw),
      poolOutRaw: BigInt(c.referenceAmountOutRaw),
      exchange: strategyView,
      gasPriceWei: 500_001_000_000n,
      params: { minNetEdgeBps: 50, safetyBufferBps: 10, maxQuoteSlippageBps: 100 },
    });
    expect(a.minOutRaw).toBe(edge.minOutRaw!.toString());
    expect(a.observed.exchange?.bidWad).toBe(wad('0.0810'));
    expect(a.observed.poolOutRaw).toBe(BigInt(c.referenceAmountOutRaw));
    expect(a.observed.gasPriceWei).toBe(500_001_000_000n);
  });

  it('never lets the strategy lower the floor, only raise it', async () => {
    const c = await candidate();
    const lower = { ...c, minOutRaw: (BigInt(c.minOutRaw) - 10n ** 15n).toString() };
    const low = await assessGap(await input({ candidate: lower }), deps());
    const base = await assessGap(await input({ candidate: c }), deps());
    expect(low.allowed && base.allowed && low.minOutRaw === base.minOutRaw).toBe(true);

    const higher = { ...c, minOutRaw: (BigInt(c.minOutRaw) + 10n ** 15n).toString() };
    const high = await assessGap(await input({ candidate: higher }), deps());
    expect(high.allowed && high.minOutRaw).toBe(higher.minOutRaw);
  });
});

describe('assessGap: the exchange', () => {
  it('refuses when the exchange cannot be reached', async () => {
    const a = await assessGap(await input(), deps({ fetchExchange: async () => { throw Error('EXCHANGE_HTTP_429'); } }));
    expect(a).toMatchObject({ allowed: false, reason: 'EXCHANGE_UNAVAILABLE' });
  });

  it('refuses when the book moved since the strategy looked, but not for a small drift', async () => {
    const moved = await assessGap(await input(), deps({ fetchExchange: async () => exchangeQuote('0.0800', '0.0804') }));
    expect(moved).toMatchObject({ allowed: false, reason: 'EXCHANGE_MOVED' });
    const drift = await assessGap(await input(), deps({ fetchExchange: async () => exchangeQuote('0.0811', '0.0815') }));
    expect(drift.allowed).toBe(true);
  });

  it('re-applies the freshness and spread limits to its own fetch', async () => {
    const stale = await assessGap(await input(), deps({ fetchExchange: async () => exchangeQuote('0.0810', '0.0814', 25_000) }));
    expect(stale).toMatchObject({ allowed: false, reason: 'EXCHANGE_STALE' });
    const wide = await assessGap(await input({ candidateExchange: { bidWad: wad('0.0810'), askWad: wad('0.0830') } }), deps({ fetchExchange: async () => exchangeQuote('0.0810', '0.0830') }));
    expect(wide).toMatchObject({ allowed: false, reason: 'EXCHANGE_SPREAD_TOO_WIDE' });
  });

  it('can cross-check the exchange against an independent reference price', async () => {
    const onRef = await assessGap(await input({ riskParams: { ...riskParams, requireCrossCheck: true } }), deps({ crossCheck: async () => ({ midWad: wad('0.0812'), source: 'ref' }) }));
    expect(onRef.allowed).toBe(true);
    // reference says 0.0780: the exchange mid 0.0812 is 410 bps above it, past the 300 bps band
    const off = await assessGap(await input(), deps({ crossCheck: async () => ({ midWad: wad('0.0780'), source: 'ref' }) }));
    expect(off).toMatchObject({ allowed: false, reason: 'EXCHANGE_OFF_REFERENCE' });
  });

  it('fails closed when a required cross-check is unavailable, and open when it is optional', async () => {
    const broken = async () => { throw Error('down'); };
    const required = await assessGap(await input({ riskParams: { ...riskParams, requireCrossCheck: true } }), deps({ crossCheck: broken }));
    expect(required).toMatchObject({ allowed: false, reason: 'CROSS_CHECK_UNAVAILABLE' });
    const noDep = await assessGap(await input({ riskParams: { ...riskParams, requireCrossCheck: true } }), deps());
    expect(noDep).toMatchObject({ allowed: false, reason: 'CROSS_CHECK_UNAVAILABLE' });
    const optional = await assessGap(await input(), deps({ crossCheck: broken }));
    expect(optional.allowed).toBe(true);
  });
});

describe('assessGap: the pool and gas', () => {
  it('refuses when its own pinned quote differs from the candidate reference', async () => {
    const c = await candidate();
    const a = await assessGap(await input({ candidate: c }), deps({ quoteAtBlock: async (d, x) => (await poolQuote(d, x)) - 1n }));
    expect(a).toMatchObject({ allowed: false, reason: 'REFERENCE_QUOTE_MISMATCH' });
  });

  it('refuses when the quote or gas price cannot be read', async () => {
    const q = await assessGap(await input(), deps({ quoteAtBlock: async () => { throw Error('rpc'); } }));
    expect(q).toMatchObject({ allowed: false, reason: 'QUOTE_UNAVAILABLE' });
    const g = await assessGap(await input(), deps({ gasPriceWei: async () => { throw Error('rpc'); } }));
    expect(g).toMatchObject({ allowed: false, reason: 'GAS_UNAVAILABLE' });
  });
});

describe('assessGap: re-deriving the decision with its own data', () => {
  it('refuses, and keeps the edge for the record, when the edge is gone on its own numbers', async () => {
    // Within a wide divergence band the risk check sees bid 0.0800: edge falls to ~+11 bps, under the minimum.
    const a = await assessGap(
      await input({ riskParams: { ...riskParams, maxExchangeDivergenceBps: 500 } }),
      deps({ fetchExchange: async () => exchangeQuote('0.0800', '0.0804') }),
    );
    expect(a).toMatchObject({ allowed: false, reason: 'EDGE_BELOW_MINIMUM' });
    if (!a.allowed) expect(a.observed.edge!.grossBps < 50n).toBe(true);
  });

  it('refuses a candidate bigger than the limits its own snapshot allows', async () => {
    const big = { ...(await candidate()), amountInRaw: USDT(40).toString() };
    const a = await assessGap(
      await input({ candidate: big, snapshot: { ...snapshot, dayGrossBuyRaw: USDT(90).toString() } }),
      deps(),
    );
    expect(a).toMatchObject({ allowed: false, reason: 'CANDIDATE_EXCEEDS_LIMITS' });
  });

  it('refuses when its own view says a trade is not allowed at all (cooldown, paused, ...)', async () => {
    const a = await assessGap(await input({ snapshot: { ...snapshot, lastTradeAt: NOW - 5 } }), deps());
    expect(a).toMatchObject({ allowed: false, reason: 'COOLDOWN' });
    const p = await assessGap(await input({ policy: { ...policy, status: 'PAUSED' } }), deps());
    expect(p).toMatchObject({ allowed: false, reason: 'SESSION_NOT_ACTIVE' });
  });

  it('refuses a candidate whose own floor is above the quote it claims', async () => {
    const c = await candidate();
    const bad = { ...c, minOutRaw: (BigInt(c.referenceAmountOutRaw) + 1n).toString() };
    const a = await assessGap(await input({ candidate: bad }), deps());
    expect(a).toMatchObject({ allowed: false, reason: 'FLOOR_ABOVE_QUOTE' });
  });

  it('refuses a candidate that changed direction against its own view of the market', async () => {
    const c = await candidate();
    const flipped = { ...c, direction: 'SELL' as const };
    const a = await assessGap(await input({ candidate: flipped }), deps());
    expect(a.allowed).toBe(false);
  });
});
