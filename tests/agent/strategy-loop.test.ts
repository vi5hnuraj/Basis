import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getAddress, keccak256, parseTransaction, type Hex } from 'viem';
import { strategyPolicyHash, type AgentConfig } from '../../apps/agent/src/config.js';
import type { ModelReview, ModelReviewInput } from '../../apps/agent/src/model-step.js';
import { newVirtualSession } from '../../apps/agent/src/session-view.js';
import { strategyTick } from '../../apps/agent/src/strategy-loop.js';
import { PAPER_GUARD, intentDigest, recoverIntentSigner } from '../../packages/chain/src/intent.js';
import { recomputeEdge, recordHash, verifyEvidenceLog, type AgentEvent } from '../../packages/evidence/src/index.js';
import type { LiveState } from '../../packages/shared/src/live.js';
import { ANCHOR, CORRUPTIONS, GUARD, WHSK, harness, overlay, wad, type Harness, type HarnessOptions } from './strategy-fakes.js';

const sample = JSON.parse(readFileSync(new URL('../fixtures/live-state.sample.json', import.meta.url), 'utf8')) as LiveState;

const open: Harness[] = [];
async function make(o: HarnessOptions = {}): Promise<Harness> {
  const h = await harness(o);
  open.push(h);
  return h;
}
afterEach(async () => {
  for (const h of open.splice(0)) await h.cleanup();
});

const oneSample = (c: AgentConfig): AgentConfig => ({ ...c, sizing: { ...c.sizing, persistenceSamples: 1 } });
const logIsValid = (h: Harness) => verifyEvidenceLog(readFileSync(join(h.dir, 'evidence.jsonl'), 'utf8'));
const lastEvent = (h: Harness, kind: string): AgentEvent => {
  const list = h.events(kind);
  expect(list.length, `no ${kind} event`).toBeGreaterThan(0);
  return list[list.length - 1]!;
};

// Numbers the default fakes produce: bid 0.0810 / ask 0.0812, pool BUY at 0.0800 and SELL at 0.0795, gas 500 gwei.
const BUY_OUT = 312_500_000_000_000_000_000n; // 25 USDT at 0.08
const BUY_FLOOR = 309_375_000_000_000_000_000n; // the guard's 1% lower bound is the higher floor here

