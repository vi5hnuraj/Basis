import { isAddress, keccak256, toBytes, type Address, type Hex, type LocalAccount, type PublicClient } from 'viem';
import { pinBlock, type PinnedBlock } from '../../../packages/chain/src/guard.js';
import { intentDigest, intentFromJson, recoverIntentSigner, signIntent } from '../../../packages/chain/src/intent.js';
import { readGasPrice, simulateExecute } from '../../../packages/chain/src/execute.js';
import { HSK, makePoolQuote, readPool, type PoolState } from '../../../packages/chain/src/pool.js';
import {
  canonicalJson,
  recomputeEdge,
  recordHash,
  recordShapeProblem,
  type AgentEventKind,
  type EvidenceRecord,
  type GapEvidence,
  type GapEvidenceInput,
} from '../../../packages/evidence/src/index.js';
import type { EvidenceLog } from '../../../packages/evidence/src/log.js';
import { spreadBps } from '../../../packages/exchange/src/index.js';
import type { ExchangeFeed, FeedSample } from '../../../packages/exchange/src/feed.js';
import type {
  AgentRunState,
  EffectiveLimits,
  LiveAgent,
  LiveAnchor,
  LiveCounters,
  LiveDecision,
  LiveEdge,
  LiveLimits,
  LiveMarket,
  LiveState,
  Overlay,
} from '../../../packages/shared/src/live.js';
import { applyOverlay } from '../../../packages/shared/src/overlay.js';
import type { SessionPolicy } from '../../../packages/shared/src/index.js';
import type { TradeIntent } from '../../../packages/shared/src/trade-intent.js';
import { evaluateEdge, GUARD_EXECUTE_GAS_ESTIMATE, type EdgeResult } from '../../../packages/strategy/src/edge.js';
import { buildGapCandidate, type GapCandidate, type GapContext, type GapPolicy } from '../../../packages/strategy/src/gap.js';
import { buildCandidate, type Quote } from '../../../packages/strategy/src/index.js';
import type { AgentConfig, AgentMode } from './config.js';
import { buildLiveState, computePosition, edgeToLive, exchangeToLive, gapOf, poolToLive, toLiveDecision } from './live-state.js';
import type { ModelReasonCode, ModelReview, ModelReviewInput } from './model-step.js';
import { Relayer, errorCode, errorDetail, isTypedCode, jsonData, safeText, tailWithHashes, type Persist, type TradeKind } from './relayer.js';
import type { SignRequest, SignResponse } from './risk-service.js';
import { applyVirtualFill, baseLimits, exitStrategyPolicy, newVirtualSession, readSessionView, withVirtualStatus, type SessionView } from './session-view.js';
import type { StrategyPersist, VirtualSession } from './state.js';

/**
 * The strategy process's tick: the maker in the maker-checker design. Each tick reads the book and the pool at one
 * pinned block, values the position, applies the owner's stricter-only overlay, decides, asks the separate risk
 * process to sign, checks every field of its answer before countersigning, and then sends (LIVE) or records a paper
 * fill. Every tick writes at least one evidence record, every hold or refusal says why, and every tick publishes a
 * LiveState. A tick never throws: an unexpected error becomes an ERROR event and a state with `lastError`.
 */

export type { SignRequest, SignResponse } from './risk-service.js';

export interface TickDeps {
  cfg: AgentConfig;
  strategy: LocalAccount;
  primary: PublicClient;
  feed: ExchangeFeed;
  log: EvidenceLog;
  persist: { get(): StrategyPersist; save(p: StrategyPersist): Promise<void> };
  risk: { sign(r: SignRequest): Promise<SignResponse>; health(): Promise<{ ok: boolean; riskSigner: Address | null }> };
  relayer: Relayer | null;
  files: { killed(): Promise<boolean>; demoRequested(): Promise<boolean>; consumeDemo(): Promise<void>; readOverlay(): Promise<Overlay | null> };
  model: ((i: ModelReviewInput) => Promise<ModelReview>) | null;
  nowMs: () => number;
  writeState(s: LiveState): Promise<void>;
}

const BPS = 10_000n;
const E12 = 10n ** 12n;
const E18 = 10n ** 18n;
/** A DEMO trade buys 5 USDT (6 decimals): the most the risk process signs for one. */
const DEMO_AMOUNT_RAW = 5_000_000n;
/** Records handed to buildLiveState: enough to fill 50 decision rows past SIGN, TX_SENT and MODEL records. */
const STATE_TAIL = 200;

type Rec = { record: EvidenceRecord; hash: Hex };
const minBig = (a: bigint, b: bigint) => (a < b ? a : b);
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isHex32 = (v: unknown): v is Hex => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const blockJson = (b: PinnedBlock | null) => (b === null ? null : { number: b.number.toString(), hash: b.hash, timestamp: Number(b.timestamp) });

// ---- exported helpers (strategy-main and tests use them) ----

/** agent.json for a new data directory. */
export function initialPersist(cfg: AgentConfig, nowMs: number): StrategyPersist {
  return {
    version: 1,
    mode: cfg.mode,
    startedAtMs: nowMs,
    startEquityQuoteRaw: null,
    peakEquityQuoteRaw: null,
    stopBreaches: 0,
    lastValuationAtMs: null,
    pending: null,
    relayerNonce: null,
    lastAnchor: null,
    recordsSinceAnchor: 0,
    virtual: null,
    persistence: { direction: null, count: 0 },
    counters: { ticks: 0, holds: 0, trades: 0, refusals: 0, reverts: 0, anchors: 0 },
  };
}

/** Counters per record kind: holds, refusals (risk REFUSE records and REFUSED events), trades, reverts, anchors. */
export function countRecords(c: LiveCounters, records: Array<{ record: EvidenceRecord }>): LiveCounters {
  const n = { ...c };
  for (const { record: r } of records) {
    if (r.schema === 'basis-gap-evidence/1') {
      if (r.decision.action === 'HOLD') n.holds++;
      else if (r.decision.action === 'REFUSE') n.refusals++;
      continue;
    }
    if (r.kind === 'HOLD') n.holds++;
    else if (r.kind === 'REFUSED') n.refusals++;
    else if (r.kind === 'PAPER_FILL' || r.kind === 'TX_MINED') n.trades++;
    else if (r.kind === 'TX_REVERTED' || r.kind === 'TX_DROPPED') n.reverts++;
    else if (r.kind === 'ANCHOR') n.anchors++;
  }
  return n;
}

/** The newest ANCHOR event in the log's memory (its head is the hash of record `seq`), else the fallback. */
export function latestAnchor(log: Pick<EvidenceLog, 'tail'>, fallback: LiveAnchor | null): LiveAnchor | null {
  for (const r of log.tail(500)) {
    if (r.schema !== 'basis-event/1' || r.kind !== 'ANCHOR') continue;
    const { seq, head, txHash, blockNumber, paper } = r.data;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || !isHex32(head)) continue;
    return {
      seq,
      head,
      txHash: isHex32(txHash) ? txHash : null,
      blockNumber: typeof blockNumber === 'string' && /^\d+$/.test(blockNumber) ? blockNumber : null,
      atMs: r.atMs,
      paper: paper !== false,
    };
  }
  return fallback;
}

