import { keccak256, toBytes, type Address, type Hex, type PublicClient } from 'viem';
import { readGuardAt, toSessionPolicy, toSnapshot, type PinnedBlock } from '../../../packages/chain/src/guard.js';
import { PAPER_GUARD } from '../../../packages/chain/src/intent.js';
import { canonicalJson } from '../../../packages/evidence/src/index.js';
import type { EffectiveLimits, LiveLimits } from '../../../packages/shared/src/live.js';
import type { SessionPolicy, StrategyPolicy } from '../../../packages/shared/src/index.js';
import type { Snapshot } from '../../../packages/strategy/src/index.js';
import { strategyPolicyHash, type AgentConfig, type AgentMode } from './config.js';
import type { VirtualSession } from './state.js';

/**
 * What the decision loop needs to know about the session it trades in: the policy, the strategy snapshot and the
 * limits. On-chain modes read the guard at one pinned block; PAPER_VIRTUAL builds the same shapes from a virtual
 * session that applies the guard's budget rules to paper fills.
 */
export interface SessionView {
  mode: AgentMode;
  /** PAPER_GUARD in PAPER_VIRTUAL. */
  guard: Address;
  block: PinnedBlock;
  policy: SessionPolicy;
  /** Balances are the guard's allocations (virtual balances in PAPER_VIRTUAL). */
  snapshot: Snapshot;
  sessionId: bigint;
  policyVersion: number;
  intentNonce: bigint;
  strategyPolicyHash: Hex;
  /** null in PAPER_VIRTUAL. */
  strategySigner: Address | null;
  riskSigner: Address | null;
  limits: Omit<LiveLimits, 'base' | 'effective'>;
}

const DAY_SEC = 86_400;
const EXIT_WINDOW_SEC = 24 * 3600;
const dayOf = (sec: number) => Math.floor(sec / DAY_SEC);

function limitsOf(source: LiveLimits['source'], p: SessionPolicy, sessionGross: string, dayGross: string): SessionView['limits'] {
  return {
    source,
    policyVersion: p.version,
    status: p.status,
    maxBuyPerTradeQuoteRaw: p.maxBuyPerTradeQuoteRaw,
    maxSessionGrossBuyQuoteRaw: p.maxSessionGrossBuyQuoteRaw,
    maxUtcDayGrossBuyQuoteRaw: p.maxUtcDayGrossBuyQuoteRaw,
    maxRiskInventoryRaw: p.maxRiskInventoryRaw,
    maxSellPerTradeRiskRaw: p.maxSellPerTradeRiskRaw,
    minTradeIntervalSec: p.minTradeIntervalSec,
    maxQuoteSlippageBps: p.maxQuoteSlippageBps,
    validUntil: p.validUntil,
    sessionGrossBuyQuoteRaw: sessionGross,
    dayGrossBuyQuoteRaw: dayGross,
  };
}

/**
 * On-chain modes: readGuardAt(cfg.guard) + toSessionPolicy + toSnapshot (now = nowSec, observedAt = block.timestamp);
 * throws GUARD_POLICY_HASH_MISMATCH when the on-chain strategyPolicyHash differs from strategyPolicyHash(cfg).
 * PAPER_VIRTUAL: from `virtual` (VIRTUAL_SESSION_MISSING if null) and cfg.paperVirtual.policy.
 */