describe('PAPER_VIRTUAL decisions', () => {
  it('a gap below the threshold writes a recomputable gap HOLD record and creates the virtual session', async () => {
    const h = await make();
    h.chain.buyPriceWad = wad('0.0809');
    const r = await h.tick();

    expect(h.persist.get().virtual).toMatchObject({ status: 'ACTIVE', quoteRaw: '75000000', riskRaw: '0', intentNonce: '0' });
    const [hold] = h.gaps('HOLD');
    expect(hold!.decision).toEqual({ action: 'HOLD', reasonCode: 'EDGE_BELOW_MINIMUM' });
    expect(recomputeEdge(hold!).ok).toBe(true);
    expect(hold!.quote).toMatchObject({ direction: 'BUY', amountInRaw: '25000000' });
    expect(hold!.result).toMatchObject({ action: 'HOLD', reason: 'EDGE_BELOW_MINIMUM' });
    expect(hold!.block.number).toBe((h.chain.head - 1n).toString());
    expect(hold!.params).toEqual({ minNetEdgeBps: 10, safetyBufferBps: 5, maxQuoteSlippageBps: 100, gasUnits: '290000' });
    expect(h.risk.requests).toHaveLength(0);
    expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'EDGE_BELOW_MINIMUM', direction: 'BUY', amountInRaw: '25000000', paper: true });
    expect(r.state.counters).toMatchObject({ ticks: 1, holds: 1, trades: 0 });
    expect(logIsValid(h).ok).toBe(true);
  });

  it('persistence: one favourable tick holds AWAITING_PERSISTENCE, the second signs and fills', async () => {
    const h = await make();
    const r1 = await h.tick();
    expect(r1.decision).toMatchObject({ kind: 'HOLD', reason: 'AWAITING_PERSISTENCE', direction: 'BUY' });
    const waiting = h.gaps('HOLD')[0]!;
    // The edge itself says trade; the decision holds for persistence.
    expect(waiting.result?.action).toBe('TRADE');
    expect(waiting.decision.reasonCode).toBe('AWAITING_PERSISTENCE');
    expect(h.persist.get().persistence).toEqual({ direction: 'BUY', count: 1 });
    expect(h.risk.requests).toHaveLength(0);

    const r2 = await h.tick();
    expect(h.risk.requests).toHaveLength(1);
    const req = h.risk.requests[0]!;
    expect(req).toMatchObject({
      kind: 'GAP',
      mode: 'PAPER_VIRTUAL',
      direction: 'BUY',
      amountInRaw: '25000000',
      referenceAmountOutRaw: BUY_OUT.toString(),
      requestedMinOutRaw: BUY_FLOOR.toString(),
      exchange: { bidWad: wad('0.0810').toString(), askWad: wad('0.0812').toString() },
    });
    // The risk's own record went in exactly at the slot it was given.
    const sign = h.gaps('SIGN')[0]!;
    expect(recordHash(sign)).toBe(h.risk.lastEvidenceHash);
    expect({ seq: sign.seq, prev: sign.prev }).toEqual(req.slot);
    const fill = lastEvent(h, 'PAPER_FILL');
    expect(fill.data).toMatchObject({
      kind: 'GAP',
      evidenceSeq: sign.seq,
      evidenceHash: recordHash(sign),
      direction: 'BUY',
      amountInRaw: '25000000',
      amountOutRaw: BUY_OUT.toString(),
      minOutRaw: BUY_FLOOR.toString(),
      intentNonce: '0',
      paper: true,
    });
    expect(r2.decision).toMatchObject({ kind: 'TRADE', seq: sign.seq, hash: recordHash(sign), reason: 'PAPER_FILL', paper: true });
    expect(h.persist.get().persistence).toEqual({ direction: null, count: 0 });
    expect(logIsValid(h).ok).toBe(true);
  });

  it('countersigns for PAPER_GUARD: both signatures recover to their own keys over the paper intent', async () => {
    const h = await make({ tweak: oneSample });
    await h.tick();
    const d = lastEvent(h, 'PAPER_FILL').data;
    const sign = h.gaps('SIGN')[0]!;
    const intent = {
      sessionId: 0n,
      policyVersion: 1,
      strategyPolicyHash: strategyPolicyHash(h.cfg),
      intentNonce: 0n,
      direction: 0 as const,
      amountInRaw: 25_000_000n,
      referenceAmountOutRaw: BUY_OUT,
      amountOutMinimumRaw: BUY_FLOOR,
      quoteObservedAt: BigInt(sign.block.timestamp),
      quoteBlockNumber: BigInt(sign.block.number),
      quoteBlockHash: sign.block.hash,
      deadline: BigInt(sign.block.timestamp),
      evidenceHash: recordHash(sign),
    };
    expect(d.intentDigest).toBe(intentDigest(PAPER_GUARD, intent));
    expect(d.deadline).toBe(String(sign.block.timestamp));
    expect(await recoverIntentSigner(PAPER_GUARD, intent, d.strategySignature as Hex)).toBe(h.strategy.address);
    expect(await recoverIntentSigner(PAPER_GUARD, intent, d.riskSignature as Hex)).toBe(h.risk.account.address);
    expect(d.strategySigner).toBe(h.strategy.address);
    expect(d.riskSigner).toBe(h.risk.account.address);
  });

  it('a hold breaks the persistence streak', async () => {
    const h = await make();
    await h.tick();
    expect(h.persist.get().persistence.count).toBe(1);
    h.chain.buyPriceWad = wad('0.0809');
    await h.tick();
    expect(h.persist.get().persistence).toEqual({ direction: null, count: 0 });
    h.chain.buyPriceWad = wad('0.0800');
    const r = await h.tick();
    expect(r.decision?.reason).toBe('AWAITING_PERSISTENCE');
    expect(h.risk.requests).toHaveLength(0);
  });

  it('the paper fill updates the virtual balances, budgets, nonce and position; the next intent uses the new nonce', async () => {
    const h = await make({ tweak: oneSample });
    const r1 = await h.tick();
    const fillAt = Math.floor(h.clock.ms / 1000);
    expect(h.persist.get().virtual).toMatchObject({
      quoteRaw: '50000000',
      riskRaw: BUY_OUT.toString(),
      sessionGrossBuyRaw: '25000000',
      dayGrossBuyRaw: '25000000',
      intentNonce: '1',
      lastTradeAt: fillAt,
      status: 'ACTIVE',
    });
    expect(r1.state.counters.trades).toBe(1);

    // Inside the 60 s cooldown: a hold, with the position marked at the pool's exit quote.
    const r2 = await h.tick();
    expect(r2.decision).toMatchObject({ kind: 'HOLD', reason: 'COOLDOWN' });
    const exitQuote = (BUY_OUT * wad('0.0795')) / 10n ** 30n;
    expect(r2.state.position).toMatchObject({
      quoteBalanceRaw: '50000000',
      riskBalanceRaw: BUY_OUT.toString(),
      startEquityQuoteRaw: '75000000',
      equityQuoteRaw: (50_000_000n + exitQuote).toString(),
      markedTo: 'POOL_EXIT_QUOTE',
      virtual: true,
    });

    // After the cooldown the next intent carries nonce 1 and fills against the remaining budget.
    await h.tick(30);
    expect(h.risk.requests).toHaveLength(2);
    expect(h.persist.get().virtual).toMatchObject({ quoteRaw: '25000000', sessionGrossBuyRaw: '50000000', intentNonce: '2' });
    expect(lastEvent(h, 'PAPER_FILL').data.intentNonce).toBe('1');
  });
});