/**
 * Anchors the log head: commit(head, lastSeq) on-chain in LIVE and PAPER_ONCHAIN when an anchor address and a
 * relayer are configured (the relayer records the ANCHOR event once mined), else an ANCHOR event with paper: true.
 * Skipped while the relayer has a transaction in flight.
 */
export async function anchorNow(a: {
  cfg: AgentConfig;
  log: EvidenceLog;
  relayer: Relayer | null;
  nowMs: number;
  reason: string;
}): Promise<'ONCHAIN' | 'PAPER' | 'PENDING' | 'FAILED' | 'SKIPPED'> {
  const seq = a.log.records - 1;
  if (seq < 0) return 'SKIPPED';
  const head = a.log.head;
  if (a.cfg.mode !== 'PAPER_VIRTUAL' && a.cfg.anchor !== null && a.relayer !== null) {
    if (a.relayer.busy) return 'SKIPPED';
    const r = await a.relayer.commit({ anchor: a.cfg.anchor, head, seq, reason: a.reason });
    return r.status === 'success' ? 'ONCHAIN' : r.status === 'timeout' ? 'PENDING' : 'FAILED';
  }
  await a.log.appendEvent({ atMs: a.nowMs, chainId: a.cfg.chainId, kind: 'ANCHOR', block: null, data: { reason: a.reason, seq, head, paper: true } });
  return 'PAPER';
}

/** Sanitised risk refusal reason for the evidence and the tape. */
function safeReason(v: unknown): string {
  return typeof v === 'string' && /^[A-Za-z0-9_:.-]{1,80}$/.test(v) ? v : 'RISK_REASON_INVALID';
}

export type SignCheck =
  | { kind: 'SIGNED'; intent: TradeIntent; riskSignature: Hex; evidence: GapEvidence; evidenceHash: Hex }
  | { kind: 'REFUSED'; reason: string; record: GapEvidence | null; problem: string | null }
  | { kind: 'INVALID'; field: string };

/**
 * The risk process's answer is untrusted input. A SIGN is accepted only when every field checks out against the
 * request and this process's own reads; the first failing field is returned (RISK_RESPONSE_INVALID:<field>).
 * A refusal's record is kept only when it is a valid REFUSE record at the slot.
 */
export async function checkSignResponse(
  res: unknown,
  x: { req: SignRequest; view: SessionView; block: PinnedBlock; mode: AgentMode; ttlSec: number; expectedRiskSigner: Address | null; strategySigner: Address },
): Promise<SignCheck> {
  const invalid = (field: string): SignCheck => ({ kind: 'INVALID', field });
  if (!isObj(res) || typeof res.ok !== 'boolean') return invalid('response');
  const { req, view, block } = x;

  /** Chain integrity of the risk's record: shape, hash, slot, chain, recomputed edge, block N. */
  const recordProblem = (ev: unknown, hash: unknown, action: 'SIGN' | 'REFUSE'): string | null => {
    if (recordShapeProblem(ev) !== null || !isObj(ev) || ev.schema !== 'basis-gap-evidence/1') return 'evidence';
    const e = ev as unknown as GapEvidence;
    let actual: Hex;
    try {
      actual = recordHash(e);
    } catch {
      return 'evidence';
    }
    if (!isHex32(hash) || actual !== hash.toLowerCase()) return 'evidenceHash';
    if (e.decision.action !== action) return 'evidence.decision';
    if (e.seq !== req.slot.seq || e.prev.toLowerCase() !== req.slot.prev.toLowerCase()) return 'evidence.slot';
    if (e.chainId !== 177) return 'evidence.chainId';
    if (!recomputeEdge(e).ok) return 'evidence.result';
    if (e.block.number !== block.number.toString() || e.block.hash.toLowerCase() !== block.hash.toLowerCase() || e.block.timestamp !== Number(block.timestamp)) {
      return 'evidence.block';
    }
    return null;
  };

  if (res.ok === false) {
    const reason = safeReason(res.reason);
    if (res.evidence === null || res.evidence === undefined) return { kind: 'REFUSED', reason, record: null, problem: 'NONE' };
    const problem = recordProblem(res.evidence, res.evidenceHash, 'REFUSE');
    return { kind: 'REFUSED', reason, record: problem === null ? (res.evidence as GapEvidence) : null, problem };
  }

  // The record: hash first (the intent commits to it), then where it attaches and what it says.
  const ev = res.evidence;
  if (recordShapeProblem(ev) !== null || !isObj(ev) || ev.schema !== 'basis-gap-evidence/1') return invalid('evidence');
  const evidence = ev as unknown as GapEvidence;
  let actualHash: Hex;
  try {
    actualHash = recordHash(evidence);
  } catch {
    return invalid('evidence');
  }
  if (!isHex32(res.evidenceHash) || actualHash !== res.evidenceHash.toLowerCase()) return invalid('evidenceHash');
  const evidenceHash = actualHash;
  let intent: TradeIntent;
  try {
    intent = intentFromJson(res.intent);
  } catch {
    return invalid('intent');
  }
  if (intent.evidenceHash !== evidenceHash) return invalid('intent.evidenceHash');
  const problem = recordProblem(evidence, evidenceHash, 'SIGN');
  if (problem !== null) return invalid(problem);
  if (evidence.quote.direction !== req.direction) return invalid('evidence.direction');
  if (evidence.quote.amountInRaw !== req.amountInRaw) return invalid('evidence.amountIn');
  if (evidence.quote.poolOutRaw !== req.referenceAmountOutRaw) return invalid('evidence.poolOut');

  // The intent against the session at N and the request.
  if (intent.sessionId !== view.sessionId) return invalid('intent.sessionId');
  if (intent.policyVersion !== view.policyVersion) return invalid('intent.policyVersion');
  if (intent.strategyPolicyHash !== view.strategyPolicyHash.toLowerCase()) return invalid('intent.strategyPolicyHash');
  if (intent.intentNonce !== view.intentNonce) return invalid('intent.intentNonce');
  if (intent.direction !== (req.direction === 'BUY' ? 0 : 1)) return invalid('intent.direction');
  if (intent.amountInRaw !== BigInt(req.amountInRaw)) return invalid('intent.amountInRaw');
  if (intent.referenceAmountOutRaw !== BigInt(req.referenceAmountOutRaw)) return invalid('intent.referenceAmountOutRaw');
  const minOut = intent.amountOutMinimumRaw;
  if (minOut < BigInt(req.requestedMinOutRaw) || minOut > intent.referenceAmountOutRaw) return invalid('intent.amountOutMinimumRaw');
  if (intent.quoteBlockNumber !== block.number) return invalid('intent.quoteBlockNumber');
  if (intent.quoteBlockHash !== block.hash.toLowerCase()) return invalid('intent.quoteBlockHash');
  if (intent.quoteObservedAt !== block.timestamp) return invalid('intent.quoteObservedAt');
  // LIVE: minable for min(ttl, policy ttl). Paper: deadline = quoteObservedAt, which no later block can satisfy.
  const ttl = BigInt(Math.min(x.ttlSec, view.policy.maxIntentTtlSec));
  if (intent.deadline !== (x.mode === 'LIVE' ? intent.quoteObservedAt + ttl : intent.quoteObservedAt)) return invalid('intent.deadline');

  // The signer: the guard's riskSigner on-chain; in PAPER_VIRTUAL the one /health reports, never the strategy's own key.
  const expected = x.expectedRiskSigner;
  if (expected === null || (x.mode === 'PAPER_VIRTUAL' && sameAddress(expected, x.strategySigner))) return invalid('riskSigner');
  if (typeof res.riskSigner !== 'string' || !isAddress(res.riskSigner, { strict: false }) || !sameAddress(res.riskSigner, expected)) return invalid('riskSigner');
  let recovered: Address;
  try {
    recovered = await recoverIntentSigner(view.guard, intent, res.riskSignature as Hex);
  } catch {
    return invalid('riskSignature');
  }
  if (!sameAddress(recovered, expected)) return invalid('riskSignature');
  return { kind: 'SIGNED', intent, riskSignature: res.riskSignature as Hex, evidence, evidenceHash };
}

