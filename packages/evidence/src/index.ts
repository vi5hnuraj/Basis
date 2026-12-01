import canonicalize from 'canonicalize';
import { keccak256, toBytes, type Hex } from 'viem';
import { evaluateEdge, type EdgeDirection, type EdgeResult } from '../../strategy/src/edge.js';

/**
 * Hash-chained decision evidence.
 *
 * Every decision (a trade that was signed, or one that was refused) becomes one record holding the raw inputs
 * it was made from: the exchange response, the pool state and quote, gas, the parameters, and the result.
 * A record is canonicalised (RFC 8785), hashed with keccak256, and carries the hash of the record before it.
 * The hash of the record behind a signed trade is what goes into the trade's `evidenceHash`, so it is
 * emitted on-chain with the fill and anchors every record before it: editing or deleting any earlier
 * record changes the hash the chain expects. Anyone holding the records can re-run the edge model and
 * check each result.
 *
 * What this proves: the log was not edited after the trade, and each result follows from the recorded
 * inputs. It does not prove the recorded exchange snapshot was true; that part is attested by the operator.
 */
export const GENESIS: Hex = `0x${'0'.repeat(64)}`;

export interface GapEvidenceInput {
  decidedAtMs: number;
  chainId: number;
  block: { number: string; hash: Hex; timestamp: number };
  pool: { address: string; fee: number; sqrtPriceX96: string; tick: number; liquidity: string };
  gasPriceWei: bigint;
  exchange: {
    venue: string;
    symbol: string;
    source: string;
    fetchedAtMs: number;
    bookChangedAtMs: number;
    bidWad: bigint;
    askWad: bigint;
    bidQty: string;
    askQty: string;
    /** The parsed response body exactly as received. */
    raw: unknown;
  };
  quote: { direction: EdgeDirection; amountInRaw: bigint; poolOutRaw: bigint; quoter: string };
  params: { minNetEdgeBps: number; safetyBufferBps: number; maxQuoteSlippageBps: number; gasUnits: bigint };
  decision: { action: 'SIGN' | 'REFUSE' | 'HOLD'; reasonCode: string };
}

export interface GapEvidenceResult {
  impliedOutRaw: string;
  grossBps: string;
  gasQuoteRaw: string;
  gasBps: string;
  netBps: string;
  edgeFloorRaw: string;
  guardLowerBoundRaw: string;
  minOutRaw: string | null;
  action: 'TRADE' | 'HOLD';
  reason: string;
}

/** Plain JSON: every bigint is a decimal string. */
export interface GapEvidence {
  schema: 'basis-gap-evidence/1';
  seq: number;
  prev: Hex;
  decidedAtMs: number;
  chainId: number;
  block: { number: string; hash: Hex; timestamp: number };
  pool: GapEvidenceInput['pool'];
  gasPriceWei: string;
  exchange: Omit<GapEvidenceInput['exchange'], 'bidWad' | 'askWad'> & { bidWad: string; askWad: string };
  quote: { direction: EdgeDirection; amountInRaw: string; poolOutRaw: string; quoter: string };
  params: { minNetEdgeBps: number; safetyBufferBps: number; maxQuoteSlippageBps: number; gasUnits: string };
  /** null when the edge model rejected the inputs themselves (for example a crossed book). */
  result: GapEvidenceResult | null;
  decision: GapEvidenceInput['decision'];
}

export function canonicalJson(value: unknown): string {
  const c = canonicalize(value);
  if (typeof c !== 'string') throw Error('EVIDENCE_NOT_CANONICAL');
  return c;
}

export type AgentEventKind =
  | 'START' | 'HOLD' | 'REFUSED' | 'PAPER_FILL' | 'TX_SENT' | 'TX_MINED' | 'TX_REVERTED' | 'TX_DROPPED'
  | 'REDUCE_ONLY' | 'STOP' | 'KILL' | 'ANCHOR' | 'OVERLAY' | 'MODE' | 'MODEL' | 'ERROR' | 'SHUTDOWN' | 'SIGNED';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