describe('the risk answer is checked before countersigning', () => {
  const expected: Record<string, string> = { intent: 'intent', evidence: 'evidence' };
  it.each(CORRUPTIONS)('%s', async (c) => {
    const h = await make({ tweak: oneSample });
    h.risk.corrupt = c;
    const r = await h.tick();
    const field = expected[c] ?? c;
    expect(r.decision).toMatchObject({ kind: 'REFUSED', reason: `RISK_RESPONSE_INVALID:${field}` });
    expect(h.risk.requests).toHaveLength(1);
    expect(h.gaps('SIGN')).toHaveLength(0);
    expect(h.events('PAPER_FILL')).toHaveLength(0);
    expect(h.persist.get().virtual).toMatchObject({ quoteRaw: '75000000', intentNonce: '0' });
    expect(r.state.counters).toMatchObject({ refusals: 1, trades: 0 });
    expect(logIsValid(h).ok).toBe(true);
  });

  it('an uncorrupted answer passes every check (control)', async () => {
    const h = await make({ tweak: oneSample });
    const r = await h.tick();
    expect(r.decision?.kind).toBe('TRADE');
  });

  it('PAPER_VIRTUAL refuses a risk signer that is the strategy key itself', async () => {
    const h = await make({ tweak: oneSample });
    h.risk.health = async () => ({ ok: true, riskSigner: h.strategy.address });
    const r = await h.tick();
    expect(r.decision).toMatchObject({ kind: 'REFUSED', reason: 'RISK_RESPONSE_INVALID:riskSigner' });
  });
});

describe('risk refusals', () => {
  it('a valid REFUSE record from the risk process is appended as it is', async () => {
    const h = await make({ tweak: oneSample });
    h.risk.refuse = { reason: 'EXCHANGE_MOVED', record: 'VALID' };
    const r = await h.tick();
    const refused = h.gaps('REFUSE');
    expect(refused).toHaveLength(1);
    expect(refused[0]!.decision).toEqual({ action: 'REFUSE', reasonCode: 'EXCHANGE_MOVED' });
    expect(refused[0]!.seq).toBe(h.risk.requests[0]!.slot.seq);
    expect(r.decision).toMatchObject({ kind: 'REFUSED', reason: 'EXCHANGE_MOVED', hash: recordHash(refused[0]!) });
    expect(r.state.counters.refusals).toBe(1);
    expect(h.events('PAPER_FILL')).toHaveLength(0);
    expect(logIsValid(h).ok).toBe(true);
  });

  it('a REFUSE record that does not attach at the slot is not appended: a REFUSED event says why', async () => {
    const h = await make({ tweak: oneSample });
    h.risk.refuse = { reason: 'EXCHANGE_MOVED', record: 'BAD_SLOT' };
    const r = await h.tick();
    expect(h.gaps('REFUSE')).toHaveLength(0);
    expect(lastEvent(h, 'REFUSED').data).toMatchObject({ reason: 'EXCHANGE_MOVED', source: 'RISK', riskEvidence: 'INVALID:evidence.slot' });
    expect(r.decision).toMatchObject({ kind: 'REFUSED', reason: 'EXCHANGE_MOVED' });
  });

  it('a refusal without a record is a REFUSED event; an unavailable risk service is a hold', async () => {
    const h = await make({ tweak: oneSample });
    h.risk.refuse = { reason: 'BLOCK_UNKNOWN', record: 'NONE' };
    expect((await h.tick()).decision).toMatchObject({ kind: 'REFUSED', reason: 'BLOCK_UNKNOWN' });
    expect(lastEvent(h, 'REFUSED').data.riskEvidence).toBe('NONE');

    h.risk.refuse = null;
    h.risk.throwOnSign = Error('connect ECONNREFUSED');
    const r = await h.tick();
    expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'RISK_UNAVAILABLE' });
    expect(r.state.agent.lastError).toBe('RISK_UNAVAILABLE');

    h.risk.throwOnSign = null;
    h.risk.healthy = false;
    const down = await h.tick();
    expect(down.decision).toMatchObject({ kind: 'HOLD', reason: 'RISK_UNAVAILABLE' });
    expect(down.state.agent.riskService).toBe('DOWN');
  });
});

describe('the owner overlay (stricter only)', () => {
  it('paused: new trades hold PAUSED_BY_OWNER; the state shows base and effective', async () => {
    const h = await make({ tweak: oneSample });
    h.files.overlay = overlay({ paused: true });
    const r = await h.tick();
    expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'PAUSED_BY_OWNER' });
    expect(h.risk.requests).toHaveLength(0);
    expect(r.state.limits?.base.paused).toBe(false);
    expect(r.state.limits?.effective.paused).toBe(true);
    expect(r.state.overlay).toEqual(h.files.overlay);
    expect(r.state.agent.state).toBe('PAUSED');
  });

  it('a smaller trade size is what gets signed', async () => {
    const h = await make({ tweak: oneSample });
    h.files.overlay = overlay({ tradeSizeQuoteRaw: '10000000' });
    const r = await h.tick();
    expect(h.risk.requests[0]).toMatchObject({ kind: 'GAP', direction: 'BUY', amountInRaw: '10000000' });
    expect(r.state.edges[0]).toMatchObject({ direction: 'BUY', amountInRaw: '10000000' });
    expect(r.state.limits?.effective.tradeSizeQuoteRaw).toBe('10000000');
    expect(r.state.limits?.base.tradeSizeQuoteRaw).toBe('25000000');
    expect(h.persist.get().virtual?.quoteRaw).toBe('65000000');
  });

  it('a higher minimum edge turns the same market into a gap HOLD recorded with the stricter threshold', async () => {
    const h = await make({ tweak: oneSample });
    h.files.overlay = overlay({ minNetEdgeBps: 200 });
    const r = await h.tick();
    const hold = h.gaps('HOLD')[0]!;
    expect(hold.decision.reasonCode).toBe('EDGE_BELOW_MINIMUM');
    expect(hold.params.minNetEdgeBps).toBe(200);
    const net = Number(hold.result!.netBps);
    expect(net).toBeGreaterThanOrEqual(10);
    expect(net).toBeLessThan(200);
    expect(r.state.edges[0]).toMatchObject({ thresholdBps: 205, action: 'HOLD' });
    expect(h.risk.requests).toHaveLength(0);
  });

  it('a longer cooldown holds after the base cooldown has passed', async () => {
    const h = await make({ tweak: oneSample });
    await h.tick();
    expect(h.events('PAPER_FILL')).toHaveLength(1);
    h.files.overlay = overlay({ cooldownSec: 3600 });
    const r = await h.tick(35); // 70 s later: past the base 60 s
    expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'COOLDOWN' });
    expect(lastEvent(h, 'HOLD').data).toMatchObject({ reason: 'COOLDOWN', cooldownSec: 3600, sinceLastTradeSec: 70 });
    h.files.overlay = null;
    expect((await h.tick()).decision?.kind).toBe('TRADE');
  });

  it('an overlay for another policy version is ignored; a malformed one pauses new trades', async () => {
    const h = await make({ tweak: oneSample });
    h.files.overlay = overlay({ paused: true }, '7');
    expect((await h.tick()).decision?.kind).toBe('TRADE');

    h.files.overlay = null;
    h.files.overlayThrows = true;
    const r = await h.tick(35);
    expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'OVERLAY_INVALID' });
    expect(r.state.limits?.effective.paused).toBe(true);
  });
});

