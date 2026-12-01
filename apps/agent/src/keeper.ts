import { resolve } from 'node:path';
import { BaseError, TransactionReceiptNotFoundError, type Hex, type LocalAccount, type PublicClient } from 'viem';
import { makeWalletClient } from '../../../packages/chain/src/client.js';
import { reasonCode, sendEnterReduceOnly, waitMined, type MinedResult } from '../../../packages/chain/src/execute.js';
import { pinBlock, readGuardAt, type GuardState, type PinnedBlock } from '../../../packages/chain/src/guard.js';
import { makePoolQuote } from '../../../packages/chain/src/pool.js';
import type { AgentEvent, JsonValue } from '../../../packages/evidence/src/index.js';
import type { EvidenceLog } from '../../../packages/evidence/src/log.js';
import type { Overlay } from '../../../packages/shared/src/live.js';
import type { AgentConfig } from './config.js';
import { livePaths, readJson, riskPersistSchema, writeJsonAtomic, type PendingTx, type RiskPersist } from './state.js';

/**
 * The risk process's keeper. It watches the on-chain session and puts the guard into reduce-only on a stop-loss, a KILL
 * file or a lost valuation. The guard lets the policy's risk signer call enterReduceOnly, so this key sends it. The
 * loss is measured against the session's start equity (fixed at its first valuation); the strategy's drawdown against
 * the peak is for display only.
 */
export const KEEPER_INTERVAL_MS = 15_000;

export type KeeperTrigger = 'STOP_LOSS' | 'KILL_SWITCH' | 'VALUATION_TIMEOUT';

export interface KeeperState {
  sessionId: string | null;
  startEquityQuoteRaw: bigint | null;
  breaches: number;
  lastValuationAtMs: number | null;
  /** When reduce-only was issued for this session: the tx's write-ahead time (LIVE) or the record's time (PAPER_ONCHAIN). */
  reduceOnlySentAtMs: number | null;
  pending: PendingTx | null;
}

export interface KeeperDeps {
  cfg: AgentConfig;
  account: LocalAccount;
  /** Reads (the secondary RPC). */
  client: PublicClient;
  /** Every RPC the reduce-only transaction is sent to. */
  broadcast: PublicClient[];
  files: { killed(): Promise<boolean>; readOverlay(): Promise<Overlay | null> };
  nowMs: () => number;
  journal: EvidenceLog;
}

/** keeperTick stopped part-way. `state` holds everything the tick did, including a transaction it already broadcast. */
export class KeeperTickError extends Error {
  constructor(
    message: string,
    readonly state: KeeperState,
  ) {
    super(message);
    this.name = 'KeeperTickError';
  }
}

const BPS = 10_000n;

const oneLine = (err: unknown): string => {
  const text = err instanceof BaseError ? err.shortMessage : err instanceof Error ? err.message : String(err);
  return (text.split('\n')[0] ?? '').trim().slice(0, 200) || 'unknown error';
};

// ---- risk.json ----

export function emptyRiskPersist(): RiskPersist {
  return { version: 1, signed: 0, refused: 0, lastSignedIntentNonce: null, reduceOnlySentAtMs: null, pending: null, sessionId: null, startEquityQuoteRaw: null, breaches: 0, lastValuationAtMs: null };
}

export function keeperStateFrom(p: RiskPersist): KeeperState {
  return {
    sessionId: p.sessionId,
    startEquityQuoteRaw: p.startEquityQuoteRaw === null ? null : BigInt(p.startEquityQuoteRaw),
    breaches: p.breaches,
    lastValuationAtMs: p.lastValuationAtMs,
    reduceOnlySentAtMs: p.reduceOnlySentAtMs,
    pending: p.pending,
  };
}

const locks = new Map<string, Promise<unknown>>();

/**
 * Read-modify-write of risk.json, one at a time per file: the signer's counters and the keeper's fields share it. A
 * corrupt or invalid file throws (readJson) instead of being reset, so a write-ahead can never land on a guess.
 */
export function updateRiskPersist(path: string, fn: (p: RiskPersist) => RiskPersist): Promise<RiskPersist> {
  const key = resolve(path);
  const run = (locks.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      const next = fn((await readJson(path, riskPersistSchema)) ?? emptyRiskPersist());
      await writeJsonAtomic(path, next);
      return next;
    });
  locks.set(key, run);
  run
    .finally(() => {
      if (locks.get(key) === run) locks.delete(key);
    })
    .catch(() => undefined);
  return run;
}

