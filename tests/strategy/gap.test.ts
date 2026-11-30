import { describe, expect, it } from 'vitest';
import { buildGapCandidate, type GapContext, type GapPolicy } from '../../packages/strategy/src/gap.js';
import { evaluateEdge } from '../../packages/strategy/src/edge.js';
import type { Quote, Snapshot } from '../../packages/strategy/src/index.js';
import type { SessionPolicy } from '../../packages/shared/src/index.js';

const E12 = 10n ** 12n;
const E18 = 10n ** 18n;
const WHSK = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n; // whole-ish WHSK to raw
const USDT = (n: number) => BigInt(Math.round(n * 1e6));
const wad = (usdtPerHsk: string) => BigInt(Math.round(Number(usdtPerHsk) * 1e12)) * 10n ** 6n;

// A pool that charges its fee inside the price: buying costs 0.0799 per WHSK, selling pays 0.0797.
const BUY_PRICE = wad('0.0799');
const SELL_PRICE = wad('0.0797');
const poolQuote: Quote = async (direction, amount) =>
  direction === 'BUY' ? (amount * E12 * E18) / BUY_PRICE : (amount * SELL_PRICE) / 10n ** 30n;

const NOW = 1_800_000_000;
const policy = (over: Partial<SessionPolicy> = {}): SessionPolicy => ({
  version: '3',
  mode: 'BOUNDED_EXECUTION',
  status: 'ACTIVE',
  maxBuyPerTradeQuoteRaw: USDT(50).toString(),
  maxSessionGrossBuyQuoteRaw: USDT(200).toString(),
  maxUtcDayGrossBuyQuoteRaw: USDT(100).toString(),
  maxRiskInventoryRaw: WHSK(100_000).toString(),
  maxSellPerTradeRiskRaw: WHSK(10_000).toString(),
  exitMaxPerTradeRiskRaw: WHSK(10_000).toString(),
  minTradeIntervalSec: 60,
  exitMinIntervalSec: 10,
  maxQuoteSlippageBps: 100,
  maxQuoteAgeSec: 30,
  maxIntentTtlSec: 30,
  validAfter: 0,
  validUntil: NOW + 86_400,
  exitValidUntil: NOW + 90_000,
  ...over,
});
const snapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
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
  ...over,
});
const gapPolicy = (over: Partial<GapPolicy> = {}): GapPolicy => ({
  minNetEdgeBps: 50,
  safetyBufferBps: 10,
  targetTradeQuoteRaw: USDT(25).toString(),
  minTradeQuoteRaw: USDT(1).toString(),
  maxExchangeAgeSec: 20,
  maxExchangeSpreadBps: 100,
  riskEnabled: true,
  ...over,
});
const ctx = (over: Partial<GapContext> = {}): GapContext => ({
  snapshot: snapshot(),
  nowMs: NOW * 1000,
  exchange: { bidWad: wad('0.0810'), askWad: wad('0.0814'), fetchedAtMs: NOW * 1000 - 2_000 },
  gasPriceWei: 500_001_000_000n,
  gap: gapPolicy(),
  ...over,
});

describe('BUY when the pool is cheaper than the exchange bid', () => {
  it('proposes the target size with a floor that matches the edge model', async () => {
    const d = await buildGapCandidate(ctx(), policy(), poolQuote);
    expect(d.action).toBe('TRADE');
    if (d.action !== 'TRADE') return;
    const c = d.candidate;
    expect(c.kind).toBe('GAP');
    expect(c.direction).toBe('BUY');
    expect(c.amountInRaw).toBe('25000000');
    const out = await poolQuote('BUY', 25_000_000n);
    expect(c.referenceAmountOutRaw).toBe(out.toString());
    const edge = evaluateEdge({
      direction: 'BUY',
      amountInRaw: 25_000_000n,
      poolOutRaw: out,
      exchange: { bidWad: wad('0.0810'), askWad: wad('0.0814') },
      gasPriceWei: 500_001_000_000n,
      params: { minNetEdgeBps: 50, safetyBufferBps: 10, maxQuoteSlippageBps: 100 },
    });
    expect(c.minOutRaw).toBe(edge.minOutRaw!.toString());
    expect(c.edge.netBps).toBe(Number(edge.netBps));
    expect(c.edge.impliedOutRaw).toBe(edge.impliedOutRaw.toString());
    expect(c.id).toBe('snap-1:3:BUY:25000000');
    expect(c.snapshotHash).toBe('snap-1');
    expect(c.policyVersion).toBe('3');
  });

  it('holds, with the numbers, when the pool is not cheaper than the bid', async () => {
    const d = await buildGapCandidate(
      ctx({ exchange: { bidWad: wad('0.0796'), askWad: wad('0.0802'), fetchedAtMs: NOW * 1000 - 2_000 } }),
      policy(),
      poolQuote,
    );
    expect(d.action).toBe('HOLD');
    if (d.action !== 'HOLD') return;
    expect(d.reason).toBe('EDGE_BELOW_MINIMUM');
    expect(d.edge!.grossBps < 0n).toBe(true);
  });
});

