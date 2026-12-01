import {
  decodeFunctionData,
  getAddress,
  keccak256,
  parseTransaction,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { anchorAbi, encodeCommit } from '../../../packages/chain/src/anchor.js';
import {
  readTradeExecuted,
  sendContractTx,
  sendExecute,
  waitMined,
  type MinedResult,
  type MinedTimeout,
  type SendPlan,
} from '../../../packages/chain/src/execute.js';
import { guardAbi } from '../../../packages/chain/src/guard.js';
import type { AgentEvent, AgentEventKind, EvidenceRecord, JsonValue } from '../../../packages/evidence/src/index.js';
import type { EvidenceLog } from '../../../packages/evidence/src/log.js';
import type { TradeIntent } from '../../../packages/shared/src/trade-intent.js';
import type { AgentConfig } from './config.js';
import type { PendingTx, StrategyPersist } from './state.js';

/**
 * The strategy's transaction sender. One transaction in flight at a time, with write-ahead nonce handling: the signed
 * transaction and its hash are saved to agent.json, and logged as TX_SENT (raw bytes included), before any node sees
 * it. That record is cleared only when the chain settles it: a receipt, or the account nonce moving past it with no
 * receipt for this hash. A send error or a wait timeout is not proof either way, so the record stays and reconcile()
 * settles it later. A nonce is never reused blind: after a drop it is read from the chain again.
 *
 * The relayer writes the transaction lifecycle into the evidence log: TX_SENT before broadcast, then TX_MINED /
 * TX_REVERTED / TX_DROPPED for trades and ANCHOR / TX_REVERTED / TX_DROPPED for anchor commits. TX_MINED is written
 * only for trades, so every TRADE row on the tape is a trade.
 */

export type TradeKind = 'GAP' | 'EXIT' | 'DEMO';
export type WaitResult = MinedResult | MinedTimeout;
export interface Persist {
  get(): StrategyPersist;
  save(p: StrategyPersist): Promise<void>;
}
export type EventData = { [k: string]: JsonValue };

// ---- helpers shared with the strategy loop ----

const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

/**
 * A typed error code (the UPPER_SNAKE text before any ':'), else a library error's class name, else
 * UNEXPECTED_ERROR. Never the free text: RPC errors can quote a URL that holds an API key.
 */
export function errorCode(e: unknown): string {
  if (e instanceof Error) {
    const head = (e.message.split(/[:\n]/, 1)[0] ?? '').trim();
    if (CODE.test(head)) return head;
    if (e.name !== 'Error' && /^[A-Za-z][A-Za-z0-9]{2,63}$/.test(e.name)) return e.name;
  }
  return 'UNEXPECTED_ERROR';
}

export const isTypedCode = (s: string): boolean => CODE.test(s);

/** Printable ASCII for evidence text: URLs replaced, at most `max` characters. */
export function safeText(s: unknown, max = 160): string {
  return String(s)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/[^\x20-\x7e]/g, '?')
    .slice(0, max);
}

/** The detail after a typed code ('CODE: detail'), cleaned for evidence; null when there is none. */
export function errorDetail(e: unknown): string | null {
  if (!(e instanceof Error)) return null;
  const i = e.message.indexOf(':');
  if (i < 0 || !CODE.test(e.message.slice(0, i).trim())) return null;
  const rest = e.message.slice(i + 1).split('\n', 1)[0]!.trim();
  return rest === '' ? null : safeText(rest);
}

function toJson(v: unknown): JsonValue | undefined {
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return undefined;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map((x) => toJson(x) ?? null);
  return jsonData(v as Record<string, unknown>);
}

/** Event data as plain JSON: undefined fields dropped, bigints as decimal strings. */
export function jsonData(o: Record<string, unknown>): EventData {
  const out: EventData = {};
  for (const [k, v] of Object.entries(o)) {
    const j = toJson(v);
    if (j !== undefined) out[k] = j;
  }
  return out;
}

