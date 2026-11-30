import { units } from '../format';
import type { SimulationEvent } from '../types';

type CandidateLike = { direction?: unknown; amountInRaw?: unknown; referenceAmountOutRaw?: unknown };

/** "Buy 2 USDT → 2 WHSK" for a simulated fill, or null when the record has no usable candidate. */
export function describeFill(event: SimulationEvent): string | null {
  const candidate = event.details?.candidate as CandidateLike | undefined;
  if (!candidate || typeof candidate.amountInRaw !== 'string' || typeof candidate.referenceAmountOutRaw !== 'string') return null;
  if (candidate.direction === 'BUY') return `Buy ${units(candidate.amountInRaw, 6)} USDT → ${units(candidate.referenceAmountOutRaw, 18)} WHSK`;
  if (candidate.direction === 'SELL') return `Sell ${units(candidate.amountInRaw, 18)} WHSK → ${units(candidate.referenceAmountOutRaw, 6)} USDT`;
  return null;
}

/** How many rebalances, holds and rejections the session has recorded so far. */
export function countDecisions(events: SimulationEvent[]) {
  let fills = 0;
  let holds = 0;
  let rejected = 0;
  for (const event of events) {
    if (event.type === 'SIMULATED_FILL') fills++;
    else if (event.type === 'HOLD') holds++;
    else if (event.type === 'REJECTED') rejected++;
  }
  return { fills, holds, rejected };
}

/** The most recent rule decision (rebalance, hold or rejection), ignoring lifecycle events. */
export function latestDecision(events: SimulationEvent[]): SimulationEvent | undefined {
  return events.filter(e => e.type === 'HOLD' || e.type === 'SIMULATED_FILL' || e.type === 'REJECTED').at(-1);
}