describe('sizing', () => {
  it.each([
    ['per-trade cap', policy({ maxBuyPerTradeQuoteRaw: USDT(10).toString() }), snapshot(), '10000000'],
    ['cash balance', policy(), snapshot({ quoteBalanceRaw: USDT(7).toString() }), '7000000'],
    ['session budget left', policy(), snapshot({ sessionGrossBuyRaw: USDT(196).toString() }), '4000000'],
    ['daily budget left', policy(), snapshot({ dayGrossBuyRaw: USDT(97).toString() }), '3000000'],
  ])('is limited by the %s', async (_name, pol, snap, want) => {
    const d = await buildGapCandidate(ctx({ snapshot: snap }), pol, poolQuote);
    expect(d.action).toBe('TRADE');
    if (d.action === 'TRADE') expect(d.candidate.amountInRaw).toBe(want);
  });

  it('shrinks the order to the largest size whose output still fits the inventory cap', async () => {
    const d = await buildGapCandidate(ctx(), policy({ maxRiskInventoryRaw: WHSK(100).toString() }), poolQuote);
    expect(d.action).toBe('TRADE');
    if (d.action !== 'TRADE') return;
    expect(d.candidate.amountInRaw).toBe('7990000'); // 100 WHSK costs 7.99 USDT at 0.0799
    expect(BigInt(d.candidate.referenceAmountOutRaw) <= WHSK(100)).toBe(true);
    expect((await poolQuote('BUY', 7_990_001n)) > WHSK(100)).toBe(true);
  });

  it('says why when nothing can be bought', async () => {
    const reason = async (pol: SessionPolicy, snap: Snapshot) => {
      const d = await buildGapCandidate(ctx({ snapshot: snap }), pol, poolQuote);
      return d.action === 'HOLD' ? d.reason : 'TRADE';
    };
    expect(await reason(policy(), snapshot({ quoteBalanceRaw: '0' }))).toBe('NO_BALANCE');
    expect(await reason(policy(), snapshot({ sessionGrossBuyRaw: USDT(200).toString() }))).toBe('BUDGET_EXHAUSTED');
    expect(await reason(policy(), snapshot({ dayGrossBuyRaw: USDT(100).toString() }))).toBe('BUDGET_EXHAUSTED');
    expect(await reason(policy({ maxRiskInventoryRaw: '0' }), snapshot())).toBe('INVENTORY_FULL');
    expect(await reason(policy(), snapshot({ quoteBalanceRaw: USDT(0.5).toString() }))).toBe('TOO_SMALL');
  });
});

describe('legality', () => {
  const reasonOf = async (c: GapContext, p: SessionPolicy) => {
    const d = await buildGapCandidate(c, p, poolQuote);
    return d.action === 'HOLD' ? d.reason : 'TRADE';
  };

  it('does not open positions unless the session is active and inside its window', async () => {
    expect(await reasonOf(ctx(), policy({ status: 'REDUCE_ONLY' }))).toBe('SESSION_NOT_ACTIVE');
    expect(await reasonOf(ctx(), policy({ status: 'PAUSED' }))).toBe('SESSION_NOT_ACTIVE');
    expect(await reasonOf(ctx(), policy({ mode: 'ORACLE_GUARDED' }))).toBe('SESSION_NOT_ACTIVE');
    expect(await reasonOf(ctx(), policy({ validUntil: NOW - 1 }))).toBe('OUTSIDE_VALIDITY_WINDOW');
    expect(await reasonOf(ctx(), policy({ validAfter: NOW + 5 }))).toBe('OUTSIDE_VALIDITY_WINDOW');
  });

  it('respects the cooldown and stale snapshots', async () => {
    expect(await reasonOf(ctx({ snapshot: snapshot({ lastTradeAt: NOW - 30 }) }), policy())).toBe('COOLDOWN');
    expect(await reasonOf(ctx({ snapshot: snapshot({ lastTradeAt: NOW - 60 }) }), policy())).toBe('TRADE');
    expect(await reasonOf(ctx({ snapshot: snapshot({ observedAt: NOW - 31 }) }), policy())).toBe('SNAPSHOT_STALE');
  });

  it('honours "stop new risk" for buys', async () => {
    expect(await reasonOf(ctx({ gap: gapPolicy({ riskEnabled: false }) }), policy())).toBe('RISK_DISABLED');
  });
});

