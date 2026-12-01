import Fastify, { type FastifyInstance } from 'fastify';
import { BaseError, type Address, type Hex, type LocalAccount, type PublicClient } from 'viem';
import { z } from 'zod';
import { readGasPrice } from '../../../packages/chain/src/execute.js';
import type { PinnedBlock } from '../../../packages/chain/src/guard.js';
import { intentDigest, intentToJson, signIntent, type TradeIntentJson } from '../../../packages/chain/src/intent.js';
import { HSK, makePoolQuote, readPool, type PoolState } from '../../../packages/chain/src/pool.js';
import { buildGapEvidence, type GapEvidence, type JsonValue } from '../../../packages/evidence/src/index.js';
import type { EvidenceLog } from '../../../packages/evidence/src/log.js';
import type { FeedResult, FeedSample } from '../../../packages/exchange/src/feed.js';
import { assessGap } from '../../../packages/risk/src/gap.js';
import { UINT256_MAX, parseUnitsStrict, type SessionPolicy } from '../../../packages/shared/src/index.js';
import type { EffectiveLimits, Overlay } from '../../../packages/shared/src/live.js';
import { applyOverlay } from '../../../packages/shared/src/overlay.js';
import type { TradeIntent } from '../../../packages/shared/src/trade-intent.js';
import { GUARD_EXECUTE_GAS_ESTIMATE } from '../../../packages/strategy/src/edge.js';
import { buildGapCandidate, type GapCandidate, type GapPolicy } from '../../../packages/strategy/src/gap.js';
import { assessRisk, buildCandidate, type Candidate, type Quote } from '../../../packages/strategy/src/index.js';
import { AGENT_MODES, type AgentConfig, type AgentMode } from './config.js';
import { baseLimits, exitStrategyPolicy, readSessionView, type SessionView } from './session-view.js';
import type { VirtualSession } from './state.js';

/**
 * The risk process: the checker in the maker-checker design. The strategy proposes a trade; this process re-derives it
 * from its own reads (its own RPC, its own exchange fetch, its own block check), builds the evidence record and the
 * intent itself, and signs first. It signs nothing it did not re-derive, and every refusal carries a reason code.
 */

// ---- the /sign protocol ----

export interface SignRequest {
  kind: 'GAP' | 'EXIT' | 'DEMO' | 'PROBE';
  mode: AgentMode;
  direction: 'BUY' | 'SELL';
  amountInRaw: string;
  referenceAmountOutRaw: string;
  requestedMinOutRaw: string;
  block: { number: string; hash: Hex };
  exchange: { bidWad: string; askWad: string; fetchedAtMs: number };
  slot: { seq: number; prev: Hex };
}

export type SignResponse =
  | { ok: true; intent: TradeIntentJson; riskSignature: Hex; riskSigner: Address; evidence: GapEvidence; evidenceHash: Hex }
  | { ok: false; reason: string; evidence: GapEvidence | null; evidenceHash: Hex | null };

const DECIMAL = /^(0|[1-9][0-9]*)$/;
// zod runs every check even after one failed, so each refinement guards its own BigInt().
const uint = z
  .string()
  .regex(DECIMAL, 'expected a decimal integer string')
  .max(78)
  .refine((v) => !DECIMAL.test(v) || BigInt(v) <= UINT256_MAX, 'above uint256');
const positive = uint.refine((v) => !DECIMAL.test(v) || BigInt(v) > 0n, 'must be greater than zero');
// Lowercased: block hashes and log heads are compared as strings, and keccak256 output is lowercase.
const bytes32 = z
  .custom<Hex>((v) => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v), 'expected 0x and 64 hex digits')
  .transform((v) => v.toLowerCase() as Hex);
const safeInt = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Every field required, nothing extra; every bigint is a decimal string on the wire. */
export const signRequestSchema = z.strictObject({
  kind: z.enum(['GAP', 'EXIT', 'DEMO', 'PROBE']),
  mode: z.enum(AGENT_MODES),
  direction: z.enum(['BUY', 'SELL']),
  amountInRaw: positive,
  referenceAmountOutRaw: positive,
  requestedMinOutRaw: uint,
  block: z.strictObject({ number: uint, hash: bytes32 }),
  exchange: z.strictObject({ bidWad: positive, askWad: positive, fetchedAtMs: safeInt }),
  slot: z.strictObject({ seq: safeInt, prev: bytes32 }),
});

// Compile-time guard: the schema's output is exactly the pinned request shape.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type SignRequestSchemaMatches = Assert<Same<z.output<typeof signRequestSchema>, SignRequest>>;