describe('KILL', () => {
  it('stops: one KILL event, no reads, no signing, the virtual session goes REDUCE_ONLY', async () => {
    const h = await make();
    await h.tick();
    const feedCalls = h.feedCalls();
    h.files.kill = true;
    const r = await h.tick();
    expect(r.decision).toMatchObject({ kind: 'KILL', reason: 'KILL_SWITCH' });
    expect(lastEvent(h, 'KILL').block).toBeNull();
    expect(h.feedCalls()).toBe(feedCalls);
    expect(h.risk.requests).toHaveLength(0);
    expect(h.persist.get().virtual?.status).toBe('REDUCE_ONLY');
    expect(r.state.agent.state).toBe('STOPPED');
    expect(r.state.counters.ticks).toBe(2);
    expect(r.state.market).toEqual({ exchange: null, pool: null, gap: null, gasPriceWei: null });
  });
});

describe('the virtual stop-loss', () => {
  it('two breaches in a row -> STOP and REDUCE_ONLY; the next tick exits', async () => {
    const h = await make({ tweak: oneSample });
    await h.tick(); // buys 312.5 WHSK; start equity was fixed at 75 USDT before the fill
    h.chain.sellPriceWad = wad('0.07'); // equity 50 + 21.875: a 416 bps loss
    const r1 = await h.tick();
    expect(h.events('STOP')).toHaveLength(0);
    expect(h.persist.get().stopBreaches).toBe(1);
    expect(r1.decision?.reason).toBe('COOLDOWN');

    const r2 = await h.tick();
    const stop = lastEvent(h, 'STOP');
    expect(stop.data).toMatchObject({ reason: 'STOP_LOSS', breaches: 2, thresholdBps: 150, lossBps: 416, startEquityQuoteRaw: '75000000', paper: true });
    expect(r2.decision).toMatchObject({ kind: 'STOP', reason: 'STOP_LOSS' });
    expect(h.persist.get().virtual?.status).toBe('REDUCE_ONLY');
    expect(r2.state.agent.state).toBe('REDUCE_ONLY');

    const r3 = await h.tick();
    const req = h.risk.requests[h.risk.requests.length - 1]!;
    const exitOut = (BUY_OUT * wad('0.07')) / 10n ** 30n;
    expect(req).toMatchObject({ kind: 'EXIT', direction: 'SELL', amountInRaw: BUY_OUT.toString(), referenceAmountOutRaw: exitOut.toString() });
    expect(req.requestedMinOutRaw).toBe(((exitOut * 9_900n) / 10_000n).toString());
    expect(lastEvent(h, 'PAPER_FILL').data).toMatchObject({ kind: 'EXIT', direction: 'SELL' });
    expect(r3.decision).toMatchObject({ kind: 'EXIT' });
    expect(h.persist.get().virtual).toMatchObject({ riskRaw: '0', quoteRaw: (50_000_000n + exitOut).toString() });

    expect((await h.tick()).decision).toMatchObject({ kind: 'HOLD', reason: 'NO_INVENTORY' });
  });

  it('a smaller stop-loss from the overlay triggers earlier', async () => {
    const h = await make({ tweak: oneSample });
    await h.tick();
    h.files.overlay = overlay({ stopLossBps: 10 });
    h.chain.sellPriceWad = wad('0.0790'); // about a 40 bps loss: under the base 150, over the overlay's 10
    await h.tick();
    await h.tick();
    expect(lastEvent(h, 'STOP').data).toMatchObject({ reason: 'STOP_LOSS', thresholdBps: 10 });
  });
});

