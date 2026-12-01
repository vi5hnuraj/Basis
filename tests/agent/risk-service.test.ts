import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { loadConfig, strategyPolicyHash, type AgentConfig } from '../../apps/agent/src/config.js';
import { DEMO_MAX_QUOTE_RAW, buildRiskApp, handleSign, type RiskDeps, type SignRequest, type SignResponse } from '../../apps/agent/src/risk-service.js';
import { newVirtualSession, withVirtualStatus } from '../../apps/agent/src/session-view.js';
import type { VirtualSession } from '../../apps/agent/src/state.js';
import { PAPER_GUARD, intentDigest, intentFromJson, recoverIntentSigner } from '../../packages/chain/src/intent.js';
import { HSK } from '../../packages/chain/src/pool.js';
import { GENESIS, recomputeEdge, recordHash, type AgentEvent } from '../../packages/evidence/src/index.js';
import { evaluateEdge } from '../../packages/strategy/src/edge.js';
import {
  ANCHOR,
  BLOCK_N,
  E18,
  E30,
  FakeChain,
  FakeFeed,
  GUARD,
  NOW_MS,
  NOW_SEC,
  addr,
  blockHashOf,
  feedOk,
  feedSample,
  guardValues,
  hash32,
  tempJournal,
  wad,
  type TempDir,
} from './risk-fakes.js';

const paperCfg: AgentConfig = loadConfig(null, { BASIS_MODE: 'PAPER_VIRTUAL' });
const account = privateKeyToAccount(generatePrivateKey());
// The risk process's own read of the book: spread 24 bps, mid 0.0811.
const BID = '0.0810';
const ASK = '0.0812';
const SLOT = { seq: 7, prev: hash32('5e') };

let t: TempDir;
beforeEach(async () => {
  t = await tempJournal();
});
afterEach(async () => {
  await t.cleanup();
});

function setup(o: { cfg?: AgentConfig; chain?: FakeChain; feed?: FakeFeed; virtual?: VirtualSession | null; killed?: boolean; demo?: boolean } = {}) {
  const cfg = o.cfg ?? paperCfg;
  const chain = o.chain ?? new FakeChain();
  const feed = o.feed ?? new FakeFeed(feedOk(feedSample({ bid: BID, ask: ASK })));
  const virtual = o.virtual === undefined ? newVirtualSession(cfg, NOW_SEC - 3600) : o.virtual;
  const deps: RiskDeps = {
    cfg,
    account,
    client: chain.client(),
    feed,
    readVirtual: async () => virtual,
    files: { killed: async () => o.killed ?? false, demoAuthorized: async () => o.demo ?? false },
    nowMs: () => NOW_MS,
    journal: t.journal,
  };
  return { cfg, chain, feed, deps };
}

/** What the strategy sends: its slot, its block N, its exchange view, and the pool's reference quote at N. */
function request(chain: FakeChain, over: Partial<SignRequest> = {}): SignRequest {
  const direction = over.direction ?? 'BUY';
  const amountInRaw = over.amountInRaw ?? '25000000';
  return {
    kind: 'GAP',
    mode: 'PAPER_VIRTUAL',
    direction,
    amountInRaw,
    referenceAmountOutRaw: chain.quoteOut(direction, BigInt(amountInRaw)).toString(),
    requestedMinOutRaw: '0',
    block: { number: BLOCK_N.toString(), hash: blockHashOf(BLOCK_N) },
    exchange: { bidWad: wad(BID).toString(), askWad: wad(ASK).toString(), fetchedAtMs: NOW_MS - 900 },
    slot: SLOT,
    ...over,
  };
}

const ok = (r: SignResponse) => {
  if (!r.ok) throw Error(`expected a signature, got ${r.reason}`);
  return r;
};
const no = (r: SignResponse) => {
  if (r.ok) throw Error('expected a refusal');
  return r;
};
const NO_EVIDENCE = { evidence: null, evidenceHash: null };
const journal = () => (t.journal.tail(100) as AgentEvent[]).reverse();