// ---- the tick ----

interface Proposal {
  kind: TradeKind;
  direction: 'BUY' | 'SELL';
  amountInRaw: bigint;
  referenceOutRaw: bigint;
  requestedMinOutRaw: bigint;
  netBps: number | null;
}

/** What every fill or outcome event says about the trade; the tape row points at the SIGN record. */
interface Fill {
  kind: TradeKind;
  evidenceSeq: number;
  evidenceHash: Hex;
  direction: 'BUY' | 'SELL';
  amountInRaw: bigint;
  minOutRaw: bigint;
  netBps?: number;
}

interface Valuation {
  quoteRaw: bigint;
  riskRaw: bigint;
  exitQuoteRaw: bigint;
  start: bigint;
  peak: bigint;
}

/** Quotes pinned at N, memoised (a block-pinned quote cannot change). A zero amount quotes zero instead of throwing. */
function pinnedQuote(q: Quote): Quote {
  const seen = new Map<string, Promise<bigint>>();
  return (direction, amount) => {
    if (amount <= 0n) return Promise.resolve(0n);
    const key = `${direction}:${amount}`;
    let hit = seen.get(key);
    if (hit === undefined) {
      hit = q(direction, amount);
      seen.set(key, hit);
      hit.catch(() => seen.delete(key));
    }
    return hit;
  };
}

/** The snapshot with the valuation as its indicative risk value; same hash rule as toSnapshot. */
function withIndicative(view: SessionView, value: bigint): SessionView {
  const { hash: _old, ...body } = view.snapshot;
  const next = { ...body, indicativeRiskValueQuoteRaw: value.toString() };
  return { ...view, snapshot: { ...next, hash: keccak256(toBytes(canonicalJson(next))) } };
}

const REASON_CODES: readonly ModelReasonCode[] = ['EDGE_CLEAR', 'EDGE_MARGINAL', 'BOOK_THIN', 'SPREAD_WIDE', 'PRICE_MOVING', 'INVENTORY_HIGH', 'DATA_DOUBT'];

/** The model step is injected; anything that is not exactly a ModelReview counts as UNAVAILABLE. */
function normalizeReview(r: unknown, model: string): ModelReview {
  const unavailable = (reason: string): ModelReview => ({ action: 'UNAVAILABLE', reason, model, latencyMs: 0 });
  if (!isObj(r)) return unavailable('MODEL_OUTPUT_INVALID');
  const latencyMs = typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs) ? r.latencyMs : 0;
  const name = typeof r.model === 'string' ? safeText(r.model, 200) : model;
  if (r.action === 'UNAVAILABLE') return { action: 'UNAVAILABLE', reason: typeof r.reason === 'string' && isTypedCode(r.reason) ? r.reason : 'MODEL_UNAVAILABLE', model: name, latencyMs };
  const f = r.sizeFractionBps;
  if (typeof f !== 'number' || !Number.isInteger(f)) return unavailable('MODEL_OUTPUT_INVALID');
  const ok = r.action === 'CONFIRM' ? f === 10_000 : r.action === 'SKIP' ? f === 0 : r.action === 'SHRINK' ? f >= 1 && f <= 9_999 : false;
  if (!ok || !REASON_CODES.includes(r.reasonCode as ModelReasonCode) || typeof r.reasonSummary !== 'string' || r.reasonSummary.length > 200) {
    return unavailable('MODEL_OUTPUT_INVALID');
  }
  return { action: r.action as 'CONFIRM' | 'SHRINK' | 'SKIP', sizeFractionBps: f, reasonCode: r.reasonCode as ModelReasonCode, reasonSummary: r.reasonSummary, model: name, latencyMs };
}

class Tick {
  readonly cfg: AgentConfig;
  readonly startSeq: number;
  readonly nowMs: number;
  readonly nowSec: number;

  decision: Rec | null = null;
  lastError: string | null = null;
  killed = false;
  health: { ok: boolean; riskSigner: Address | null } | null = null;
  block: PinnedBlock | null = null;
  view: SessionView | null = null;
  pool: PoolState | null = null;
  gasPriceWei: bigint | null = null;
  sample: FeedSample | null = null;
  valuation: Valuation | null = null;
  base: EffectiveLimits | null = null;
  effective: EffectiveLimits | null = null;
  overlay: Overlay | null = null;
  overlayInvalid = false;
  edges: LiveEdge[] = [];
  traded = false;
  sawCandidate = false;
  quote: Quote | null = null;
  /** agent.json fields this tick changes; the relayer's fields (pending, relayerNonce) are never in here. */
  patch: Partial<StrategyPersist> = {};

  constructor(readonly d: TickDeps) {
    this.cfg = d.cfg;
    this.startSeq = d.log.records;
    this.nowMs = d.nowMs();
    this.nowSec = Math.floor(this.nowMs / 1000);
  }

  get persisted(): StrategyPersist {
    return { ...this.d.persist.get(), ...this.patch };
  }

  async save(): Promise<void> {
    await this.d.persist.save(this.persisted);
  }

  async event(kind: AgentEventKind, data: Record<string, unknown>, block: PinnedBlock | null = this.block): Promise<Rec> {
    return this.d.log.appendEvent({ atMs: this.d.nowMs(), chainId: this.cfg.chainId, kind, block: blockJson(block), data: jsonData(data) });
  }

  async hold(reason: string, data: Record<string, unknown> = {}): Promise<void> {
    this.decision = await this.event('HOLD', { reason, ...data });
  }

  /** A typed failure code becomes the reason itself; anything else holds with `fallback` and the code as detail. */
  async holdOnError(fallback: string, e: unknown): Promise<void> {
    const code = errorCode(e);
    const reason = isTypedCode(code) ? code : fallback;
    this.lastError = reason;
    await this.hold(reason, { detail: code === reason ? errorDetail(e) : code });
  }

  // 1 to 11 of the contract.
  async run(): Promise<void> {
    const { d } = this;
    this.health = await d.risk.health().catch(() => null);
    if (await d.files.killed()) return this.kill();
    // A transaction a previous tick left unsettled is settled first; nothing new is sent while one is in flight.
    if (d.relayer !== null && d.relayer.busy) await d.relayer.reconcile();
    if (!(await this.pin())) return;
    if (!(await this.readSession())) return;
    if (!(await this.readMarket())) return;
    await this.value();
    await this.limits();
    if (await this.virtualStop()) return;
    // Exits do not need the valuation (they sell what the guard holds); new trades do.
    if (this.valuation === null && !this.exitMode()) return this.hold('VALUATION_UNAVAILABLE');
    if (!(await this.readFeed())) return;
    await this.displayEdges();
    await this.decide();
  }

