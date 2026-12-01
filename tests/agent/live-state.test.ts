import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { AgentConfig } from '../../apps/agent/src/config.js';
import { buildLiveState, computePosition, edgeToLive, exchangeToLive, gapOf, poolToLive, toLiveDecision } from '../../apps/agent/src/live-state.js';
import { HSK } from '../../packages/chain/src/pool.js';
import type { AgentEvent, AgentEventKind, EvidenceRecord, GapEvidence } from '../../packages/evidence/src/index.js';
import type { FeedSample } from '../../packages/exchange/src/feed.js';
import { evaluateEdge } from '../../packages/strategy/src/edge.js';
import type { LiveState } from '../../packages/shared/src/live.js';

const sample = JSON.parse(readFileSync(new URL('../fixtures/live-state.sample.json', import.meta.url), 'utf8')) as LiveState;
const h = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

function gap(action: 'SIGN' | 'REFUSE' | 'HOLD', seq = 7): GapEvidence {
  return {
    schema: 'basis-gap-evidence/1',
    seq,
    prev: h(seq - 1),
    decidedAtMs: 1_000 + seq,
    chainId: 177,
    block: { number: '10', hash: h(10), timestamp: 100 },
    pool: { address: HSK.pool, fee: 3000, sqrtPriceX96: '1', tick: 0, liquidity: '1' },
    gasPriceWei: '1',
    exchange: { venue: 'HASHKEY_GLOBAL', symbol: 'HSKUSDT', source: 'x', fetchedAtMs: 1, bookChangedAtMs: 1, bidWad: '1', askWad: '2', bidQty: '1', askQty: '1', raw: {} },
    quote: { direction: 'BUY', amountInRaw: '25000000', poolOutRaw: '1', quoter: 'q' },
    params: { minNetEdgeBps: 10, safetyBufferBps: 5, maxQuoteSlippageBps: 100, gasUnits: '1' },
    result: { impliedOutRaw: '1', grossBps: '13', gasQuoteRaw: '1', gasBps: '5', netBps: '-8', edgeFloorRaw: '1', guardLowerBoundRaw: '1', minOutRaw: null, action: 'HOLD', reason: 'EDGE_BELOW_MINIMUM' },
    decision: { action, reasonCode: action === 'HOLD' ? 'EDGE_BELOW_MINIMUM' : 'RISK_DIVERGENCE' },
  };
}

function event(kind: AgentEventKind, data: AgentEvent['data'] = {}, seq = 9): AgentEvent {
  return { schema: 'basis-event/1', seq, prev: h(seq - 1), atMs: 5_000 + seq, chainId: 177, kind, block: null, data };
}

const fillData = { kind: 'GAP', evidenceSeq: 4, evidenceHash: h(444), direction: 'BUY', amountInRaw: '25000000', amountOutRaw: '313', minOutRaw: '300', netBps: 21 };