describe('the model step', () => {
  const review = (r: Partial<ModelReview> & { action: ModelReview['action'] }): ModelReview =>
    r.action === 'UNAVAILABLE'
      ? { action: 'UNAVAILABLE', reason: 'MODEL_TIMEOUT', model: 'fake', latencyMs: 5 }
      : ({ sizeFractionBps: 10_000, reasonCode: 'EDGE_CLEAR', reasonSummary: 'ok', model: 'fake', latencyMs: 5, ...r } as ModelReview);
  const withModel = (fn: (i: ModelReviewInput) => Promise<ModelReview>, seen: ModelReviewInput[] = []) => ({
    tweak: (c: AgentConfig) => ({ ...oneSample(c), model: { ...c.model, enabled: true } }),
    model: async (i: ModelReviewInput) => {
      seen.push(i);
      return fn(i);
    },
  });

  it('SKIP: a MODEL event and a gap HOLD MODEL_SKIP; the model saw the candidate', async () => {
    const seen: ModelReviewInput[] = [];
    const h = await make(withModel(async () => review({ action: 'SKIP', sizeFractionBps: 0, reasonCode: 'BOOK_THIN', reasonSummary: 'thin' }), seen));
    const r = await h.tick();
    expect(seen[0]).toMatchObject({ direction: 'BUY', amountInRaw: '25000000', thresholdBps: 15, gasBps: 5 });
    expect(lastEvent(h, 'MODEL').data).toMatchObject({ action: 'SKIP', reasonCode: 'BOOK_THIN', reasonSummary: 'thin', model: 'fake' });
    expect(h.gaps('HOLD')[0]!.decision.reasonCode).toBe('MODEL_SKIP');
    expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'MODEL_SKIP' });
    expect(h.risk.requests).toHaveLength(0);
  });

  it('SHRINK: the smaller amount is re-quoted and signed', async () => {
    const h = await make(withModel(async () => review({ action: 'SHRINK', sizeFractionBps: 5_000, reasonCode: 'EDGE_MARGINAL' })));
    await h.tick();
    expect(h.risk.requests[0]).toMatchObject({ amountInRaw: '12500000', referenceAmountOutRaw: (BUY_OUT / 2n).toString() });
    expect(lastEvent(h, 'PAPER_FILL').data.amountInRaw).toBe('12500000');
  });

  it('SHRINK below the minimum trade holds MODEL_SHRINK_TOO_SMALL', async () => {
    const h = await make(withModel(async () => review({ action: 'SHRINK', sizeFractionBps: 1, reasonCode: 'BOOK_THIN' })));
    const r = await h.tick();
    expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'MODEL_SHRINK_TOO_SMALL' });
    expect(h.risk.requests).toHaveLength(0);
  });

  it('UNAVAILABLE, a throwing model and a malformed answer all hold MODEL_UNAVAILABLE', async () => {
    for (const fn of [
      async () => review({ action: 'UNAVAILABLE' }),
      async (): Promise<ModelReview> => {
        throw Error('socket hang up');
      },
      async () => ({ action: 'CONFIRM', sizeFractionBps: 5_000, reasonCode: 'EDGE_CLEAR', reasonSummary: '', model: 'm', latencyMs: 1 }) as ModelReview,
    ]) {
      const h = await make(withModel(fn));
      const r = await h.tick();
      expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'MODEL_UNAVAILABLE' });
      expect(lastEvent(h, 'MODEL').data.action).toBe('UNAVAILABLE');
      expect(h.risk.requests).toHaveLength(0);
    }
  });

  it('CONFIRM trades the full candidate', async () => {
    const h = await make(withModel(async () => review({ action: 'CONFIRM' })));
    expect((await h.tick()).decision?.kind).toBe('TRADE');
    expect(h.risk.requests[0]!.amountInRaw).toBe('25000000');
  });
});

describe('DEMO_TRADE', () => {
  it('only on EDGE_BELOW_MINIMUM: a 5 USDT DEMO is signed and filled, and the file is consumed', async () => {
    const h = await make();
    h.chain.buyPriceWad = wad('0.0809');
    h.files.demo = true;
    const r = await h.tick();
    expect(h.gaps('HOLD')[0]!.decision.reasonCode).toBe('EDGE_BELOW_MINIMUM');
    const ref = (5_000_000n * 10n ** 30n) / wad('0.0809');
    expect(h.risk.requests).toEqual([expect.objectContaining({ kind: 'DEMO', direction: 'BUY', amountInRaw: '5000000', referenceAmountOutRaw: ref.toString(), requestedMinOutRaw: ((ref * 9_900n) / 10_000n).toString() })]);
    expect(lastEvent(h, 'PAPER_FILL').data).toMatchObject({ kind: 'DEMO', amountInRaw: '5000000' });
    expect(r.decision).toMatchObject({ kind: 'TRADE' });
    expect(h.files).toMatchObject({ demo: false, consumed: 1 });
  });

  it('never replaces an organic trade or rides on another hold reason', async () => {
    const h = await make({ tweak: oneSample });
    h.files.demo = true;
    await h.tick(); // organic BUY
    expect(h.risk.requests.map((q) => q.kind)).toEqual(['GAP']);
    expect(h.files.consumed).toBe(0);
    const r = await h.tick(); // COOLDOWN
    expect(r.decision?.reason).toBe('COOLDOWN');
    expect(h.risk.requests).toHaveLength(1);
    expect(h.files).toMatchObject({ demo: true, consumed: 0 });
  });

  it('a refusal still consumes it (the risk process answered); an unreachable one does not', async () => {
    const h = await make();
    h.chain.buyPriceWad = wad('0.0809');
    h.files.demo = true;
    h.risk.throwOnSign = Error('ECONNREFUSED');
    await h.tick();
    expect(h.files).toMatchObject({ demo: true, consumed: 0 });
    h.risk.throwOnSign = null;
    h.risk.refuse = { reason: 'DEMO_NOT_AUTHORIZED', record: 'NONE' };
    const r = await h.tick();
    expect(r.decision).toMatchObject({ kind: 'REFUSED', reason: 'DEMO_NOT_AUTHORIZED' });
    expect(h.files).toMatchObject({ demo: false, consumed: 1 });
  });
});