/** A REFUSE record built at the strategy's slot that recomputes and hashes to what the response says. */
function expectRefuseRecord(r: SignResponse & { ok: false }, reason: string) {
  expect(r.evidence).not.toBeNull();
  expect(r.evidence).toMatchObject({ seq: SLOT.seq, prev: SLOT.prev, decision: { action: 'REFUSE', reasonCode: reason } });
  expect(recordHash(r.evidence!)).toBe(r.evidenceHash);
  expect(recomputeEdge(r.evidence!)).toEqual({ ok: true, mismatches: [] });
}

describe('handleSign: a GAP trade in PAPER_VIRTUAL', () => {
  it('signs a BUY with a positive edge: the record recomputes, the hashes agree, the signature recovers to the risk key', async () => {
    const { chain, deps } = setup();
    const req = request(chain);
    const r = ok(await handleSign(req, deps));

    expect(recordHash(r.evidence)).toBe(r.evidenceHash);
    expect(r.intent.evidenceHash).toBe(r.evidenceHash);
    expect(recomputeEdge(r.evidence)).toEqual({ ok: true, mismatches: [] });
    expect(r.evidence).toMatchObject({
      schema: 'basis-gap-evidence/1',
      seq: SLOT.seq,
      prev: SLOT.prev,
      chainId: 177,
      block: { number: BLOCK_N.toString(), hash: blockHashOf(BLOCK_N), timestamp: NOW_SEC - 2 },
      pool: { address: HSK.pool, fee: 3000 },
      gasPriceWei: chain.gasPriceWei.toString(),
      exchange: { venue: 'HASHKEY_GLOBAL', bidWad: wad(BID).toString(), askWad: wad(ASK).toString(), bidQty: '1000' },
      quote: { direction: 'BUY', amountInRaw: '25000000', poolOutRaw: req.referenceAmountOutRaw, quoter: HSK.quoter },
      params: { minNetEdgeBps: paperCfg.gap.minNetEdgeBps, safetyBufferBps: paperCfg.gap.safetyBufferBps, maxQuoteSlippageBps: 100, gasUnits: '290000' },
      decision: { action: 'SIGN', reasonCode: 'OK' },
    });
    expect(r.evidence.result?.action).toBe('TRADE');
    // The exchange body is kept as received.
    expect(r.evidence.exchange.raw).toEqual([expect.objectContaining({ s: 'HSKUSDT', b: BID, a: ASK })]);

    const intent = intentFromJson(r.intent);
    expect(r.riskSigner).toBe(account.address);
    expect(await recoverIntentSigner(PAPER_GUARD, intent, r.riskSignature)).toBe(account.address);
    expect(intent).toMatchObject({
      sessionId: 0n,
      policyVersion: 1,
      strategyPolicyHash: strategyPolicyHash(paperCfg),
      intentNonce: 0n,
      direction: 0,
      amountInRaw: 25_000_000n,
      referenceAmountOutRaw: BigInt(req.referenceAmountOutRaw),
      quoteBlockNumber: BLOCK_N,
      quoteBlockHash: blockHashOf(BLOCK_N),
    });

    // The floor is the risk process's own: the edge model on its own book, gas and the policy's slippage bound.
    const edge = evaluateEdge({
      direction: 'BUY',
      amountInRaw: 25_000_000n,
      poolOutRaw: BigInt(req.referenceAmountOutRaw),
      exchange: { bidWad: wad(BID), askWad: wad(ASK) },
      gasPriceWei: chain.gasPriceWei,
      params: { minNetEdgeBps: paperCfg.gap.minNetEdgeBps, safetyBufferBps: paperCfg.gap.safetyBufferBps, maxQuoteSlippageBps: 100 },
    });
    expect(edge.action).toBe('TRADE');
    expect(intent.amountOutMinimumRaw).toBe(edge.minOutRaw);
    expect(r.evidence.result?.minOutRaw).toBe(edge.minOutRaw!.toString());
  });

  it("a paper intent's deadline is quoteObservedAt, block N's own timestamp, so no later block can mine it", async () => {
    const { chain, deps } = setup();
    const intent = intentFromJson(ok(await handleSign(request(chain), deps)).intent);
    expect(intent.quoteObservedAt).toBe(BigInt(NOW_SEC - 2));
    expect(intent.deadline).toBe(intent.quoteObservedAt);
  });

  it('the strategy may raise the floor, never lower it, and never above the reference', async () => {
    const { chain, deps } = setup();
    const req = request(chain);
    const floor = intentFromJson(ok(await handleSign(req, deps)).intent).amountOutMinimumRaw;
    const higher = (floor + 1_000n).toString();
    expect(ok(await handleSign({ ...req, requestedMinOutRaw: higher }, deps)).intent.amountOutMinimumRaw).toBe(higher);
    expect(ok(await handleSign({ ...req, requestedMinOutRaw: '1' }, deps)).intent.amountOutMinimumRaw).toBe(floor.toString());
    const above = (BigInt(req.referenceAmountOutRaw) + 1n).toString();
    expect(no(await handleSign({ ...req, requestedMinOutRaw: above }, deps)).reason).toBe('FLOOR_ABOVE_QUOTE');
  });

  it('accepts a block hash in upper case (compared lowercased)', async () => {
    const { chain, deps } = setup();
    const upper = `0x${blockHashOf(BLOCK_N).slice(2).toUpperCase()}` as const;
    ok(await handleSign(request(chain, { block: { number: BLOCK_N.toString(), hash: upper } }), deps));
  });

  describe('SELL', () => {
    // The pool pays 0.0825 for WHSK the exchange asks 0.0812 for; buying on the pool (0.0830) has no edge.
    const richPool = () => {
      const chain = new FakeChain();
      chain.buyPriceWad = wad('0.0830');
      chain.sellPriceWad = wad('0.0825');
      chain.poolPriceWad = wad('0.0815');
      return chain;
    };
    const holding = (whsk: bigint) => ({ ...newVirtualSession(paperCfg, NOW_SEC - 3600), riskRaw: (whsk * E18).toString() });

    it('signs a SELL of held WHSK with direction 1', async () => {
      const chain = richPool();
      const { deps } = setup({ chain, virtual: holding(300n) });
      const r = ok(await handleSign(request(chain, { direction: 'SELL', amountInRaw: (300n * E18).toString() }), deps));
      expect(intentFromJson(r.intent).direction).toBe(1);
      expect(r.evidence).toMatchObject({ quote: { direction: 'SELL' }, decision: { action: 'SIGN', reasonCode: 'OK' } });
    });

    it('a full-size SELL the strategy sized at its own, slightly lower mid is still signed; a larger one is refused', async () => {
      const chain = richPool();
      const { deps } = setup({ chain, virtual: holding(1_400n) });
      // The strategy saw the book 10 bps lower (inside the 30 bps divergence band): 25 USDT is a little more WHSK there.
      const theirs = { bidWad: wad('0.08092'), askWad: wad('0.08112') };
      const amount = (25_000_000n * E30) / ((theirs.bidWad + theirs.askWad) / 2n);
      expect(amount > (25_000_000n * E30) / ((wad(BID) + wad(ASK)) / 2n)).toBe(true);
      const exchange = { bidWad: theirs.bidWad.toString(), askWad: theirs.askWad.toString(), fetchedAtMs: NOW_MS - 900 };
      ok(await handleSign(request(chain, { direction: 'SELL', amountInRaw: amount.toString(), exchange }), deps));
      const big = request(chain, { direction: 'SELL', amountInRaw: (320n * E18).toString() });
      expect(no(await handleSign(big, deps)).reason).toBe('CANDIDATE_EXCEEDS_LIMITS');
    });
  });
});