export async function readSessionView(a: {
  cfg: AgentConfig;
  client: Pick<PublicClient, 'readContract'>;
  block: PinnedBlock;
  nowSec: number;
  virtual: VirtualSession | null;
  indicativeRiskValueQuoteRaw: bigint;
}): Promise<SessionView> {
  const { cfg, block } = a;
  const expectedHash = strategyPolicyHash(cfg);

  if (cfg.mode === 'PAPER_VIRTUAL') {
    const v = a.virtual;
    if (!v) throw Error('VIRTUAL_SESSION_MISSING');
    if (a.indicativeRiskValueQuoteRaw < 0n) throw Error('SNAPSHOT_VALUE_INVALID');
    const p = cfg.paperVirtual.policy;
    // Like the guard's status(): an ACTIVE session past validUntil reads as EXPIRED.
    const status: VirtualSession['status'] = v.status === 'ACTIVE' && a.nowSec > v.validUntil ? 'EXPIRED' : v.status;
    const policy: SessionPolicy = {
      version: String(v.policyVersion),
      mode: 'BOUNDED_EXECUTION',
      status,
      maxBuyPerTradeQuoteRaw: p.maxBuyPerTradeQuoteRaw,
      maxSessionGrossBuyQuoteRaw: p.maxSessionGrossBuyQuoteRaw,
      maxUtcDayGrossBuyQuoteRaw: p.maxUtcDayGrossBuyQuoteRaw,
      maxRiskInventoryRaw: p.maxRiskInventoryRaw,
      maxSellPerTradeRiskRaw: p.maxSellPerTradeRiskRaw,
      exitMaxPerTradeRiskRaw: p.exitMaxPerTradeRiskRaw,
      minTradeIntervalSec: p.minTradeIntervalSec,
      exitMinIntervalSec: p.exitMinIntervalSec,
      maxQuoteSlippageBps: p.maxQuoteSlippageBps,
      maxQuoteAgeSec: p.maxQuoteAgeSec,
      maxIntentTtlSec: p.maxIntentTtlSec,
      validAfter: v.validAfter,
      validUntil: v.validUntil,
      exitValidUntil: v.exitValidUntil,
    };
    // The guard keys the day budget by block time; a stored day that is not today counts as zero.
    const dayGross = v.dayIndex === dayOf(a.nowSec) ? v.dayGrossBuyRaw : '0';
    // Same body and hash rule as toSnapshot, so the strategy and risk code treat both modes alike.
    const body: Omit<Snapshot, 'hash'> = {
      policyHash: expectedHash,
      now: a.nowSec,
      observedAt: Number(block.timestamp),
      quoteBalanceRaw: v.quoteRaw,
      riskBalanceRaw: v.riskRaw,
      indicativeRiskValueQuoteRaw: a.indicativeRiskValueQuoteRaw.toString(),
      sessionGrossBuyRaw: v.sessionGrossBuyRaw,
      dayGrossBuyRaw: dayGross,
      lastTradeAt: v.lastTradeAt,
      lastExitAt: v.lastExitAt,
    };
    return {
      mode: cfg.mode,
      guard: PAPER_GUARD,
      block,
      policy,
      snapshot: { ...body, hash: keccak256(toBytes(canonicalJson(body))) },
      sessionId: 0n,
      policyVersion: v.policyVersion,
      intentNonce: BigInt(v.intentNonce),
      strategyPolicyHash: expectedHash,
      strategySigner: null,
      riskSigner: null,
      limits: limitsOf('VIRTUAL', policy, v.sessionGrossBuyRaw, dayGross),
    };
  }

  if (!cfg.guard) throw Error('GUARD_ADDRESS_MISSING');
  const g = await readGuardAt(a.client, cfg.guard, block);
  if (g.policy.strategyPolicyHash.toLowerCase() !== expectedHash.toLowerCase()) throw Error('GUARD_POLICY_HASH_MISMATCH');
  const policy = toSessionPolicy(g);
  return {
    mode: cfg.mode,
    guard: g.address,
    block,
    policy,
    snapshot: toSnapshot(g, { now: a.nowSec, observedAt: Number(block.timestamp), indicativeRiskValueQuoteRaw: a.indicativeRiskValueQuoteRaw }),
    sessionId: g.sessionId,
    policyVersion: g.policyVersion,
    intentNonce: g.intentNonce,
    strategyPolicyHash: g.policy.strategyPolicyHash,
    strategySigner: g.policy.strategySigner,
    riskSigner: g.policy.riskSigner,
    limits: limitsOf('ONCHAIN', policy, g.sessionGrossBuyQuoteRaw.toString(), g.dayGrossBuyQuoteRaw.toString()),
  };
}

