import { resolve } from 'node:path';
import { BaseError, TransactionReceiptNotFoundError, type Address, type Hex, type LocalAccount, type PublicClient } from 'viem';
import { z } from 'zod';
import { makeWalletClient } from '../../../packages/chain/src/client.js';
import { reasonCode, sendEnterReduceOnly, waitMined, type MinedResult } from '../../../packages/chain/src/execute.js';
import { pinBlock, readGuardAt, type GuardState, type PinnedBlock } from '../../../packages/chain/src/guard.js';
import { makePoolQuote } from '../../../packages/chain/src/pool.js';
import type { JsonValue } from '../../../packages/evidence/src/index.js';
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
/** Passes in a row that must see a pending transaction's nonce taken and no receipt before it counts as dropped. */
export const DROP_STRIKES = 2;

const TRIGGERS = ['STOP_LOSS', 'KILL_SWITCH', 'VALUATION_TIMEOUT'] as const;
export type KeeperTrigger = (typeof TRIGGERS)[number];

/** A journaled trigger (its STOP/KILL event) whose reduce-only transaction has not settled yet (LIVE only). */
export interface HeldTrigger {
  code: KeeperTrigger;
  seq: number;
  hash: Hex;
  atMs: number;
  /** The last send failure journaled for it, so a failure repeated every pass is journaled once. */
  lastError: string | null;
}

export interface KeeperState {
  sessionId: string | null;
  startEquityQuoteRaw: bigint | null;
  breaches: number;
  lastValuationAtMs: number | null;
  /** When reduce-only was issued for this session: the tx's write-ahead time (LIVE) or the record's time (PAPER_ONCHAIN). */
  reduceOnlySentAtMs: number | null;
  pending: PendingTx | null;
  /** Held from the STOP/KILL event until its transaction settles: a failed send is retried with it, never journaled again. */
  trigger: HeldTrigger | null;
  /** Consecutive passes that saw the pending transaction's nonce taken and no receipt for it. */
  dropStrikes: number;
  /** allocatedRisk at the last read of an ACTIVE guard (null otherwise): what is at stake while the guard cannot be read. */
  lastAllocatedRiskRaw: bigint | null;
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

/**
 * What risk.json carries beyond the pinned RiskPersist, under `extra`. riskPersistSchema drops unknown keys, so this
 * module reads, validates and keeps them itself; every writer of risk.json goes through updateRiskFile.
 */
export interface RiskExtra {
  trigger: HeldTrigger | null;
  dropStrikes: number;
  lastAllocatedRiskRaw: string | null;
  /** The DEMO_TRADE file's mtime at the last signed demo: a second demo for the same file is refused. */
  demoSignedMtimeMs: number | null;
}
export type RiskFile = RiskPersist & { extra: RiskExtra };

const count = z.number().int().nonnegative();
const riskExtraSchema = z.object({
  trigger: z
    .object({
      code: z.enum(TRIGGERS),
      seq: count,
      hash: z.custom<Hex>((v) => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v), 'expected 0x and 64 hex digits'),
      atMs: count,
      lastError: z.string().max(300).nullable(),
    })
    .nullable(),
  dropStrikes: count,
  lastAllocatedRiskRaw: z.string().regex(/^(0|[1-9][0-9]*)$/).max(78).nullable(),
  demoSignedMtimeMs: z.number().nonnegative().nullable(),
});
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type RiskExtraSchemaMatches = Assert<Same<z.output<typeof riskExtraSchema>, RiskExtra>>;

export function emptyRiskPersist(): RiskPersist {
  return { version: 1, signed: 0, refused: 0, lastSignedIntentNonce: null, reduceOnlySentAtMs: null, pending: null, sessionId: null, startEquityQuoteRaw: null, breaches: 0, lastValuationAtMs: null };
}
export const emptyRiskExtra = (): RiskExtra => ({ trigger: null, dropStrikes: 0, lastAllocatedRiskRaw: null, demoSignedMtimeMs: null });