describe('handleSign: refusals, in the order of the checks', () => {
  it('REQUEST_INVALID for a malformed request: no evidence, nothing read', async () => {
    const { chain, feed, deps } = setup();
    const good = request(chain);
    const { slot: _slot, ...noSlot } = good;
    const bad: unknown[] = [
      null,
      'GAP',
      [],
      noSlot,
      { ...good, extra: true },
      { ...good, kind: 'SWAP' },
      { ...good, amountInRaw: '25.5' },
      { ...good, amountInRaw: '0' },
      { ...good, amountInRaw: 25_000_000 },
      { ...good, referenceAmountOutRaw: '01' },
      { ...good, block: { number: '1', hash: '0x12' } },
      { ...good, exchange: { ...good.exchange, bidWad: '0' } },
      { ...good, slot: { seq: -1, prev: GENESIS } },
      { ...good, slot: { seq: 1.5, prev: GENESIS } },
    ];
    for (const b of bad) expect(await handleSign(b, deps), JSON.stringify(b)).toEqual({ ok: false, reason: 'REQUEST_INVALID', ...NO_EVIDENCE });
    expect(chain.reads).toEqual([]);
    expect(feed.calls).toBe(0);
  });

  it('MODE_MISMATCH when the request names another mode', async () => {
    const { chain, deps } = setup();
    expect(await handleSign(request(chain, { mode: 'LIVE' }), deps)).toEqual({ ok: false, reason: 'MODE_MISMATCH', ...NO_EVIDENCE });
  });

  it('KILL_SWITCH: with the KILL file only EXIT goes on, and nothing is read for the others', async () => {
    const { chain, feed, deps } = setup({ killed: true });
    for (const kind of ['GAP', 'DEMO', 'PROBE'] as const) {
      expect(await handleSign(request(chain, { kind }), deps)).toEqual({ ok: false, reason: 'KILL_SWITCH', ...NO_EVIDENCE });
    }
    expect(chain.reads).toEqual([]);
    expect(feed.calls).toBe(0);
  });

  it('NOT_IMPLEMENTED for PROBE, before any read', async () => {
    const { chain, feed, deps } = setup();
    expect(await handleSign(request(chain, { kind: 'PROBE' }), deps)).toEqual({ ok: false, reason: 'NOT_IMPLEMENTED', ...NO_EVIDENCE });
    expect(feed.calls).toBe(0);
  });

  it('BLOCK_UNKNOWN, BLOCK_HASH_MISMATCH and BLOCK_TOO_OLD, from its own RPC, before the exchange is asked', async () => {
    const { chain, feed, deps } = setup();
    const unknown = request(chain, { block: { number: (BLOCK_N + 9n).toString(), hash: blockHashOf(BLOCK_N + 9n) } });
    expect(await handleSign(unknown, deps)).toEqual({ ok: false, reason: 'BLOCK_UNKNOWN', ...NO_EVIDENCE });
    const forged = request(chain, { block: { number: BLOCK_N.toString(), hash: hash32('ee') } });
    expect(await handleSign(forged, deps)).toEqual({ ok: false, reason: 'BLOCK_HASH_MISMATCH', ...NO_EVIDENCE });
    chain.head = BLOCK_N + 4n; // cfg.risk.maxBlockDistance is 3
    expect(await handleSign(request(chain), deps)).toEqual({ ok: false, reason: 'BLOCK_TOO_OLD', ...NO_EVIDENCE });
    expect(feed.calls).toBe(0);
    chain.head = BLOCK_N + 3n;
    ok(await handleSign(request(chain), deps));
  });

  it('VIRTUAL_SESSION_MISSING when the strategy has no virtual session yet', async () => {
    const { chain, deps } = setup({ virtual: null });
    expect(await handleSign(request(chain), deps)).toEqual({ ok: false, reason: 'VIRTUAL_SESSION_MISSING', ...NO_EVIDENCE });
  });

  it("passes its own feed's refusal through (no exchange data, so no record)", async () => {
    const feed = new FakeFeed({ ok: false, reason: 'EXCHANGE_RATE_LIMITED', detail: 'EXCHANGE_HTTP_429', retryAtMs: NOW_MS + 5_000 });
    const { chain, deps } = setup({ feed });
    expect(await handleSign(request(chain), deps)).toEqual({ ok: false, reason: 'EXCHANGE_RATE_LIMITED', ...NO_EVIDENCE });
    expect(journal().at(-1)).toMatchObject({ kind: 'REFUSED', data: { reason: 'EXCHANGE_RATE_LIMITED', detail: 'EXCHANGE_HTTP_429' } });
  });

  it('DEPTH_EXCEEDED when the BUY is larger than the bid it is measured against (times depthCapBps), with a REFUSE record', async () => {
    // 100 HSK at 0.0810 is 8.1 USDT of bid for a 25 USDT BUY.
    const thin = new FakeFeed(feedOk(feedSample({ bid: BID, ask: ASK, bidQty: '100' })));
    const a = setup({ feed: thin });
    const r = no(await handleSign(request(a.chain), a.deps));
    expect(r.reason).toBe('DEPTH_EXCEEDED');
    expectRefuseRecord(r, 'DEPTH_EXCEEDED');
    // 500 HSK is 40.5 USDT; with depthCapBps 5000 only 20.25 of it may be used.
    const half: AgentConfig = { ...paperCfg, sizing: { ...paperCfg.sizing, depthCapBps: 5_000 } };
    const b = setup({ cfg: half, feed: new FakeFeed(feedOk(feedSample({ bid: BID, ask: ASK, bidQty: '500' }))) });
    expect(no(await handleSign(request(b.chain), b.deps)).reason).toBe('DEPTH_EXCEEDED');
  });

  it('EXCHANGE_MOVED when its own book is more than maxExchangeDivergenceBps from the strategy’s', async () => {
    const { chain, deps } = setup();
    const stale = { bidWad: wad('0.0800').toString(), askWad: wad('0.0802').toString(), fetchedAtMs: NOW_MS - 900 };
    const r = no(await handleSign(request(chain, { exchange: stale }), deps));
    expect(r.reason).toBe('EXCHANGE_MOVED');
    expectRefuseRecord(r, 'EXCHANGE_MOVED');
  });

  it('EXCHANGE_OFF_REFERENCE when the book mid is outside crossCheckBandBps of the pool marginal price', async () => {
    const chain = new FakeChain();
    chain.poolPriceWad = wad('0.0790'); // mid 0.0811 is 265 bps above it, band 150
    const { deps } = setup({ chain });
    const r = no(await handleSign(request(chain), deps));
    expect(r.reason).toBe('EXCHANGE_OFF_REFERENCE');
    expectRefuseRecord(r, 'EXCHANGE_OFF_REFERENCE');
  });

  it('REFERENCE_QUOTE_MISMATCH when its own quote at N differs from the reference by one unit', async () => {
    const { chain, deps } = setup();
    const req = request(chain);
    const r = no(await handleSign({ ...req, referenceAmountOutRaw: (BigInt(req.referenceAmountOutRaw) + 1n).toString() }, deps));
    expect(r.reason).toBe('REFERENCE_QUOTE_MISMATCH');
    // The record holds this process's own quote, not the strategy's.
    expect(r.evidence?.quote.poolOutRaw).toBe(req.referenceAmountOutRaw);
    expectRefuseRecord(r, 'REFERENCE_QUOTE_MISMATCH');
  });

  it('EDGE_BELOW_MINIMUM when its own numbers show no edge; the record says so', async () => {
    const chain = new FakeChain();
    chain.buyPriceWad = wad('0.0809'); // about 12 bps under the bid: less than gas, buffer and minimum
    const { deps } = setup({ chain });
    const r = no(await handleSign(request(chain), deps));
    expect(r.reason).toBe('EDGE_BELOW_MINIMUM');
    expectRefuseRecord(r, 'EDGE_BELOW_MINIMUM');
    expect(r.evidence?.result).toMatchObject({ action: 'HOLD', reason: 'EDGE_BELOW_MINIMUM', minOutRaw: null });
  });

  it('never throws: an unexpected error answers RISK_INTERNAL_ERROR and is journaled as ERROR', async () => {
    // An exchange body that is not JSON (a bigint) cannot be hashed into a record.
    const feed = new FakeFeed(feedOk(feedSample({ bid: BID, ask: ASK, raw: [1n] })));
    const { chain, deps } = setup({ feed });
    expect(await handleSign(request(chain), deps)).toEqual({ ok: false, reason: 'RISK_INTERNAL_ERROR', ...NO_EVIDENCE });
    expect(journal().at(-1)).toMatchObject({ kind: 'ERROR', data: { reason: 'RISK_INTERNAL_ERROR' } });
    // A throwing dependency is a refusal with its reason, not a crash.
    const broken = setup();
    broken.deps.readVirtual = async () => {
      throw Error('EACCES: agent.json');
    };
    expect(no(await handleSign(request(broken.chain), broken.deps)).reason).toBe('VIRTUAL_SESSION_UNREADABLE');
  });
});