/** startQuoteRaw / startRiskRaw, validUntil = now + sessionHours, exitValidUntil = validUntil + 24 h. */
export function newVirtualSession(cfg: AgentConfig, nowSec: number): VirtualSession {
  const validUntil = nowSec + cfg.paperVirtual.sessionHours * 3600;
  return {
    sessionId: '0',
    policyVersion: 1,
    status: 'ACTIVE',
    quoteRaw: cfg.paperVirtual.startQuoteRaw,
    riskRaw: cfg.paperVirtual.startRiskRaw,
    sessionGrossBuyRaw: '0',
    dayGrossBuyRaw: '0',
    dayIndex: dayOf(nowSec),
    lastTradeAt: 0,
    lastExitAt: 0,
    intentNonce: '0',
    validAfter: nowSec,
    validUntil,
    exitValidUntil: validUntil + EXIT_WINDOW_SEC,
  };
}

export interface VirtualFill {
  direction: 'BUY' | 'SELL';
  amountInRaw: bigint;
  amountOutRaw: bigint;
  atSec: number;
  exit: boolean;
}

/**
 * Applies the same budget rules as the guard and throws instead of filling what the guard would refuse:
 * VIRTUAL_AMOUNT_INVALID, VIRTUAL_TIME_BACKWARDS, VIRTUAL_NOT_ACTIVE, VIRTUAL_EXIT_NOT_ALLOWED, VIRTUAL_EXIT_WINDOW,
 * VIRTUAL_EXIT_CAP, VIRTUAL_EXIT_INTERVAL, VIRTUAL_TRADE_CAP, VIRTUAL_SESSION_CAP, VIRTUAL_DAY_CAP,
 * VIRTUAL_INVENTORY_CAP, VIRTUAL_SELL_CAP, VIRTUAL_INSUFFICIENT_BALANCE. The cooldown is the caller's job.
 * Advances intentNonce, like a mined execute.
 */