describe('exits', () => {
  const reduceOnly: HarnessOptions['persist'] = (p, cfg, nowSec) => ({
    ...p,
    virtual: { ...newVirtualSession(cfg, nowSec), status: 'REDUCE_ONLY', riskRaw: (2_000n * WHSK).toString() },
  });

  it('REDUCE_ONLY signs a deterministic EXIT capped by the exit limit, even while the owner paused new trades', async () => {
    const h = await make({ persist: reduceOnly });
    h.files.overlay = overlay({ paused: true });
    const r = await h.tick();
    const out = (1_500n * WHSK * wad('0.0795')) / 10n ** 30n;
    expect(h.risk.requests[0]).toMatchObject({ kind: 'EXIT', direction: 'SELL', amountInRaw: (1_500n * WHSK).toString(), referenceAmountOutRaw: out.toString() });
    expect(r.decision).toMatchObject({ kind: 'EXIT', direction: 'SELL' });
    expect(h.persist.get().virtual).toMatchObject({ riskRaw: (500n * WHSK).toString(), quoteRaw: (75_000_000n + out).toString(), lastTradeAt: 0 });
    expect(r.state.agent.state).toBe('REDUCE_ONLY');

    // The exit interval is 10 s: the next tick sells the rest.
    await h.tick();
    expect(h.risk.requests[1]).toMatchObject({ kind: 'EXIT', amountInRaw: (500n * WHSK).toString() });
    expect(h.persist.get().virtual?.riskRaw).toBe('0');
  });

  it('inside the exit interval it holds EXIT_COOLDOWN', async () => {
    const h = await make({ persist: reduceOnly });
    await h.tick();
    const r = await h.tick(2); // 4 s later
    expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'EXIT_COOLDOWN' });
  });
});

describe('anchoring', () => {
  it('every N records an ANCHOR event (paper in PAPER_VIRTUAL) commits to the head at that record', async () => {
    const h = await make({ tweak: (c) => ({ ...c, anchoring: { everyRecords: 3, onTrade: true } }) });
    h.chain.buyPriceWad = wad('0.0809');
    await h.tick();
    await h.tick();
    expect(h.events('ANCHOR')).toHaveLength(0);
    const r = await h.tick();
    const anchor = lastEvent(h, 'ANCHOR');
    const anchored = h.records()[2]!;
    expect(anchor.data).toEqual({ reason: 'SCHEDULED', seq: 2, head: recordHash(anchored), paper: true });
    expect(r.state.evidence.lastAnchor).toEqual({ seq: 2, head: recordHash(anchored), txHash: null, blockNumber: null, atMs: anchor.atMs, paper: true });
    expect(h.persist.get()).toMatchObject({ recordsSinceAnchor: 1, lastAnchor: { seq: 2, paper: true } });
    expect(r.state.recentDecisions[0]).toMatchObject({ kind: 'ANCHOR', reason: 'SCHEDULED', paper: true });
    expect(r.state.counters.anchors).toBe(1);
    await h.tick();
    expect(h.events('ANCHOR')).toHaveLength(1);
    await h.tick();
    expect(lastEvent(h, 'ANCHOR').data).toMatchObject({ seq: 5 });
  });

  it('after each trade an ANCHOR (reason TRADE) commits to the fill', async () => {
    const h = await make({ tweak: oneSample });
    await h.tick();
    const fill = lastEvent(h, 'PAPER_FILL');
    expect(lastEvent(h, 'ANCHOR').data).toEqual({ reason: 'TRADE', seq: fill.seq, head: recordHash(fill), paper: true });
  });
});

