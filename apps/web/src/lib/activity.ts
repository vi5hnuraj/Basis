import { units } from '../format';
import type { SimulationEvent } from '../types';
import { human } from './text';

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

export type ActivityFilter = 'ALL' | 'SIMULATED_FILL' | 'HOLD' | 'REJECTED';
export type ActivityRow =
  | { kind: 'event'; key: string; event: SimulationEvent; label: string; tone: 'ok' | 'bad' | 'neutral'; summary: string }
  | { kind: 'hold-run'; key: string; count: number; first: SimulationEvent; last: SimulationEvent; label: string; tone: 'neutral'; summary: string };

function eventRow(event: SimulationEvent): ActivityRow {
  const row = { kind: 'event' as const, key: event.id, event };
  const reason = human(event.reason);
  switch (event.type) {
    case 'SIMULATED_FILL':
      return { ...row, label: 'REBALANCE', tone: 'ok', summary: describeFill(event) ?? reason };
    case 'REJECTED':
      return { ...row, label: 'REJECTED', tone: 'bad', summary: reason };
    case 'HOLD':
      return { ...row, label: 'HOLD', tone: 'neutral', summary: reason };
    default:
      return { ...row, label: human(event.type).toUpperCase(), tone: 'neutral', summary: reason };
  }
}

function holdRun(run: SimulationEvent[]): ActivityRow {
  const first = run[0];
  const last = run[run.length - 1];
  return { kind: 'hold-run', key: last.id, count: run.length, first, last, label: `HOLD ×${run.length}`, tone: 'neutral', summary: human(last.reason) };
}

/**
 * Feed rows, newest first, from a chronological event list.
 * Consecutive HOLDs with the same reason become one run (any other event ends it). The filter is
 * applied to the finished rows, so under "HOLD" a fill still keeps the holds around it apart.
 */
export function groupActivity(events: SimulationEvent[], filter: ActivityFilter = 'ALL'): ActivityRow[] {
  const groups: SimulationEvent[][] = [];
  for (const event of events) {
    const open = groups.at(-1);
    if (open && event.type === 'HOLD' && open[0].type === 'HOLD' && open[0].reason === event.reason) {
      open.push(event);
    } else {
      groups.push([event]);
    }
  }
  const rows = groups.map(group => (group.length > 1 ? holdRun(group) : eventRow(group[0])));
  const kept = filter === 'ALL' ? rows : rows.filter(row => (row.kind === 'hold-run' ? 'HOLD' : row.event.type) === filter);
  return kept.reverse();
}

const COLLAPSED_ROWS = 12;
const MAX_ROWS = 200;

/**
 * Which rows the feed renders: the first 12, or up to 200 once expanded.
 * `capped` is true only while the 200 on screen are not the whole list.
 */
export function pageActivity(rows: ActivityRow[], expanded: boolean) {
  return {
    visible: rows.slice(0, expanded ? MAX_ROWS : COLLAPSED_ROWS),
    expandable: rows.length > COLLAPSED_ROWS,
    capped: expanded && rows.length > MAX_ROWS,
  };
}