const parsed = <T>(schema: { parse(v: unknown): T }, v: unknown, where: string): T => {
  try {
    return schema.parse(v);
  } catch (err) {
    const why = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.map(String).join('.') || '$'}: ${i.message}`).join('; ') : oneLine(err);
    throw Error(`STATE_INVALID: ${where}: ${why}`);
  }
};

/** risk.json with its `extra`; null when missing. A corrupt or invalid file throws (state is never silently reset). */
export async function readRiskFile(path: string): Promise<RiskFile | null> {
  const raw = await readJson<unknown>(path);
  if (raw === null) return null;
  const persist = parsed(riskPersistSchema, raw, path);
  const extra = typeof raw === 'object' && !Array.isArray(raw) ? (raw as { extra?: unknown }).extra : undefined;
  return { ...persist, extra: extra === undefined ? emptyRiskExtra() : parsed(riskExtraSchema, extra, `${path}: extra`) };
}

const locks = new Map<string, Promise<unknown>>();

/**
 * Read-modify-write of risk.json, one at a time per file: the signer's counters, the demo ledger and the keeper share
 * it. A corrupt or invalid file throws instead of being reset, so a write-ahead can never land on a guess.
 */
export function updateRiskFile(path: string, fn: (f: RiskFile) => RiskFile): Promise<RiskFile> {
  const key = resolve(path);
  const run = (locks.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      const current = (await readRiskFile(path)) ?? { ...emptyRiskPersist(), extra: emptyRiskExtra() };
      const next = fn(current);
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

/** updateRiskFile for the pinned RiskPersist fields only; `extra` is carried over untouched. */
export function updateRiskPersist(path: string, fn: (p: RiskPersist) => RiskPersist): Promise<RiskFile> {
  return updateRiskFile(path, (f) => {
    const { extra, ...p } = f;
    return { ...fn(p), extra };
  });
}

export function keeperStateFrom(f: RiskPersist & { extra?: RiskExtra }): KeeperState {
  const x = f.extra ?? emptyRiskExtra();
  return {
    sessionId: f.sessionId,
    startEquityQuoteRaw: f.startEquityQuoteRaw === null ? null : BigInt(f.startEquityQuoteRaw),
    breaches: f.breaches,
    lastValuationAtMs: f.lastValuationAtMs,
    reduceOnlySentAtMs: f.reduceOnlySentAtMs,
    pending: f.pending,
    trigger: x.trigger,
    dropStrikes: x.dropStrikes,
    lastAllocatedRiskRaw: x.lastAllocatedRiskRaw === null ? null : BigInt(x.lastAllocatedRiskRaw),
  };
}

const saveKeeper = (cfg: AgentConfig, s: KeeperState) =>
  updateRiskFile(livePaths(cfg.dataDir).risk, (f) => ({
    ...f,
    sessionId: s.sessionId,
    startEquityQuoteRaw: s.startEquityQuoteRaw === null ? null : s.startEquityQuoteRaw.toString(),
    breaches: s.breaches,
    lastValuationAtMs: s.lastValuationAtMs,
    reduceOnlySentAtMs: s.reduceOnlySentAtMs,
    pending: s.pending,
    extra: { ...f.extra, trigger: s.trigger, dropStrikes: s.dropStrikes, lastAllocatedRiskRaw: s.lastAllocatedRiskRaw === null ? null : s.lastAllocatedRiskRaw.toString() },
  }));

const sameKeeper = (a: KeeperState, b: KeeperState) =>
  a.sessionId === b.sessionId &&
  a.startEquityQuoteRaw === b.startEquityQuoteRaw &&
  a.breaches === b.breaches &&
  a.lastValuationAtMs === b.lastValuationAtMs &&
  a.reduceOnlySentAtMs === b.reduceOnlySentAtMs &&
  a.dropStrikes === b.dropStrikes &&
  a.lastAllocatedRiskRaw === b.lastAllocatedRiskRaw &&
  JSON.stringify(a.pending) === JSON.stringify(b.pending) &&
  JSON.stringify(a.trigger) === JSON.stringify(b.trigger);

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

type Firing = { code: KeeperTrigger; data: { [k: string]: JsonValue } };

/** Valuation, breach count and triggers for an ACTIVE session. Updates the valuation fields of `s`. */
async function evaluate(deps: KeeperDeps, s: KeeperState, g: GuardState, block: PinnedBlock, nowMs: number): Promise<Firing | null> {
  const { cfg } = deps;
  if (await deps.files.killed()) return { code: 'KILL_SWITCH', data: {} };

  const held = { allocatedQuoteRaw: g.allocatedQuoteRaw.toString(), allocatedRiskRaw: g.allocatedRiskRaw.toString() };
  const equity = await equityAt(deps.client, g, block);
  if (equity === null) {
    const since = s.lastValuationAtMs ?? nowMs;
    if (g.allocatedRiskRaw > 0n && nowMs - since >= cfg.stop.valuationTimeoutSec * 1000) {
      return { code: 'VALUATION_TIMEOUT', data: { ...held, guardReadable: true, lastValuationAtMs: since, valuationTimeoutSec: cfg.stop.valuationTimeoutSec } };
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
  // Only a real loss counts: with a threshold of 0 a flat or barely positive session would otherwise breach (truncation).
  s.breaches = start > 0n && equity < start && lossBps >= thresholdBps ? s.breaches + 1 : 0;
  if (s.breaches < cfg.stop.breaches) return null;
  return { code: 'STOP_LOSS', data: { ...held, equityQuoteRaw: equity.toString(), startEquityQuoteRaw: start.toString(), lossBps, thresholdBps, breaches: s.breaches } };
}

// ---- the reduce-only transaction ----

/** The trigger event a pending transaction answers, found in the journal's recent records (for state written before `trigger` existed). */
function triggerReason(journal: EvidenceLog, seq: number | null): string | null {
  if (seq === null) return null;
  const r = journal.tail(500).find((x) => x.seq === seq);
  const reason = r?.schema === 'basis-event/1' ? r.data.reason : undefined;
  return typeof reason === 'string' ? reason : null;
}

/**
 * A mined reduce-only settles its trigger: success is a REDUCE_ONLY event; a revert (this key refused, or the session
 * closed) is an ERROR and is not retried this session (reduceOnlySentAtMs stays set).
 */
async function settle(deps: KeeperDeps, s: KeeperState, mined: MinedResult): Promise<void> {
  const seq = s.pending?.evidenceSeq ?? s.trigger?.seq ?? null;
  const data = {
    txHash: mined.txHash,
    blockNumber: mined.blockNumber.toString(),
    blockHash: mined.blockHash,
    gasUsed: mined.gasUsed.toString(),
    status: mined.status,
    reason: s.trigger?.code ?? triggerReason(deps.journal, seq),
    triggerSeq: seq,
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
  s.trigger = null;
  s.dropStrikes = 0;
}

/** A transaction from an earlier pass (or before a restart): confirmed, dropped, or still on its way. Never a second one beside it. */
async function settlePending(deps: KeeperDeps, s: KeeperState, p: PendingTx): Promise<void> {
  const { cfg, account } = deps;
  const mined = await waitMined(deps.client, p.txHash, { confirmations: cfg.tx.confirmations, timeoutMs: 0 });
  if (mined.status !== 'timeout') return settle(deps, s, mined);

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
  if (found !== false) {
    // Mined but not yet deep enough, or unknown: no strike, look again next pass.
    s.dropStrikes = 0;
    return;
  }
  if (used !== null && used > p.nonce) {
    // A load-balanced RPC can answer from a node that lags: only two passes in a row make it a drop.
    s.dropStrikes += 1;
    if (s.dropStrikes < DROP_STRIKES) return;
    await deps.journal.appendEvent({
      atMs: deps.nowMs(),
      chainId: cfg.chainId,
      kind: 'ERROR',
      block: null,
      data: { reason: 'REDUCE_ONLY_TX_DROPPED', txHash: p.txHash, nonce: p.nonce, triggerSeq: p.evidenceSeq, passes: s.dropStrikes },
    });
    // Its trigger stays held, so this pass goes on to send again with the same event.
    s.pending = null;
    s.reduceOnlySentAtMs = null;
    s.dropStrikes = 0;
    return;
  }
  s.dropStrikes = 0;
  // Not seen yet and its nonce still free: the same signed bytes go to every RPC again. Identical bytes cannot act twice.
  await Promise.allSettled(deps.broadcast.map((c) => c.sendRawTransaction({ serializedTransaction: p.rawTx })));
}

/** The account's next nonce from this process's RPC, else from the broadcast RPCs in order (the brake must work with one RPC down). */
async function pendingNonce(deps: KeeperDeps): Promise<number> {
  for (const c of [deps.client, ...deps.broadcast]) {
    try {
      return await c.getTransactionCount({ address: deps.account.address, blockTag: 'pending' });
    } catch {
      // try the next one
    }
  }
  throw Error('TX_NONCE_UNAVAILABLE');
}

/** Sends enterReduceOnly for the held trigger. A failure before the write-ahead keeps the trigger for the next pass. */
async function sendReduceOnly(deps: KeeperDeps, s: KeeperState, guard: Address): Promise<void> {
  const t = s.trigger;
  if (t === null) return;
  const { cfg, account } = deps;
  try {
    const nonce = await pendingNonce(deps);
    // The wallet only signs, locally; the raw transaction goes out through `broadcast`, so its transport is never used.
    const wallet = makeWalletClient(account, cfg.rpc.primary);
    const txHash = await sendEnterReduceOnly({
      wallet,
      broadcast: deps.broadcast,
      guard,
      reasonCode: reasonCode(t.code),
      evidenceHash: t.hash,
      plan: { gas: BigInt(cfg.tx.gas), maxFeePerGasCapWei: BigInt(cfg.tx.maxFeePerGasCapWei), nonce },
      beforeBroadcast: async (hash, rawTx) => {
        const atMs = deps.nowMs();
        const next: KeeperState = {
          ...s,
          pending: { kind: 'REDUCE_ONLY', txHash: hash, rawTx, nonce, evidenceSeq: t.seq, intentNonce: null, createdAtMs: atMs },
          reduceOnlySentAtMs: atMs,
          dropStrikes: 0,
        };
        // Write-ahead: the transaction is on disk before any node sees it, so a restart settles it instead of sending another.
        await saveKeeper(cfg, next);
        Object.assign(s, next);
      },
    });
    const mined = await waitMined(deps.client, txHash, { confirmations: cfg.tx.confirmations, timeoutMs: cfg.tx.timeoutMs });
    // A timeout leaves it pending; a later pass settles it.
    if (mined.status !== 'timeout') await settle(deps, s, mined);
  } catch (err) {
    // Before the write-ahead nothing left this process and the trigger waits for the next pass; after it, the pending
    // transaction is settled on a later pass. One ERROR per distinct failure, not one per pass.
    const detail = oneLine(err);
    if (s.trigger !== null && s.trigger.lastError !== detail) {
      s.trigger = { ...s.trigger, lastError: detail };
      await deps.journal
        .appendEvent({
          atMs: deps.nowMs(),
          chainId: cfg.chainId,
          kind: 'ERROR',
          block: null,
          data: { reason: 'REDUCE_ONLY_SEND_FAILED', trigger: t.code, triggerSeq: t.seq, pendingTxHash: s.pending?.txHash ?? null, detail },
        })
        .catch(() => undefined);
    }
  }
}

/** Journals a trigger (STOP or KILL), then records it (PAPER_ONCHAIN) or holds it and sends reduce-only (LIVE). */
async function fire(deps: KeeperDeps, s: KeeperState, guard: Address, f: Firing, block: { number: string; hash: Hex; timestamp: number } | null, context: { [k: string]: JsonValue }): Promise<void> {
  const { cfg } = deps;
  const atMs = deps.nowMs();
  const event = await deps.journal.appendEvent({
    atMs,
    chainId: cfg.chainId,
    kind: f.code === 'KILL_SWITCH' ? 'KILL' : 'STOP',
    block,
    data: { reason: f.code, ...context, paper: cfg.mode !== 'LIVE', ...f.data },
  });
  if (cfg.mode !== 'LIVE') {
    // PAPER_ONCHAIN: recorded once for the session, never sent.
    s.reduceOnlySentAtMs = atMs;
    return;
  }
  s.trigger = { code: f.code, seq: event.record.seq, hash: event.hash, atMs, lastError: null };
  // Persisted before the send: a failed send or a restart retries with this same event, never a new one.
  await saveKeeper(cfg, s);
  await sendReduceOnly(deps, s, guard);
}

/**
 * The guard cannot be read (this process's RPC fails). A held trigger is still sent: its event is journaled and the send
 * needs no read of the guard. WHSK seen at the last read keeps counting toward VALUATION_TIMEOUT. True when it acted.
 */
async function whileBlind(deps: KeeperDeps, s: KeeperState, guard: Address, err: unknown): Promise<boolean> {
  const { cfg } = deps;
  if (s.trigger !== null) {
    if (cfg.mode === 'LIVE') await sendReduceOnly(deps, s, guard);
    return true;
  }
  const held = s.lastAllocatedRiskRaw;
  const since = s.lastValuationAtMs;
  if (s.reduceOnlySentAtMs !== null || held === null || held === 0n || since === null) return false;
  if (deps.nowMs() - since < cfg.stop.valuationTimeoutSec * 1000) return false;
  await fire(
    deps,
    s,
    guard,
    {
      code: 'VALUATION_TIMEOUT',
      data: { guardReadable: false, detail: oneLine(err), lastAllocatedRiskRaw: held.toString(), lastValuationAtMs: since, valuationTimeoutSec: cfg.stop.valuationTimeoutSec },
    },
    null,
    { sessionId: s.sessionId, guard },
  );
  return true;
}

// ---- the tick ----

async function step(deps: KeeperDeps, s: KeeperState): Promise<void> {
  const { cfg } = deps;
  const guard = cfg.guard;
  if (guard === null) throw Error('GUARD_ADDRESS_MISSING');

  // A reduce-only transaction in flight is settled first; another is never sent beside it.
  if (s.pending !== null) {
    await settlePending(deps, s, s.pending);
    if (s.pending !== null) return;
  }

  let block: PinnedBlock;
  let g: GuardState;
  try {
    block = await pinBlock(deps.client, BigInt(cfg.loop.blockLag));
    g = await readGuardAt(deps.client, guard, block);
  } catch (err) {
    if (await whileBlind(deps, s, guard, err)) return;
    throw err;
  }
  const nowMs = deps.nowMs();
  const sessionId = g.sessionId.toString();
  if (s.sessionId !== sessionId) {
    // A new session starts clean. Its valuation clock starts when the keeper first sees it.
    Object.assign(s, { sessionId, startEquityQuoteRaw: null, breaches: 0, lastValuationAtMs: nowMs, reduceOnlySentAtMs: null, trigger: null, dropStrikes: 0 });
  }
  if (g.status !== 'ACTIVE') {
    // Reduce-only reached, or the session was closed or expired: nothing to brake and nothing left to send.
    s.trigger = null;
    s.lastAllocatedRiskRaw = null;
    return;
  }
  s.lastAllocatedRiskRaw = g.allocatedRiskRaw;
  if (s.trigger !== null) {
    // Journaled but not yet sent (a failure before the write-ahead, or a dropped transaction): send again, no new event,
    // no new breach.
    if (cfg.mode === 'LIVE') await sendReduceOnly(deps, s, guard);
    return;
  }
  // Issued once per session: a paper record, or a mined transaction (a revert is not retried).
  if (s.reduceOnlySentAtMs !== null) return;

  const f = await evaluate(deps, s, g, block, nowMs);
  if (f === null) return;
  await fire(deps, s, guard, f, blockJson(block), { sessionId, policyVersion: g.policyVersion, guard: g.address });
}

/**
 * One keeper pass (every 15 s). PAPER_VIRTUAL: nothing (the strategy owns the virtual stop). Otherwise: settle a
 * pending reduce-only, read the guard at a pinned block on this process's RPC, and act only on an ACTIVE session (or on
 * a held trigger, or on WHSK last seen, while the guard cannot be read). The state is persisted in risk.json whenever it
 * changed; a failure throws KeeperTickError carrying the new state.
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