export interface RiskDeps {
  cfg: AgentConfig;
  account: LocalAccount;
  /** The secondary RPC: a different node from the strategy's. */
  client: PublicClient;
  feed: { next(): Promise<FeedResult> };
  /** PAPER_VIRTUAL only: the strategy's virtual session, read-only. */
  readVirtual: () => Promise<VirtualSession | null>;
  files: {
    killed(): Promise<boolean>;
    demoAuthorized(): Promise<boolean>;
    /** overlay.json, read-only: null when there is none; throws when it cannot be read or parsed. Absent: no overlay. */
    readOverlay?(): Promise<Overlay | null>;
  };
  /**
   * One signed demo per DEMO_TRADE file: the file's mtime now (null when there is none), and the mtime at the last
   * signed demo (kept in risk.json). Absent: the strategy consuming the file is the only one-shot.
   */
  demo?: { fileMtimeMs(): Promise<number | null>; lastSignedMtimeMs(): Promise<number | null>; markSigned(mtimeMs: number): Promise<void> };
  nowMs: () => number;
  journal: EvidenceLog;
}

/** The most a DEMO trade may spend: 5 USDT (6 decimals). */
export const DEMO_MAX_QUOTE_RAW = 5_000_000n;

const BPS = 10_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

// ---- small helpers ----