describe('the exchange reference must be fresh and sane', () => {
  const reasonOf = async (exchange: GapContext['exchange']) => {
    const d = await buildGapCandidate(ctx({ exchange }), policy(), poolQuote);
    return d.action === 'HOLD' ? d.reason : 'TRADE';
  };

  it('rejects a stale quote and one from the future', async () => {
    const fresh = { bidWad: wad('0.0810'), askWad: wad('0.0814') };
    expect(await reasonOf({ ...fresh, fetchedAtMs: NOW * 1000 - 19_000 })).toBe('TRADE');
    expect(await reasonOf({ ...fresh, fetchedAtMs: NOW * 1000 - 21_000 })).toBe('EXCHANGE_STALE');
    expect(await reasonOf({ ...fresh, fetchedAtMs: NOW * 1000 + 10_000 })).toBe('EXCHANGE_STALE');
  });

  it('rejects a book too wide to be a reference', async () => {
    // 250 bps spread against a 100 bps limit
    expect(await reasonOf({ bidWad: wad('0.0800'), askWad: wad('0.0820'), fetchedAtMs: NOW * 1000 - 1_000 })).toBe(
      'EXCHANGE_SPREAD_TOO_WIDE',
    );
  });

  it('reports a crossed book as invalid input instead of crashing', async () => {
    expect(await reasonOf({ bidWad: wad('0.0820'), askWad: wad('0.0810'), fetchedAtMs: NOW * 1000 - 1_000 })).toBe(
      'EDGE_INPUT_INVALID',
    );
  });
});

describe('SELL when the pool pays more than the exchange ask', () => {
  // exchange ask 0.0780, pool pays 0.0797 -> well above
  const rich = { bidWad: wad('0.0776'), askWad: wad('0.0780'), fetchedAtMs: NOW * 1000 - 2_000 };

  it('sells inventory up to the target size', async () => {
    const d = await buildGapCandidate(ctx({ exchange: rich, snapshot: snapshot({ riskBalanceRaw: WHSK(1_000).toString(), quoteBalanceRaw: '0' }) }), policy(), poolQuote);
    expect(d.action).toBe('TRADE');
    if (d.action !== 'TRADE') return;
    const c = d.candidate;
    expect(c.direction).toBe('SELL');
    const mid = (rich.bidWad + rich.askWad) / 2n;
    expect(c.amountInRaw).toBe(((USDT(25) * E12 * E18) / mid).toString()); // 25 USDT worth of WHSK at the mid
    expect(BigInt(c.minOutRaw) <= BigInt(c.referenceAmountOutRaw)).toBe(true);
  });

  it('never sells more than it holds or than the per-trade cap', async () => {
    // 100 WHSK (about 8 USDT) is below the 25 USDT target, so the whole position is sold
    const small = await buildGapCandidate(ctx({ exchange: rich, snapshot: snapshot({ riskBalanceRaw: WHSK(100).toString() }) }), policy(), poolQuote);
    expect(small.action === 'TRADE' && small.candidate.amountInRaw).toBe(WHSK(100).toString());
    const capped = await buildGapCandidate(
      ctx({ exchange: rich, snapshot: snapshot({ riskBalanceRaw: WHSK(1_000).toString() }) }),
      policy({ maxSellPerTradeRiskRaw: WHSK(20).toString() }),
      poolQuote,
    );
    expect(capped.action === 'TRADE' && capped.candidate.amountInRaw).toBe(WHSK(20).toString());
  });

  it('is still allowed when new risk is switched off, because selling reduces risk', async () => {
    const d = await buildGapCandidate(
      ctx({ exchange: rich, gap: gapPolicy({ riskEnabled: false }), snapshot: snapshot({ riskBalanceRaw: WHSK(1_000).toString() }) }),
      policy(),
      poolQuote,
    );
    expect(d.action === 'TRADE' && d.candidate.direction).toBe('SELL');
  });

  it('does not sell what it does not hold', async () => {
    const d = await buildGapCandidate(ctx({ exchange: rich, gap: gapPolicy({ riskEnabled: false }) }), policy(), poolQuote);
    expect(d.action).toBe('HOLD');
    if (d.action === 'HOLD') expect(d.reason).toBe('RISK_DISABLED');
  });
});

describe('invariants', () => {
  it('whenever it proposes a trade the floor sits between the Guard lower bound and the quote', async () => {
    for (let bid = 0.078; bid <= 0.09; bid += 0.0005) {
      const b = wad(bid.toFixed(4));
      const d = await buildGapCandidate(
        ctx({ exchange: { bidWad: b, askWad: b + wad('0.0004'), fetchedAtMs: NOW * 1000 - 1_000 } }),
        policy(),
        poolQuote,
      );
      if (d.action !== 'TRADE') continue;
      const reference = BigInt(d.candidate.referenceAmountOutRaw);
      const floor = BigInt(d.candidate.minOutRaw);
      expect(floor <= reference).toBe(true);
      expect(floor >= (reference * 9_900n) / 10_000n).toBe(true);
      expect(d.candidate.edge.netBps >= 50).toBe(true);
    }
  });
});
