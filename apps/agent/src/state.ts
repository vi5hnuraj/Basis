import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Hex } from 'viem';
import { z } from 'zod';
import { parseRaw } from '../../../packages/shared/src/index.js';
import { AGENT_MODES, type AgentMode } from './config.js';

/**
 * Crash-safe state files. A write goes to `<path>.tmp-<pid>-<n>`, is fsynced, then renamed over the target, so a
 * reader (or a restart after a crash) sees either the old file or the new one, never a torn one. Bigints are
 * refused rather than guessed at: state holds them as decimal strings.
 */

// ---- persisted shapes ----

export interface PendingTx {
  kind: 'EXECUTE' | 'REDUCE_ONLY' | 'ANCHOR';
  txHash: Hex;
  rawTx: Hex;
  nonce: number;
  evidenceSeq: number | null;
  intentNonce: string | null;
  createdAtMs: number;
}

export interface VirtualSession {
  sessionId: '0';
  policyVersion: 1;
  status: 'ACTIVE' | 'REDUCE_ONLY' | 'PAUSED' | 'EXPIRED';
  quoteRaw: string;
  riskRaw: string;
  sessionGrossBuyRaw: string;
  dayGrossBuyRaw: string;
  dayIndex: number;
  lastTradeAt: number;
  lastExitAt: number;
  intentNonce: string;
  validAfter: number;
  validUntil: number;
  exitValidUntil: number;
}

export interface StrategyPersist {
  version: 1;
  mode: AgentMode;
  startedAtMs: number;
  startEquityQuoteRaw: string | null;
  peakEquityQuoteRaw: string | null;
  stopBreaches: number;
  lastValuationAtMs: number | null;
  pending: PendingTx | null;
  relayerNonce: number | null;
  lastAnchor: { seq: number; head: Hex; txHash: Hex | null; blockNumber: string | null; atMs: number; paper: boolean } | null;
  recordsSinceAnchor: number;
  virtual: VirtualSession | null;
  persistence: { direction: 'BUY' | 'SELL' | null; count: number };
  counters: { ticks: number; holds: number; trades: number; refusals: number; reverts: number; anchors: number };
}

export interface RiskPersist {
  version: 1;
  signed: number;
  refused: number;
  lastSignedIntentNonce: string | null;
  reduceOnlySentAtMs: number | null;
  pending: PendingTx | null;
  /** Keeper state: the session the valuation fields below belong to. */
  sessionId: string | null;
  startEquityQuoteRaw: string | null;
  breaches: number;
  lastValuationAtMs: number | null;
}

const isRaw = (v: string) => {
  try {
    parseRaw(v);
    return true;
  } catch {
    return false;
  }
};
const count = z.number().int().nonnegative();
const rawString = z.string().refine(isRaw, 'expected a decimal integer string');
const hash32 = z.custom<Hex>((v) => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v), 'expected 0x and 64 hex digits');
const hexData = z.custom<Hex>((v) => typeof v === 'string' && /^0x(?:[0-9a-fA-F]{2})+$/.test(v), 'expected 0x hex bytes');

const pendingTxSchema = z.object({
  kind: z.enum(['EXECUTE', 'REDUCE_ONLY', 'ANCHOR']),
  txHash: hash32,
  rawTx: hexData,
  nonce: count,
  evidenceSeq: count.nullable(),
  intentNonce: rawString.nullable(),
  createdAtMs: count,
});

const virtualSessionSchema = z.object({
  sessionId: z.literal('0'),
  policyVersion: z.literal(1),
  status: z.enum(['ACTIVE', 'REDUCE_ONLY', 'PAUSED', 'EXPIRED']),
  quoteRaw: rawString,
  riskRaw: rawString,
  sessionGrossBuyRaw: rawString,
  dayGrossBuyRaw: rawString,
  dayIndex: count,
  lastTradeAt: count,
  lastExitAt: count,
  intentNonce: rawString,
  validAfter: count,
  validUntil: count,
  exitValidUntil: count,
});

// Unknown keys are dropped rather than refused: these files are machine-written, and an extra field must not stop a restart.
const strategyPersistObject = z.object({
  version: z.literal(1),
  mode: z.enum(AGENT_MODES),
  startedAtMs: count,
  startEquityQuoteRaw: rawString.nullable(),
  peakEquityQuoteRaw: rawString.nullable(),
  stopBreaches: count,
  lastValuationAtMs: count.nullable(),
  pending: pendingTxSchema.nullable(),
  relayerNonce: count.nullable(),
  lastAnchor: z
    .object({ seq: count, head: hash32, txHash: hash32.nullable(), blockNumber: rawString.nullable(), atMs: count, paper: z.boolean() })
    .nullable(),
  recordsSinceAnchor: count,
  virtual: virtualSessionSchema.nullable(),
  persistence: z.object({ direction: z.enum(['BUY', 'SELL']).nullable(), count }),
  counters: z.object({ ticks: count, holds: count, trades: count, refusals: count, reverts: count, anchors: count }),
});

const riskPersistObject = z.object({
  version: z.literal(1),
  signed: count,
  refused: count,
  lastSignedIntentNonce: rawString.nullable(),
  reduceOnlySentAtMs: count.nullable(),
  pending: pendingTxSchema.nullable(),
  sessionId: rawString.nullable(),
  startEquityQuoteRaw: rawString.nullable(),
  breaches: count,
  lastValuationAtMs: count.nullable(),
});

