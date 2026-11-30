/**
 * Net-edge model: is a pool trade worth it against the exchange's executable price, and what `minOut`
 * (the profit floor) should be signed? Pure integer maths, no I/O, so every decision can be recomputed.
 *
 * What "edge" means here
 *  - BUY  (USDT in, WHSK out): compared with the exchange BID, the price at which the WHSK could be sold.
 *    The same USDT is worth `implied = amountIn / bid` WHSK at the exchange; the pool gives `poolOut`.
 *  - SELL (WHSK in, USDT out): compared with the exchange ASK, the price at which the WHSK could be bought
 *    back. Rebuying costs `implied = amountIn * ask` USDT; the pool pays `poolOut`.
 *  - `poolOut` is a QuoterV2 quote for the exact size, so it already contains the 0.30% pool fee and price impact.
 *  - Using the adverse side of the book keeps the claim honest: a gap only counts if it could be realised.
 *
 * Costs and thresholds
 *  - gas is priced in USDT from the exchange mid (no second oracle) and rounded up;
 *  - `safetyBufferBps` is slack for the decision only (quote and price drift between decision and inclusion);
 *  - `minNetEdgeBps` is the edge, after gas, that a signed trade must still deliver. The floor guarantees it:
 *    `minOut = implied * (1 + (minNetEdge + gasBps))`, raised to the Guard's own lower bound
 *    `reference * (1 - maxQuoteSlippage)` because the Guard rejects any intent below it.
 *
 * Rounding is conservative everywhere: the benchmark rounds up, the gross edge rounds down, costs round up,
 * so an off-by-one can only block a trade, never allow one.
 */
export const GUARD_EXECUTE_GAS_ESTIMATE = 290_000n; // measured 253,105 on a mainnet SELL through this guard code, +15% (estimateGas ran 15% over)

export type EdgeDirection = 'BUY' | 'SELL';

export interface EdgeParams {
  /** Edge, in bps and after gas, that a signed trade must still deliver. */
  minNetEdgeBps: number;
  /** Decision-only slack in bps. */
  safetyBufferBps: number;
  /** The Guard's `maxQuoteSlippageBps`; it sets the lowest `minOut` the contract accepts. */
  maxQuoteSlippageBps: number;
}

export interface EdgeInput {
  direction: EdgeDirection;
  /** USDT raw (6 decimals) for BUY, WHSK raw (18 decimals) for SELL. */
  amountInRaw: bigint;
  /** QuoterV2 output for exactly `amountInRaw`: WHSK raw for BUY, USDT raw for SELL. */
  poolOutRaw: bigint;
  /** Exchange best bid and ask, USDT per HSK, 18-decimal fixed point. */
  exchange: { bidWad: bigint; askWad: bigint };
  gasUnits?: bigint;
  gasPriceWei: bigint;
  params: EdgeParams;
}

export interface EdgeResult {
  direction: EdgeDirection;
  amountInRaw: bigint;
  poolOutRaw: bigint;
  /** The same input valued at the exchange's executable side, in the output token's raw units. */
  impliedOutRaw: bigint;
  /** (poolOut - implied) / implied, whole bps, rounded down. Negative means the pool is worse than the exchange. */
  grossBps: bigint;
  gasQuoteRaw: bigint;
  gasBps: bigint;
  /** grossBps - gasBps - safetyBufferBps. */
  netBps: bigint;
  edgeFloorRaw: bigint;
  guardLowerBoundRaw: bigint;
  /** The profit floor to sign, or null when the trade should not happen. */
  minOutRaw: bigint | null;
  action: 'TRADE' | 'HOLD';
  reason: 'OK' | 'EDGE_BELOW_MINIMUM' | 'FLOOR_ABOVE_QUOTE';
}

const E12 = 10n ** 12n;
const E18 = 10n ** 18n;
const E30 = 10n ** 30n;
const BPS = 10_000n;

/** a >= 0, b > 0 */
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
/** b > 0; rounds toward negative infinity (BigInt `/` truncates toward zero). */
const floorDiv = (a: bigint, b: bigint) => {
  const q = a / b;
  return a % b !== 0n && a < 0n ? q - 1n : q;
};

const isBps = (n: number, max = 100_000) => Number.isInteger(n) && n >= 0 && n <= max;

export function evaluateEdge(input: EdgeInput): EdgeResult {
  const { direction, amountInRaw, poolOutRaw, exchange, gasPriceWei, params } = input;
  const gasUnits = input.gasUnits ?? GUARD_EXECUTE_GAS_ESTIMATE;
  const { bidWad, askWad } = exchange;
  if (
    (direction !== 'BUY' && direction !== 'SELL') ||
    amountInRaw <= 0n ||
    poolOutRaw <= 0n ||
    bidWad <= 0n ||
    askWad <= 0n ||
    bidWad >= askWad ||
    gasPriceWei <= 0n ||
    gasUnits <= 0n ||
    !isBps(params.minNetEdgeBps) ||
    !isBps(params.safetyBufferBps) ||
    !isBps(params.maxQuoteSlippageBps, 10_000)
  ) {
    throw Error('EDGE_INPUT_INVALID');
  }

  const impliedOutRaw =
    direction === 'BUY' ? ceilDiv(amountInRaw * E12 * E18, bidWad) : ceilDiv(amountInRaw * askWad, E30);
  const grossBps = floorDiv((poolOutRaw - impliedOutRaw) * BPS, impliedOutRaw);

  const midWad = (bidWad + askWad) / 2n;
  const gasQuoteRaw = ceilDiv(gasUnits * gasPriceWei * midWad, E30);
  const notionalQuoteRaw = direction === 'BUY' ? amountInRaw : poolOutRaw;
  const gasBps = ceilDiv(gasQuoteRaw * BPS, notionalQuoteRaw);

  const netBps = grossBps - gasBps - BigInt(params.safetyBufferBps);
  const edgeFloorRaw = ceilDiv(impliedOutRaw * (BPS + BigInt(params.minNetEdgeBps) + gasBps), BPS);
  const guardLowerBoundRaw = (poolOutRaw * (BPS - BigInt(params.maxQuoteSlippageBps))) / BPS;
  const floor = edgeFloorRaw > guardLowerBoundRaw ? edgeFloorRaw : guardLowerBoundRaw;

  let action: EdgeResult['action'] = 'TRADE';
  let reason: EdgeResult['reason'] = 'OK';
  if (netBps < BigInt(params.minNetEdgeBps)) {
    action = 'HOLD';
    reason = 'EDGE_BELOW_MINIMUM';
  } else if (floor > poolOutRaw) {
    action = 'HOLD';
    reason = 'FLOOR_ABOVE_QUOTE';
  }

  return {
    direction,
    amountInRaw,
    poolOutRaw,
    impliedOutRaw,
    grossBps,
    gasQuoteRaw,
    gasBps,
    netBps,
    edgeFloorRaw,
    guardLowerBoundRaw,
    minOutRaw: action === 'TRADE' ? floor : null,
    action,
    reason,
  };
}
