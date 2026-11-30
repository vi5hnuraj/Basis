import { parseRaw, type SessionPolicy } from '../../shared/src/index.js';
import { spreadBps } from '../../exchange/src/index.js';
import { evaluateEdge, type EdgeResult } from './edge.js';
import type { Quote, Snapshot } from './index.js';

/**
 * Gap candidate: trade the pool when it is cheaper (BUY) or richer (SELL) than the exchange's executable
 * price by more than the trade costs. This replaces the upstream target-weight rebalance trigger; the legality
 * and sizing rules (status, window, cooldown, budgets, inventory cap) are the Guard's own limits, applied here
 * first so a proposal is never one the contract would reject.
 *
 * Exits are not decided here. Reduce-only and expiry exits stay with upstream's deterministic exit candidate.
 * Every HOLD carries a reason, and the edge when one was computed, so the decision feed can say why.
 */
export interface GapPolicy {
  /** Edge, in bps and after gas, a signed trade must still deliver. */
  minNetEdgeBps: number;
  /** Decision-only slack, in bps. */
  safetyBufferBps: number;
  /** Desired trade size in USDT raw (6 decimals); BUY spends this, SELL sells the WHSK worth this at the mid. */
  targetTradeQuoteRaw: string;
  /** Smallest worthwhile trade in USDT raw. */
  minTradeQuoteRaw: string;
  maxExchangeAgeSec: number;
  maxExchangeSpreadBps: number;
  /** false is "stop new risk": buys are blocked, sells (which reduce risk) are still allowed. */
  riskEnabled: boolean;
}

export interface GapContext {
  snapshot: Snapshot;
  nowMs: number;
  /** Exchange best bid and ask (USDT per HSK, 18-decimal fixed point) and when this process received them. */
  exchange: { bidWad: bigint; askWad: bigint; fetchedAtMs: number };
  gasPriceWei: bigint;
  gasUnits?: bigint;
  gap: GapPolicy;
}

export interface GapCandidate {
  id: string;
  kind: 'GAP';
  direction: 'BUY' | 'SELL';
  amountInRaw: string;
  /** The pool quote this candidate was built from; the Guard checks minOut against it. */
  referenceAmountOutRaw: string;
  /** The profit floor to sign. */
  minOutRaw: string;
  snapshotHash: string;
  policyVersion: string;
  edge: { impliedOutRaw: string; grossBps: number; gasQuoteRaw: string; gasBps: number; netBps: number };
}

export type GapHoldReason =
  | 'SESSION_NOT_ACTIVE'
  | 'OUTSIDE_VALIDITY_WINDOW'
  | 'SNAPSHOT_STALE'
  | 'COOLDOWN'
  | 'EXCHANGE_STALE'
  | 'EXCHANGE_SPREAD_TOO_WIDE'
  | 'RISK_DISABLED'
  | 'NO_BALANCE'
  | 'NO_INVENTORY'
  | 'BUDGET_EXHAUSTED'
  | 'INVENTORY_FULL'
  | 'TOO_SMALL'
  | 'EDGE_BELOW_MINIMUM'
  | 'FLOOR_ABOVE_QUOTE'
  | 'EDGE_INPUT_INVALID';

export type GapDecision =
  | { action: 'HOLD'; reason: GapHoldReason; edge?: EdgeResult }
  | { action: 'TRADE'; candidate: GapCandidate };

const E12 = 10n ** 12n;
const E18 = 10n ** 18n;
const min = (...ns: bigint[]) => ns.reduce((a, b) => (a < b ? a : b));
const remaining = (cap: string, used: string) => {
  const d = parseRaw(cap) - parseRaw(used);
  return d > 0n ? d : 0n;
};
const hold = (reason: GapHoldReason, edge?: EdgeResult): GapDecision => ({ action: 'HOLD', reason, edge });