// Compile-time guard: each schema's output is exactly the pinned interface (one assertion each: `true & false` would be never).
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type StrategyPersistSchemaMatches = Assert<Same<z.output<typeof strategyPersistObject>, StrategyPersist>>;
export type RiskPersistSchemaMatches = Assert<Same<z.output<typeof riskPersistObject>, RiskPersist>>;
export type PendingTxSchemaMatches = Assert<Same<z.output<typeof pendingTxSchema>, PendingTx>>;
export type VirtualSessionSchemaMatches = Assert<Same<z.output<typeof virtualSessionSchema>, VirtualSession>>;

export const strategyPersistSchema: z.ZodType<StrategyPersist> = strategyPersistObject;
export const riskPersistSchema: z.ZodType<RiskPersist> = riskPersistObject;

// ---- files ----

export function livePaths(dataDir: string): {
  state: string;
  agent: string;
  risk: string;
  evidence: string;
  riskJournal: string;
  overlay: string;
  kill: string;
  demo: string;
  probe: string;
} {
  return {
    state: join(dataDir, 'state.json'),
    agent: join(dataDir, 'agent.json'),
    risk: join(dataDir, 'risk.json'),
    evidence: join(dataDir, 'evidence.jsonl'),
    riskJournal: join(dataDir, 'risk-journal.jsonl'),
    overlay: join(dataDir, 'overlay.json'),
    kill: join(dataDir, 'KILL'),
    demo: join(dataDir, 'DEMO_TRADE'),
    probe: join(dataDir, 'PROBE'),
  };
}

/** Pretty JSON plus a newline. Refuses bigints (STATE_BIGINT) and NaN or Infinity (STATE_NOT_FINITE, which JSON would turn into null). */
function jsonText(value: unknown): string {
  const paths = new WeakMap<object, string>();
  const text = JSON.stringify(
    value,
    function (this: unknown, key: string, v: unknown) {
      const parent = typeof this === 'object' && this !== null ? paths.get(this) : undefined;
      const at = parent === undefined ? '$' : Array.isArray(this) ? `${parent}[${key}]` : `${parent}.${key}`;
      if (typeof v === 'bigint') throw Error(`STATE_BIGINT: ${at}`);
      if (typeof v === 'number' && !Number.isFinite(v)) throw Error(`STATE_NOT_FINITE: ${at}`);
      if (typeof v === 'object' && v !== null) paths.set(v, at);
      return v;
    },
    2,
  );
  if (typeof text !== 'string') throw Error('STATE_NOT_JSON: $');
  return `${text}\n`;
}

const errnoCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// On Windows a rename over a file another process holds open (a reader, an indexer, antivirus) fails with EPERM
// until that handle closes, and an open can meet the same lock: retry for up to about 1.6 s.
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);
async function retryOnWindowsLock<T>(op: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (err) {
      if (process.platform !== 'win32' || attempt >= 8 || !TRANSIENT.has(errnoCode(err) ?? '')) throw err;
      await sleep(Math.min(10 * 2 ** attempt, 500));
    }
  }
}

async function syncDirectory(dir: string): Promise<void> {
  // Windows cannot fsync a directory handle (NTFS journals the rename itself).
  if (process.platform === 'win32') return;
  const handle = await open(dir, 'r').catch(() => null);
  if (handle === null) return;
  try {
    await handle.sync();
  } catch {
    // Best effort: some filesystems refuse a directory fsync.
  } finally {
    await handle.close();
  }
}

let tmpCounter = 0;

async function replaceFile(target: string, text: string): Promise<void> {
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  // 'w', not 'wx': a leftover from a crashed process that had this pid is ours to overwrite.
  const tmp = `${target}.tmp-${process.pid}-${++tmpCounter}`;
  try {
    const handle = await open(tmp, 'w');
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await retryOnWindowsLock(() => rename(tmp, target));
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  await syncDirectory(dir);
}

// Writes to one path run in call order, so the last call always wins (two overlapping renames could otherwise land
// an older value last).
const queues = new Map<string, Promise<void>>();

/** tmp + fsync + rename; creates directories; bigints rejected (throws STATE_BIGINT) before anything touches the disk. */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const text = jsonText(value);
  const target = resolve(path);
  const run = (queues.get(target) ?? Promise.resolve()).catch(() => undefined).then(() => replaceFile(target, text));
  queues.set(target, run);
  try {
    await run;
  } finally {
    if (queues.get(target) === run) queues.delete(target);
  }
}

// A byte order mark (PowerShell 5's UTF-8) is not JSON.
const BOM_PREFIX = new RegExp(`^${String.fromCharCode(0xfeff)}`);

const describe = (err: unknown) =>
  err instanceof z.ZodError
    ? err.issues.map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '$'}: ${i.message}`).join('; ')
    : err instanceof Error
      ? err.message
      : String(err);

/** null when the file is missing. Unparseable JSON throws STATE_CORRUPT and a schema failure STATE_INVALID: state is never silently reset. */
export async function readJson<T>(path: string, schema?: { parse(v: unknown): T }): Promise<T | null> {
  let text: string;
  try {
    text = await retryOnWindowsLock(() => readFile(path, 'utf8'));
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return null;
    throw err;
  }
  let value: unknown;
  try {
    value = JSON.parse(text.replace(BOM_PREFIX, ''));
  } catch {
    throw Error(`STATE_CORRUPT: ${path} is not valid JSON`);
  }
  if (schema === undefined) return value as T;
  try {
    return schema.parse(value);
  } catch (err) {
    throw Error(`STATE_INVALID: ${path}: ${describe(err)}`);
  }
}
