import { parseRaw, type SessionPolicy } from '../../shared/src/index.js';
import type { ExchangeQuote } from '../../exchange/src/index.js';
import { evaluateEdge, type EdgeResult } from '../../strategy/src/edge.js';
import { buildGapCandidate, type GapCandidate, type GapContext, type GapHoldReason, type GapPolicy } from '../../strategy/src/gap.js';
import type { Quote, Snapshot } from '../../strategy/src/index.js';

/**
 * Independent risk check for gap trades. It runs apart from the strategy, with its own signing key, and
 * decides whether the risk key may sign what the strategy proposed. It trusts nothing the strategy saw:
 *
 *  1. it fetches the exchange book itself and refuses if the book moved since the strategy looked,
 *     or (when an independent reference price is available) if the book is off from it;
 *  2. it reads the gas price itself;
 *  3. it re-derives legality and the edge from its own data, using the same pure functions as the strategy,
 *     so a trade is only signed if both views agree there is one;
 *  4. it re-quotes the pool at the strategy's block and requires the identical amount, because the Guard
 *     compares `minOut` with that signed reference;
 *  5. it computes the profit floor itself. The strategy can ask for a stricter floor, never a looser one.
 *
 * Shared maths is deliberate: a disagreement should come from different data, not different formulas.
 * The decision, signed or refused, is returned with what was observed so it can be recorded as evidence.
 */
export interface GapRiskParams {
  /** Largest allowed move, per side, between the strategy's exchange snapshot and this check's own fetch. */
  maxExchangeDivergenceBps: number;
  /** Largest allowed gap between the exchange mid and an independent reference mid. */
  crossCheckBandBps: number;
  /** When true, a missing reference refuses the trade; when false it is skipped. */
  requireCrossCheck: boolean;
}

export interface GapRiskDeps {
  fetchExchange: () => Promise<ExchangeQuote>;
  /** An independent reference mid price (USDT per HSK, 18 decimals), for example another venue. */
  crossCheck?: () => Promise<{ midWad: bigint; source: string }>;
  /** Pool quote pinned to the same block the strategy used. */
  quoteAtBlock: Quote;
  gasPriceWei: () => Promise<bigint>;
  nowMs: () => number;
}

export interface GapRiskInput {
  candidate: GapCandidate;
  /** The exchange prices the strategy decided on. */
  candidateExchange: { bidWad: bigint; askWad: bigint };
  /** This check's own read of balances, budgets and timing. */
  snapshot: Snapshot;
  policy: SessionPolicy;
  gap: GapPolicy;
  riskParams: GapRiskParams;
  gasUnits?: bigint;
}

export type GapRiskReason =
  | 'OK'
  | 'EXCHANGE_UNAVAILABLE'
  | 'EXCHANGE_MOVED'
  | 'EXCHANGE_OFF_REFERENCE'
  | 'CROSS_CHECK_UNAVAILABLE'
  | 'GAS_UNAVAILABLE'
  | 'QUOTE_UNAVAILABLE'
  | 'REFERENCE_QUOTE_MISMATCH'
  | 'DIRECTION_CHANGED'
  | 'CANDIDATE_EXCEEDS_LIMITS'
  | 'CANDIDATE_MALFORMED'
  | GapHoldReason;

export interface GapObserved {
  exchange?: ExchangeQuote;
  crossCheck?: { midWad: bigint; source: string };
  gasPriceWei?: bigint;
  poolOutRaw?: bigint;
  edge?: EdgeResult;
}

export type GapAssessment =
  | { allowed: true; reason: 'OK'; minOutRaw: string; observed: GapObserved }
  | { allowed: false; reason: GapRiskReason; observed: GapObserved };

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const divergenceBps = (now: bigint, then: bigint) => ceilDiv((now > then ? now - then : then - now) * 10_000n, then);