describe('handleSign: EXIT', () => {
  const held = (status: VirtualSession['status']) => ({ ...withVirtualStatus(newVirtualSession(paperCfg, NOW_SEC - 3600), status), riskRaw: (300n * E18).toString() });
  const exit = (chain: FakeChain, over: Partial<SignRequest> = {}) => request(chain, { kind: 'EXIT', direction: 'SELL', amountInRaw: (300n * E18).toString(), ...over });

  it('signs a SELL in a REDUCE_ONLY session, even with the KILL file, at the exit floor', async () => {
    const { chain, deps } = setup({ virtual: held('REDUCE_ONLY'), killed: true });
    const req = exit(chain);
    const r = ok(await handleSign(req, deps));
    const intent = intentFromJson(r.intent);
    expect(intent).toMatchObject({ direction: 1, amountInRaw: 300n * E18 });
    // assessRisk's floor for exits: the guard's lower bound, reference x (10000 - maxQuoteSlippageBps) / 10000.
    expect(intent.amountOutMinimumRaw).toBe((BigInt(req.referenceAmountOutRaw) * 9_900n) / 10_000n);
    expect(r.evidence.decision).toEqual({ action: 'SIGN', reasonCode: 'EXIT' });
    expect(recomputeEdge(r.evidence).ok).toBe(true);
  });

  it('refuses an exit that is not a SELL, outside an exit session, above the holding, or against another quote', async () => {
    const reduce = setup({ virtual: held('REDUCE_ONLY') });
    expect(no(await handleSign(exit(reduce.chain, { direction: 'BUY', amountInRaw: '5000000' }), reduce.deps)).reason).toBe('EXIT_MUST_SELL');
    expect(no(await handleSign(exit(reduce.chain, { amountInRaw: (301n * E18).toString() }), reduce.deps)).reason).toBe('EXIT_EXCEEDS_LIMITS');
    expect(no(await handleSign(exit(reduce.chain, { referenceAmountOutRaw: '1' }), reduce.deps)).reason).toBe('REFERENCE_QUOTE_MISMATCH');
    const active = setup({ virtual: held('ACTIVE') });
    expect(no(await handleSign(exit(active.chain), active.deps)).reason).toBe('EXIT_NOT_ALLOWED');
  });
});