/** The last n records, newest first, each with its hash (read off the chain links: no re-hashing). */
export function tailWithHashes(log: Pick<EvidenceLog, 'tail' | 'head'>, n: number): Array<{ record: EvidenceRecord; hash: Hex }> {
  const out: Array<{ record: EvidenceRecord; hash: Hex }> = [];
  let hash = log.head;
  for (const record of log.tail(n)) {
    out.push({ record, hash });
    hash = record.prev;
  }
  return out;
}

const TAIL_SEARCH = 500;
const OUTCOMES: ReadonlySet<AgentEventKind> = new Set(['TX_MINED', 'TX_REVERTED', 'TX_DROPPED', 'ANCHOR']);
const SENT: ReadonlySet<AgentEventKind> = new Set(['TX_SENT']);
/** How long a transaction whose nonce the chain has passed is looked for before it is called dropped (about 3 blocks). */
const DROP_RECHECK_MS = 6_000;

function findEvent(log: Pick<EvidenceLog, 'tail'>, kinds: ReadonlySet<AgentEventKind>, txHash: Hex): AgentEvent | null {
  const want = txHash.toLowerCase();
  for (const r of log.tail(TAIL_SEARCH)) {
    if (r.schema !== 'basis-event/1' || !kinds.has(r.kind)) continue;
    const h = r.data.txHash;
    if (typeof h === 'string' && h.toLowerCase() === want) return r;
  }
  return null;
}

// ---- the relayer ----

interface Plan {
  kind: PendingTx['kind'];
  evidenceSeq: number | null;
  intentNonce: string | null;
  /** What TX_SENT records about the transaction (kind, evidence, amounts or anchor head). */
  sent: Record<string, unknown>;
  broadcast(plan: SendPlan, beforeBroadcast: (txHash: Hex, rawTx: Hex) => Promise<void>): Promise<Hex>;
}

/** What a pending transaction was, rebuilt from its raw bytes and its TX_SENT event. */
interface TxContext {
  to: Address | null;
  tradeKind: TradeKind | 'ANCHOR' | 'OTHER';
  reason: string;
  intent: TradeIntent | null;
  anchor: { head: Hex; seq: number } | null;
}

export class Relayer {
  private inFlight = false;
  private readonly account: LocalAccount;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly dropRecheckMs: number;

  constructor(
    private readonly d: {
      cfg: AgentConfig;
      wallet: WalletClient;
      clients: PublicClient[];
      persist: Persist;
      log: EvidenceLog;
      /** Event timestamps; defaults to Date.now. */
      nowMs?: () => number;
      /** Receipt polling and the drop re-check window; tests shorten them. */
      timing?: { pollMs?: number; dropRecheckMs?: number };
    },
  ) {
    const account = d.wallet.account;
    if (!account || account.type !== 'local') throw Error('RELAYER_ACCOUNT_NOT_LOCAL');
    if (d.clients.length === 0) throw Error('RELAYER_NO_CLIENT');
    this.account = account;
    this.now = d.nowMs ?? Date.now;
    this.pollMs = d.timing?.pollMs ?? 1_000;
    this.dropRecheckMs = d.timing?.dropRecheckMs ?? DROP_RECHECK_MS;
  }

  get address(): Address {
    return this.account.address;
  }

  /** One transaction in flight at a time: true while a send runs or while a sent transaction is not settled. */
  get busy(): boolean {
    return this.inFlight || this.d.persist.get().pending !== null;
  }