export function applyVirtualFill(v: VirtualSession, f: VirtualFill, policy: AgentConfig['paperVirtual']['policy']): VirtualSession {
  if (f.amountInRaw <= 0n || f.amountOutRaw <= 0n || !Number.isSafeInteger(f.atSec) || f.atSec < 0) throw Error('VIRTUAL_AMOUNT_INVALID');
  const today = dayOf(f.atSec);
  if (today < v.dayIndex) throw Error('VIRTUAL_TIME_BACKWARDS');
  const quote = BigInt(v.quoteRaw);
  const risk = BigInt(v.riskRaw);
  const dayGross = today === v.dayIndex ? BigInt(v.dayGrossBuyRaw) : 0n;
  const sessionGross = BigInt(v.sessionGrossBuyRaw);

  // After validUntil an ACTIVE session behaves as expired: sells only, under the exit caps.
  const exitMode = v.status === 'REDUCE_ONLY' || v.status === 'EXPIRED' || (v.status === 'ACTIVE' && f.atSec > v.validUntil);
  const next: VirtualSession = { ...v, dayIndex: today, dayGrossBuyRaw: dayGross.toString(), intentNonce: (BigInt(v.intentNonce) + 1n).toString() };

  if (f.exit) {
    if (f.direction !== 'SELL' || !exitMode) throw Error('VIRTUAL_EXIT_NOT_ALLOWED');
    if (f.atSec > v.exitValidUntil) throw Error('VIRTUAL_EXIT_WINDOW');
    if (f.amountInRaw > BigInt(policy.exitMaxPerTradeRiskRaw)) throw Error('VIRTUAL_EXIT_CAP');
    if (v.lastExitAt !== 0 && f.atSec - v.lastExitAt < policy.exitMinIntervalSec) throw Error('VIRTUAL_EXIT_INTERVAL');
    if (f.amountInRaw > risk) throw Error('VIRTUAL_INSUFFICIENT_BALANCE');
    return { ...next, riskRaw: (risk - f.amountInRaw).toString(), quoteRaw: (quote + f.amountOutRaw).toString(), lastExitAt: f.atSec };
  }

  if (v.status !== 'ACTIVE' || exitMode || f.atSec < v.validAfter) throw Error('VIRTUAL_NOT_ACTIVE');
  // The guard reverts BudgetExceeded inside the interval since the last non-exit trade, BUY or SELL.
  if (v.lastTradeAt !== 0 && f.atSec < v.lastTradeAt + policy.minTradeIntervalSec) throw Error('VIRTUAL_COOLDOWN');
  if (f.direction === 'BUY') {
    if (f.amountInRaw > BigInt(policy.maxBuyPerTradeQuoteRaw)) throw Error('VIRTUAL_TRADE_CAP');
    if (sessionGross + f.amountInRaw > BigInt(policy.maxSessionGrossBuyQuoteRaw)) throw Error('VIRTUAL_SESSION_CAP');
    if (dayGross + f.amountInRaw > BigInt(policy.maxUtcDayGrossBuyQuoteRaw)) throw Error('VIRTUAL_DAY_CAP');
    if (f.amountInRaw > quote) throw Error('VIRTUAL_INSUFFICIENT_BALANCE');
    if (risk + f.amountOutRaw > BigInt(policy.maxRiskInventoryRaw)) throw Error('VIRTUAL_INVENTORY_CAP');
    return {
      ...next,
      quoteRaw: (quote - f.amountInRaw).toString(),
      riskRaw: (risk + f.amountOutRaw).toString(),
      sessionGrossBuyRaw: (sessionGross + f.amountInRaw).toString(),
      dayGrossBuyRaw: (dayGross + f.amountInRaw).toString(),
      lastTradeAt: f.atSec,
    };
  }
  if (f.amountInRaw > BigInt(policy.maxSellPerTradeRiskRaw)) throw Error('VIRTUAL_SELL_CAP');
  if (f.amountInRaw > risk) throw Error('VIRTUAL_INSUFFICIENT_BALANCE');
  return { ...next, riskRaw: (risk - f.amountInRaw).toString(), quoteRaw: (quote + f.amountOutRaw).toString(), lastTradeAt: f.atSec };
}

export function withVirtualStatus(v: VirtualSession, status: VirtualSession['status']): VirtualSession {
  return { ...v, status };
}

/**
 * tradeSize = min(cfg.gap.targetTradeQuoteRaw, policy.maxBuyPerTradeQuoteRaw); minNetEdge = cfg.gap.minNetEdgeBps;
 * cooldown = policy.minTradeIntervalSec; inventoryCap = policy.maxRiskInventoryRaw; stopLoss = cfg.stop.drawdownBps;
 * buysEnabled = cfg.gap.riskEnabled; paused = false.
 */
export function baseLimits(cfg: AgentConfig, view: SessionView): EffectiveLimits {
  const target = BigInt(cfg.gap.targetTradeQuoteRaw);
  const cap = BigInt(view.policy.maxBuyPerTradeQuoteRaw);
  return {
    tradeSizeQuoteRaw: (target < cap ? target : cap).toString(),
    minNetEdgeBps: cfg.gap.minNetEdgeBps,
    cooldownSec: view.policy.minTradeIntervalSec,
    inventoryCapRaw: view.policy.maxRiskInventoryRaw,
    stopLossBps: cfg.stop.drawdownBps,
    buysEnabled: cfg.gap.riskEnabled,
    paused: false,
  };
}

/** Only the exit path reads it: buildCandidate(..., exit = true) sizes from the policy's exit cap, assessRisk skips the cost checks for exits. */
export function exitStrategyPolicy(): StrategyPolicy {
  return { targetRiskWeightBps: 0, rebalanceBandBps: 1, stopDrawdownBps: 10_000, minimumTradeQuoteRaw: '0', maxExecutionCostQuoteRaw: '0', riskEnabled: false };
}