describe('handleSign: DEMO', () => {
  // The pool sits about 12 bps under the bid: no organic edge after gas and the buffer.
  const quiet = () => {
    const chain = new FakeChain();
    chain.buyPriceWad = wad('0.0809');
    return chain;
  };
  const demo = (chain: FakeChain, over: Partial<SignRequest> = {}) => request(chain, { kind: 'DEMO', amountInRaw: DEMO_MAX_QUOTE_RAW.toString(), ...over });

  it('signs a 5 USDT BUY at the guard floor when the owner asked for one and there is no organic edge', async () => {
    const chain = quiet();
    const { deps } = setup({ chain, demo: true });
    const req = demo(chain);
    const r = ok(await handleSign(req, deps));
    expect(r.evidence.decision).toEqual({ action: 'SIGN', reasonCode: 'DEMO_TRADE' });
    expect(intentFromJson(r.intent).amountOutMinimumRaw).toBe((BigInt(req.referenceAmountOutRaw) * 9_900n) / 10_000n);
    // Honest record: the demo trade has no edge.
    expect(r.evidence.result?.action).toBe('HOLD');
  });

  it('is refused without the DEMO_TRADE file, as a SELL, above 5 USDT, or while an organic trade exists', async () => {
    const off = setup({ chain: quiet() });
    expect(no(await handleSign(demo(off.chain), off.deps)).reason).toBe('DEMO_NOT_AUTHORIZED');
    const on = setup({ chain: quiet(), demo: true });
    expect(no(await handleSign(demo(on.chain, { direction: 'SELL', amountInRaw: (50n * E18).toString() }), on.deps)).reason).toBe('DEMO_BUY_ONLY');
    expect(no(await handleSign(demo(on.chain, { amountInRaw: '5000001' }), on.deps)).reason).toBe('DEMO_TOO_LARGE');
    // The default pool (0.0799) has a real edge: a demo never replaces it.
    const edge = setup({ demo: true });
    expect(no(await handleSign(demo(edge.chain), edge.deps)).reason).toBe('DEMO_ORGANIC_TRADE_AVAILABLE');
  });
});