const saveKeeper = (cfg: AgentConfig, s: KeeperState) =>
  updateRiskPersist(livePaths(cfg.dataDir).risk, (p) => ({
    ...p,
    sessionId: s.sessionId,
    startEquityQuoteRaw: s.startEquityQuoteRaw === null ? null : s.startEquityQuoteRaw.toString(),
    breaches: s.breaches,
    lastValuationAtMs: s.lastValuationAtMs,
    reduceOnlySentAtMs: s.reduceOnlySentAtMs,
    pending: s.pending,
  }));

const sameKeeper = (a: KeeperState, b: KeeperState) =>
  a.sessionId === b.sessionId &&
  a.startEquityQuoteRaw === b.startEquityQuoteRaw &&
  a.breaches === b.breaches &&
  a.lastValuationAtMs === b.lastValuationAtMs &&
  a.reduceOnlySentAtMs === b.reduceOnlySentAtMs &&
  JSON.stringify(a.pending) === JSON.stringify(b.pending);

// ---- the rules ----

/** min(cfg.stop.drawdownBps, overlay.stopLossBps), the overlay only when it was made for the guard's policy version. */
export function stopThresholdBps(cfg: AgentConfig, overlay: Overlay | null, policyVersion: number): number {
  const base = cfg.stop.drawdownBps;
  const o = overlay?.stopLossBps;
  if (overlay === null || overlay.policyVersion !== String(policyVersion) || o === undefined || !Number.isSafeInteger(o) || o < 0) return base;
  return Math.min(base, o);
}

/** allocatedQuote + what the pool pays at N for allocatedRisk (the only place the guard can sell); null when the quote fails. */
async function equityAt(client: Pick<PublicClient, 'simulateContract'>, g: GuardState, block: PinnedBlock): Promise<bigint | null> {
  if (g.allocatedRiskRaw === 0n) return g.allocatedQuoteRaw;
  try {
    return g.allocatedQuoteRaw + (await makePoolQuote(client, block.number)('SELL', g.allocatedRiskRaw));
  } catch {
    return null;
  }
}

const blockJson = (b: PinnedBlock) => ({ number: b.number.toString(), hash: b.hash, timestamp: Number(b.timestamp) });

/** Valuation, breach count and triggers for an ACTIVE session. Updates the valuation fields of `s`. */
async function evaluate(deps: KeeperDeps, s: KeeperState, g: GuardState, block: PinnedBlock, nowMs: number): Promise<{ code: KeeperTrigger; data: { [k: string]: JsonValue } } | null> {
  const { cfg } = deps;
  if (await deps.files.killed()) return { code: 'KILL_SWITCH', data: {} };

  const held = { allocatedQuoteRaw: g.allocatedQuoteRaw.toString(), allocatedRiskRaw: g.allocatedRiskRaw.toString() };
  const equity = await equityAt(deps.client, g, block);
  if (equity === null) {
    const since = s.lastValuationAtMs ?? nowMs;
    if (g.allocatedRiskRaw > 0n && nowMs - since >= cfg.stop.valuationTimeoutSec * 1000) {
      return { code: 'VALUATION_TIMEOUT', data: { ...held, lastValuationAtMs: since, valuationTimeoutSec: cfg.stop.valuationTimeoutSec } };
    }
    // A failed valuation is neither a breach nor a recovery: the count stays.
    return null;
  }

  s.lastValuationAtMs = nowMs;
  if (s.startEquityQuoteRaw === null) s.startEquityQuoteRaw = equity;
  const start = s.startEquityQuoteRaw;
  // Truncated toward zero, like the strategy's pnlBps.
  const lossBps = start > 0n ? Number(((start - equity) * BPS) / start) : 0;
  // A malformed overlay file is read as none: the overlay can only tighten, so the base threshold still holds.
  const overlay = await deps.files.readOverlay().catch(() => null);
  const thresholdBps = stopThresholdBps(cfg, overlay, g.policyVersion);
  s.breaches = start > 0n && lossBps >= thresholdBps ? s.breaches + 1 : 0;
  if (s.breaches < cfg.stop.breaches) return null;
  return { code: 'STOP_LOSS', data: { ...held, equityQuoteRaw: equity.toString(), startEquityQuoteRaw: start.toString(), lossBps, thresholdBps, breaches: s.breaches } };
}