/** A non-trade event (start, hold, tx lifecycle, anchor, stop...). Same chain as gap records; nothing to recompute. */
export interface AgentEvent {
  schema: 'basis-event/1';
  seq: number;
  prev: Hex;
  atMs: number;
  chainId: number;
  kind: AgentEventKind;
  block: { number: string; hash: Hex; timestamp: number } | null;
  data: { [k: string]: JsonValue };
}

export type EvidenceRecord = GapEvidence | AgentEvent;

export const recordHash = (r: EvidenceRecord): Hex => keccak256(toBytes(canonicalJson(r)));
export const evidenceHash = (e: GapEvidence): Hex => recordHash(e);

/** Rejects what canonical JSON would silently drop or mangle (undefined, bigint, NaN, functions, cycles). */
export function assertJsonValue(v: unknown, path: string, seen: Set<object> = new Set()): void {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw Error(`EVIDENCE_NOT_CANONICAL: ${path} is not finite`);
    return;
  }
  if (typeof v !== 'object') throw Error(`EVIDENCE_NOT_CANONICAL: ${path} is ${typeof v}`);
  if (seen.has(v)) throw Error(`EVIDENCE_NOT_CANONICAL: ${path} is circular`);
  seen.add(v);
  if (Array.isArray(v)) v.forEach((x, i) => assertJsonValue(x, `${path}[${i}]`, seen));
  else {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw Error(`EVIDENCE_NOT_CANONICAL: ${path} is not a plain object`);
    for (const [k, x] of Object.entries(v)) assertJsonValue(x, `${path}.${k}`, seen);
  }
  seen.delete(v);
}

export function buildEvent(
  slot: { seq: number; prev: Hex },
  e: Omit<AgentEvent, 'schema' | 'seq' | 'prev'>,
): { record: AgentEvent; hash: Hex } {
  assertJsonValue(e.data, 'data', new Set());
  assertJsonValue(e.block, 'block', new Set());
  const record: AgentEvent = {
    schema: 'basis-event/1',
    seq: slot.seq,
    prev: slot.prev,
    atMs: e.atMs,
    chainId: e.chainId,
    kind: e.kind,
    block: e.block,
    data: e.data,
  };
  return { record, hash: recordHash(record) };
}

const toResult = (r: EdgeResult): GapEvidenceResult => ({
  impliedOutRaw: r.impliedOutRaw.toString(),
  grossBps: r.grossBps.toString(),
  gasQuoteRaw: r.gasQuoteRaw.toString(),
  gasBps: r.gasBps.toString(),
  netBps: r.netBps.toString(),
  edgeFloorRaw: r.edgeFloorRaw.toString(),
  guardLowerBoundRaw: r.guardLowerBoundRaw.toString(),
  minOutRaw: r.minOutRaw === null ? null : r.minOutRaw.toString(),
  action: r.action,
  reason: r.reason,
});