describe('handleSign: the journal', () => {
  it('holds one SIGNED or REFUSED event per request: the request, the evidence hash, the intent digest and the reason', async () => {
    const { chain, deps } = setup();
    const req = request(chain);
    const s = ok(await handleSign(req, deps));
    const r = no(await handleSign({ ...req, referenceAmountOutRaw: '1' }, deps));
    const events = journal();
    expect(events.map((e) => e.kind)).toEqual(['SIGNED', 'REFUSED']);
    expect(events[0]).toMatchObject({
      chainId: 177,
      block: { number: BLOCK_N.toString(), hash: blockHashOf(BLOCK_N), timestamp: NOW_SEC - 2 },
      data: {
        kind: 'GAP',
        reason: 'OK',
        evidenceHash: s.evidenceHash,
        intentDigest: intentDigest(PAPER_GUARD, intentFromJson(s.intent)),
        intentNonce: '0',
        request: { ...req, block: { ...req.block }, exchange: { ...req.exchange }, slot: { ...req.slot } },
      },
    });
    expect(events[1]).toMatchObject({ data: { kind: 'GAP', reason: 'REFERENCE_QUOTE_MISMATCH', evidenceHash: r.evidenceHash, intentDigest: null } });
    // A malformed request is journaled without its body.
    await handleSign({ junk: 'x'.repeat(10) }, deps);
    expect(journal().at(-1)).toMatchObject({ kind: 'REFUSED', block: null, data: { request: null, reason: 'REQUEST_INVALID' } });
  });
});

