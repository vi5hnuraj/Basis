import type { Hex } from 'viem';
import { HSK } from '../../../packages/chain/src/pool.js';
import type { PoolState } from '../../../packages/chain/src/pool.js';
import type { PinnedBlock } from '../../../packages/chain/src/guard.js';
import type { EvidenceRecord } from '../../../packages/evidence/src/index.js';
import { spreadBps } from '../../../packages/exchange/src/index.js';
import type { FeedSample } from '../../../packages/exchange/src/feed.js';
import {
  LIVE_EXPLORER,
  type DecisionKind,
  type LiveAgent,
  type LiveAnchor,
  type LiveCounters,
  type LiveDecision,
  type LiveEdge,
  type LiveExchange,
  type LiveGap,
  type LiveLimits,
  type LiveMarket,
  type LivePool,
  type LivePosition,
  type LiveState,
  type Overlay,
} from '../../../packages/shared/src/live.js';
import type { EdgeResult } from '../../../packages/strategy/src/edge.js';
import type { AgentConfig } from './config.js';

/** Pure builders for the `LiveState` the strategy process writes every tick. No I/O, no clock. */

const BPS = 10_000n;

export function edgeToLive(
  direction: 'BUY' | 'SELL',
  amountInRaw: bigint,
  poolOutRaw: bigint,
  edge: EdgeResult,
  thresholdBps: number,
): LiveEdge {
  return {
    direction,
    amountInRaw: amountInRaw.toString(),
    poolOutRaw: poolOutRaw.toString(),
    impliedOutRaw: edge.impliedOutRaw.toString(),
    grossBps: Number(edge.grossBps),
    gasBps: Number(edge.gasBps),
    netBps: Number(edge.netBps),
    thresholdBps,
    action: edge.action,
    reason: edge.reason,
  };
}

/** Whole bps, truncated toward zero (BigInt division). Denominators are the ones named in `LiveGap`. */
export function gapOf(poolPriceWad: bigint, bidWad: bigint, askWad: bigint): LiveGap {
  if (poolPriceWad <= 0n || askWad <= 0n) throw Error('GAP_INPUT_INVALID');
  return {
    buyVsBidBps: Number(((bidWad - poolPriceWad) * BPS) / poolPriceWad),
    sellVsAskBps: Number(((poolPriceWad - askWad) * BPS) / askWad),
  };
}

export function exchangeToLive(s: FeedSample): LiveExchange {
  return {
    venue: 'HASHKEY_GLOBAL',
    symbol: s.symbol,
    bidWad: s.bidWad.toString(),
    askWad: s.askWad.toString(),
    bidQty: s.bidQty,
    askQty: s.askQty,
    bidDepthQuoteRaw: s.bidDepthQuoteRaw.toString(),
    askDepthQuoteRaw: s.askDepthQuoteRaw.toString(),
    spreadBps: Number(spreadBps(s)),
    bookChangedAtMs: s.bookChangedAtMs,
    fetchedAtMs: s.fetchedAtMs,
  };
}

export function poolToLive(p: PoolState, block: PinnedBlock): LivePool {
  return {
    address: HSK.pool,
    fee: HSK.poolFee,
    priceWad: p.priceWad.toString(),
    sqrtPriceX96: p.sqrtPriceX96.toString(),
    tick: p.tick,
    liquidity: p.liquidity.toString(),
    blockNumber: block.number.toString(),
    blockHash: block.hash,
    blockTimestamp: Number(block.timestamp),
  };
}

/** equity = quote + exitQuote; pnl vs start (signed); pnlBps vs start; drawdownBps vs peak (>= 0). Bps truncate toward zero. */
export function computePosition(a: {
  quoteRaw: bigint;
  riskRaw: bigint;
  exitQuoteRaw: bigint;
  startEquityQuoteRaw: bigint;
  peakEquityQuoteRaw: bigint;
  exchangeBidWad: bigint | null;
  virtual: boolean;
}): LivePosition {
  const equity = a.quoteRaw + a.exitQuoteRaw;
  const pnl = equity - a.startEquityQuoteRaw;
  const pnlBps = a.startEquityQuoteRaw > 0n ? (pnl * BPS) / a.startEquityQuoteRaw : 0n;
  // A new high is its own peak, so the drawdown is never negative.
  const peak = a.peakEquityQuoteRaw > equity ? a.peakEquityQuoteRaw : equity;
  const drawdownBps = peak > equity ? ((peak - equity) * BPS) / peak : 0n;
  return {
    quoteBalanceRaw: a.quoteRaw.toString(),
    riskBalanceRaw: a.riskRaw.toString(),
    startEquityQuoteRaw: a.startEquityQuoteRaw.toString(),
    equityQuoteRaw: equity.toString(),
    pnlQuoteRaw: pnl.toString(),
    pnlBps: Number(pnlBps),
    peakEquityQuoteRaw: peak.toString(),
    drawdownBps: Number(drawdownBps),
    markedTo: 'POOL_EXIT_QUOTE',
    exchangeBidValueQuoteRaw: a.exchangeBidWad === null ? null : ((a.riskRaw * a.exchangeBidWad) / 10n ** 30n).toString(),
    unhedged: true,
    virtual: a.virtual,
  };
}

const isHex32 = (v: unknown): v is Hex => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const dir = (v: unknown): 'BUY' | 'SELL' | undefined => (v === 'BUY' || v === 'SELL' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const rawStr = (v: unknown): string | undefined => (typeof v === 'string' && /^-?\d+$/.test(v) ? v : undefined);

/** Adds the defined extras only, so the row stays plain JSON. */
function row(base: LiveDecision, extra: Partial<LiveDecision>): LiveDecision {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) out[k] = v;
  return out as unknown as LiveDecision;
}

