import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GENESIS,
  buildEvent,
  buildGapEvidence,
  recordHash,
  verifyEvidenceLog,
  type GapEvidenceInput,
} from '../../packages/evidence/src/index.js';
import { EvidenceLog } from '../../packages/evidence/src/log.js';

const wad = (s: string) => BigInt(Math.round(Number(s) * 1e12)) * 10n ** 6n;

const gapInput = (decidedAtMs = 1_800_000_000_000): GapEvidenceInput => ({
  decidedAtMs,
  chainId: 177,
  block: { number: '30856449', hash: `0x${'ab'.repeat(32)}`, timestamp: 1_800_000_000 },
  pool: {
    address: '0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC',
    fee: 3000,
    sqrtPriceX96: '22360000000000000000000',
    tick: -301625,
    liquidity: '1475813786831558685',
  },
  gasPriceWei: 500_001_000_000n,
  exchange: {
    venue: 'HASHKEY_GLOBAL',
    symbol: 'HSKUSDT',
    source: 'https://api-glb.hashkey.com/quote/v1/ticker/bookTicker?symbol=HSKUSDT',
    fetchedAtMs: decidedAtMs - 2000,
    bookChangedAtMs: decidedAtMs - 3000,
    bidWad: wad('0.0810'),
    askWad: wad('0.0814'),
    bidQty: '137.37',
    askQty: '1988.93',
    raw: [{ s: 'HSKUSDT' }],
  },
  quote: {
    direction: 'BUY',
    amountInRaw: 25_000_000n,
    poolOutRaw: 312_867_708_710_714_727_140n,
    quoter: '0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD',
  },
  params: { minNetEdgeBps: 50, safetyBufferBps: 10, maxQuoteSlippageBps: 100, gasUnits: 290_000n },
  decision: { action: 'HOLD', reasonCode: 'NO_EDGE' },
});