  /** REDUCE_ONLY or EXPIRED, or an ACTIVE session past validUntil: sells only, under the exit caps. */
  exitMode(): boolean {
    const view = this.view;
    if (view === null) return false;
    const status = view.policy.status;
    return status === 'REDUCE_ONLY' || status === 'EXPIRED' || (status === 'ACTIVE' && this.nowSec > view.policy.validUntil);
  }

  /** 1. KILL: agent STOPPED, one KILL event, no new trades. PAPER_VIRTUAL puts its own session in REDUCE_ONLY. */
  async kill(): Promise<void> {
    this.killed = true;
    const v = this.persisted.virtual;
    const toReduce = this.cfg.mode === 'PAPER_VIRTUAL' && v !== null && v.status === 'ACTIVE';
    if (toReduce) this.patch.virtual = withVirtualStatus(v, 'REDUCE_ONLY');
    this.decision = await this.event('KILL', { reason: 'KILL_SWITCH', mode: this.cfg.mode, virtualReduceOnly: toReduce || undefined }, null);
  }

  /** 2. The block every read of this tick is pinned to, and the clock checks against it. */
  async pin(): Promise<boolean> {
    const { cfg } = this;
    try {
      this.block = await pinBlock(this.d.primary, BigInt(cfg.loop.blockLag));
    } catch (e) {
      await this.holdOnError('BLOCK_UNAVAILABLE', e);
      return false;
    }
    const ts = Number(this.block.timestamp);
    // With one source the two cannot be told apart: a block far behind the clock is BLOCK_STALE (a stuck RPC or a
    // fast clock); a block ahead of the clock means the local clock is behind.
    if (ts - this.nowSec > cfg.loop.maxClockSkewSec) {
      await this.hold('CLOCK_SKEW', { blockTimestamp: ts, localSec: this.nowSec, maxClockSkewSec: cfg.loop.maxClockSkewSec });
      return false;
    }
    if (this.nowSec - ts > cfg.loop.maxBlockAgeSec) {
      await this.hold('BLOCK_STALE', { blockTimestamp: ts, localSec: this.nowSec, maxBlockAgeSec: cfg.loop.maxBlockAgeSec });
      return false;
    }
    return true;
  }

  /** 3a. The session at N. PAPER_VIRTUAL creates its session on the first tick and saves it at once. */
  async readSession(): Promise<boolean> {
    const { cfg, d } = this;
    let virtual: VirtualSession | null = null;
    if (cfg.mode === 'PAPER_VIRTUAL') {
      virtual = this.persisted.virtual;
      if (virtual === null) {
        virtual = newVirtualSession(cfg, this.nowSec);
        this.patch.virtual = virtual;
        await this.save();
      } else if (virtual.status === 'ACTIVE' && this.nowSec > virtual.validUntil) {
        virtual = withVirtualStatus(virtual, 'EXPIRED');
        this.patch.virtual = virtual;
      }
    }
    try {
      this.view = await readSessionView({ cfg, client: d.primary, block: this.block!, nowSec: this.nowSec, virtual, indicativeRiskValueQuoteRaw: 0n });
    } catch (e) {
      await this.holdOnError('SESSION_UNAVAILABLE', e);
      return false;
    }
    return true;
  }

  /** 3b. Pool state and gas price (both at N / now), and the pinned quote function. */
  async readMarket(): Promise<boolean> {
    const n = this.block!.number;
    const [pool, gas] = await Promise.allSettled([readPool(this.d.primary, n), readGasPrice(this.d.primary)]);
    if (pool.status === 'rejected') {
      await this.holdOnError('POOL_UNAVAILABLE', pool.reason);
      return false;
    }
    if (gas.status === 'rejected') {
      await this.holdOnError('GAS_UNAVAILABLE', gas.reason);
      return false;
    }
    this.pool = pool.value;
    this.gasPriceWei = gas.value.gasPriceWei;
    this.quote = pinnedQuote(makePoolQuote(this.d.primary, n));
    return true;
  }

  /** 4. Equity = quote balance + the pool's exit quote for the risk balance at N; start fixed at the first valuation, peak tracked. */
  async value(): Promise<void> {
    const view = this.view!;
    const quoteRaw = BigInt(view.snapshot.quoteBalanceRaw);
    const riskRaw = BigInt(view.snapshot.riskBalanceRaw);
    let exitQuoteRaw = 0n;
    if (riskRaw > 0n) {
      try {
        exitQuoteRaw = await this.quote!('SELL', riskRaw);
      } catch {
        return;
      }
    }
    this.view = withIndicative(view, exitQuoteRaw);
    const equity = quoteRaw + exitQuoteRaw;
    const p = this.persisted;
    const start = p.startEquityQuoteRaw === null ? equity : BigInt(p.startEquityQuoteRaw);
    const before = p.peakEquityQuoteRaw === null ? equity : BigInt(p.peakEquityQuoteRaw);
    const peak = equity > before ? equity : before;
    this.patch.startEquityQuoteRaw = start.toString();
    this.patch.peakEquityQuoteRaw = peak.toString();
    this.patch.lastValuationAtMs = this.nowMs;
    this.valuation = { quoteRaw, riskRaw, exitQuoteRaw, start, peak };
  }

  /**
   * 5a. base = baseLimits, effective = the overlay applied field-wise stricter (an overlay for another policy version
   * is ignored). An unreadable or malformed overlay pauses new trades: a restriction the owner set cannot be honoured.
   */
  async limits(): Promise<void> {
    const view = this.view!;
    const base = baseLimits(this.cfg, view);
    this.base = base;
    try {
      this.overlay = await this.d.files.readOverlay();
      this.effective = applyOverlay(base, this.overlay, view.policy.version);
    } catch {
      this.overlayInvalid = true;
      this.effective = { ...base, paused: true };
    }
  }

  /**
   * 4b. PAPER_VIRTUAL owns its stop (the risk keeper does it on-chain): loss vs start equity >= the effective stopLoss
   * for cfg.stop.breaches ticks in a row, or no valuation for valuationTimeoutSec while holding WHSK, -> STOP and
   * REDUCE_ONLY. Returns true when the tick ends here.
   */
  async virtualStop(): Promise<boolean> {
    const { cfg } = this;
    if (cfg.mode !== 'PAPER_VIRTUAL') return false;
    const v = this.persisted.virtual;
    if (v === null || v.status !== 'ACTIVE') {
      this.patch.stopBreaches = 0;
      return false;
    }
    const val = this.valuation;
    if (val === null) {
      const last = this.persisted.lastValuationAtMs;
      if (BigInt(v.riskRaw) > 0n && last !== null && this.nowMs - last > cfg.stop.valuationTimeoutSec * 1000) {
        return this.stop(v, 'VALUATION_TIMEOUT', { lastValuationAtMs: last, valuationTimeoutSec: cfg.stop.valuationTimeoutSec });
      }
      return false;
    }
    const equity = val.quoteRaw + val.exitQuoteRaw;
    const lossBps = val.start > 0n && equity < val.start ? ((val.start - equity) * BPS) / val.start : 0n;
    const threshold = this.effective!.stopLossBps;
    const breaches = lossBps > 0n && lossBps >= BigInt(threshold) ? this.persisted.stopBreaches + 1 : 0;
    this.patch.stopBreaches = breaches;
    if (breaches < cfg.stop.breaches) return false;
    return this.stop(v, 'STOP_LOSS', {
      lossBps: Number(lossBps),
      thresholdBps: threshold,
      breaches,
      equityQuoteRaw: equity,
      startEquityQuoteRaw: val.start,
    });
  }