describe('handleSign: on-chain modes', () => {
  function onchain(mode: 'LIVE' | 'PAPER_ONCHAIN', guard: Partial<Parameters<typeof guardValues>[0]> = {}) {
    const cfg: AgentConfig = { ...paperCfg, mode, guard: GUARD, anchor: ANCHOR };
    const chain = new FakeChain();
    chain.guard = guardValues({ riskSigner: account.address, policyHash: strategyPolicyHash(cfg), ...guard });
    return setup({ cfg, chain, virtual: null });
  }

  it('LIVE: deadline = quoteObservedAt + min(cfg.intent.ttlSec, policy maxIntentTtlSec); session fields are the guard’s', async () => {
    expect(paperCfg.intent.ttlSec).toBe(30);
    for (const [policyTtl, life] of [
      [20, 20n],
      [60, 30n],
    ] as const) {
      const { chain, deps } = onchain('LIVE', { maxIntentTtlSec: policyTtl });
      const r = ok(await handleSign(request(chain, { mode: 'LIVE' }), deps));
      const intent = intentFromJson(r.intent);
      expect(intent.quoteObservedAt).toBe(BigInt(NOW_SEC - 2));
      expect(intent.deadline - intent.quoteObservedAt).toBe(life);
      expect(intent).toMatchObject({ sessionId: 3n, policyVersion: 2, intentNonce: 7n, strategyPolicyHash: strategyPolicyHash(deps.cfg) });
      expect(await recoverIntentSigner(GUARD, intent, r.riskSignature)).toBe(account.address);
      expect(recordHash(r.evidence)).toBe(intent.evidenceHash);
    }
  });

  it('PAPER_ONCHAIN: the same guard reads, but the deadline is quoteObservedAt', async () => {
    const { chain, deps } = onchain('PAPER_ONCHAIN');
    const intent = intentFromJson(ok(await handleSign(request(chain, { mode: 'PAPER_ONCHAIN' }), deps)).intent);
    expect(intent.deadline).toBe(intent.quoteObservedAt);
    expect(intent.sessionId).toBe(3n);
  });

  it('refuses when the guard names another risk signer or another strategy policy hash', async () => {
    const other = onchain('LIVE', { riskSigner: addr('77') });
    expect(await handleSign(request(other.chain, { mode: 'LIVE' }), other.deps)).toEqual({ ok: false, reason: 'RISK_SIGNER_MISMATCH', ...NO_EVIDENCE });
    const drifted = onchain('LIVE', { policyHash: hash32('99') });
    expect(await handleSign(request(drifted.chain, { mode: 'LIVE' }), drifted.deps)).toEqual({ ok: false, reason: 'GUARD_POLICY_HASH_MISMATCH', ...NO_EVIDENCE });
  });

  it('a GAP request is refused once the guard is in REDUCE_ONLY', async () => {
    const { chain, deps } = onchain('LIVE', { status: 2 });
    expect(no(await handleSign(request(chain, { mode: 'LIVE' }), deps)).reason).toBe('SESSION_NOT_ACTIVE');
  });
});