const eventInput = (n = 0) => ({
  atMs: 1_800_000_000_000 + n,
  chainId: 177,
  kind: 'START' as const,
  block: null,
  data: { mode: 'PAPER_VIRTUAL', n },
});

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'basis-evlog-'));
  path = join(dir, 'nested', 'evidence.jsonl');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('EvidenceLog', () => {
  it('starts empty at genesis and creates parent directories', async () => {
    const log = await EvidenceLog.open(path);
    expect(log.slot()).toEqual({ seq: 0, prev: GENESIS });
    expect(log.head).toBe(GENESIS);
    expect(log.records).toBe(0);
    await log.close();
  });

  it('appends gap and event records and reopens to continue the chain', async () => {
    const log = await EvidenceLog.open(path);
    const g = await log.appendGap(gapInput());
    const e = await log.appendEvent(eventInput());
    expect(g.record.seq).toBe(0);
    expect(e.record.seq).toBe(1);
    expect(e.record.prev).toBe(g.hash);
    expect(log.head).toBe(e.hash);
    await log.close();

    const again = await EvidenceLog.open(path);
    expect(again.records).toBe(2);
    expect(again.head).toBe(e.hash);
    const g2 = await again.appendGap(gapInput(1_800_000_010_000));
    expect(g2.record).toMatchObject({ seq: 2, prev: e.hash });
    await again.close();

    const check = verifyEvidenceLog(readFileSync(path, 'utf8'), { prev: GENESIS, seq: 0 });
    expect(check).toMatchObject({ ok: true, records: 3, head: g2.hash });
  });

  it('verifyEvidenceLog accepts a mixed log and fails on a tampered byte', async () => {
    const log = await EvidenceLog.open(path);
    await log.appendEvent(eventInput());
    await log.appendGap(gapInput());
    await log.appendEvent({ ...eventInput(1), kind: 'HOLD', data: { reason: 'NO_EDGE' } });
    await log.close();
    const text = readFileSync(path, 'utf8');
    expect(verifyEvidenceLog(text).ok).toBe(true);
    const tampered = text.replace('PAPER_VIRTUAL', 'PAPER_VIRTUAK');
    expect(verifyEvidenceLog(tampered).ok).toBe(false);
  });

  it('reports a record with an unknown schema', () => {
    const r = verifyEvidenceLog(`${JSON.stringify({ schema: 'other/1', seq: 0, prev: GENESIS })}\n`);
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/unknown schema/);
  });

  it('recovers from a torn final line by setting it aside', async () => {
    const log = await EvidenceLog.open(path);
    const a = await log.appendGap(gapInput());
    const b = await log.appendEvent(eventInput());
    await log.close();
    appendFileSync(path, '{"schema":"basis-event/1","seq":2,"pr');

    const again = await EvidenceLog.open(path);
    expect(again.records).toBe(2);
    expect(again.head).toBe(b.hash);
    expect(a.hash).not.toBe(b.hash);
    const torn = readdirSync(join(dir, 'nested')).filter((f) => f.startsWith('evidence.jsonl.torn-'));
    expect(torn).toHaveLength(1);
    expect(readFileSync(join(dir, 'nested', torn[0]!), 'utf8')).toBe('{"schema":"basis-event/1","seq":2,"pr');
    const next = await again.appendEvent(eventInput(2));
    expect(next.record.seq).toBe(2);
    await again.close();
    expect(verifyEvidenceLog(readFileSync(path, 'utf8')).ok).toBe(true);
  });

  it('throws EVIDENCE_LOG_CORRUPT for a corrupted middle line and releases the lock', async () => {
    const log = await EvidenceLog.open(path);
    await log.appendEvent(eventInput(0));
    await log.appendEvent(eventInput(1));
    await log.appendEvent(eventInput(2));
    await log.close();
    const lines = readFileSync(path, 'utf8').split('\n');
    lines[1] = lines[1]!.replace('"n":1', '"n":9');
    writeFileSync(path, lines.join('\n'));
    await expect(EvidenceLog.open(path)).rejects.toThrow(/^EVIDENCE_LOG_CORRUPT: /);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it('refuses a record that does not attach at the slot', async () => {
    const log = await EvidenceLog.open(path);
    await log.appendEvent(eventInput());
    const wrongSeq = buildEvent({ seq: 5, prev: log.head }, eventInput(1)).record;
    const wrongPrev = buildEvent({ seq: 1, prev: GENESIS }, eventInput(1)).record;
    await expect(log.append(wrongSeq)).rejects.toThrow('EVIDENCE_SLOT_MISMATCH');
    await expect(log.append(wrongPrev)).rejects.toThrow('EVIDENCE_SLOT_MISMATCH');
    const ok = buildEvent(log.slot(), eventInput(1));
    await expect(log.append(ok.record)).resolves.toBe(ok.hash);
    expect(recordHash(ok.record)).toBe(log.head);
    await log.close();
  });

  it('gives concurrent appends consecutive seqs', async () => {
    const log = await EvidenceLog.open(path);
    const results = await Promise.all([
      log.appendEvent(eventInput(0)),
      log.appendGap(gapInput()),
      log.appendEvent(eventInput(1)),
      log.appendGap(gapInput(1_800_000_020_000)),
      log.appendEvent(eventInput(2)),
    ]);
    expect(results.map((r) => r.record.seq)).toEqual([0, 1, 2, 3, 4]);
    await log.close();
    expect(verifyEvidenceLog(readFileSync(path, 'utf8'), { prev: GENESIS, seq: 0 })).toMatchObject({ ok: true, records: 5 });
  });

  it('refuses a live lock and takes over a stale one', async () => {
    const log = await EvidenceLog.open(path);
    await expect(EvidenceLog.open(path)).rejects.toThrow('EVIDENCE_LOG_LOCKED');
    await log.close();
    expect(existsSync(`${path}.lock`)).toBe(false);

    writeFileSync(`${path}.lock`, '2147483646'); // no such process
    const taken = await EvidenceLog.open(path);
    expect(readFileSync(`${path}.lock`, 'utf8')).toBe(String(process.pid));
    await taken.close();
  });

  it('serves tail newest first, limited to n', async () => {
    const log = await EvidenceLog.open(path);
    for (let i = 0; i < 4; i++) await log.appendEvent(eventInput(i));
    expect(log.tail(2).map((r) => r.seq)).toEqual([3, 2]);
    expect(log.tail(10).map((r) => r.seq)).toEqual([3, 2, 1, 0]);
    expect(log.tail(0)).toEqual([]);
    await log.close();
    const again = await EvidenceLog.open(path);
    expect(again.tail(1).map((r) => r.seq)).toEqual([3]);
    await again.close();
  });

  it('rejects values canonical JSON cannot represent, without consuming the slot', async () => {
    const log = await EvidenceLog.open(path);
    await expect(log.appendEvent({ ...eventInput(), data: { amount: 5n as never } })).rejects.toThrow('EVIDENCE_NOT_CANONICAL');
    await expect(log.appendEvent({ ...eventInput(), data: { x: undefined as never } })).rejects.toThrow('EVIDENCE_NOT_CANONICAL');
    expect(log.records).toBe(0);
    await expect(log.appendEvent(eventInput())).resolves.toMatchObject({ record: { seq: 0 } });
    await log.close();
  });

  it('buildEvent is pure and matches buildGapEvidence chaining', () => {
    const a = buildGapEvidence(gapInput(), GENESIS, 0);
    const e = buildEvent({ seq: 1, prev: a.hash }, eventInput());
    expect(e.hash).toBe(recordHash(e.record));
  });
});

describe('EvidenceLog failure handling', () => {
  type Real = typeof import('node:fs/promises');
  // Wraps the real file so a test can fail the write (after a partial write), the fsync, or short-write.
  const faulty = (mode: 'write' | 'sync' | 'short', failTruncate = false) => {
    let armed = false;
    const fs = {
      async open(p: string, flags: 'a') {
        const real: Real = await import('node:fs/promises');
        const h = await real.open(p, flags);
        return {
          async write(data: Buffer) {
            if (!armed) return h.write(data);
            if (mode === 'write') {
              await h.write(data.subarray(0, Math.floor(data.length / 2)));
              throw Object.assign(Error('ENOSPC'), { code: 'ENOSPC' });
            }
            if (mode === 'short') {
              const r = await h.write(data.subarray(0, 10));
              return { bytesWritten: r.bytesWritten };
            }
            return h.write(data);
          },
          async sync() {
            if (armed && mode === 'sync') throw Object.assign(Error('EIO'), { code: 'EIO' });
            return h.sync();
          },
          close: () => h.close(),
        };
      },
      async truncate(p: string, n: number) {
        if (armed && failTruncate) throw Error('truncate failed');
        const real: Real = await import('node:fs/promises');
        return real.truncate(p, n);
      },
    };
    return { fs, arm: () => (armed = true) };
  };

  for (const mode of ['write', 'sync', 'short'] as const) {
    it(`a failed ${mode} poisons the log and leaves no duplicate seq or fragment`, async () => {
      const f = faulty(mode);
      const log = await EvidenceLog.open(path, { fs: f.fs });
      await log.appendEvent(eventInput(0));
      const good = readFileSync(path, 'utf8');
      f.arm();
      await expect(log.appendEvent(eventInput(1))).rejects.toThrow();
      expect(log.records).toBe(1);
      expect(readFileSync(path, 'utf8')).toBe(good);
      await expect(log.appendEvent(eventInput(2))).rejects.toThrow('EVIDENCE_LOG_POISONED');
      await log.close();

      const again = await EvidenceLog.open(path);
      expect(again.records).toBe(1);
      const next = await again.appendEvent(eventInput(3));
      expect(next.record.seq).toBe(1);
      await again.close();
      expect(verifyEvidenceLog(readFileSync(path, 'utf8'), { prev: GENESIS, seq: 0 })).toMatchObject({ ok: true, records: 2 });
    });
  }

  it('recovers on reopen even when the truncate itself fails', async () => {
    const f = faulty('write', true);
    const log = await EvidenceLog.open(path, { fs: f.fs });
    await log.appendEvent(eventInput(0));
    f.arm();
    await expect(log.appendEvent(eventInput(1))).rejects.toThrow('ENOSPC');
    await log.close();
    const again = await EvidenceLog.open(path);
    expect(again.records).toBe(1);
    expect(readdirSync(join(dir, 'nested')).some((n) => n.includes('.torn-'))).toBe(true);
    await again.close();
  });
});

describe('EvidenceLog untrusted records', () => {
  it('refuses records with missing fields or non-canonical values, without a raw TypeError', async () => {
    const log = await EvidenceLog.open(path);
    const gap = buildGapEvidence(gapInput(), GENESIS, 0).evidence;
    const { exchange: _x, ...noExchange } = gap;
    const ev = () => buildEvent(log.slot(), eventInput()).record;
    const bad: unknown[] = [
      null,
      42,
      {},
      { schema: 'basis-event/1', seq: 0, prev: GENESIS },
      { ...ev(), kind: 'NOPE' },
      { ...ev(), data: { a: 1n } },
      { ...ev(), data: { a: undefined } },
      { ...ev(), data: { a: Number.NaN } },
      noExchange,
      { ...gap, quote: { ...gap.quote, direction: 'SIDEWAYS' } },
    ];
    for (const r of bad) {
      await expect(log.append(r as never)).rejects.toThrow(/EVIDENCE_RECORD_INVALID|EVIDENCE_NOT_CANONICAL/);
    }
    expect(log.records).toBe(0);
    await log.close();
  });

  it('verifyEvidenceLog reports a structurally damaged gap record instead of throwing', () => {
    const gap = buildGapEvidence(gapInput(), GENESIS, 0).evidence;
    const { exchange: _x, ...noExchange } = gap;
    const r = verifyEvidenceLog(`${JSON.stringify(noExchange)}\n`);
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/record 0: damaged \(bad field exchange\)/);
  });

  it('open reports a damaged record as EVIDENCE_LOG_CORRUPT', async () => {
    const gap = buildGapEvidence(gapInput(), GENESIS, 0).evidence;
    const { pool: _p, ...noPool } = gap;
    await EvidenceLog.open(path).then((l) => l.close()); // creates the directory
    writeFileSync(path, `${JSON.stringify(noPool)}\n`);
    await expect(EvidenceLog.open(path)).rejects.toThrow(/EVIDENCE_LOG_CORRUPT: record 0: damaged/);
  });
});