  /**
   * At start (and whenever a tick finds a transaction unsettled): a persisted pending tx is checked. Mined ->
   * TX_MINED or TX_REVERTED (ANCHOR for a mined commit); its nonce used by another tx -> TX_DROPPED; else the raw tx
   * is rebroadcast and waited for (a timeout leaves it pending). With nothing pending, the nonce is read from the chain.
   */
  async reconcile(): Promise<void> {
    if (this.inFlight) throw Error('RELAYER_BUSY');
    this.inFlight = true;
    try {
      let p = this.d.persist.get().pending;
      // agent.json is crash-safe, but a power loss can roll it back to the previous file. The evidence log is fsynced
      // per record, so a TX_SENT with no outcome there is a write-ahead record as well.
      if (p === null) {
        p = this.unsettledFromLog();
        if (p !== null) await this.patch({ pending: p });
      }
      if (p !== null) {
        // A crash between the outcome event and clearing the record must not log the outcome twice.
        if (findEvent(this.d.log, OUTCOMES, p.txHash)) await this.patch({ pending: null });
        else await this.settle(p);
      }
      if (this.d.persist.get().pending === null) await this.patch({ relayerNonce: await this.chainNonce('pending') });
    } finally {
      this.inFlight = false;
    }
  }

  execute(a: {
    guard: Address;
    intent: TradeIntent;
    strategySignature: Hex;
    riskSignature: Hex;
    evidenceSeq: number;
    evidenceHash: Hex;
    kind: TradeKind;
  }): Promise<WaitResult> {
    const i = a.intent;
    return this.send({
      kind: 'EXECUTE',
      evidenceSeq: a.evidenceSeq,
      intentNonce: i.intentNonce.toString(),
      sent: {
        kind: a.kind,
        evidenceSeq: a.evidenceSeq,
        evidenceHash: a.evidenceHash,
        direction: i.direction === 0 ? 'BUY' : 'SELL',
        amountInRaw: i.amountInRaw,
        minOutRaw: i.amountOutMinimumRaw,
        intentNonce: i.intentNonce,
        guard: a.guard,
      },
      broadcast: (plan, beforeBroadcast) =>
        sendExecute({
          wallet: this.d.wallet,
          broadcast: this.d.clients,
          guard: a.guard,
          intent: a.intent,
          strategySignature: a.strategySignature,
          riskSignature: a.riskSignature,
          plan,
          beforeBroadcast,
        }),
    });
  }

  /** commit(head, seq) on the anchor (gas only). `reason` labels the ANCHOR event (SCHEDULED, TRADE, SHUTDOWN). */
  commit(a: { anchor: Address; head: Hex; seq: number; reason?: string }): Promise<WaitResult> {
    return this.send({
      kind: 'ANCHOR',
      evidenceSeq: null,
      intentNonce: null,
      sent: { kind: 'ANCHOR', reason: a.reason ?? 'SCHEDULED', seq: a.seq, head: a.head, anchor: a.anchor },
      broadcast: (plan, beforeBroadcast) =>
        sendContractTx({ wallet: this.d.wallet, broadcast: this.d.clients, to: a.anchor, data: encodeCommit(a.head, BigInt(a.seq)), plan, beforeBroadcast }),
    });
  }