describe('toLiveDecision mapping', () => {
  it('gap HOLD -> HOLD with direction, amount and signed netBps', () => {
    const d = toLiveDecision(gap('HOLD'), h(7), true);
    expect(d).toEqual({ seq: 7, hash: h(7), atMs: 1007, kind: 'HOLD', reason: 'EDGE_BELOW_MINIMUM', direction: 'BUY', amountInRaw: '25000000', netBps: -8, paper: true });
  });
  it('gap REFUSE -> REFUSED', () => {
    const d = toLiveDecision(gap('REFUSE'), h(7), false);
    expect(d?.kind).toBe('REFUSED');
    expect(d?.reason).toBe('RISK_DIVERGENCE');
    expect(d?.paper).toBe(false);
  });
  it('gap SIGN -> null', () => {
    expect(toLiveDecision(gap('SIGN'), h(7), true)).toBeNull();
  });
  it('gap record without a result has no netBps key', () => {
    const r = { ...gap('HOLD'), result: null };
    expect(toLiveDecision(r, h(7), true)).not.toHaveProperty('netBps');
  });
  it('event HOLD and REFUSED keep their kind and reason', () => {
    expect(toLiveDecision(event('HOLD', { reason: 'COOLDOWN' }), h(9), true)).toMatchObject({ kind: 'HOLD', reason: 'COOLDOWN', seq: 9, hash: h(9) });
    expect(toLiveDecision(event('REFUSED', { reasonCode: 'MODEL_SKIP', direction: 'SELL' }), h(9), true)).toMatchObject({ kind: 'REFUSED', reason: 'MODEL_SKIP', direction: 'SELL' });
  });
  it('PAPER_FILL -> TRADE pointing at the SIGN record', () => {
    const d = toLiveDecision(event('PAPER_FILL', fillData), h(9), true);
    expect(d).toMatchObject({ kind: 'TRADE', seq: 4, hash: h(444), reason: 'PAPER_FILL', direction: 'BUY', amountInRaw: '25000000', amountOutRaw: '313', minOutRaw: '300', netBps: 21, paper: true });
    expect(d?.atMs).toBe(5009);
  });
  it('PAPER_FILL with kind EXIT -> EXIT', () => {
    expect(toLiveDecision(event('PAPER_FILL', { ...fillData, kind: 'EXIT', direction: 'SELL' }), h(9), true)?.kind).toBe('EXIT');
  });
  it('TX_MINED -> TRADE (or EXIT) with tx hash and block', () => {
    const d = toLiveDecision(event('TX_MINED', { ...fillData, txHash: h(77), blockNumber: '123' }), h(9), false);
    expect(d).toMatchObject({ kind: 'TRADE', txHash: h(77), blockNumber: '123', paper: false, seq: 4 });
    expect(toLiveDecision(event('TX_MINED', { ...fillData, kind: 'EXIT' }), h(9), false)?.kind).toBe('EXIT');
  });
  it('TX_REVERTED and TX_DROPPED -> TX_FAILED', () => {
    expect(toLiveDecision(event('TX_REVERTED', { ...fillData, reason: 'GUARD_REVERT' }), h(9), false)).toMatchObject({ kind: 'TX_FAILED', reason: 'GUARD_REVERT', seq: 4 });
    expect(toLiveDecision(event('TX_DROPPED', { txHash: h(5) }), h(9), false)).toMatchObject({ kind: 'TX_FAILED', seq: 9, hash: h(9), txHash: h(5) });
  });
  it('a malformed evidenceHash or amount is dropped, not copied', () => {
    const d = toLiveDecision(event('PAPER_FILL', { ...fillData, evidenceHash: 'nope', amountInRaw: 5 }), h(9), true);
    expect(d?.hash).toBe(h(9));
    expect(d).not.toHaveProperty('amountInRaw');
  });
  it.each(['REDUCE_ONLY', 'STOP', 'KILL', 'ANCHOR', 'START', 'SHUTDOWN'] as const)('%s keeps its kind', (k) => {
    expect(toLiveDecision(event(k, { reason: 'WHY' }), h(9), true)).toMatchObject({ kind: k, reason: 'WHY', seq: 9 });
    expect(toLiveDecision(event(k), h(9), true)?.reason).toBe(k);
  });
  it.each(['TX_SENT', 'SIGNED', 'OVERLAY', 'MODE', 'MODEL', 'ERROR'] as const)('%s -> null', (k) => {
    expect(toLiveDecision(event(k), h(9), true)).toBeNull();
  });
});

describe('toLiveDecision paper flag', () => {
  it('uses the event own boolean, else the mode rule', () => {
    expect(toLiveDecision(event('ANCHOR', { paper: false }), h(9), true)?.paper).toBe(false);
    expect(toLiveDecision(event('ANCHOR', { paper: true }), h(9), false)?.paper).toBe(true);
    expect(toLiveDecision(event('ANCHOR'), h(9), true)?.paper).toBe(true);
    expect(toLiveDecision(event('ANCHOR', { paper: 'no' }), h(9), false)?.paper).toBe(false);
    expect(toLiveDecision(event('PAPER_FILL', { ...fillData, paper: true }), h(9), false)?.paper).toBe(true);
  });
  it('TX_MINED and TX_REVERTED are never paper', () => {
    expect(toLiveDecision(event('TX_MINED', fillData), h(9), true)?.paper).toBe(false);
    expect(toLiveDecision(event('TX_MINED', { ...fillData, paper: true }), h(9), true)?.paper).toBe(false);
    expect(toLiveDecision(event('TX_REVERTED', fillData), h(9), true)?.paper).toBe(false);
  });
});

describe('gapOf', () => {
  it('matches the sample fixture and truncates toward zero', () => {
    const ex = sample.market.exchange!;
    const g = gapOf(BigInt(sample.market.pool!.priceWad), BigInt(ex.bidWad), BigInt(ex.askWad));
    expect(g).toEqual(sample.market.gap);
  });
  it('is zero at parity and signed otherwise', () => {
    expect(gapOf(100n, 100n, 100n)).toEqual({ buyVsBidBps: 0, sellVsAskBps: 0 });
    expect(gapOf(10_000n, 10_100n, 9_900n)).toEqual({ buyVsBidBps: 100, sellVsAskBps: 101 });
    expect(gapOf(100_000n, 99_999n, 100_001n)).toEqual({ buyVsBidBps: 0, sellVsAskBps: 0 });
    expect(gapOf(10_000n, 9_900n, 10_100n)).toEqual({ buyVsBidBps: -100, sellVsAskBps: -99 });
  });
  it('rejects a zero price', () => {
    expect(() => gapOf(0n, 1n, 1n)).toThrow('GAP_INPUT_INVALID');
  });
});