export async function buildGapCandidate(ctx: GapContext, p: SessionPolicy, quote: Quote): Promise<GapDecision> {
  const s = ctx.snapshot;
  const g = ctx.gap;

  if (p.mode !== 'BOUNDED_EXECUTION' || p.status !== 'ACTIVE') return hold('SESSION_NOT_ACTIVE');
  if (s.now < p.validAfter || s.now > p.validUntil) return hold('OUTSIDE_VALIDITY_WINDOW');
  if (s.observedAt > s.now || s.now - s.observedAt > p.maxQuoteAgeSec) return hold('SNAPSHOT_STALE');
  if (s.now - s.lastTradeAt < p.minTradeIntervalSec) return hold('COOLDOWN');

  const ageMs = ctx.nowMs - ctx.exchange.fetchedAtMs;
  if (ageMs < -2_000 || ageMs > g.maxExchangeAgeSec * 1_000) return hold('EXCHANGE_STALE');
  if (spreadBps(ctx.exchange) > BigInt(g.maxExchangeSpreadBps)) return hold('EXCHANGE_SPREAD_TOO_WIDE');

  const edgeFor = (direction: 'BUY' | 'SELL', amountInRaw: bigint, poolOutRaw: bigint) =>
    evaluateEdge({
      direction,
      amountInRaw,
      poolOutRaw,
      exchange: { bidWad: ctx.exchange.bidWad, askWad: ctx.exchange.askWad },
      gasPriceWei: ctx.gasPriceWei,
      gasUnits: ctx.gasUnits,
      params: {
        minNetEdgeBps: g.minNetEdgeBps,
        safetyBufferBps: g.safetyBufferBps,
        maxQuoteSlippageBps: p.maxQuoteSlippageBps,
      },
    });

  const toCandidate = (direction: 'BUY' | 'SELL', amountInRaw: bigint, poolOutRaw: bigint, edge: EdgeResult): GapDecision => ({
    action: 'TRADE',
    candidate: {
      id: `${s.hash}:${p.version}:${direction}:${amountInRaw}`,
      kind: 'GAP',
      direction,
      amountInRaw: amountInRaw.toString(),
      referenceAmountOutRaw: poolOutRaw.toString(),
      minOutRaw: edge.minOutRaw!.toString(),
      snapshotHash: s.hash,
      policyVersion: p.version,
      edge: {
        impliedOutRaw: edge.impliedOutRaw.toString(),
        grossBps: Number(edge.grossBps),
        gasQuoteRaw: edge.gasQuoteRaw.toString(),
        gasBps: Number(edge.gasBps),
        netBps: Number(edge.netBps),
      },
    },
  });

  const evaluate = async (direction: 'BUY' | 'SELL', amountInRaw: bigint, poolOutRaw: bigint): Promise<GapDecision> => {
    let edge: EdgeResult;
    try {
      edge = edgeFor(direction, amountInRaw, poolOutRaw);
    } catch {
      return hold('EDGE_INPUT_INVALID');
    }
    if (edge.action === 'TRADE') return toCandidate(direction, amountInRaw, poolOutRaw, edge);
    // A HOLD never carries reason 'OK'; map it defensively so the type stays honest.
    return hold(edge.reason === 'OK' ? 'EDGE_BELOW_MINIMUM' : edge.reason, edge);
  };

  const minTrade = parseRaw(g.minTradeQuoteRaw);

  // BUY: the pool is cheaper than the exchange bid.
  const buy = async (): Promise<GapDecision> => {
    if (!g.riskEnabled) return hold('RISK_DISABLED');
    const cash = parseRaw(s.quoteBalanceRaw);
    if (cash === 0n) return hold('NO_BALANCE');
    const sessionLeft = remaining(p.maxSessionGrossBuyQuoteRaw, s.sessionGrossBuyRaw);
    const dayLeft = remaining(p.maxUtcDayGrossBuyQuoteRaw, s.dayGrossBuyRaw);
    if (sessionLeft === 0n || dayLeft === 0n) return hold('BUDGET_EXHAUSTED');
    const room = remaining(p.maxRiskInventoryRaw, s.riskBalanceRaw);
    if (room === 0n) return hold('INVENTORY_FULL');

    let amount = min(parseRaw(g.targetTradeQuoteRaw), parseRaw(p.maxBuyPerTradeQuoteRaw), sessionLeft, dayLeft, cash);
    let out = await quote('BUY', amount);
    if (out > room) {
      // Largest amount whose output still fits under the inventory cap (full-size quotes, not extrapolation).
      let lo = 0n;
      let hi = amount;
      while (lo < hi) {
        const mid = (lo + hi + 1n) / 2n;
        if ((await quote('BUY', mid)) <= room) lo = mid;
        else hi = mid - 1n;
      }
      if (lo === 0n) return hold('INVENTORY_FULL');
      amount = lo;
      out = await quote('BUY', amount);
    }
    if (amount < minTrade) return hold('TOO_SMALL');
    return evaluate('BUY', amount, out);
  };

  // SELL: the pool pays more than the exchange ask for what we hold.
  const sell = async (): Promise<GapDecision> => {
    const held = parseRaw(s.riskBalanceRaw);
    if (held === 0n) return hold('NO_INVENTORY');
    const mid = (ctx.exchange.bidWad + ctx.exchange.askWad) / 2n;
    const targetWhsk = (parseRaw(g.targetTradeQuoteRaw) * E12 * E18) / mid;
    const amount = min(held, parseRaw(p.maxSellPerTradeRiskRaw), targetWhsk);
    if (amount === 0n) return hold('TOO_SMALL');
    const out = await quote('SELL', amount);
    if (out < minTrade) return hold('TOO_SMALL');
    return evaluate('SELL', amount, out);
  };

  const bought = await buy();
  if (bought.action === 'TRADE') return bought;
  const sold = await sell();
  if (sold.action === 'TRADE') return sold;
  // Report the buy side's reason, unless there is nothing to sell either way.
  return bought;
}