describe('the published LiveState', () => {
  it('matches the contract: mode, edges, position, limits base and effective, decisions newest first', async () => {
    const h = await make({ tweak: oneSample });
    await h.tick(); // BUY fill
    const r = await h.tick(); // COOLDOWN, holding WHSK
    const s = r.state;

    expect(h.states[h.states.length - 1]).toEqual(s);
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
    // Same shape as the sample the console was built against.
    const keys = (o: object) => Object.keys(o).sort();
    expect(keys(s)).toEqual(keys(sample));
    expect(keys(s.agent)).toEqual(keys(sample.agent));
    expect(keys(s.market)).toEqual(keys(sample.market));
    expect(keys(s.market.exchange!)).toEqual(keys(sample.market.exchange!));
    expect(keys(s.market.pool!)).toEqual(keys(sample.market.pool!));
    expect(keys(s.position!)).toEqual(keys(sample.position!));
    expect(keys(s.limits!)).toEqual(keys(sample.limits!));
    expect(keys(s.evidence)).toEqual(keys(sample.evidence));

    expect(s).toMatchObject({ schema: 'basis-live-state/1', mode: 'PAPER_VIRTUAL', chainId: 177, guard: null, anchor: null });
    expect(s.agent).toMatchObject({ state: 'RUNNING', lastError: null, strategySigner: h.strategy.address, riskSigner: h.risk.account.address, relayer: null, riskService: 'UP', keys: 'EPHEMERAL', loopIntervalMs: 10_000 });
    expect(s.edges.map((e) => e.direction)).toEqual(['BUY', 'SELL']);
    expect(s.edges[0]).toMatchObject({ amountInRaw: '25000000', poolOutRaw: BUY_OUT.toString(), thresholdBps: 15, action: 'TRADE', reason: 'OK' });
    expect(s.edges[1]).toMatchObject({ direction: 'SELL', action: 'HOLD', reason: 'EDGE_BELOW_MINIMUM' });
    expect(s.position).toMatchObject({ quoteBalanceRaw: '50000000', riskBalanceRaw: BUY_OUT.toString(), virtual: true, unhedged: true });
    expect(s.position!.exchangeBidValueQuoteRaw).toBe(((BUY_OUT * wad('0.0810')) / 10n ** 30n).toString());
    expect(s.limits).toMatchObject({ source: 'VIRTUAL', policyVersion: '1', status: 'ACTIVE', sessionGrossBuyQuoteRaw: '25000000' });
    expect(s.limits!.base).toEqual(s.limits!.effective);
    expect(s.limits!.base).toMatchObject({ tradeSizeQuoteRaw: '25000000', minNetEdgeBps: 10, cooldownSec: 60, stopLossBps: 150, buysEnabled: true, paused: false });
    expect(s.market.gasPriceWei).toBe('500000000000');
    expect(s.market.pool?.blockNumber).toBe((h.chain.head - 1n).toString());
    expect(s.evidence).toMatchObject({ records: h.log.records, head: h.log.head });

    const seqs = s.recentDecisions.map((d) => d.seq);
    expect([...seqs].sort((a, b) => b - a)).toEqual(seqs);
    expect(s.lastDecision).toEqual(s.recentDecisions[0]);
    expect(s.recentDecisions.map((d) => d.kind)).toEqual(['HOLD', 'ANCHOR', 'TRADE']);
    expect(s.counters).toEqual({ ticks: 2, holds: 1, trades: 1, refusals: 0, reverts: 0, anchors: 1 });
    expect(r.decision).toEqual(s.lastDecision);
  });
});

describe('holds that come before a decision, and errors', () => {
  it('BLOCK_STALE when the block is older than maxBlockAgeSec, CLOCK_SKEW when it is ahead of the clock', async () => {
    const h = await make();
    h.clock.ms = h.chain.nowMs() + 40_000;
    expect((await strategyTick(h.deps)).decision).toMatchObject({ kind: 'HOLD', reason: 'BLOCK_STALE' });
    h.clock.ms = h.chain.nowMs() - 10_000;
    expect((await strategyTick(h.deps)).decision).toMatchObject({ kind: 'HOLD', reason: 'CLOCK_SKEW' });
    expect(lastEvent(h, 'HOLD').block).not.toBeNull();
  });

  it('an exchange refusal holds with its reason; the pool is still shown', async () => {
    const h = await make();
    h.book.status = 429;
    const r = await h.tick();
    expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'EXCHANGE_RATE_LIMITED' });
    expect(r.state.market.exchange).toBeNull();
    expect(r.state.market.pool).not.toBeNull();
  });

  it('a chain read failure holds with a reason; the pool quote failing is VALUATION_UNAVAILABLE when holding WHSK', async () => {
    const h = await make({ tweak: oneSample });
    await h.tick();
    h.chain.quoteFails = true;
    const r = await h.tick();
    expect(r.decision).toMatchObject({ kind: 'HOLD', reason: 'VALUATION_UNAVAILABLE' });
    expect(r.state.position).toBeNull();
  });

  it('an unexpected error becomes an ERROR event and a state with lastError; the tick does not throw', async () => {
    const h = await make();
    h.files.killThrows = true;
    const r = await h.tick();
    expect(lastEvent(h, 'ERROR').data).toMatchObject({ reason: 'UNEXPECTED_ERROR' });
    expect(r.state.agent.lastError).toBe('UNEXPECTED_ERROR');
    expect(r.decision).toBeNull();
    expect(h.states).toHaveLength(1);
    expect(r.state.counters.ticks).toBe(1);
  });
});