describe('computePosition', () => {
  it('matches the sample fixture (loss, drawdown, bid value)', () => {
    const p = sample.position!;
    const out = computePosition({
      quoteRaw: BigInt(p.quoteBalanceRaw),
      riskRaw: BigInt(p.riskBalanceRaw),
      exitQuoteRaw: 24_847_251n,
      startEquityQuoteRaw: BigInt(p.startEquityQuoteRaw),
      peakEquityQuoteRaw: BigInt(p.peakEquityQuoteRaw),
      exchangeBidWad: BigInt(sample.market.exchange!.bidWad),
      virtual: true,
    });
    expect(out.equityQuoteRaw).toBe(p.equityQuoteRaw);
    expect(out.pnlQuoteRaw).toBe('-152749');
    expect(out.pnlBps).toBe(-20);
    expect(out.drawdownBps).toBe(20);
    expect(out.peakEquityQuoteRaw).toBe('75000000');
    // the fixture value was typed by hand and is one unit higher than floor(risk x bid)
    expect(Number(out.exchangeBidValueQuoteRaw) - Number(p.exchangeBidValueQuoteRaw)).toBeGreaterThanOrEqual(-1);
    expect(out.exchangeBidValueQuoteRaw).toBe('25034727');
    expect(out).toMatchObject({ markedTo: 'POOL_EXIT_QUOTE', unhedged: true, virtual: true });
  });
  it('profit is a positive string, a new high has no drawdown and lifts the peak', () => {
    const out = computePosition({ quoteRaw: 50_000_000n, riskRaw: 0n, exitQuoteRaw: 26_000_000n, startEquityQuoteRaw: 75_000_000n, peakEquityQuoteRaw: 75_500_000n, exchangeBidWad: null, virtual: false });
    expect(out.pnlQuoteRaw).toBe('1000000');
    expect(out.pnlBps).toBe(133);
    expect(out.drawdownBps).toBe(0);
    expect(out.peakEquityQuoteRaw).toBe('76000000');
    expect(out.exchangeBidValueQuoteRaw).toBeNull();
    expect(out.virtual).toBe(false);
  });
  it('truncates negative bps toward zero and survives a zero start', () => {
    const neg = computePosition({ quoteRaw: 99_999n, riskRaw: 0n, exitQuoteRaw: 0n, startEquityQuoteRaw: 100_000n, peakEquityQuoteRaw: 100_000n, exchangeBidWad: null, virtual: true });
    expect(neg.pnlQuoteRaw).toBe('-1');
    expect(neg.pnlBps).toBe(0);
    const zero = computePosition({ quoteRaw: 5n, riskRaw: 0n, exitQuoteRaw: 0n, startEquityQuoteRaw: 0n, peakEquityQuoteRaw: 0n, exchangeBidWad: null, virtual: true });
    expect(zero.pnlBps).toBe(0);
  });
});