  async stop(v: VirtualSession, reason: string, data: Record<string, unknown>): Promise<true> {
    this.patch.virtual = withVirtualStatus(v, 'REDUCE_ONLY');
    this.patch.stopBreaches = 0;
    this.decision = await this.event('STOP', { reason, ...data, paper: true });
    // The published limits show the session as it now is.
    const view = this.view!;
    this.view = { ...view, policy: { ...view.policy, status: 'REDUCE_ONLY' }, limits: { ...view.limits, status: 'REDUCE_ONLY' } };
    return true;
  }

  /** 3c. The exchange book; a refusal holds with its own reason. */
  async readFeed(): Promise<boolean> {
    const r = await this.d.feed.next();
    if (!r.ok) {
      await this.hold(r.reason, { detail: safeText(r.detail), retryAtMs: r.retryAtMs });
      return false;
    }
    this.sample = r.sample;
    return true;
  }

  /** 5b. This tick's gap policy: trade size capped by the overlay and the top of the bid book. */
  tickGap(): GapPolicy {
    const eff = this.effective!;
    const s = this.sample!;
    const depthCap = (s.bidDepthQuoteRaw * BigInt(this.cfg.sizing.depthCapBps)) / BPS;
    return {
      ...this.cfg.gap,
      targetTradeQuoteRaw: minBig(BigInt(eff.tradeSizeQuoteRaw), depthCap).toString(),
      minNetEdgeBps: eff.minNetEdgeBps,
      riskEnabled: eff.buysEnabled,
    };
  }

  /** 5c. The session policy with the overlay's (stricter) inventory cap. */
  tickPolicy(): SessionPolicy {
    const p = this.view!.policy;
    return { ...p, maxRiskInventoryRaw: minBig(BigInt(p.maxRiskInventoryRaw), BigInt(this.effective!.inventoryCapRaw)).toString() };
  }

  edgeParams(gap: GapPolicy) {
    return { minNetEdgeBps: gap.minNetEdgeBps, safetyBufferBps: gap.safetyBufferBps, maxQuoteSlippageBps: this.view!.policy.maxQuoteSlippageBps };
  }

  evaluate(direction: 'BUY' | 'SELL', amountInRaw: bigint, poolOutRaw: bigint, gap: GapPolicy): EdgeResult | null {
    try {
      return evaluateEdge({
        direction,
        amountInRaw,
        poolOutRaw,
        exchange: { bidWad: this.sample!.bidWad, askWad: this.sample!.askWad },
        gasPriceWei: this.gasPriceWei!,
        gasUnits: GUARD_EXECUTE_GAS_ESTIMATE,
        params: this.edgeParams(gap),
      });
    } catch {
      return null;
    }
  }

  /** 6. Display edges: BUY at the tick's size, SELL at min(risk balance, the WHSK worth that size at the mid). */
  async displayEdges(): Promise<void> {
    const gap = this.tickGap();
    const s = this.sample!;
    const threshold = gap.minNetEdgeBps; // net already excludes gas and the safety buffer
    const size = BigInt(gap.targetTradeQuoteRaw);
    const mid = (s.bidWad + s.askWad) / 2n;
    const sellAmount = minBig(BigInt(this.view!.snapshot.riskBalanceRaw), mid > 0n ? (size * E12 * E18) / mid : 0n);
    for (const [direction, amount] of [['BUY', size], ['SELL', sellAmount]] as const) {
      if (amount <= 0n) continue;
      const out = await this.quote!(direction, amount).catch(() => null);
      if (out === null || out <= 0n) continue;
      const edge = this.evaluate(direction, amount, out, gap);
      if (edge !== null) this.edges.push(edgeToLive(direction, amount, out, edge, threshold));
    }
  }

  /** 7. The decision. */
  async decide(): Promise<void> {
    const { cfg, d } = this;
    const view = this.view!;
    if (this.exitMode()) return this.exit();
    // New trades only below this line; exits continue whatever the overlay says.
    if (this.overlayInvalid) return this.hold('OVERLAY_INVALID');
    const eff = this.effective!;
    if (eff.paused) return this.hold('PAUSED_BY_OWNER');
    const since = this.nowSec - view.snapshot.lastTradeAt;
    if (since < eff.cooldownSec) return this.hold('COOLDOWN', { cooldownSec: eff.cooldownSec, sinceLastTradeSec: since });

    const gap = this.tickGap();
    const policy = this.tickPolicy();
    const s = this.sample!;
    const ctx: GapContext = {
      snapshot: view.snapshot,
      nowMs: d.nowMs(),
      exchange: { bidWad: s.bidWad, askWad: s.askWad, fetchedAtMs: s.fetchedAtMs },
      gasPriceWei: this.gasPriceWei!,
      gasUnits: GUARD_EXECUTE_GAS_ESTIMATE,
      gap,
    };
    let g;
    try {
      g = await buildGapCandidate(ctx, policy, this.quote!);
    } catch (e) {
      return this.holdOnError('QUOTE_UNAVAILABLE', e);
    }
    if (g.action === 'HOLD') {
      if (g.edge) await this.holdGap(g.edge.direction, g.edge.amountInRaw, g.edge.poolOutRaw, g.reason, gap);
      else await this.hold(g.reason);
      // A demo never replaces an organic trade: only a plain "no edge" hold may become one.
      if (g.reason === 'EDGE_BELOW_MINIMUM' && (await d.files.demoRequested())) await this.demo();
      return;
    }

    const c = g.candidate;
    this.sawCandidate = true;
    const prev = this.persisted.persistence;
    const count = prev.direction === c.direction ? prev.count + 1 : 1;
    this.patch.persistence = { direction: c.direction, count };
    const needed = cfg.sizing.persistenceSamples;
    if (count < needed) return this.holdGap(c.direction, BigInt(c.amountInRaw), BigInt(c.referenceAmountOutRaw), 'AWAITING_PERSISTENCE', gap);
    let p: Proposal | null = {
      kind: 'GAP',
      direction: c.direction,
      amountInRaw: BigInt(c.amountInRaw),
      referenceOutRaw: BigInt(c.referenceAmountOutRaw),
      requestedMinOutRaw: BigInt(c.minOutRaw),
      netBps: c.edge.netBps,
    };
    if (cfg.model.enabled) p = await this.review(c, p, gap);
    if (p !== null) await this.sign(p);
  }