// ---- the reduce-only transaction ----

/** The trigger event a pending transaction answers, found in the journal's recent records. */
function triggerReason(journal: EvidenceLog, seq: number | null): string | null {
  if (seq === null) return null;
  const r = journal.tail(500).find((x) => x.seq === seq);
  const reason = r?.schema === 'basis-event/1' ? r.data.reason : undefined;
  return typeof reason === 'string' ? reason : null;
}

/** A mined reduce-only: success is a REDUCE_ONLY event; a revert (this key refused, or the session closed) is an ERROR and is not retried this session. */
async function settle(deps: KeeperDeps, s: KeeperState, mined: MinedResult, reason: string | null): Promise<void> {
  const data = {
    txHash: mined.txHash,
    blockNumber: mined.blockNumber.toString(),
    blockHash: mined.blockHash,
    gasUsed: mined.gasUsed.toString(),
    status: mined.status,
    reason,
    triggerSeq: s.pending?.evidenceSeq ?? null,
    sessionId: s.sessionId,
    paper: false,
  };
  await deps.journal.appendEvent({
    atMs: deps.nowMs(),
    chainId: deps.cfg.chainId,
    kind: mined.status === 'success' ? 'REDUCE_ONLY' : 'ERROR',
    block: null,
    data: mined.status === 'success' ? data : { ...data, detail: 'REDUCE_ONLY_TX_REVERTED' },
  });
  s.pending = null;
}

/** A transaction from an earlier tick (or before a restart): confirmed, dropped, or still on its way. Never a second one. */
async function settlePending(deps: KeeperDeps, s: KeeperState, p: PendingTx): Promise<void> {
  const { cfg, account } = deps;
  const mined = await waitMined(deps.client, p.txHash, { confirmations: cfg.tx.confirmations, timeoutMs: 0 });
  if (mined.status !== 'timeout') return settle(deps, s, mined, triggerReason(deps.journal, p.evidenceSeq));

  // A timeout is not a drop (it may still mine). Nonce first, receipt second: a transaction mined between the two calls
  // is then still found.
  const used = await deps.client.getTransactionCount({ address: account.address, blockTag: 'latest' }).catch(() => null);
  let found: boolean | null;
  try {
    await deps.client.getTransactionReceipt({ hash: p.txHash });
    found = true;
  } catch (err) {
    // Only "no such receipt" counts as not found; a failed lookup proves nothing.
    found = err instanceof TransactionReceiptNotFoundError ? false : null;
  }
  if (found !== false) return; // mined but not yet deep enough, or unknown: look again next tick
  if (used !== null && used > p.nonce) {
    // Its nonce went to another transaction, so it can never be mined; a later trigger may send a fresh one.
    await deps.journal.appendEvent({
      atMs: deps.nowMs(),
      chainId: cfg.chainId,
      kind: 'ERROR',
      block: null,
      data: { reason: 'REDUCE_ONLY_TX_DROPPED', txHash: p.txHash, nonce: p.nonce, triggerSeq: p.evidenceSeq },
    });
    s.pending = null;
    s.reduceOnlySentAtMs = null;
    return;
  }
  // Not seen yet: the same signed bytes go to every RPC again ("already known" is fine). Identical bytes cannot act twice.
  await Promise.allSettled(deps.broadcast.map((c) => c.sendRawTransaction({ serializedTransaction: p.rawTx })));
}