export async function assessGap(input: GapRiskInput, deps: GapRiskDeps): Promise<GapAssessment> {
  const { candidate, candidateExchange, riskParams } = input;
  const observed: GapObserved = {};
  const refuse = (reason: GapRiskReason): GapAssessment => ({ allowed: false, reason, observed });

  let amountIn: bigint;
  let reference: bigint;
  let strategyFloor: bigint;
  try {
    amountIn = parseRaw(candidate.amountInRaw);
    reference = parseRaw(candidate.referenceAmountOutRaw);
    strategyFloor = parseRaw(candidate.minOutRaw);
    if (amountIn === 0n || reference === 0n || candidateExchange.bidWad <= 0n || candidateExchange.askWad <= 0n) {
      return refuse('CANDIDATE_MALFORMED');
    }
  } catch {
    return refuse('CANDIDATE_MALFORMED');
  }

  // 1. the exchange, fetched again
  let exchange: ExchangeQuote;
  try {
    exchange = await deps.fetchExchange();
  } catch {
    return refuse('EXCHANGE_UNAVAILABLE');
  }
  observed.exchange = exchange;
  const maxMove = BigInt(riskParams.maxExchangeDivergenceBps);
  if (
    divergenceBps(exchange.bidWad, candidateExchange.bidWad) > maxMove ||
    divergenceBps(exchange.askWad, candidateExchange.askWad) > maxMove
  ) {
    return refuse('EXCHANGE_MOVED');
  }

  if (deps.crossCheck) {
    try {
      const ref = await deps.crossCheck();
      observed.crossCheck = ref;
      if (ref.midWad <= 0n) throw Error('bad reference');
      const mid = (exchange.bidWad + exchange.askWad) / 2n;
      if (divergenceBps(mid, ref.midWad) > BigInt(riskParams.crossCheckBandBps)) return refuse('EXCHANGE_OFF_REFERENCE');
    } catch {
      if (riskParams.requireCrossCheck) return refuse('CROSS_CHECK_UNAVAILABLE');
    }
  } else if (riskParams.requireCrossCheck) {
    return refuse('CROSS_CHECK_UNAVAILABLE');
  }

  // 2. gas
  let gasPriceWei: bigint;
  try {
    gasPriceWei = await deps.gasPriceWei();
  } catch {
    return refuse('GAS_UNAVAILABLE');
  }
  observed.gasPriceWei = gasPriceWei;

  // 3. legality and edge, re-derived from this check's own data
  const ctx: GapContext = {
    snapshot: input.snapshot,
    nowMs: deps.nowMs(),
    exchange: { bidWad: exchange.bidWad, askWad: exchange.askWad, fetchedAtMs: exchange.fetchedAtMs },
    gasPriceWei,
    gasUnits: input.gasUnits,
    gap: input.gap,
  };
  let legal;
  try {
    legal = await buildGapCandidate(ctx, input.policy, deps.quoteAtBlock);
  } catch {
    return refuse('QUOTE_UNAVAILABLE');
  }
  if (legal.action === 'HOLD') {
    if (legal.edge) observed.edge = legal.edge;
    return refuse(legal.reason);
  }
  if (legal.candidate.direction !== candidate.direction) return refuse('DIRECTION_CHANGED');
  if (amountIn > parseRaw(legal.candidate.amountInRaw)) return refuse('CANDIDATE_EXCEEDS_LIMITS');

  // 4. the reference quote must be the one this check sees at the same block
  let poolOut: bigint;
  try {
    poolOut = await deps.quoteAtBlock(candidate.direction, amountIn);
  } catch {
    return refuse('QUOTE_UNAVAILABLE');
  }
  observed.poolOutRaw = poolOut;
  if (poolOut !== reference) return refuse('REFERENCE_QUOTE_MISMATCH');

  // 5. the floor, decided here; the strategy may only raise it
  let edge: EdgeResult;
  try {
    edge = evaluateEdge({
      direction: candidate.direction,
      amountInRaw: amountIn,
      poolOutRaw: poolOut,
      exchange: { bidWad: exchange.bidWad, askWad: exchange.askWad },
      gasPriceWei,
      gasUnits: input.gasUnits,
      params: {
        minNetEdgeBps: input.gap.minNetEdgeBps,
        safetyBufferBps: input.gap.safetyBufferBps,
        maxQuoteSlippageBps: input.policy.maxQuoteSlippageBps,
      },
    });
  } catch {
    return refuse('EDGE_INPUT_INVALID');
  }
  observed.edge = edge;
  if (edge.action === 'HOLD') return refuse(edge.reason === 'OK' ? 'EDGE_BELOW_MINIMUM' : edge.reason);

  const riskFloor = edge.minOutRaw!;
  const floor = strategyFloor > riskFloor ? strategyFloor : riskFloor;
  if (floor > poolOut) return refuse('FLOOR_ABOVE_QUOTE');
  return { allowed: true, reason: 'OK', minOutRaw: floor.toString(), observed };
}