const SAME_KIND = new Set(['REDUCE_ONLY', 'STOP', 'KILL', 'ANCHOR', 'START', 'SHUTDOWN']);

/**
 * Mapping: gap record HOLD -> HOLD, REFUSE -> REFUSED, SIGN -> null (the fill event is the tape row);
 * events: HOLD/REFUSED -> same, PAPER_FILL and TX_MINED -> TRADE (EXIT when data.kind === 'EXIT'),
 * TX_REVERTED and TX_DROPPED -> TX_FAILED, REDUCE_ONLY, STOP, KILL, ANCHOR, START, SHUTDOWN -> same kind;
 * everything else (TX_SENT, SIGNED, OVERLAY, MODE, MODEL, ERROR) -> null.
 * Fill-type rows point at the SIGN record (evidenceSeq / evidenceHash) when the event carries them.
 */
export function toLiveDecision(record: EvidenceRecord, hash: Hex, modePaper: boolean): LiveDecision | null {
  if (record.schema === 'basis-gap-evidence/1') {
    const paper = modePaper;
    const action = record.decision.action;
    if (action === 'SIGN') return null;
    return row(
      { seq: record.seq, hash, atMs: record.decidedAtMs, kind: action === 'HOLD' ? 'HOLD' : 'REFUSED', reason: record.decision.reasonCode, paper },
      {
        direction: record.quote.direction,
        amountInRaw: record.quote.amountInRaw,
        netBps: record.result ? Number(record.result.netBps) : undefined,
      },
    );
  }

  const d = record.data;
  // The event's own flag wins (a real anchor commit in PAPER_ONCHAIN is not paper); a mined or reverted tx never is.
  const paper = record.kind === 'TX_MINED' || record.kind === 'TX_REVERTED' ? false : typeof d.paper === 'boolean' ? d.paper : modePaper;
  const reasonOf = (fallback: string) => str(d.reason) ?? str(d.reasonCode) ?? fallback;
  const base = (kind: DecisionKind, reason: string): LiveDecision => ({ seq: record.seq, hash, atMs: record.atMs, kind, reason, paper });

  switch (record.kind) {
    case 'HOLD':
    case 'REFUSED':
      return row(base(record.kind, reasonOf(record.kind)), {
        direction: dir(d.direction),
        amountInRaw: rawStr(d.amountInRaw),
        netBps: num(d.netBps),
      });
    case 'PAPER_FILL':
    case 'TX_MINED':
    case 'TX_REVERTED':
    case 'TX_DROPPED': {
      const failed = record.kind === 'TX_REVERTED' || record.kind === 'TX_DROPPED';
      const kind: DecisionKind = failed ? 'TX_FAILED' : d.kind === 'EXIT' ? 'EXIT' : 'TRADE';
      const seq = typeof d.evidenceSeq === 'number' && Number.isSafeInteger(d.evidenceSeq) ? d.evidenceSeq : record.seq;
      const rowHash = isHex32(d.evidenceHash) ? d.evidenceHash : hash;
      return row(
        { seq, hash: rowHash, atMs: record.atMs, kind, reason: reasonOf(record.kind), paper },
        {
          direction: dir(d.direction),
          amountInRaw: rawStr(d.amountInRaw),
          amountOutRaw: rawStr(d.amountOutRaw),
          minOutRaw: rawStr(d.minOutRaw),
          netBps: num(d.netBps),
          txHash: isHex32(d.txHash) ? d.txHash : undefined,
          blockNumber: rawStr(d.blockNumber),
        },
      );
    }
    default:
      return SAME_KIND.has(record.kind) ? base(record.kind as DecisionKind, reasonOf(record.kind)) : null;
  }
}

export function buildLiveState(a: {
  cfg: AgentConfig;
  nowMs: number;
  startedAtMs: number;
  agent: Omit<LiveAgent, 'heartbeatAtMs' | 'loopIntervalMs' | 'startedAtMs'>;
  market: LiveMarket;
  edges: LiveEdge[];
  position: LivePosition | null;
  limits: LiveLimits | null;
  overlay: Overlay | null;
  log: { records: number; head: Hex; tail: Array<{ record: EvidenceRecord; hash: Hex }> };
  lastAnchor: LiveAnchor | null;
  counters: LiveCounters;
}): LiveState {
  const paper = a.cfg.mode !== 'LIVE';
  const recentDecisions: LiveDecision[] = [];
  for (const t of a.log.tail) {
    if (recentDecisions.length >= 50) break;
    const d = toLiveDecision(t.record, t.hash, paper);
    if (d) recentDecisions.push(d);
  }
  return {
    schema: 'basis-live-state/1',
    mode: a.cfg.mode,
    chainId: 177,
    explorer: LIVE_EXPLORER,
    guard: a.cfg.guard,
    anchor: a.cfg.anchor,
    pool: HSK.pool,
    agent: { ...a.agent, heartbeatAtMs: a.nowMs, loopIntervalMs: a.cfg.loop.intervalMs, startedAtMs: a.startedAtMs },
    market: a.market,
    edges: a.edges,
    lastDecision: recentDecisions[0] ?? null,
    recentDecisions,
    position: a.position,
    limits: a.limits,
    overlay: a.overlay,
    evidence: { records: a.log.records, head: a.log.head, lastAnchor: a.lastAnchor },
    counters: a.counters,
    updatedAtMs: a.nowMs,
  };
}