const edgeOf = (e: {
  direction: EdgeDirection;
  amountInRaw: bigint;
  poolOutRaw: bigint;
  bidWad: bigint;
  askWad: bigint;
  gasUnits: bigint;
  gasPriceWei: bigint;
  params: { minNetEdgeBps: number; safetyBufferBps: number; maxQuoteSlippageBps: number };
}): EdgeResult | null => {
  try {
    return evaluateEdge({
      direction: e.direction,
      amountInRaw: e.amountInRaw,
      poolOutRaw: e.poolOutRaw,
      exchange: { bidWad: e.bidWad, askWad: e.askWad },
      gasUnits: e.gasUnits,
      gasPriceWei: e.gasPriceWei,
      params: e.params,
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'EDGE_INPUT_INVALID') return null;
    throw err;
  }
};

/** Builds one record, computing its result with the same edge model the strategy and risk checks use. */
export function buildGapEvidence(input: GapEvidenceInput, prev: Hex, seq: number): { evidence: GapEvidence; hash: Hex } {
  const edge = edgeOf({
    direction: input.quote.direction,
    amountInRaw: input.quote.amountInRaw,
    poolOutRaw: input.quote.poolOutRaw,
    bidWad: input.exchange.bidWad,
    askWad: input.exchange.askWad,
    gasUnits: input.params.gasUnits,
    gasPriceWei: input.gasPriceWei,
    params: input.params,
  });
  const evidence: GapEvidence = {
    schema: 'basis-gap-evidence/1',
    seq,
    prev,
    decidedAtMs: input.decidedAtMs,
    chainId: input.chainId,
    block: input.block,
    pool: input.pool,
    gasPriceWei: input.gasPriceWei.toString(),
    exchange: { ...input.exchange, bidWad: input.exchange.bidWad.toString(), askWad: input.exchange.askWad.toString() },
    quote: {
      direction: input.quote.direction,
      amountInRaw: input.quote.amountInRaw.toString(),
      poolOutRaw: input.quote.poolOutRaw.toString(),
      quoter: input.quote.quoter,
    },
    params: {
      minNetEdgeBps: input.params.minNetEdgeBps,
      safetyBufferBps: input.params.safetyBufferBps,
      maxQuoteSlippageBps: input.params.maxQuoteSlippageBps,
      gasUnits: input.params.gasUnits.toString(),
    },
    result: edge === null ? null : toResult(edge),
    decision: input.decision,
  };
  return { evidence, hash: evidenceHash(evidence) };
}

const EVENT_KINDS: ReadonlySet<string> = new Set<AgentEventKind>([
  'START', 'HOLD', 'REFUSED', 'PAPER_FILL', 'TX_SENT', 'TX_MINED', 'TX_REVERTED', 'TX_DROPPED',
  'REDUCE_ONLY', 'STOP', 'KILL', 'ANCHOR', 'OVERLAY', 'MODE', 'MODEL', 'ERROR', 'SHUTDOWN', 'SIGNED',
]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isHex32 = (v: unknown): boolean => isStr(v) && /^0x[0-9a-fA-F]{64}$/.test(v);

/** Every named field of `o` must satisfy its predicate. Returns the first offending path, or null. */
function firstBad(o: Record<string, unknown>, fields: Record<string, (v: unknown) => boolean>, at: string): string | null {
  for (const [k, ok] of Object.entries(fields)) if (!ok(o[k])) return `${at}${k}`;
  return null;
}

/**
 * Structural check of an untrusted record: the fields the hash chain and the edge model read must exist with
 * the right primitive types. Returns the first problem, or null. It does not check the numbers' meaning.
 */
export function recordShapeProblem(r: unknown): string | null {
  if (!isObj(r)) return 'not an object';
  if (r.schema !== 'basis-event/1' && r.schema !== 'basis-gap-evidence/1') return `unknown schema ${JSON.stringify(r.schema)}`;
  const head = firstBad(r, { seq: (v) => isNum(v) && Number.isInteger(v) && v >= 0, prev: isHex32, chainId: isNum }, '');
  if (head) return `bad field ${head}`;
  const blockOk = (v: unknown) =>
    isObj(v) && firstBad(v, { number: isStr, hash: isHex32, timestamp: isNum }, '') === null;
  if (r.schema === 'basis-event/1') {
    const bad = firstBad(
      r,
      {
        atMs: isNum,
        kind: (v) => isStr(v) && EVENT_KINDS.has(v),
        block: (v) => v === null || blockOk(v),
        data: isObj,
      },
      '',
    );
    return bad ? `bad field ${bad}` : null;
  }
  if (r.schema === 'basis-gap-evidence/1') {
    const sub = (_name: string, fields: Record<string, (v: unknown) => boolean>) => (v: unknown) =>
      isObj(v) && firstBad(v, fields, '') === null;
    const bad = firstBad(
      r,
      {
        decidedAtMs: isNum,
        block: blockOk,
        pool: sub('pool', { address: isStr, fee: isNum, sqrtPriceX96: isStr, tick: isNum, liquidity: isStr }),
        gasPriceWei: isStr,
        exchange: sub('exchange', {
          venue: isStr, symbol: isStr, source: isStr, fetchedAtMs: isNum, bookChangedAtMs: isNum,
          bidWad: isStr, askWad: isStr, bidQty: isStr, askQty: isStr,
        }),
        quote: sub('quote', { direction: (v) => v === 'BUY' || v === 'SELL', amountInRaw: isStr, poolOutRaw: isStr, quoter: isStr }),
        params: sub('params', { minNetEdgeBps: isNum, safetyBufferBps: isNum, maxQuoteSlippageBps: isNum, gasUnits: isStr }),
        result: (v) => v === null || isObj(v),
        decision: sub('decision', { action: (v) => v === 'SIGN' || v === 'REFUSE' || v === 'HOLD', reasonCode: isStr }),
      },
      '',
    );
    return bad ? `bad field ${bad}` : null;
  }
  return `unknown schema ${JSON.stringify(r.schema)}`;
}

/** Re-runs the edge model on a record's recorded inputs and compares it with the recorded result. */
export function recomputeEdge(e: GapEvidence): { ok: boolean; mismatches: string[] } {
  let edge: EdgeResult | null;
  try {
    edge = edgeOf({
      direction: e.quote.direction,
      amountInRaw: BigInt(e.quote.amountInRaw),
      poolOutRaw: BigInt(e.quote.poolOutRaw),
      bidWad: BigInt(e.exchange.bidWad),
      askWad: BigInt(e.exchange.askWad),
      gasUnits: BigInt(e.params.gasUnits),
      gasPriceWei: BigInt(e.gasPriceWei),
      params: e.params,
    });
  } catch {
    return { ok: false, mismatches: ['malformed_numbers'] };
  }
  if (edge === null) return e.result === null ? { ok: true, mismatches: [] } : { ok: false, mismatches: ['result'] };
  if (e.result === null) return { ok: false, mismatches: ['result'] };

  const want = toResult(edge);
  const mismatches = (Object.keys(want) as (keyof GapEvidenceResult)[]).filter((k) => e.result![k] !== want[k]);
  return { ok: mismatches.length === 0, mismatches };
}

export type ChainCheck =
  | { ok: true; head: Hex }
  | { ok: false; brokenAt: number; reason: 'SEQ_MISMATCH' | 'PREV_MISMATCH' };

/**
 * Checks that records are consecutive and each carries the hash of the one before it. `start` is where the
 * first record must attach: GENESIS and 0 for a complete log, or a hash taken from an on-chain event.
 */
export function verifyChain(list: EvidenceRecord[], start: { prev: Hex; seq: number }): ChainCheck {
  let expectedPrev = start.prev;
  let expectedSeq = start.seq;
  for (let i = 0; i < list.length; i++) {
    const e = list[i]!;
    if (e.seq !== expectedSeq) return { ok: false, brokenAt: i, reason: 'SEQ_MISMATCH' };
    if (e.prev !== expectedPrev) return { ok: false, brokenAt: i, reason: 'PREV_MISMATCH' };
    expectedPrev = recordHash(e);
    expectedSeq++;
  }
  return { ok: true, head: expectedPrev };
}

export interface LogCheck {
  ok: boolean;
  records: number;
  head: Hex;
  problems: string[];
}

/** Verifies a JSONL evidence log: parses it, checks the chain, and recomputes every edge. */
export function verifyEvidenceLog(text: string, start?: { prev: Hex; seq: number }): LogCheck {
  const problems: string[] = [];
  const records: EvidenceRecord[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    try {
      const v: unknown = JSON.parse(line);
      if (typeof v !== 'object' || v === null || Array.isArray(v)) {
        problems.push(`line ${i + 1}: not a record`);
        return;
      }
      records.push(v as EvidenceRecord);
    } catch {
      problems.push(`line ${i + 1}: not valid JSON`);
    }
  });

  const from = start ?? { prev: records[0]?.prev ?? GENESIS, seq: records[0]?.seq ?? 0 };
  const chain = verifyChain(records, from);
  if (!chain.ok) problems.push(`record ${chain.brokenAt}: chain broken (${chain.reason})`);
  records.forEach((r, i) => {
    const shape = recordShapeProblem(r);
    if (shape) {
      problems.push(`record ${i}: ${shape.startsWith('unknown schema') ? shape : `damaged (${shape})`}`);
      return;
    }
    if (r.schema === 'basis-event/1') return;
    const check = recomputeEdge(r);
    if (!check.ok) problems.push(`record ${i}: edge does not recompute (${check.mismatches.join(', ')})`);
  });

  const head = chain.ok ? chain.head : records.length > 0 ? recordHash(records[records.length - 1]!) : from.prev;
  return { ok: problems.length === 0, records: records.length, head, problems };
}