  /** A gap record with decision HOLD: the tick's own reads at N, recomputable by anyone. */
  async holdGap(direction: 'BUY' | 'SELL', amountInRaw: bigint, poolOutRaw: bigint, reasonCode: string, gap: GapPolicy): Promise<void> {
    const s = this.sample!;
    const b = this.block!;
    const pool = this.pool!;
    const input: GapEvidenceInput = {
      decidedAtMs: this.nowMs,
      chainId: this.cfg.chainId,
      block: blockJson(b)!,
      pool: { address: HSK.pool, fee: HSK.poolFee, sqrtPriceX96: pool.sqrtPriceX96.toString(), tick: pool.tick, liquidity: pool.liquidity.toString() },
      gasPriceWei: this.gasPriceWei!,
      exchange: {
        venue: s.venue,
        symbol: s.symbol,
        source: s.source,
        fetchedAtMs: s.fetchedAtMs,
        bookChangedAtMs: s.bookChangedAtMs,
        bidWad: s.bidWad,
        askWad: s.askWad,
        bidQty: s.bidQty,
        askQty: s.askQty,
        raw: s.raw,
      },
      quote: { direction, amountInRaw, poolOutRaw, quoter: HSK.quoter },
      params: { ...this.edgeParams(gap), gasUnits: GUARD_EXECUTE_GAS_ESTIMATE },
      decision: { action: 'HOLD', reasonCode },
    };
    this.decision = await this.d.log.appendGap(input);
  }

  /** The bounded AI step: confirm, shrink or skip the rules' candidate; it can never create or enlarge one. */
  async review(c: GapCandidate, p: Proposal, gap: GapPolicy): Promise<Proposal | null> {
    const { cfg, d } = this;
    const s = this.sample!;
    const pos = this.position();
    const input: ModelReviewInput = {
      direction: c.direction,
      amountInRaw: c.amountInRaw,
      netBps: c.edge.netBps,
      thresholdBps: gap.minNetEdgeBps,
      grossBps: c.edge.grossBps,
      gasBps: c.edge.gasBps,
      exchange: {
        bidWad: s.bidWad.toString(),
        askWad: s.askWad.toString(),
        spreadBps: Number(spreadBps(s)),
        bookAgeMs: s.bookAgeMs,
        bidDepthQuoteRaw: s.bidDepthQuoteRaw.toString(),
        askDepthQuoteRaw: s.askDepthQuoteRaw.toString(),
      },
      poolPriceWad: this.pool!.priceWad.toString(),
      recent: { holds: this.persisted.counters.holds, trades: this.persisted.counters.trades, lastTradeAtSec: this.view!.snapshot.lastTradeAt || null },
      position: { riskRaw: this.view!.snapshot.riskBalanceRaw, pnlBps: pos?.pnlBps ?? 0 },
    };
    let r: ModelReview;
    if (d.model === null) r = { action: 'UNAVAILABLE', reason: 'MODEL_NOT_CONFIGURED', model: cfg.model.model, latencyMs: 0 };
    else {
      try {
        r = normalizeReview(await d.model(input), cfg.model.model);
      } catch {
        r = { action: 'UNAVAILABLE', reason: 'MODEL_TRANSPORT_ERROR', model: cfg.model.model, latencyMs: 0 };
      }
    }
    await this.event('MODEL', { ...r, direction: c.direction, amountInRaw: c.amountInRaw, netBps: c.edge.netBps });
    const amount = p.amountInRaw;
    if (r.action === 'UNAVAILABLE') {
      await this.holdGap(c.direction, amount, p.referenceOutRaw, 'MODEL_UNAVAILABLE', gap);
      return null;
    }
    if (r.action === 'SKIP') {
      await this.holdGap(c.direction, amount, p.referenceOutRaw, 'MODEL_SKIP', gap);
      return null;
    }
    if (r.action === 'CONFIRM') return p;

    // SHRINK: re-quote the smaller size; it must still be worth a trade on its own numbers.
    const smaller = (amount * BigInt(r.sizeFractionBps)) / BPS;
    const minTrade = BigInt(cfg.gap.minTradeQuoteRaw);
    const tooSmall = async () => {
      await this.hold('MODEL_SHRINK_TOO_SMALL', { direction: c.direction, amountInRaw: smaller, sizeFractionBps: r.sizeFractionBps });
      return null;
    };
    if (smaller === 0n || (c.direction === 'BUY' && smaller < minTrade)) return tooSmall();
    const out = await this.quote!(c.direction, smaller);
    if (c.direction === 'SELL' && out < minTrade) return tooSmall();
    const edge = this.evaluate(c.direction, smaller, out, gap);
    if (edge === null) {
      await this.hold('EDGE_INPUT_INVALID', { direction: c.direction, amountInRaw: smaller });
      return null;
    }
    if (edge.action === 'HOLD') {
      await this.holdGap(c.direction, smaller, out, edge.reason, gap);
      return null;
    }
    return { kind: 'GAP', direction: c.direction, amountInRaw: smaller, referenceOutRaw: out, requestedMinOutRaw: edge.minOutRaw!, netBps: Number(edge.netBps) };
  }

  /** REDUCE_ONLY or EXPIRED: the deterministic exit candidate, signed as kind EXIT at the guard's loosest legal floor. */
  async exit(): Promise<void> {
    const view = this.view!;
    let c;
    try {
      c = await buildCandidate(view.snapshot, view.policy, exitStrategyPolicy(), this.quote!, true);
    } catch (e) {
      return this.holdOnError('EXIT_UNAVAILABLE', e);
    }
    if (c === null) return this.hold(this.exitHoldReason());
    const amount = BigInt(c.amountInRaw);
    const reference = BigInt(c.referenceAmountOutRaw);
    const floor = (reference * (BPS - BigInt(view.policy.maxQuoteSlippageBps))) / BPS;
    if (floor === 0n) return this.hold('EXIT_TOO_SMALL', { direction: 'SELL', amountInRaw: amount });
    const edge = this.sample ? this.evaluate('SELL', amount, reference, this.tickGap()) : null;
    await this.sign({ kind: 'EXIT', direction: 'SELL', amountInRaw: amount, referenceOutRaw: reference, requestedMinOutRaw: floor, netBps: edge ? Number(edge.netBps) : null });
  }

  exitHoldReason(): string {
    const { snapshot: s, policy: p } = this.view!;
    if (BigInt(s.riskBalanceRaw) === 0n) return 'NO_INVENTORY';
    if (s.now > p.exitValidUntil) return 'EXIT_WINDOW_CLOSED';
    if (s.now - s.lastExitAt < p.exitMinIntervalSec) return 'EXIT_COOLDOWN';
    if (s.observedAt > s.now || s.now - s.observedAt > p.maxQuoteAgeSec) return 'SNAPSHOT_STALE';
    return 'EXIT_NOT_AVAILABLE';
  }

  /** A DEMO_TRADE file with a plain no-edge hold: a 5 USDT BUY at the guard's loosest floor. */
  async demo(): Promise<void> {
    const reference = await this.quote!('BUY', DEMO_AMOUNT_RAW);
    const floor = (reference * (BPS - BigInt(this.view!.policy.maxQuoteSlippageBps))) / BPS;
    if (floor === 0n) return this.hold('DEMO_TOO_SMALL', { direction: 'BUY', amountInRaw: DEMO_AMOUNT_RAW });
    const edge = this.evaluate('BUY', DEMO_AMOUNT_RAW, reference, this.tickGap());
    await this.sign({ kind: 'DEMO', direction: 'BUY', amountInRaw: DEMO_AMOUNT_RAW, referenceOutRaw: reference, requestedMinOutRaw: floor, netBps: edge ? Number(edge.netBps) : null });
  }