describe('LIVE with a fake chain', () => {
  const live = { mode: 'LIVE' as const, tweak: oneSample };

  it('simulates, sends with the write-ahead record saved before broadcast, and records TX_MINED with the decoded trade', async () => {
    const h = await make(live);
    h.chain.latestNonce = 7;
    h.chain.pendingNonce = 7;
    const atSend: Array<{ raw: Hex; pending: unknown }> = [];
    h.chain.onSend = (raw) => atSend.push({ raw, pending: structuredClone(h.persist.get().pending) });

    const r = await h.tick();
    expect(h.chain.simulations).toBe(1);
    const [execRaw, anchorRaw] = h.chain.sent;
    // Write-ahead: the pending record with this exact hash and raw tx existed before the node saw it.
    expect(atSend[0]!.pending).toMatchObject({ kind: 'EXECUTE', txHash: keccak256(execRaw!), rawTx: execRaw, nonce: 7 });
    const execTx = parseTransaction(execRaw!);
    expect(execTx).toMatchObject({ nonce: 7, chainId: 177 });
    expect(getAddress(execTx.to!)).toBe(GUARD);

    const sign = h.gaps('SIGN')[0]!;
    const sent = h.events('TX_SENT');
    expect(sent[0]!.data).toMatchObject({ kind: 'GAP', evidenceSeq: sign.seq, txHash: keccak256(execRaw!), nonce: 7, rawTx: execRaw });
    const mined = lastEvent(h, 'TX_MINED');
    expect(mined.data).toMatchObject({
      kind: 'GAP',
      evidenceSeq: sign.seq,
      evidenceHash: recordHash(sign),
      direction: 'BUY',
      amountInRaw: '25000000',
      amountOutRaw: BUY_OUT.toString(),
      strategySigner: h.strategy.address,
      riskSigner: h.risk.account.address,
      sessionId: '5',
      policyVersion: 2,
      intentNonce: '9',
      tradeEvent: 'OK',
      txHash: keccak256(execRaw!),
    });
    expect(r.decision).toMatchObject({ kind: 'TRADE', seq: sign.seq, txHash: keccak256(execRaw!), paper: false, amountOutRaw: BUY_OUT.toString() });

    // Then the anchor commit after the trade, on the next nonce, recorded once mined; it commits to the TX_MINED record.
    const anchorTx = parseTransaction(anchorRaw!);
    expect(anchorTx.nonce).toBe(8);
    expect(getAddress(anchorTx.to!)).toBe(ANCHOR);
    const anchor = lastEvent(h, 'ANCHOR');
    expect(anchor.data).toMatchObject({ reason: 'TRADE', paper: false, txHash: keccak256(anchorRaw!), seq: mined.seq, head: recordHash(mined) });
    expect(r.state.evidence.lastAnchor).toMatchObject({ paper: false, txHash: keccak256(anchorRaw!) });
    expect(h.persist.get()).toMatchObject({ pending: null, relayerNonce: 9 });
    expect(r.state.counters).toMatchObject({ trades: 1, anchors: 1, reverts: 0 });
    expect(r.state.agent).toMatchObject({ relayer: h.relayerAccount.address, keys: 'CONFIGURED' });
    expect(r.state.mode).toBe('LIVE');
    expect(getAddress(r.state.guard!)).toBe(GUARD);
    expect(logIsValid(h).ok).toBe(true);
  });

  it('a failed simulation records TX_REVERTED (simulated) and sends nothing', async () => {
    const h = await make(live);
    h.chain.executeRevert = 'InvalidIntent';
    const r = await h.tick();
    expect(lastEvent(h, 'TX_REVERTED').data).toMatchObject({ simulated: true, reason: 'InvalidIntent', kind: 'GAP', direction: 'BUY' });
    expect(h.chain.sent).toHaveLength(0);
    expect(r.decision).toMatchObject({ kind: 'TX_FAILED', reason: 'InvalidIntent', paper: false });
    expect(h.relayer!.busy).toBe(false);
    expect(r.state.counters.reverts).toBe(1);
  });

  it('a send refused before signing (base fee above the cap) leaves nothing pending', async () => {
    const h = await make(live);
    h.chain.baseFeeWei = 3_000_000_000_000n;
    const r = await h.tick();
    expect(lastEvent(h, 'TX_DROPPED').data).toMatchObject({ reason: 'NOT_SENT:TX_BASE_FEE_ABOVE_CAP' });
    expect(h.events('TX_SENT')).toHaveLength(0);
    expect(h.persist.get().pending).toBeNull();
    expect(r.decision?.kind).toBe('TX_FAILED');
  });
});

describe('PAPER_ONCHAIN', () => {
  it('reads the guard, records an unminable paper fill, and commits anchors on-chain when an anchor and relayer are set', async () => {
    const h = await make({ mode: 'PAPER_ONCHAIN', tweak: oneSample });
    const r = await h.tick();
    const fill = lastEvent(h, 'PAPER_FILL');
    const sign = h.gaps('SIGN')[0]!;
    expect(fill.data).toMatchObject({ kind: 'GAP', intentNonce: '9', deadline: String(sign.block.timestamp), paper: true });
    expect(r.decision).toMatchObject({ kind: 'TRADE', paper: true });
    // Only the anchor commit is sent: the trade itself never is.
    expect(h.chain.sent).toHaveLength(1);
    expect(getAddress(parseTransaction(h.chain.sent[0]!).to!)).toBe(ANCHOR);
    expect(lastEvent(h, 'ANCHOR').data).toMatchObject({ paper: false });
    expect(r.state.limits?.source).toBe('ONCHAIN');
  });

  it('without an anchor address the anchors are paper events', async () => {
    const h = await make({ mode: 'PAPER_ONCHAIN', tweak: (c) => ({ ...oneSample(c), anchor: null }) });
    await h.tick();
    expect(h.chain.sent).toHaveLength(0);
    expect(lastEvent(h, 'ANCHOR').data).toMatchObject({ paper: true });
  });
});