describe('edgeToLive, exchangeToLive, poolToLive', () => {
  it('edgeToLive carries the edge numbers as plain JSON', () => {
    const edge = evaluateEdge({
      direction: 'BUY',
      amountInRaw: 20_000_000n,
      poolOutRaw: 250_974_716_371_400_746_213n,
      exchange: { bidWad: 79_800_000_000_000_000n, askWad: 80_000_000_000_000_000n },
      gasPriceWei: 500_001_000_000n,
      params: { minNetEdgeBps: 10, safetyBufferBps: 5, maxQuoteSlippageBps: 100 },
    });
    const live = edgeToLive('BUY', 20_000_000n, 250_974_716_371_400_746_213n, edge, 15);
    expect(live).toEqual({
      direction: 'BUY',
      amountInRaw: '20000000',
      poolOutRaw: '250974716371400746213',
      impliedOutRaw: edge.impliedOutRaw.toString(),
      grossBps: Number(edge.grossBps),
      gasBps: Number(edge.gasBps),
      netBps: Number(edge.netBps),
      thresholdBps: 15,
      action: edge.action,
      reason: edge.reason,
    });
    expect(live.impliedOutRaw).toBe('250626566416040100251');
    expect(live.grossBps).toBe(13);
    JSON.stringify(live);
  });
  it('exchangeToLive matches the sample fixture', () => {
    const ex = sample.market.exchange!;
    const s: FeedSample = {
      venue: 'HASHKEY_GLOBAL',
      symbol: ex.symbol,
      bidWad: BigInt(ex.bidWad),
      askWad: BigInt(ex.askWad),
      bidQty: ex.bidQty,
      askQty: ex.askQty,
      bookChangedAtMs: ex.bookChangedAtMs,
      fetchedAtMs: ex.fetchedAtMs,
      roundTripMs: 12,
      bidDepthQuoteRaw: BigInt(ex.bidDepthQuoteRaw),
      askDepthQuoteRaw: BigInt(ex.askDepthQuoteRaw),
      bookAgeMs: ex.fetchedAtMs - ex.bookChangedAtMs,
    } as FeedSample;
    expect(exchangeToLive(s)).toEqual(ex);
  });
  it('poolToLive uses the verified pool and the pinned block', () => {
    const p = sample.market.pool!;
    const live = poolToLive(
      { sqrtPriceX96: BigInt(p.sqrtPriceX96), tick: p.tick, liquidity: BigInt(p.liquidity), priceWad: BigInt(p.priceWad) },
      { number: BigInt(p.blockNumber), hash: p.blockHash, timestamp: BigInt(p.blockTimestamp) },
    );
    expect(live).toEqual({ ...p, address: HSK.pool, fee: HSK.poolFee });
  });
});

describe('buildLiveState', () => {
  const cfg = { mode: 'PAPER_VIRTUAL', guard: null, anchor: null, loop: { intervalMs: 10_000 } } as unknown as AgentConfig;
  const mk = (n: number): { record: EvidenceRecord; hash: Hex } => ({ record: gap('HOLD', n), hash: h(n) });

  const base = (tail: Array<{ record: EvidenceRecord; hash: Hex }>, over: Partial<Parameters<typeof buildLiveState>[0]> = {}) =>
    buildLiveState({
      cfg,
      nowMs: 1_796_088_160_917,
      startedAtMs: 1_796_087_000_000,
      agent: sample.agent,
      market: sample.market,
      edges: sample.edges,
      position: sample.position,
      limits: sample.limits,
      overlay: null,
      log: { records: tail.length, head: h(99), tail },
      lastAnchor: sample.evidence.lastAnchor,
      counters: sample.counters,
      ...over,
    });

  it('returns a complete, JSON-clean state from the config and clock', () => {
    const s = base([mk(3), mk(2)]);
    expect(s.schema).toBe('basis-live-state/1');
    expect(s.chainId).toBe(177);
    expect(s.explorer).toBe('https://hashkey.blockscout.com');
    expect(s.pool).toBe(HSK.pool);
    expect(s.mode).toBe('PAPER_VIRTUAL');
    expect(s.guard).toBeNull();
    expect(s.agent.heartbeatAtMs).toBe(1_796_088_160_917);
    expect(s.agent.loopIntervalMs).toBe(10_000);
    expect(s.agent.startedAtMs).toBe(1_796_087_000_000);
    expect(s.updatedAtMs).toBe(1_796_088_160_917);
    expect(s.evidence).toEqual({ records: 2, head: h(99), lastAnchor: sample.evidence.lastAnchor });
    expect(s.counters).toEqual(sample.counters);
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  });
  it('lists decisions newest first, skips unmapped records, and lastDecision is the first', () => {
    const tail = [mk(5), { record: gap('SIGN', 4), hash: h(4) }, { record: event('TX_SENT', {}, 3), hash: h(3) }, mk(2)];
    const s = base(tail);
    expect(s.recentDecisions.map((d) => d.seq)).toEqual([5, 2]);
    expect(s.lastDecision).toEqual(s.recentDecisions[0]);
  });
  it('caps recentDecisions at 50', () => {
    const tail = Array.from({ length: 80 }, (_, i) => mk(100 - i));
    const s = base(tail);
    expect(s.recentDecisions).toHaveLength(50);
    expect(s.recentDecisions[0]?.seq).toBe(100);
    expect(s.recentDecisions[49]?.seq).toBe(51);
  });
  it('an empty tail gives no lastDecision; LIVE mode marks rows as not paper', () => {
    expect(base([]).lastDecision).toBeNull();
    const live = base([mk(2)], { cfg: { ...cfg, mode: 'LIVE', guard: HSK.pool, anchor: HSK.router } as unknown as AgentConfig });
    expect(live.recentDecisions[0]?.paper).toBe(false);
    expect(live.guard).toBe(HSK.pool);
    expect(live.anchor).toBe(HSK.router);
  });
});