describe('EvidenceLog lifecycle and copies', () => {
  it('close is idempotent and leaves a lock that now belongs to someone else', async () => {
    const log = await EvidenceLog.open(path);
    await log.close();
    await log.close();
    writeFileSync(`${path}.lock`, '2147483646');
    await log.close();
    expect(readFileSync(`${path}.lock`, 'utf8')).toBe('2147483646');
    await expect(log.appendEvent(eventInput())).rejects.toThrow('EVIDENCE_LOG_CLOSED');
  });

  it('close does not remove a lock that now belongs to another pid', async () => {
    const log = await EvidenceLog.open(path);
    writeFileSync(`${path}.lock`, '2147483646');
    await log.close();
    expect(readFileSync(`${path}.lock`, 'utf8')).toBe('2147483646');
  });

  it('returns frozen copies, so a caller cannot corrupt the tail', async () => {
    const log = await EvidenceLog.open(path);
    const { record } = await log.appendEvent({ ...eventInput(), data: { nested: { a: 1 } } });
    expect(Object.isFrozen(record)).toBe(true);
    expect(() => {
      (record.data as { nested: { a: number } }).nested.a = 2;
    }).toThrow();
    expect((log.tail(1)[0] as typeof record).data).toEqual({ nested: { a: 1 } });
    // a record handed to append() is copied too
    const built = buildEvent(log.slot(), eventInput(1));
    await log.append(built.record);
    built.record.data.mode = 'CHANGED';
    expect((log.tail(1)[0] as typeof record).data.mode).toBe('PAPER_VIRTUAL');
    await log.close();
  });

  it('repairs a final record that only lacks its newline', async () => {
    const log = await EvidenceLog.open(path);
    const a = await log.appendEvent(eventInput(0));
    await log.close();
    const next = buildEvent({ seq: 1, prev: a.hash }, eventInput(1));
    appendFileSync(path, JSON.stringify(next.record)); // no newline
    const again = await EvidenceLog.open(path);
    expect(again.records).toBe(2);
    expect(again.head).toBe(next.hash);
    const third = await again.appendEvent(eventInput(2));
    expect(third.record.seq).toBe(2);
    await again.close();
    expect(readFileSync(path, 'utf8').endsWith('\n')).toBe(true);
    expect(verifyEvidenceLog(readFileSync(path, 'utf8'), { prev: GENESIS, seq: 0 })).toMatchObject({ ok: true, records: 3 });
    expect(readdirSync(join(dir, 'nested')).some((n) => n.includes('.torn-'))).toBe(false);
  });

  it('keeps only the last 500 records in memory but all on disk', async () => {
    await EvidenceLog.open(path).then((l) => l.close());
    let prev: `0x${string}` = GENESIS;
    let text = '';
    for (let i = 0; i < 510; i++) {
      const b = buildEvent({ seq: i, prev }, eventInput(i));
      text += `${JSON.stringify(b.record)}\n`;
      prev = b.hash;
    }
    writeFileSync(path, text);
    const log = await EvidenceLog.open(path);
    expect(log.records).toBe(510);
    expect(log.tail(1000)).toHaveLength(500);
    expect(log.tail(1)[0]!.seq).toBe(509);
    expect(log.tail(1000).at(-1)!.seq).toBe(10);
    await log.appendEvent(eventInput(510));
    expect(log.tail(1000)).toHaveLength(500);
    expect(log.tail(1000).at(-1)!.seq).toBe(11);
    await log.close();
  });
});
