import { spawn } from 'node:child_process';
import { mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  livePaths,
  readJson,
  riskPersistSchema,
  strategyPersistSchema,
  writeJsonAtomic,
  type RiskPersist,
  type StrategyPersist,
} from '../../apps/agent/src/state.js';

const tmp = mkdtempSync(join(tmpdir(), 'basis-state-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let dirs = 0;
const freshDir = () => join(tmp, `d${++dirs}`);

const BOM = String.fromCharCode(0xfeff);
const HASH_A = `0x${'ab'.repeat(32)}` as const;
const HASH_B = `0x${'cd'.repeat(32)}` as const;

const strategySample = (): StrategyPersist => ({
  version: 1,
  mode: 'PAPER_VIRTUAL',
  startedAtMs: 1_800_000_000_000,
  startEquityQuoteRaw: '75000000',
  peakEquityQuoteRaw: '75120000',
  stopBreaches: 0,
  lastValuationAtMs: 1_800_000_060_000,
  pending: { kind: 'EXECUTE', txHash: HASH_A, rawTx: '0x02f8b1', nonce: 7, evidenceSeq: 41, intentNonce: '3', createdAtMs: 1_800_000_050_000 },
  relayerNonce: 7,
  lastAnchor: { seq: 40, head: HASH_B, txHash: null, blockNumber: null, atMs: 1_800_000_040_000, paper: true },
  recordsSinceAnchor: 1,
  virtual: {
    sessionId: '0',
    policyVersion: 1,
    status: 'ACTIVE',
    quoteRaw: '50000000',
    riskRaw: '312500000000000000000',
    sessionGrossBuyRaw: '25000000',
    dayGrossBuyRaw: '25000000',
    dayIndex: 20_833,
    lastTradeAt: 1_800_000_000,
    lastExitAt: 0,
    intentNonce: '1',
    validAfter: 1_799_999_000,
    validUntil: 1_800_020_600,
    exitValidUntil: 1_800_107_000,
  },
  persistence: { direction: 'BUY', count: 1 },
  counters: { ticks: 120, holds: 117, trades: 1, refusals: 2, reverts: 0, anchors: 1 },
});

const riskSample = (): RiskPersist => ({
  version: 1,
  signed: 3,
  refused: 5,
  lastSignedIntentNonce: '2',
  reduceOnlySentAtMs: null,
  pending: null,
  sessionId: '4',
  startEquityQuoteRaw: '100000000',
  breaches: 1,
  lastValuationAtMs: 1_800_000_070_000,
});

const errorOf = async (fn: () => Promise<unknown>): Promise<Error> => {
  try {
    await fn();
  } catch (err) {
    return err as Error;
  }
  throw Error('expected an error');
};

describe('writeJsonAtomic and readJson', () => {
  it('round-trips a value, creating missing directories', async () => {
    const path = join(freshDir(), 'a', 'b', 'agent.json');
    await writeJsonAtomic(path, strategySample());
    expect(await readJson(path)).toEqual(strategySample());
    expect((await readFile(path, 'utf8')).endsWith('}\n')).toBe(true);
  });

  it('replaces an existing file and leaves no temp file behind', async () => {
    const dir = freshDir();
    const path = join(dir, 'state.json');
    await writeJsonAtomic(path, { n: 1 });
    await writeJsonAtomic(path, { n: 2, extra: ['x'] });
    expect(await readJson(path)).toEqual({ n: 2, extra: ['x'] });
    expect(await readdir(dir)).toEqual(['state.json']);
  });

  it('a missing file (or directory) reads as null', async () => {
    expect(await readJson(join(freshDir(), 'nothing.json'))).toBeNull();
    expect(await readJson(join(freshDir(), 'no', 'such', 'dir.json'), strategyPersistSchema)).toBeNull();
  });

  it('refuses a bigint anywhere, before touching the file (STATE_BIGINT with its path)', async () => {
    const dir = freshDir();
    const path = join(dir, 'agent.json');
    await writeJsonAtomic(path, { keep: true });
    expect((await errorOf(() => writeJsonAtomic(path, { counters: { ticks: 1n } }))).message).toBe('STATE_BIGINT: $.counters.ticks');
    expect((await errorOf(() => writeJsonAtomic(path, { list: [1, 2n] }))).message).toBe('STATE_BIGINT: $.list[1]');
    expect((await errorOf(() => writeJsonAtomic(path, 5n))).message).toBe('STATE_BIGINT: $');
    expect(await readJson(path)).toEqual({ keep: true });
    expect(await readdir(dir)).toEqual(['agent.json']);
  });

  it('refuses NaN and Infinity, which JSON would silently turn into null', async () => {
    const path = join(freshDir(), 'x.json');
    expect((await errorOf(() => writeJsonAtomic(path, { a: { b: Number.NaN } }))).message).toBe('STATE_NOT_FINITE: $.a.b');
    expect((await errorOf(() => writeJsonAtomic(path, [Infinity]))).message).toBe('STATE_NOT_FINITE: $[0]');
    expect((await errorOf(() => writeJsonAtomic(path, undefined))).message).toBe('STATE_NOT_JSON: $');
    expect(await readJson(path)).toBeNull();
  });

  it('overlapping writes to one path land in call order: the last call wins', async () => {
    const dir = freshDir();
    const path = join(dir, 'state.json');
    await Promise.all(Array.from({ length: 25 }, (_, i) => writeJsonAtomic(path, { i, pad: 'x'.repeat(i * 100) })));
    expect(await readJson(path)).toEqual({ i: 24, pad: 'x'.repeat(2_400) });
    expect(await readdir(dir)).toEqual(['state.json']);
  });

  it('a value changed after the call does not change what is written', async () => {
    const path = join(freshDir(), 'snap.json');
    const value = { n: 1 };
    const pending = writeJsonAtomic(path, value);
    value.n = 2;
    await pending;
    expect(await readJson(path)).toEqual({ n: 1 });
  });

  it('succeeds while a reader holds the target open (Windows refuses the rename for a moment)', async () => {
    const dir = freshDir();
    const path = join(dir, 'state.json');
    await writeJsonAtomic(path, { n: 1 });
    const reader = await open(path, 'r');
    const released = new Promise<void>((r) => setTimeout(() => void reader.close().then(r), 100));
    await writeJsonAtomic(path, { n: 2 });
    await released;
    expect(await readJson(path)).toEqual({ n: 2 });
    expect(await readdir(dir)).toEqual(['state.json']);
  });

  it('a writer killed mid-write leaves a complete file (the old or the new value), never a torn one', async () => {
    const repo = fileURLToPath(new URL('../../', import.meta.url));
    const stateModule = pathToFileURL(join(repo, 'apps', 'agent', 'src', 'state.ts')).href;
    const dir = freshDir();
    await mkdir(dir, { recursive: true });
    const target = join(dir, 'agent.json');
    const script = join(dir, 'writer.mjs');
    await writeFile(
      script,
      [
        `import { writeJsonAtomic } from ${JSON.stringify(stateModule)};`,
        `const target = ${JSON.stringify(target)};`,
        `const pad = 'x'.repeat(500000);`,
        `await writeJsonAtomic(target, { i: 0, pad });`,
        `process.stdout.write('ready\\n');`,
        `for (let i = 1; ; i++) await writeJsonAtomic(target, { i, pad });`,
      ].join('\n'),
    );
    const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    await new Promise<void>((ready, failed) => {
      child.stdout.on('data', (d: Buffer) => d.toString().includes('ready') && ready());
      child.once('exit', (code) => failed(Error(`writer exited early (${code})`)));
    });
    await new Promise((r) => setTimeout(r, 250));
    child.kill('SIGKILL');
    await exited;
    const value = await readJson<{ i: number; pad: string }>(target);
    expect(value?.pad.length).toBe(500_000);
    expect(Number.isInteger(value?.i)).toBe(true);
  });

  it('unparseable JSON is STATE_CORRUPT, never treated as missing', async () => {
    const path = join(freshDir(), 'torn.json');
    await writeJsonAtomic(path, { ok: true });
    await writeFile(path, '{"ok": tr');
    expect((await errorOf(() => readJson(path))).message).toBe(`STATE_CORRUPT: ${path} is not valid JSON`);
  });

  it('accepts a UTF-8 byte order mark', async () => {
    const path = join(freshDir(), 'bom.json');
    await writeJsonAtomic(path, {});
    await writeFile(path, `${BOM}{"a":1}`);
    expect(await readJson(path)).toEqual({ a: 1 });
  });

  it('runs the schema and reports a failure as STATE_INVALID with the field path', async () => {
    const path = join(freshDir(), 'agent.json');
    await writeJsonAtomic(path, { ...strategySample(), extraField: 'dropped' });
    expect(await readJson(path, strategyPersistSchema)).toEqual(strategySample());

    await writeJsonAtomic(path, { ...strategySample(), pending: { ...strategySample().pending, txHash: '0x1234' } });
    const err = await errorOf(() => readJson(path, strategyPersistSchema));
    expect(err.message).toMatch(/^STATE_INVALID: .*agent\.json: pending\.txHash: /);
  });
});

describe('persist schemas', () => {
  it('parse a sample StrategyPersist (pending tx, paper anchor, virtual session)', () => {
    expect(strategyPersistSchema.parse(strategySample())).toEqual(strategySample());
    const fresh: StrategyPersist = {
      ...strategySample(),
      mode: 'LIVE',
      startEquityQuoteRaw: null,
      peakEquityQuoteRaw: null,
      lastValuationAtMs: null,
      pending: null,
      relayerNonce: null,
      lastAnchor: { seq: 9, head: HASH_B, txHash: HASH_A, blockNumber: '29322293', atMs: 1, paper: false },
      virtual: null,
      persistence: { direction: null, count: 0 },
    };
    expect(strategyPersistSchema.parse(fresh)).toEqual(fresh);
  });

  it('reject what the pinned StrategyPersist does not allow', () => {
    const s = strategySample();
    const bad: unknown[] = [
      { ...s, version: 2 },
      { ...s, mode: 'READ_ONLY' },
      { ...s, startEquityQuoteRaw: 75_000_000 },
      { ...s, startEquityQuoteRaw: '-1' },
      { ...s, stopBreaches: -1 },
      { ...s, startedAtMs: 1.5 },
      { ...s, pending: { ...s.pending, kind: 'SWAP' } },
      { ...s, pending: { ...s.pending, rawTx: '0x' } },
      { ...s, pending: { ...s.pending, intentNonce: 3 } },
      { ...s, lastAnchor: { ...s.lastAnchor, head: 'abc' } },
      { ...s, virtual: { ...s.virtual, sessionId: '1' } },
      { ...s, virtual: { ...s.virtual, status: 'CLOSED' } },
      { ...s, persistence: { direction: 'HOLD', count: 0 } },
      { ...s, counters: { ...s.counters, anchors: undefined } },
    ];
    for (const b of bad) expect(() => strategyPersistSchema.parse(b)).toThrow();
  });

  it('parse a sample RiskPersist with the keeper fields, and require them', () => {
    expect(riskPersistSchema.parse(riskSample())).toEqual(riskSample());
    const withPending: RiskPersist = {
      ...riskSample(),
      pending: { kind: 'REDUCE_ONLY', txHash: HASH_A, rawTx: '0x02f8', nonce: 0, evidenceSeq: null, intentNonce: null, createdAtMs: 5 },
      reduceOnlySentAtMs: 5,
      sessionId: null,
      startEquityQuoteRaw: null,
      lastValuationAtMs: null,
    };
    expect(riskPersistSchema.parse(withPending)).toEqual(withPending);
    for (const field of ['sessionId', 'startEquityQuoteRaw', 'breaches', 'lastValuationAtMs'] as const) {
      const { [field]: _dropped, ...rest } = riskSample();
      expect(() => riskPersistSchema.parse(rest), field).toThrow();
    }
    expect(() => riskPersistSchema.parse({ ...riskSample(), sessionId: 4 })).toThrow();
  });

  it('a persisted file round-trips through writeJsonAtomic and readJson with its schema', async () => {
    const path = join(freshDir(), 'risk.json');
    await writeJsonAtomic(path, riskSample());
    expect(await readJson(path, riskPersistSchema)).toEqual(riskSample());
  });
});

describe('livePaths', () => {
  it('names every file of the data directory', () => {
    const dir = join(tmp, 'data', 'live');
    expect(livePaths(dir)).toEqual({
      state: join(dir, 'state.json'),
      agent: join(dir, 'agent.json'),
      risk: join(dir, 'risk.json'),
      evidence: join(dir, 'evidence.jsonl'),
      riskJournal: join(dir, 'risk-journal.jsonl'),
      overlay: join(dir, 'overlay.json'),
      kill: join(dir, 'KILL'),
      demo: join(dir, 'DEMO_TRADE'),
      probe: join(dir, 'PROBE'),
    });
  });
});