  /** 8. Ask the risk process, check its answer field by field, append its record, countersign; then 9. */
  async sign(p: Proposal): Promise<void> {
    const { cfg, d } = this;
    const view = this.view!;
    const block = this.block!;
    const s = this.sample!;
    const what = { kind: p.kind, direction: p.direction, amountInRaw: p.amountInRaw };
    if (cfg.mode === 'LIVE') {
      if (d.relayer === null) return this.hold('RELAYER_MISSING', what);
      if (d.relayer.busy) return this.hold('TX_PENDING', what);
    }
    let expectedRisk: Address | null = view.riskSigner;
    if (cfg.mode === 'PAPER_VIRTUAL') {
      if (this.health === null || !this.health.ok) return this.hold('RISK_UNAVAILABLE', what);
      expectedRisk = this.health.riskSigner;
    }
    // PAPER_VIRTUAL: the risk process reads the virtual session from agent.json, so it must be current.
    if (p.kind === 'GAP') this.patch.persistence = { direction: null, count: 0 };
    await this.save();

    const slot = d.log.slot();
    const req: SignRequest = {
      kind: p.kind,
      mode: cfg.mode,
      direction: p.direction,
      amountInRaw: p.amountInRaw.toString(),
      referenceAmountOutRaw: p.referenceOutRaw.toString(),
      requestedMinOutRaw: p.requestedMinOutRaw.toString(),
      block: { number: block.number.toString(), hash: block.hash },
      exchange: { bidWad: s.bidWad.toString(), askWad: s.askWad.toString(), fetchedAtMs: s.fetchedAtMs },
      slot,
    };
    let res: unknown;
    try {
      res = await d.risk.sign(req);
    } catch (e) {
      this.lastError = 'RISK_UNAVAILABLE';
      return this.hold('RISK_UNAVAILABLE', { ...what, detail: errorCode(e) });
    }
    // The owner asked for one demo; it is spent once the risk process has answered, whatever it said.
    if (p.kind === 'DEMO') {
      await d.files.consumeDemo().catch((e: unknown) => {
        this.lastError = `DEMO_CONSUME_FAILED: ${errorCode(e)}`;
      });
    }

    const checked = await checkSignResponse(res, {
      req,
      view,
      block,
      mode: cfg.mode,
      ttlSec: cfg.intent.ttlSec,
      expectedRiskSigner: expectedRisk,
      strategySigner: d.strategy.address,
    });
    if (checked.kind === 'INVALID') {
      this.decision = await this.event('REFUSED', { reason: `RISK_RESPONSE_INVALID:${checked.field}`, ...what });
      return;
    }
    if (checked.kind === 'REFUSED') {
      if (checked.record !== null) {
        const hash = await d.log.append(checked.record);
        this.decision = { record: checked.record, hash };
      } else {
        this.decision = await this.event('REFUSED', { reason: checked.reason, ...what, source: 'RISK', riskEvidence: checked.problem === 'NONE' ? 'NONE' : `INVALID:${checked.problem}` });
      }
      return;
    }

    const { intent, riskSignature, evidence, evidenceHash } = checked;
    await d.log.append(evidence);
    // The SIGN record is not a tape row; the fill or the transaction outcome is.
    this.decision = null;
    const strategySignature = await signIntent(d.strategy, view.guard, intent);
    const fill: Fill = {
      kind: p.kind,
      evidenceSeq: evidence.seq,
      evidenceHash,
      direction: p.direction,
      amountInRaw: p.amountInRaw,
      minOutRaw: intent.amountOutMinimumRaw,
      netBps: p.netBps ?? undefined,
    };
    if (cfg.mode === 'LIVE') return this.sendLive(p, intent, strategySignature, riskSignature, fill);
    return this.paperFill(p, intent, strategySignature, riskSignature, expectedRisk!, fill);
  }

  /** 9 (paper). A PAPER_FILL at the reference output; PAPER_VIRTUAL applies it with the guard's own budget rules. */
  async paperFill(p: Proposal, intent: TradeIntent, strategySignature: Hex, riskSignature: Hex, riskSigner: Address, fill: Fill): Promise<void> {
    const { cfg, d } = this;
    const view = this.view!;
    const data = {
      ...fill,
      amountOutRaw: intent.referenceAmountOutRaw,
      referenceOutRaw: intent.referenceAmountOutRaw,
      intentNonce: intent.intentNonce,
      intentDigest: intentDigest(view.guard, intent),
      deadline: intent.deadline,
      strategySigner: d.strategy.address,
      riskSigner,
      strategySignature,
      riskSignature,
      paper: true,
    };
    if (cfg.mode === 'PAPER_VIRTUAL') {
      let next: VirtualSession;
      try {
        next = applyVirtualFill(
          this.persisted.virtual!,
          { direction: p.direction, amountInRaw: p.amountInRaw, amountOutRaw: intent.referenceAmountOutRaw, atSec: this.nowSec, exit: p.kind === 'EXIT' },
          cfg.paperVirtual.policy,
        );
      } catch (e) {
        // What the guard would have refused is a (simulated) revert, not a fill.
        this.decision = await this.event('TX_REVERTED', { ...data, simulated: true, reason: errorCode(e) });
        return;
      }
      this.decision = await this.event('PAPER_FILL', data);
      this.patch.virtual = next;
      await this.save();
    } else {
      this.decision = await this.event('PAPER_FILL', data);
    }
    this.traded = true;
  }

  /** 9 (LIVE). Simulate, then the relayer sends with write-ahead and records TX_SENT and the outcome. */
  async sendLive(p: Proposal, intent: TradeIntent, strategySignature: Hex, riskSignature: Hex, fill: Fill): Promise<void> {
    const { cfg, d } = this;
    const relayer = d.relayer!;
    const view = this.view!;
    const sim = await simulateExecute(d.primary, { guard: view.guard, intent, strategySignature, riskSignature, from: relayer.address });
    if (!sim.ok) {
      this.decision = await this.event('TX_REVERTED', { ...fill, simulated: true, reason: safeText(sim.error, 120) });
      return;
    }
    if (sim.gasEstimate > BigInt(cfg.tx.gas)) {
      this.decision = await this.event('TX_DROPPED', { ...fill, reason: 'NOT_SENT:GAS_ABOVE_LIMIT', gasEstimate: sim.gasEstimate, gasLimit: cfg.tx.gas });
      return;
    }
    const before = d.log.records;
    try {
      const r = await relayer.execute({ guard: view.guard, intent, strategySignature, riskSignature, evidenceSeq: fill.evidenceSeq, evidenceHash: fill.evidenceHash, kind: p.kind });
      if (r.status === 'success') this.traded = true;
      else if (r.status === 'timeout' && relayer.busy) this.lastError = 'TX_PENDING';
    } catch (e) {
      if (d.log.records === before) {
        // Refused before anything was signed or saved (base fee above the cap, for example): the nonce is unused.
        this.decision = await this.event('TX_DROPPED', { ...fill, reason: `NOT_SENT:${errorCode(e)}` });
        return;
      }
      this.lastError = errorCode(e);
    }
    this.adoptNewest(before);
  }