async function sendReduceOnly(deps: KeeperDeps, s: KeeperState, code: KeeperTrigger, trigger: { record: AgentEvent; hash: Hex }): Promise<void> {
  const { cfg, account } = deps;
  const guard = cfg.guard;
  try {
    if (guard === null) throw Error('GUARD_ADDRESS_MISSING');
    const nonce = await deps.client.getTransactionCount({ address: account.address, blockTag: 'pending' });
    // The wallet only signs, locally; the raw transaction goes out through `broadcast`, so its transport is never used.
    const wallet = makeWalletClient(account, cfg.rpc.primary);
    const txHash = await sendEnterReduceOnly({
      wallet,
      broadcast: deps.broadcast,
      guard,
      reasonCode: reasonCode(code),
      evidenceHash: trigger.hash,
      plan: { gas: BigInt(cfg.tx.gas), maxFeePerGasCapWei: BigInt(cfg.tx.maxFeePerGasCapWei), nonce },
      beforeBroadcast: async (hash, rawTx) => {
        const atMs = deps.nowMs();
        const next: KeeperState = {
          ...s,
          pending: { kind: 'REDUCE_ONLY', txHash: hash, rawTx, nonce, evidenceSeq: trigger.record.seq, intentNonce: null, createdAtMs: atMs },
          reduceOnlySentAtMs: atMs,
        };
        // Write-ahead: the transaction is on disk before any node sees it, so a restart settles it instead of sending another.
        await saveKeeper(cfg, next);
        Object.assign(s, next);
      },
    });
    const mined = await waitMined(deps.client, txHash, { confirmations: cfg.tx.confirmations, timeoutMs: cfg.tx.timeoutMs });
    // A timeout leaves it pending; the next tick settles it.
    if (mined.status !== 'timeout') await settle(deps, s, mined, code);
  } catch (err) {
    // Before the write-ahead nothing left this process; after it, the pending transaction is settled on a later tick.
    await deps.journal
      .appendEvent({
        atMs: deps.nowMs(),
        chainId: cfg.chainId,
        kind: 'ERROR',
        block: null,
        data: { reason: 'REDUCE_ONLY_SEND_FAILED', trigger: code, triggerSeq: trigger.record.seq, pendingTxHash: s.pending?.txHash ?? null, detail: oneLine(err) },
      })
      .catch(() => undefined);
  }
}

// ---- the tick ----

async function step(deps: KeeperDeps, s: KeeperState): Promise<void> {
  const { cfg } = deps;
  if (cfg.guard === null) throw Error('GUARD_ADDRESS_MISSING');

  // A reduce-only transaction in flight is settled first; another is never sent beside it.
  if (s.pending !== null) {
    await settlePending(deps, s, s.pending);
    if (s.pending !== null) return;
  }

  const block = await pinBlock(deps.client, BigInt(cfg.loop.blockLag));
  const g = await readGuardAt(deps.client, cfg.guard, block);
  const nowMs = deps.nowMs();
  const sessionId = g.sessionId.toString();
  if (s.sessionId !== sessionId) {
    // A new session starts clean. Its valuation clock starts when the keeper first sees it.
    Object.assign(s, { sessionId, startEquityQuoteRaw: null, breaches: 0, lastValuationAtMs: nowMs, reduceOnlySentAtMs: null });
  }
  if (g.status !== 'ACTIVE') return;
  // Issued once per session: a paper record, or a mined transaction (a revert is not retried).
  if (s.reduceOnlySentAtMs !== null) return;

  const trigger = await evaluate(deps, s, g, block, nowMs);
  if (trigger === null) return;
  const event = await deps.journal.appendEvent({
    atMs: nowMs,
    chainId: cfg.chainId,
    kind: trigger.code === 'KILL_SWITCH' ? 'KILL' : 'STOP',
    block: blockJson(block),
    data: { reason: trigger.code, sessionId, policyVersion: g.policyVersion, guard: g.address, paper: cfg.mode !== 'LIVE', ...trigger.data },
  });
  if (cfg.mode !== 'LIVE') {
    // PAPER_ONCHAIN: recorded once for the session, never sent.
    s.reduceOnlySentAtMs = nowMs;
    return;
  }
  await sendReduceOnly(deps, s, trigger.code, event);
}

/**
 * One keeper pass (every 15 s). PAPER_VIRTUAL: nothing (the strategy owns the virtual stop). Otherwise: settle a
 * pending reduce-only, read the guard at a pinned block on this process's RPC, and act only on an ACTIVE session.
 * The state is persisted in risk.json whenever it changed; a failure throws KeeperTickError carrying the new state.
 */
export async function keeperTick(deps: KeeperDeps, state: KeeperState): Promise<KeeperState> {
  if (deps.cfg.mode === 'PAPER_VIRTUAL') return state;
  const work: KeeperState = { ...state };
  let failure: unknown = null;
  try {
    await step(deps, work);
  } catch (err) {
    failure = err;
  }
  if (!sameKeeper(state, work)) {
    try {
      await saveKeeper(deps.cfg, work);
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure !== null) throw new KeeperTickError(`KEEPER_TICK_FAILED: ${oneLine(failure)}`, work);
  return work;
}