const CODE = /^([A-Z][A-Z0-9_]{2,80})(?::|$)/;
/** A typed error's code (`Error('UPPER_SNAKE')` or `Error('CODE: detail')`), else the fallback. */
const codeOf = (err: unknown, fallback: string): string => {
  const m = err instanceof Error ? CODE.exec(err.message) : null;
  return m ? m[1]! : fallback;
};
/** One line, at most 200 characters. viem's shortMessage leaves out the RPC URL and the request body. */
const oneLine = (err: unknown): string => {
  const text = err instanceof BaseError ? err.shortMessage : err instanceof Error ? err.message : String(err);
  return (text.split('\n')[0] ?? '').trim().slice(0, 200) || 'unknown error';
};
const issuesOf = (e: z.ZodError): string =>
  e.issues
    .slice(0, 3)
    .map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : 'request'}: ${i.message}`)
    .join('; ')
    .slice(0, 300);

/**
 * The pool quote pinned at N, memoised: the quoter's answer at a fixed block cannot change, and the checks ask for the
 * same amount more than once. A failed quote is not kept, so a transient RPC error can be retried.
 */
function pinnedQuote(client: Pick<PublicClient, 'simulateContract'>, blockNumber: bigint): Quote {
  const quote = makePoolQuote(client, blockNumber);
  const seen = new Map<string, Promise<bigint>>();
  return (direction, amount) => {
    const key = `${direction}:${amount}`;
    let hit = seen.get(key);
    if (hit === undefined) {
      hit = quote(direction, amount);
      seen.set(key, hit);
      hit.catch(() => seen.delete(key));
    }
    return hit;
  };
}

// ---- the decision ----

/** Everything this process read for one request, all pinned to the request's block N. */
interface Reads {
  block: PinnedBlock;
  view: SessionView;
  sample: FeedSample;
  pool: PoolState;
  gasPriceWei: bigint;
  quote: Quote;
  /** The minimum net edge the decision used (the overlay's, once read), so the record recomputes to the decision. */
  minNetEdgeBps: number;
}

/** What the request got through so far: the response and the journal say as much as is known. */
interface Trail {
  request: SignRequest | null;
  block: PinnedBlock | null;
  reads: Reads | null;
}

type Decision =
  | { action: 'REFUSE'; reason: string; detail?: string }
  | { action: 'SIGN'; reasonCode: string; floor: bigint; demoMtimeMs?: number };

const refuse = (reason: string, detail?: string): Decision => (detail === undefined ? { action: 'REFUSE', reason } : { action: 'REFUSE', reason, detail });

/** The strategy may ask for a stricter floor, never a looser one, and never one above the quote it signs against. */
function withRequestedFloor(req: SignRequest, riskFloor: bigint, reasonCode: string): Decision {
  const requested = BigInt(req.requestedMinOutRaw);
  const floor = requested > riskFloor ? requested : riskFloor;
  if (floor === 0n) return refuse('FLOOR_ZERO');
  if (floor > BigInt(req.referenceAmountOutRaw)) return refuse('FLOOR_ABOVE_QUOTE');
  return { action: 'SIGN', reasonCode, floor };
}

/** The owner's overlay over the base limits, read-only. An overlay that cannot be read or applied refuses GAP and DEMO. */
async function ownerLimits(deps: RiskDeps, view: SessionView): Promise<{ limits: EffectiveLimits } | { refusal: Decision }> {
  try {
    const overlay = deps.files.readOverlay === undefined ? null : await deps.files.readOverlay();
    return { limits: applyOverlay(baseLimits(deps.cfg, view), overlay, view.policy.version) };
  } catch (err) {
    return { refusal: refuse('OVERLAY_INVALID', oneLine(err)) };
  }
}

/** The overlay binds the checker too (defence in depth), for GAP and DEMO; an exit is never held back by it. */
function overlayGate(req: SignRequest, eff: EffectiveLimits): Decision | null {
  if (eff.paused) return refuse('PAUSED_BY_OWNER');
  if (req.direction === 'BUY' && !eff.buysEnabled) return refuse('BUYS_DISABLED');
  if (req.direction === 'BUY' && BigInt(req.amountInRaw) > BigInt(eff.tradeSizeQuoteRaw)) {
    return refuse('OVERLAY_SIZE_EXCEEDED', `above the overlay trade size ${eff.tradeSizeQuoteRaw}`);
  }
  return null;
}

/** The session policy with the overlay's cooldown and inventory cap: each can only be stricter. */
function withOwnerLimits(p: SessionPolicy, eff: EffectiveLimits): SessionPolicy {
  const cap = BigInt(eff.inventoryCapRaw) < BigInt(p.maxRiskInventoryRaw) ? eff.inventoryCapRaw : p.maxRiskInventoryRaw;
  return { ...p, minTradeIntervalSec: Math.max(p.minTradeIntervalSec, eff.cooldownSec), maxRiskInventoryRaw: cap };
}

/**
 * The gap policy the legality re-check runs with: the overlay's minimum edge, buys switch and trade size. A SELL is
 * sized in WHSK at the exchange mid, and the strategy measured it at its own mid, which can sit up to
 * maxExchangeDivergenceBps from this process's (a larger move is refused as EXCHANGE_MOVED), so the SELL size allowance
 * gets that much slack and a tick between the two fetches is not a refusal. BUY sizes are in USDT and need none. The
 * guard's own caps (maxSellPerTradeRiskRaw) are untouched.
 */
function decisionGap(cfg: AgentConfig, eff: EffectiveLimits, direction: 'BUY' | 'SELL'): GapPolicy {
  const size = BigInt(eff.tradeSizeQuoteRaw);
  const target = direction === 'BUY' ? size : ceilDiv(size * (BPS + BigInt(cfg.risk.maxExchangeDivergenceBps)), BPS);
  return { ...cfg.gap, minNetEdgeBps: eff.minNetEdgeBps, riskEnabled: eff.buysEnabled, targetTradeQuoteRaw: target.toString() };
}

async function checkGap(req: SignRequest, r: Reads, deps: RiskDeps): Promise<Decision> {
  const { cfg } = deps;
  const amountIn = BigInt(req.amountInRaw);

  const owner = await ownerLimits(deps, r.view);
  if ('refusal' in owner) return owner.refusal;
  const eff = owner.limits;
  r.minNetEdgeBps = eff.minNetEdgeBps;
  const gate = overlayGate(req, eff);
  if (gate !== null) return gate;

  // Depth: the edge is measured against the top of the book, so the trade has to fit in it (times depthCapBps).
  const capBps = BigInt(cfg.sizing.depthCapBps);
  if (req.direction === 'BUY') {
    const cap = (r.sample.bidDepthQuoteRaw * capBps) / BPS;
    if (amountIn > cap) return refuse('DEPTH_EXCEEDED', `BUY ${amountIn} above ${cap} (bid depth x depthCapBps)`);
  } else {
    let askWhsk: bigint;
    try {
      askWhsk = BigInt(parseUnitsStrict(r.sample.askQty, 18));
    } catch {
      return refuse('DEPTH_UNKNOWN', `ask quantity ${r.sample.askQty} does not parse`);
    }
    const cap = (askWhsk * capBps) / BPS;
    if (amountIn > cap) return refuse('DEPTH_EXCEEDED', `SELL ${amountIn} above ${cap} (ask quantity x depthCapBps)`);
  }

  // The request's own size (assessGap checks only the size it derives itself): a BUY by its amount, a SELL by what the pool pays.
  const minTrade = BigInt(cfg.gap.minTradeQuoteRaw);
  const tradeQuote = req.direction === 'BUY' ? amountIn : await r.quote('SELL', amountIn);
  if (tradeQuote < minTrade) return refuse('TOO_SMALL', `${tradeQuote} below minTradeQuoteRaw ${minTrade}`);

  const { snapshot, policy } = r.view;
  const candidate: GapCandidate = {
    id: `${snapshot.hash}:${policy.version}:${req.direction}:${req.amountInRaw}`,
    kind: 'GAP',
    direction: req.direction,
    amountInRaw: req.amountInRaw,
    referenceAmountOutRaw: req.referenceAmountOutRaw,
    minOutRaw: req.requestedMinOutRaw,
    snapshotHash: snapshot.hash,
    policyVersion: policy.version,
    // assessGap re-derives the edge from this process's data; the strategy's own figures are not an input to it.
    edge: { impliedOutRaw: '0', grossBps: 0, gasQuoteRaw: '0', gasBps: 0, netBps: 0 },
  };
  const a = await assessGap(
    {
      candidate,
      candidateExchange: { bidWad: BigInt(req.exchange.bidWad), askWad: BigInt(req.exchange.askWad) },
      snapshot,
      policy: withOwnerLimits(policy, eff),
      gap: decisionGap(cfg, eff, req.direction),
      riskParams: {
        maxExchangeDivergenceBps: cfg.risk.maxExchangeDivergenceBps,
        crossCheckBandBps: cfg.risk.crossCheckBandBps,
        requireCrossCheck: cfg.risk.requireCrossCheck,
      },
      gasUnits: GUARD_EXECUTE_GAS_ESTIMATE,
    },
    {
      fetchExchange: async () => r.sample,
      // The independent reference: the pool's marginal price at N (no fee, no impact).
      crossCheck: async () => ({ midWad: r.pool.priceWad, source: 'HSKSWAP_POOL_MARGINAL' }),
      quoteAtBlock: r.quote,
      gasPriceWei: async () => r.gasPriceWei,
      nowMs: deps.nowMs,
    },
  );
  if (!a.allowed) return refuse(a.reason);
  return withRequestedFloor(req, BigInt(a.minOutRaw), 'OK');
}

async function checkExit(req: SignRequest, r: Reads): Promise<Decision> {
  if (req.direction !== 'SELL') return refuse('EXIT_MUST_SELL');
  const { snapshot, policy } = r.view;
  const legal = await buildCandidate(snapshot, policy, exitStrategyPolicy(), r.quote, true);
  if (legal === null) return refuse('EXIT_NOT_ALLOWED');
  if (BigInt(req.amountInRaw) > BigInt(legal.amountInRaw)) return refuse('EXIT_EXCEEDS_LIMITS', `exit cap ${legal.amountInRaw}`);
  const c: Candidate = {
    id: `${snapshot.hash}:${policy.version}:SELL:${req.amountInRaw}`,
    direction: 'SELL',
    amountInRaw: req.amountInRaw,
    referenceAmountOutRaw: req.referenceAmountOutRaw,
    snapshotHash: snapshot.hash,
    policyVersion: policy.version,
    kind: 'DETERMINISTIC_EXIT',
  };
  const a = await assessRisk(c, snapshot, policy, exitStrategyPolicy(), r.quote);
  if (!a.allowed || a.minOutRaw === null) {
    // One code for one condition across kinds: the strategy rebuilds the intent either way.
    return refuse(a.reason === 'REFERENCE_QUOTE_CHANGED_REBUILD_INTENT' ? 'REFERENCE_QUOTE_MISMATCH' : a.reason);
  }
  return withRequestedFloor(req, BigInt(a.minOutRaw), 'EXIT');
}

async function checkDemo(req: SignRequest, r: Reads, deps: RiskDeps): Promise<Decision> {
  const { cfg } = deps;
  if (req.direction !== 'BUY') return refuse('DEMO_BUY_ONLY');
  const amountIn = BigInt(req.amountInRaw);
  if (amountIn > DEMO_MAX_QUOTE_RAW) return refuse('DEMO_TOO_LARGE', `at most ${DEMO_MAX_QUOTE_RAW}`);
  let authorized: boolean;
  try {
    authorized = await deps.files.demoAuthorized();
  } catch {
    authorized = false;
  }
  if (!authorized) return refuse('DEMO_NOT_AUTHORIZED');
  // One signed demo per DEMO_TRADE file: the strategy consumes the file, and this process also remembers its mtime.
  let fileMtimeMs: number | null = null;
  if (deps.demo !== undefined) {
    try {
      fileMtimeMs = await deps.demo.fileMtimeMs();
      if (fileMtimeMs === null) return refuse('DEMO_NOT_AUTHORIZED');
      if ((await deps.demo.lastSignedMtimeMs()) === fileMtimeMs) return refuse('DEMO_ALREADY_SIGNED');
    } catch (err) {
      return refuse('DEMO_STATE_UNREADABLE', oneLine(err));
    }
  }

  const owner = await ownerLimits(deps, r.view);
  if ('refusal' in owner) return owner.refusal;
  const eff = owner.limits;
  r.minNetEdgeBps = eff.minNetEdgeBps;
  const gate = overlayGate(req, eff);
  if (gate !== null) return gate;
  const policy = withOwnerLimits(r.view.policy, eff);

  // A demo never replaces an organic trade: the gap check on this process's own data, sized and thresholded like the
  // strategy's tick (overlay size and minimum, capped by the bid depth), must find no edge, and only that.
  const depthCap = (r.sample.bidDepthQuoteRaw * BigInt(cfg.sizing.depthCapBps)) / BPS;
  const effSize = BigInt(eff.tradeSizeQuoteRaw);
  const organic = await buildGapCandidate(
    {
      snapshot: r.view.snapshot,
      nowMs: deps.nowMs(),
      exchange: { bidWad: r.sample.bidWad, askWad: r.sample.askWad, fetchedAtMs: r.sample.fetchedAtMs },
      gasPriceWei: r.gasPriceWei,
      gasUnits: GUARD_EXECUTE_GAS_ESTIMATE,
      gap: { ...cfg.gap, minNetEdgeBps: eff.minNetEdgeBps, riskEnabled: eff.buysEnabled, targetTradeQuoteRaw: (effSize < depthCap ? effSize : depthCap).toString() },
    },
    policy,
    r.quote,
  );
  if (organic.action === 'TRADE') return refuse('DEMO_ORGANIC_TRADE_AVAILABLE');
  if (organic.reason !== 'EDGE_BELOW_MINIMUM') return refuse(organic.reason);

  // The demo's own size inside the session's budgets: what the guard checks for any BUY.
  const s = r.view.snapshot;
  const left = (cap: string, used: string) => {
    const d = BigInt(cap) - BigInt(used);
    return d > 0n ? d : 0n;
  };
  if (
    amountIn > BigInt(s.quoteBalanceRaw) ||
    amountIn > BigInt(policy.maxBuyPerTradeQuoteRaw) ||
    amountIn > left(policy.maxSessionGrossBuyQuoteRaw, s.sessionGrossBuyRaw) ||
    amountIn > left(policy.maxUtcDayGrossBuyQuoteRaw, s.dayGrossBuyRaw)
  ) {
    return refuse('DEMO_EXCEEDS_LIMITS');
  }
  const poolOut = await r.quote('BUY', amountIn);
  if (poolOut !== BigInt(req.referenceAmountOutRaw)) return refuse('REFERENCE_QUOTE_MISMATCH');
  if (poolOut > left(policy.maxRiskInventoryRaw, s.riskBalanceRaw)) return refuse('DEMO_EXCEEDS_LIMITS');
  // No edge to protect: the floor is the guard's own lower bound.
  const d = withRequestedFloor(req, (poolOut * (BPS - BigInt(policy.maxQuoteSlippageBps))) / BPS, 'DEMO_TRADE');
  return d.action === 'SIGN' && fileMtimeMs !== null ? { ...d, demoMtimeMs: fileMtimeMs } : d;
}

/** Steps 1 to 5 of the contract, then the reorg re-check. Returns at the first failure; `trail` records how far it got. */
async function decide(raw: unknown, deps: RiskDeps, trail: Trail): Promise<Decision> {
  const { cfg } = deps;

  // 1. The request, the mode and the KILL file.
  const parsed = signRequestSchema.safeParse(raw);
  if (!parsed.success) return refuse('REQUEST_INVALID', issuesOf(parsed.error));
  const req = parsed.data;
  trail.request = req;
  if (req.mode !== cfg.mode) return refuse('MODE_MISMATCH', `request ${req.mode}, risk process ${cfg.mode}`);
  if (req.kind !== 'EXIT') {
    let killed: boolean;
    try {
      killed = await deps.files.killed();
    } catch (err) {
      return refuse('KILL_CHECK_FAILED', oneLine(err));
    }
    if (killed) return refuse('KILL_SWITCH');
  }
  // A probe needs a floor above the pool quote, which prepareTypedIntent refuses: out of this build. Refused before
  // any read, so it costs no exchange request.
  if (req.kind === 'PROBE') return refuse('NOT_IMPLEMENTED');

  // 2. Block N, on this process's own RPC.
  const n = BigInt(req.block.number);
  let block: PinnedBlock;
  try {
    const b = await deps.client.getBlock({ blockNumber: n });
    if (b.number !== n || !b.hash) return refuse('BLOCK_UNKNOWN', 'the node answered with another block');
    block = { number: b.number, hash: b.hash.toLowerCase() as Hex, timestamp: b.timestamp };
  } catch (err) {
    return refuse('BLOCK_UNKNOWN', oneLine(err));
  }
  if (block.hash !== req.block.hash) return refuse('BLOCK_HASH_MISMATCH', `block ${n} is ${block.hash} here`);
  let head: bigint;
  try {
    head = await deps.client.getBlockNumber({ cacheTime: 0 });
  } catch (err) {
    return refuse('BLOCK_HEAD_UNAVAILABLE', oneLine(err));
  }
  if (head - n > BigInt(cfg.risk.maxBlockDistance)) return refuse('BLOCK_TOO_OLD', `head ${head}, block ${n}, max distance ${cfg.risk.maxBlockDistance}`);
  trail.block = block;

  // 3. The session at N. PAPER_VIRTUAL reads the strategy's virtual session, read-only.
  let virtual: VirtualSession | null = null;
  if (cfg.mode === 'PAPER_VIRTUAL') {
    try {
      virtual = await deps.readVirtual();
    } catch (err) {
      return refuse('VIRTUAL_SESSION_UNREADABLE', oneLine(err));
    }
  }
  let view: SessionView;
  try {
    // The indicative risk value only feeds the rebalance path, which no kind here uses.
    view = await readSessionView({ cfg, client: deps.client, block, nowSec: Math.floor(deps.nowMs() / 1000), virtual, indicativeRiskValueQuoteRaw: 0n });
  } catch (err) {
    return refuse(codeOf(err, 'SESSION_UNREADABLE'), oneLine(err));
  }
  // A signature from a key the policy does not name is worthless on-chain (the owner may have rotated it).
  if (cfg.mode !== 'PAPER_VIRTUAL' && view.riskSigner?.toLowerCase() !== deps.account.address.toLowerCase()) {
    return refuse('RISK_SIGNER_MISMATCH', `the guard names ${view.riskSigner ?? 'no risk signer'}`);
  }

  // 4. Its own exchange fetch, pool state and gas price (in parallel; refusals keep this order).
  const [feedR, poolR, gasR] = await Promise.allSettled([deps.feed.next(), readPool(deps.client, n), readGasPrice(deps.client)]);
  if (feedR.status === 'rejected') return refuse('EXCHANGE_ERROR', oneLine(feedR.reason));
  if (!feedR.value.ok) return refuse(feedR.value.reason, feedR.value.detail);
  if (poolR.status === 'rejected') return refuse(codeOf(poolR.reason, 'POOL_UNAVAILABLE'), oneLine(poolR.reason));
  if (gasR.status === 'rejected') return refuse('GAS_UNAVAILABLE', oneLine(gasR.reason));
  const reads: Reads = {
    block,
    view,
    sample: feedR.value.sample,
    pool: poolR.value,
    gasPriceWei: gasR.value.gasPriceWei,
    quote: pinnedQuote(deps.client, n),
    minNetEdgeBps: cfg.gap.minNetEdgeBps,
  };
  trail.reads = reads;

  // 5. The kind's own rule. A throw here is a failed read (quote, policy range), not a crash.
  let d: Decision;
  try {
    d = req.kind === 'GAP' ? await checkGap(req, reads, deps) : req.kind === 'EXIT' ? await checkExit(req, reads) : await checkDemo(req, reads, deps);
  } catch (err) {
    d = refuse(codeOf(err, 'QUOTE_UNAVAILABLE'), oneLine(err));
  }

  // 6. Block N must still be the block every read above came from: a reorg in between would mix two blocks, and the
  // reads would then be evidence of nothing, so no record is built.
  let again: Hex | null;
  try {
    const b = await deps.client.getBlock({ blockNumber: n });
    again = b.hash ? (b.hash.toLowerCase() as Hex) : null;
  } catch (err) {
    trail.reads = null;
    return refuse('BLOCK_UNKNOWN', `block ${n} could not be read again: ${oneLine(err)}`);
  }
  if (again !== block.hash) {
    trail.reads = null;
    return refuse('BLOCK_HASH_MISMATCH', `block ${n} changed while it was being read`);
  }
  return d;
}

// ---- evidence, intent, journal ----

/** Step 6: the gap evidence record at the strategy's slot, from this process's own reads only. */
function evidenceFor(deps: RiskDeps, req: SignRequest, r: Reads, action: 'SIGN' | 'REFUSE', reasonCode: string, poolOutRaw: bigint): { evidence: GapEvidence; hash: Hex } {
  const { cfg } = deps;
  const { block, pool, sample } = r;
  return buildGapEvidence(
    {
      decidedAtMs: deps.nowMs(),
      chainId: cfg.chainId,
      block: { number: block.number.toString(), hash: block.hash, timestamp: Number(block.timestamp) },
      pool: { address: HSK.pool, fee: HSK.poolFee, sqrtPriceX96: pool.sqrtPriceX96.toString(), tick: pool.tick, liquidity: pool.liquidity.toString() },
      gasPriceWei: r.gasPriceWei,
      exchange: {
        venue: sample.venue,
        symbol: sample.symbol,
        source: sample.source,
        fetchedAtMs: sample.fetchedAtMs,
        bookChangedAtMs: sample.bookChangedAtMs,
        bidWad: sample.bidWad,
        askWad: sample.askWad,
        bidQty: sample.bidQty,
        askQty: sample.askQty,
        raw: sample.raw,
      },
      quote: { direction: req.direction, amountInRaw: BigInt(req.amountInRaw), poolOutRaw, quoter: HSK.quoter },
      params: {
        minNetEdgeBps: r.minNetEdgeBps,
        safetyBufferBps: cfg.gap.safetyBufferBps,
        maxQuoteSlippageBps: r.view.policy.maxQuoteSlippageBps,
        gasUnits: GUARD_EXECUTE_GAS_ESTIMATE,
      },
      decision: { action, reasonCode },
    },
    req.slot.prev,
    req.slot.seq,
  );
}

/**
 * Step 7, per the guard: quoteObservedAt is block N's timestamp; nonce, session, version and policy hash are the
 * session's at N. LIVE lives min(cfg ttl, policy ttl); a paper intent's deadline is quoteObservedAt, so it can never be
 * mined (any later block is past it).
 */
function intentFor(cfg: AgentConfig, req: SignRequest, r: Reads, floor: bigint, evidenceHash: Hex): TradeIntent {
  const { block, view } = r;
  const quoteObservedAt = block.timestamp;
  const ttl = BigInt(Math.min(cfg.intent.ttlSec, view.policy.maxIntentTtlSec));
  return {
    sessionId: view.sessionId,
    policyVersion: view.policyVersion,
    strategyPolicyHash: view.strategyPolicyHash,
    intentNonce: view.intentNonce,
    direction: req.direction === 'BUY' ? 0 : 1,
    amountInRaw: BigInt(req.amountInRaw),
    referenceAmountOutRaw: BigInt(req.referenceAmountOutRaw),
    amountOutMinimumRaw: floor,
    quoteObservedAt,
    quoteBlockNumber: block.number,
    quoteBlockHash: block.hash,
    deadline: cfg.mode === 'LIVE' ? quoteObservedAt + ttl : quoteObservedAt,
    evidenceHash,
  };
}

const requestJson = (r: SignRequest): JsonValue => ({
  kind: r.kind,
  mode: r.mode,
  direction: r.direction,
  amountInRaw: r.amountInRaw,
  referenceAmountOutRaw: r.referenceAmountOutRaw,
  requestedMinOutRaw: r.requestedMinOutRaw,
  block: { number: r.block.number, hash: r.block.hash },
  exchange: { bidWad: r.exchange.bidWad, askWad: r.exchange.askWad, fetchedAtMs: r.exchange.fetchedAtMs },
  slot: { seq: r.slot.seq, prev: r.slot.prev },
});

/** Step 8: one journal event per request, holding the request, the evidence hash, the intent digest and the reason. */
function journalEvent(deps: RiskDeps, kind: 'SIGNED' | 'REFUSED' | 'ERROR', trail: Trail, data: { [k: string]: JsonValue }) {
  const b = trail.block;
  return deps.journal.appendEvent({
    atMs: deps.nowMs(),
    chainId: deps.cfg.chainId,
    kind,
    block: b === null ? null : { number: b.number.toString(), hash: b.hash, timestamp: Number(b.timestamp) },
    data: { request: trail.request === null ? null : requestJson(trail.request), ...data },
  });
}

interface Outcome {
  response: SignResponse;
  intentDigest: Hex | null;
}

/** A refusal, with a REFUSE record when exchange, pool and quote data exist. Journaling it is best effort: a refusal is safe. */
async function refused(deps: RiskDeps, trail: Trail, reason: string, detail?: string): Promise<Outcome> {
  let evidence: GapEvidence | null = null;
  let evidenceHash: Hex | null = null;
  const { request, reads } = trail;
  if (request !== null && reads !== null) {
    const poolOut = await reads.quote(request.direction, BigInt(request.amountInRaw)).catch(() => null);
    if (poolOut !== null) ({ evidence, hash: evidenceHash } = evidenceFor(deps, request, reads, 'REFUSE', reason, poolOut));
  }
  await journalEvent(deps, 'REFUSED', trail, {
    kind: request?.kind ?? null,
    reason,
    evidenceHash,
    intentDigest: null,
    ...(detail === undefined ? {} : { detail }),
  }).catch(() => undefined);
  return { response: { ok: false, reason, evidence, evidenceHash }, intentDigest: null };
}

async function signed(deps: RiskDeps, trail: Trail, req: SignRequest, r: Reads, reasonCode: string, floor: bigint, demoMtimeMs: number | undefined): Promise<Outcome> {
  // The memoised quote at N: the same number the kind's check compared with the reference.
  const poolOut = await r.quote(req.direction, BigInt(req.amountInRaw));
  const { evidence, hash } = evidenceFor(deps, req, r, 'SIGN', reasonCode, poolOut);
  const intent = intentFor(deps.cfg, req, r, floor, hash);
  let digest: Hex;
  let riskSignature: Hex;
  try {
    digest = intentDigest(r.view.guard, intent);
    riskSignature = await signIntent(deps.account, r.view.guard, intent);
  } catch (err) {
    return refused(deps, trail, 'INTENT_INVALID', oneLine(err));
  }
  // A demo is spent before its signature can leave: a failure here means no demo, never a second one.
  if (demoMtimeMs !== undefined && deps.demo !== undefined) {
    try {
      await deps.demo.markSigned(demoMtimeMs);
    } catch (err) {
      return refused(deps, trail, 'RISK_STATE_FAILED', oneLine(err));
    }
  }
  // The signature leaves this process only once the journal holds it.
  try {
    await journalEvent(deps, 'SIGNED', trail, {
      kind: req.kind,
      reason: reasonCode,
      evidenceHash: hash,
      intentDigest: digest,
      intentNonce: intent.intentNonce.toString(),
      amountOutMinimumRaw: floor.toString(),
      deadline: intent.deadline.toString(),
    });
  } catch (err) {
    return refused(deps, trail, 'RISK_JOURNAL_FAILED', oneLine(err));
  }
  return {
    response: { ok: true, intent: intentToJson(intent), riskSignature, riskSigner: deps.account.address, evidence, evidenceHash: hash },
    intentDigest: digest,
  };
}

async function signOutcome(raw: unknown, deps: RiskDeps): Promise<Outcome> {
  const trail: Trail = { request: null, block: null, reads: null };
  try {
    const d = await decide(raw, deps, trail);
    if (d.action === 'REFUSE') return await refused(deps, trail, d.reason, d.detail);
    if (trail.request === null || trail.reads === null) return await refused(deps, trail, 'RISK_INTERNAL_ERROR');
    return await signed(deps, trail, trail.request, trail.reads, d.reasonCode, d.floor, d.demoMtimeMs);
  } catch (err) {
    await journalEvent(deps, 'ERROR', trail, { reason: 'RISK_INTERNAL_ERROR', detail: oneLine(err) }).catch(() => undefined);
    return { response: { ok: false, reason: 'RISK_INTERNAL_ERROR', evidence: null, evidenceHash: null }, intentDigest: null };
  }
}

/** Never throws: unexpected errors answer { ok: false, reason: 'RISK_INTERNAL_ERROR' } and are journaled as ERROR. */
export async function handleSign(req: unknown, deps: RiskDeps): Promise<SignResponse> {
  return (await signOutcome(req, deps)).response;
}

// ---- the HTTP service ----

export interface RiskAppHooks {
  /** Called once per /sign request after the answer is decided (risk-main logs it and counts it). Errors are ignored. */
  onSign?: (e: { request: unknown; response: SignResponse; intentDigest: Hex | null; ms: number }) => void | Promise<void>;
}

// A browser page that rebinds its own hostname to 127.0.0.1 still sends that hostname: only loopback names are served.
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?$/i;

const failure = (reason: string) => ({ ok: false as const, reason, evidence: null, evidenceHash: null });

/** fastify app with POST /sign and GET /health; the caller listens on 127.0.0.1 only. */
export function buildRiskApp(deps: RiskDeps, hooks: RiskAppHooks = {}): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  // JSON only. fastify also parses text/plain by default, which a browser page may POST without a CORS preflight;
  // without it every browser request needs a preflight, and this server approves none.
  app.removeContentTypeParser('text/plain');

  // One request at a time: two can never race for the same exchange sample or intent nonce.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };

  app.addHook('onRequest', async (req, reply) => {
    if (!LOOPBACK_HOST.test(req.headers.host ?? '')) return reply.code(403).send(failure('HOST_REJECTED'));
  });
  // Body parsing failures (bad JSON, wrong content type, over 64 KB) answer in the protocol's own shape.
  app.setErrorHandler((err: unknown, _req, reply) => {
    const code = typeof err === 'object' && err !== null ? (err as { statusCode?: unknown }).statusCode : undefined;
    const status = typeof code === 'number' && code >= 400 && code < 600 ? code : 500;
    const reason = status === 413 ? 'REQUEST_TOO_LARGE' : status < 500 ? 'REQUEST_INVALID' : 'RISK_INTERNAL_ERROR';
    return reply.code(status).send(failure(reason));
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send(failure('NOT_FOUND')));

  app.post('/sign', async (req) => {
    const startedAt = Date.now();
    const { response, intentDigest: digest } = await serial(() => signOutcome(req.body, deps));
    if (hooks.onSign) {
      const onSign = hooks.onSign;
      await (async () => onSign({ request: req.body, response, intentDigest: digest, ms: Date.now() - startedAt }))().catch(() => undefined);
    }
    return response;
  });

  app.get('/health', async () => {
    let block: string | null = null;
    try {
      block = (await deps.client.getBlockNumber({ cacheTime: 0 })).toString();
    } catch {
      // The service answers; a null block says its RPC does not.
    }
    return { ok: true, riskSigner: deps.account.address, mode: deps.cfg.mode, block };
  });

  return app;
}