  /** The newest tape row among the records appended since `before` becomes the tick's decision. */
  adoptNewest(before: number): void {
    const paper = this.cfg.mode !== 'LIVE';
    for (const r of tailWithHashes(this.d.log, this.d.log.records - before)) {
      if (toLiveDecision(r.record, r.hash, paper) !== null) {
        this.decision = r;
        return;
      }
    }
  }

  /** 10. Anchor every cfg.anchoring.everyRecords records and after each trade. */
  async anchor(): Promise<void> {
    const { cfg, d } = this;
    if (d.log.records === 0) return;
    const last = latestAnchor(d.log, this.persisted.lastAnchor);
    const unanchored = d.log.records - (last ? last.seq + 1 : 0);
    const onTrade = this.traded && cfg.anchoring.onTrade;
    if (!onTrade && unanchored < cfg.anchoring.everyRecords) return;
    try {
      const r = await anchorNow({ cfg, log: d.log, relayer: d.relayer, nowMs: d.nowMs(), reason: onTrade ? 'TRADE' : 'SCHEDULED' });
      if (r === 'PENDING') this.lastError ??= 'ANCHOR_TX_PENDING';
    } catch (e) {
      this.lastError = `ANCHOR_FAILED: ${errorCode(e)}`;
      await this.event('ERROR', { reason: 'ANCHOR_FAILED', detail: errorCode(e) }, null).catch(() => undefined);
    }
  }

  position() {
    const v = this.valuation;
    if (v === null) return null;
    return computePosition({
      quoteRaw: v.quoteRaw,
      riskRaw: v.riskRaw,
      exitQuoteRaw: v.exitQuoteRaw,
      startEquityQuoteRaw: v.start,
      peakEquityQuoteRaw: v.peak,
      exchangeBidWad: this.sample?.bidWad ?? null,
      virtual: this.cfg.mode === 'PAPER_VIRTUAL',
    });
  }

  runState(): AgentRunState {
    if (this.killed) return 'STOPPED';
    const view = this.view;
    if (view === null) return 'RUNNING';
    const status = view.policy.status;
    if (status === 'REDUCE_ONLY' || status === 'EXPIRED' || (status === 'ACTIVE' && this.nowSec > view.policy.validUntil)) return 'REDUCE_ONLY';
    if (status === 'PAUSED' || status === 'CLOSED' || this.effective?.paused) return 'PAUSED';
    return 'RUNNING';
  }

  async fail(e: unknown): Promise<void> {
    const code = errorCode(e);
    this.lastError = code;
    await this.event('ERROR', { reason: code, detail: errorDetail(e) }).catch(() => undefined);
  }

  /** 11. Persist agent.json, build the LiveState, write it. Never throws. */
  async finish(): Promise<{ decision: LiveDecision | null; state: LiveState }> {
    const { cfg, d } = this;
    // Every tick leaves a record; every path above writes one, this is the backstop.
    if (d.log.records === this.startSeq) await this.hold('NO_DECISION').catch(() => undefined);
    try {
      if (!this.sawCandidate) this.patch.persistence = { direction: null, count: 0 };
      const cur = this.persisted;
      const added = tailWithHashes(d.log, d.log.records - this.startSeq);
      const counters = countRecords({ ...cur.counters, ticks: cur.counters.ticks + 1 }, added);
      const lastAnchor = latestAnchor(d.log, cur.lastAnchor);
      const recordsSinceAnchor = d.log.records - (lastAnchor ? lastAnchor.seq + 1 : 0);
      await d.persist.save({ ...cur, counters, lastAnchor, recordsSinceAnchor });
    } catch (e) {
      this.lastError ??= `PERSIST_FAILED: ${errorCode(e)}`;
    }
    const paper = cfg.mode !== 'LIVE';
    const decision = this.decision ? toLiveDecision(this.decision.record, this.decision.hash, paper) : null;
    let state: LiveState;
    try {
      state = this.state();
    } catch (e) {
      this.lastError = `STATE_FAILED: ${errorCode(e)}`;
      state = this.minimalState();
    }
    try {
      await d.writeState(state);
    } catch {
      // The next tick writes again; the evidence log already holds this tick.
    }
    return { decision, state };
  }

  agent(): Omit<LiveAgent, 'heartbeatAtMs' | 'loopIntervalMs' | 'startedAtMs'> {
    const { cfg, d } = this;
    return {
      state: this.runState(),
      lastError: this.lastError,
      strategySigner: d.strategy.address,
      riskSigner: this.view?.riskSigner ?? this.health?.riskSigner ?? null,
      relayer: d.relayer?.address ?? null,
      riskService: this.health === null ? 'DOWN' : this.health.ok ? 'UP' : 'DOWN',
      keys: cfg.keys.strategy.kind === 'ephemeral' ? 'EPHEMERAL' : 'CONFIGURED',
    };
  }

  state(): LiveState {
    const { cfg, d } = this;
    const cur = d.persist.get();
    const s = this.sample;
    const pool = this.pool;
    let gap = null;
    if (pool !== null && s !== null) {
      try {
        gap = gapOf(pool.priceWad, s.bidWad, s.askWad);
      } catch {
        gap = null;
      }
    }
    const market: LiveMarket = {
      exchange: s ? exchangeToLive(s) : null,
      pool: pool && this.block ? poolToLive(pool, this.block) : null,
      gap,
      gasPriceWei: this.gasPriceWei === null ? null : this.gasPriceWei.toString(),
    };
    const view = this.view;
    const limits: LiveLimits | null = view && this.base && this.effective ? { ...view.limits, base: this.base, effective: this.effective } : null;
    return buildLiveState({
      cfg,
      nowMs: d.nowMs(),
      startedAtMs: cur.startedAtMs,
      agent: this.agent(),
      market,
      edges: this.edges,
      position: this.position(),
      limits,
      overlay: this.overlay,
      log: { records: d.log.records, head: d.log.head, tail: tailWithHashes(d.log, STATE_TAIL) },
      lastAnchor: cur.lastAnchor,
      counters: cur.counters,
    });
  }

  minimalState(): LiveState {
    const { cfg, d } = this;
    const cur = d.persist.get();
    return buildLiveState({
      cfg,
      nowMs: d.nowMs(),
      startedAtMs: cur.startedAtMs,
      agent: this.agent(),
      market: { exchange: null, pool: null, gap: null, gasPriceWei: null },
      edges: [],
      position: null,
      limits: null,
      overlay: null,
      log: { records: d.log.records, head: d.log.head, tail: [] },
      lastAnchor: cur.lastAnchor,
      counters: cur.counters,
    });
  }
}

export async function strategyTick(d: TickDeps): Promise<{ decision: LiveDecision | null; state: LiveState }> {
  const t = new Tick(d);
  try {
    await t.run();
    if (!t.killed) await t.anchor();
  } catch (e) {
    await t.fail(e);
  }
  return t.finish();
}