describe('buildRiskApp', () => {
  it('POST /sign answers like handleSign and calls onSign; GET /health names the signer, the mode and the head', async () => {
    const { chain, deps } = setup();
    const seen: string[] = [];
    const app = buildRiskApp(deps, {
      onSign: (e) => {
        seen.push(e.response.ok ? `SIGNED ${e.intentDigest}` : `REFUSED ${e.response.reason}`);
      },
    });
    try {
      const res = await app.inject({ method: 'POST', url: '/sign', payload: request(chain) });
      expect(res.statusCode).toBe(200);
      const body = res.json() as SignResponse;
      const signed = ok(body);
      expect(recordHash(signed.evidence)).toBe(signed.evidenceHash);
      expect(seen).toEqual([`SIGNED ${intentDigest(PAPER_GUARD, intentFromJson(signed.intent))}`]);
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.json()).toEqual({ ok: true, riskSigner: account.address, mode: 'PAPER_VIRTUAL', block: (BLOCK_N + 1n).toString() });
    } finally {
      await app.close();
    }
  });

  it('answers bad JSON, a wrong content type, an oversized body and an unknown route in the protocol’s shape', async () => {
    const { deps } = setup();
    const app = buildRiskApp(deps);
    try {
      const json = { 'content-type': 'application/json' };
      const badJson = await app.inject({ method: 'POST', url: '/sign', headers: json, payload: '{"kind":' });
      expect([badJson.statusCode, badJson.json()]).toEqual([400, { ok: false, reason: 'REQUEST_INVALID', ...NO_EVIDENCE }]);
      const text = await app.inject({ method: 'POST', url: '/sign', headers: { 'content-type': 'text/plain' }, payload: 'hello' });
      expect(text.statusCode).toBe(415);
      expect(text.json()).toMatchObject({ ok: false, reason: 'REQUEST_INVALID' });
      const big = await app.inject({ method: 'POST', url: '/sign', headers: json, payload: JSON.stringify({ pad: 'x'.repeat(70_000) }) });
      expect([big.statusCode, big.json()]).toEqual([413, { ok: false, reason: 'REQUEST_TOO_LARGE', ...NO_EVIDENCE }]);
      const missing = await app.inject({ method: 'GET', url: '/keys' });
      expect([missing.statusCode, missing.json()]).toEqual([404, { ok: false, reason: 'NOT_FOUND', ...NO_EVIDENCE }]);
    } finally {
      await app.close();
    }
  });

  it('refuses a request whose Host is not a loopback name (a rebound hostname)', async () => {
    const { chain, deps } = setup();
    const app = buildRiskApp(deps);
    try {
      const res = await app.inject({ method: 'POST', url: '/sign', headers: { host: 'evil.example:8787' }, payload: request(chain) });
      expect([res.statusCode, res.json()]).toEqual([403, { ok: false, reason: 'HOST_REJECTED', ...NO_EVIDENCE }]);
      const local = await app.inject({ method: 'GET', url: '/health', headers: { host: '127.0.0.1:8787' } });
      expect(local.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