  private async send(s: Plan): Promise<WaitResult> {
    if (this.busy) throw Error('RELAYER_BUSY');
    this.inFlight = true;
    try {
      const nonce = this.d.persist.get().relayerNonce ?? (await this.chainNonce('pending'));
      const plan: SendPlan = { gas: BigInt(this.d.cfg.tx.gas), maxFeePerGasCapWei: BigInt(this.d.cfg.tx.maxFeePerGasCapWei), nonce };
      // A holder object: TypeScript does not see assignments made inside the callback.
      const written: { p: PendingTx | null } = { p: null };
      let sendError: unknown = null;
      try {
        await s.broadcast(plan, async (txHash, rawTx) => {
          const p: PendingTx = { kind: s.kind, txHash, rawTx, nonce, evidenceSeq: s.evidenceSeq, intentNonce: s.intentNonce, createdAtMs: this.now() };
          await this.patch({ pending: p, relayerNonce: nonce + 1 });
          written.p = p;
          await this.event('TX_SENT', { ...s.sent, txHash, nonce, rawTx });
        });
      } catch (e) {
        // Nothing was signed and saved (base fee above the cap or unavailable, a bad plan): the nonce is unused.
        if (written.p === null) throw e;
        sendError = e;
      }
      const p = written.p!;
      if (sendError !== null) {
        await this.event('ERROR', { reason: errorCode(sendError), detail: errorDetail(sendError), txHash: p.txHash, nonce }).catch(() => undefined);
        if (errorCode(sendError) === 'TX_NONCE_USED') return this.nonceTaken(p);
      }
      // A timeout means unknown: the transaction may still mine. The record stays; reconcile() settles it.
      const r = await this.wait(p.txHash, this.d.cfg.tx.timeoutMs);
      return r.status === 'timeout' ? r : this.mined(p, r);
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * TX_NONCE_USED: every node said another transaction holds the nonce and none knows this one, so this one cannot
   * mine. Dropped once the account's pending nonce is past it; otherwise left for reconcile(). Never resent with a new
   * signature at the same nonce.
   */
  private async nonceTaken(p: PendingTx): Promise<WaitResult> {
    const count = await this.chainNonce('pending').catch(() => null);
    if (count !== null && count > p.nonce) return this.dropIfUnseen(p);
    return { status: 'timeout', txHash: p.txHash };
  }

  /** reconcile(): mined -> outcome; nonce passed -> dropped; else rebroadcast the same bytes and wait. */
  private async settle(p: PendingTx): Promise<void> {
    if (!(await this.seen(p.txHash))) {
      if (await this.nonceUsed(p)) {
        await this.dropIfUnseen(p);
        return;
      }
      await this.rebroadcast(p.rawTx);
    }
    const r = await this.wait(p.txHash, this.d.cfg.tx.timeoutMs);
    if (r.status !== 'timeout') await this.mined(p, r);
  }

  /** The nonce is behind the chain. A load-balanced RPC can report that before the receipt: look a little longer first. */
  private async dropIfUnseen(p: PendingTx): Promise<WaitResult> {
    const r = await this.wait(p.txHash, this.dropRecheckMs);
    if (r.status !== 'timeout') return this.mined(p, r);
    // Seen in a block but not deep enough yet: it mined, so it is settled later, not dropped.
    if (r.lastSeenBlock !== undefined || (await this.seen(p.txHash))) return r;
    return this.dropped(p);
  }

  private wait(txHash: Hex, timeoutMs: number): Promise<WaitResult> {
    return waitMined(this.d.clients[0]!, txHash, { confirmations: this.d.cfg.tx.confirmations, timeoutMs, pollMs: this.pollMs });
  }

  private async mined(p: PendingTx, r: MinedResult): Promise<MinedResult> {
    const ctx = this.context(p);
    const at = { txHash: p.txHash, blockNumber: r.blockNumber, blockHash: r.blockHash, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, l1Fee: r.l1Fee, nonce: p.nonce };
    if (p.kind === 'EXECUTE') {
      const base = this.tradeData(p, ctx);
      if (r.status === 'success') await this.event('TX_MINED', { ...base, ...at, ...this.tradeEvent(r, ctx) });
      else await this.event('TX_REVERTED', { ...base, ...at, simulated: false, reason: 'REVERTED_ONCHAIN' });
    } else if (p.kind === 'ANCHOR' && ctx.anchor !== null) {
      if (r.status === 'success') await this.event('ANCHOR', { reason: ctx.reason, seq: ctx.anchor.seq, head: ctx.anchor.head, paper: false, ...at });
      else await this.event('TX_REVERTED', { kind: 'ANCHOR', seq: ctx.anchor.seq, head: ctx.anchor.head, ...at, simulated: false, reason: 'ANCHOR_REVERTED' });
    } else {
      // Not a transaction this relayer builds; record that it settled without calling it a trade.
      await this.event('ERROR', { reason: 'UNKNOWN_TX_SETTLED', kind: p.kind, status: r.status, ...at });
    }
    await this.patch({ pending: null, relayerNonce: p.nonce + 1 });
    return r;
  }

  private async dropped(p: PendingTx): Promise<MinedTimeout> {
    const ctx = this.context(p);
    const what =
      p.kind === 'EXECUTE' ? this.tradeData(p, ctx) : p.kind === 'ANCHOR' && ctx.anchor ? { kind: 'ANCHOR', seq: ctx.anchor.seq, head: ctx.anchor.head } : { kind: p.kind };
    await this.event('TX_DROPPED', { ...what, txHash: p.txHash, nonce: p.nonce, reason: 'NONCE_USED' });
    // Read from the chain again before the next send.
    await this.patch({ pending: null, relayerNonce: null });
    return { status: 'timeout', txHash: p.txHash };
  }

  /** The newest TX_SENT in the log, when it has no outcome and carries its raw bytes. */
  private unsettledFromLog(): PendingTx | null {
    for (const r of this.d.log.tail(TAIL_SEARCH)) {
      if (r.schema !== 'basis-event/1' || r.kind !== 'TX_SENT') continue;
      const { txHash, rawTx, nonce, kind, evidenceSeq, intentNonce } = r.data;
      // One transaction in flight at a time: only the newest TX_SENT can be unsettled.
      if (typeof txHash !== 'string' || typeof rawTx !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(rawTx)) return null;
      if (keccak256(rawTx as Hex) !== txHash.toLowerCase() || typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0) return null;
      if (findEvent(this.d.log, OUTCOMES, txHash as Hex)) return null;
      return {
        kind: kind === 'ANCHOR' ? 'ANCHOR' : 'EXECUTE',
        txHash: txHash.toLowerCase() as Hex,
        rawTx: rawTx as Hex,
        nonce,
        evidenceSeq: typeof evidenceSeq === 'number' && Number.isSafeInteger(evidenceSeq) ? evidenceSeq : null,
        intentNonce: typeof intentNonce === 'string' && /^(0|[1-9][0-9]*)$/.test(intentNonce) ? intentNonce : null,
        createdAtMs: r.atMs,
      };
    }
    return null;
  }

  /** The trade's identity for outcome events: the tape row points at the SIGN record (evidenceSeq / evidenceHash). */
  private tradeData(p: PendingTx, ctx: TxContext): Record<string, unknown> {
    const i = ctx.intent;
    if (i === null) return { kind: ctx.tradeKind, evidenceSeq: p.evidenceSeq };
    return {
      kind: ctx.tradeKind,
      evidenceSeq: p.evidenceSeq,
      evidenceHash: i.evidenceHash,
      direction: i.direction === 0 ? 'BUY' : 'SELL',
      amountInRaw: i.amountInRaw,
      minOutRaw: i.amountOutMinimumRaw,
      referenceOutRaw: i.referenceAmountOutRaw,
      netBps: p.evidenceSeq === null ? undefined : this.signedNetBps(p.evidenceSeq),
      intentNonce: i.intentNonce,
    };
  }

  /** The decoded TradeExecuted (actual output, both signers) and whether it matches the intent that was sent. */
  private tradeEvent(r: MinedResult, ctx: TxContext): Record<string, unknown> {
    let ev = null;
    try {
      ev = ctx.to === null ? null : readTradeExecuted(r.logs, ctx.to);
    } catch {
      ev = null;
    }
    if (ev === null) return { tradeEvent: 'MISSING' };
    const i = ctx.intent;
    const matches = i !== null && ev.evidenceHash.toLowerCase() === i.evidenceHash.toLowerCase() && ev.amountInRaw === i.amountInRaw && ev.direction === i.direction;
    return {
      amountOutRaw: ev.actualOutRaw,
      intentHash: ev.intentHash,
      strategySigner: ev.strategySigner,
      riskSigner: ev.riskSigner,
      sessionId: ev.sessionId,
      policyVersion: ev.policyVersion,
      tradeEvent: matches ? 'OK' : 'MISMATCH',
    };
  }

  /** The risk's net edge from the SIGN record behind the trade, when it is still in the log's memory. */
  private signedNetBps(seq: number): number | undefined {
    for (const r of this.d.log.tail(TAIL_SEARCH)) {
      if (r.seq !== seq) continue;
      if (r.schema !== 'basis-gap-evidence/1' || r.result === null) return undefined;
      const n = Number(r.result.netBps);
      return Number.isSafeInteger(n) ? n : undefined;
    }
    return undefined;
  }

  private context(p: PendingTx): TxContext {
    const sent = findEvent(this.d.log, SENT, p.txHash);
    const sentKind = sent?.data.kind;
    const sentReason = sent?.data.reason;
    const ctx: TxContext = {
      to: null,
      tradeKind: p.kind === 'ANCHOR' ? 'ANCHOR' : p.kind === 'EXECUTE' ? 'GAP' : 'OTHER',
      reason: typeof sentReason === 'string' ? sentReason : 'SCHEDULED',
      intent: null,
      anchor: null,
    };
    // The kind of trade is not in the raw bytes; TX_SENT holds it (without it a trade is reported as GAP).
    if (p.kind === 'EXECUTE' && (sentKind === 'GAP' || sentKind === 'EXIT' || sentKind === 'DEMO')) ctx.tradeKind = sentKind;
    let tx;
    try {
      tx = parseTransaction(p.rawTx);
    } catch {
      return ctx;
    }
    ctx.to = tx.to ? getAddress(tx.to) : null;
    const data = tx.data;
    if (!data) return ctx;
    try {
      if (p.kind === 'EXECUTE') {
        const call = decodeFunctionData({ abi: guardAbi, data });
        if (call.functionName === 'execute') {
          const i = call.args[0];
          if (i.direction === 0 || i.direction === 1) ctx.intent = { ...i, direction: i.direction };
        }
      } else if (p.kind === 'ANCHOR') {
        const call = decodeFunctionData({ abi: anchorAbi, data });
        if (call.functionName === 'commit') ctx.anchor = { head: call.args[0], seq: Number(call.args[1]) };
      }
    } catch {
      // Undecodable calldata: the outcome is still recorded, with what is known.
    }
    return ctx;
  }

  /** A receipt on any of the clients. */
  private async seen(txHash: Hex): Promise<boolean> {
    for (const c of this.d.clients) {
      const r = await c.getTransactionReceipt({ hash: txHash }).catch(() => null);
      if (r) return true;
    }
    return false;
  }

  /** The chain's mined nonce has moved past the pending one. An RPC failure answers false: never drop on doubt. */
  private async nonceUsed(p: PendingTx): Promise<boolean> {
    try {
      const latest = await this.d.clients[0]!.getTransactionCount({ address: this.address, blockTag: 'latest' });
      return latest > p.nonce;
    } catch {
      return false;
    }
  }

  private async chainNonce(blockTag: 'pending' | 'latest'): Promise<number> {
    return this.d.clients[0]!.getTransactionCount({ address: this.address, blockTag });
  }

  /** The same raw bytes to every client; any answer is fine, the wait decides. */
  private async rebroadcast(rawTx: Hex): Promise<void> {
    await Promise.allSettled(this.d.clients.map((c) => c.sendRawTransaction({ serializedTransaction: rawTx })));
  }

  private async patch(fields: Partial<StrategyPersist>): Promise<void> {
    await this.d.persist.save({ ...this.d.persist.get(), ...fields });
  }

  private async event(kind: AgentEventKind, data: Record<string, unknown>): Promise<void> {
    await this.d.log.appendEvent({ atMs: this.now(), chainId: this.d.cfg.chainId, kind, block: null, data: jsonData(data) });
  }
}
