import { mkdir, open as fsOpen, readFile, truncate as fsTruncate, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Hex } from 'viem';
import {
  GENESIS,
  assertJsonValue,
  buildEvent,
  buildGapEvidence,
  canonicalJson,
  recordHash,
  recordShapeProblem,
  verifyEvidenceLog,
  type AgentEvent,
  type EvidenceRecord,
  type GapEvidence,
  type GapEvidenceInput,
} from './index.js';

const TAIL_KEEP = 500;

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but is not ours.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** The two file operations the log needs; a test can replace them to inject failures. */
export interface LogFile {
  write(data: Buffer): Promise<{ bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}
export interface LogFs {
  open(path: string, flags: 'a'): Promise<LogFile>;
  truncate(path: string, length: number): Promise<void>;
}
const realFs: LogFs = { open: (p, f) => fsOpen(p, f), truncate: (p, n) => fsTruncate(p, n) };

const deepFreeze = <T>(v: T): T => {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
};

const readPid = async (lockPath: string): Promise<string> => (await readFile(lockPath, 'utf8').catch(() => '')).trim();

/** Takes `<path>.lock` holding our pid. A live holder refuses; a stale lock is taken over. */
async function takeLock(lockPath: string): Promise<void> {
  const mine = String(process.pid);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeFile(lockPath, mine, { flag: 'wx' });
      // Two openers can both clear a stale lock; only the last writer's pid survives, so check it is ours.
      if ((await readPid(lockPath)) !== mine) throw Error('EVIDENCE_LOG_LOCKED');
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const seen = await readPid(lockPath);
    const pid = Number.parseInt(seen, 10);
    if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) throw Error('EVIDENCE_LOG_LOCKED');
    // Only remove the lock we judged stale; if it changed meanwhile somebody else just took it.
    if ((await readPid(lockPath)) === seen) await unlink(lockPath).catch(() => undefined);
  }
  throw Error('EVIDENCE_LOG_LOCKED');
}

/**
 * Append-only JSONL evidence log, one writer per file. The whole file is re-verified on open, so a log
 * that was edited while the agent was down is refused instead of extended.
 */
export class EvidenceLog {
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;
  private closing: Promise<void> | null = null;
  private poisoned = false;

  private constructor(
    private readonly path: string,
    private readonly lockPath: string,
    private readonly fs: LogFs,
    private headHash: Hex,
    private count: number,
    private bytes: number,
    private recent: EvidenceRecord[],
  ) {}

  /** `opts.fs` is a test seam for injecting I/O failures. */
  static async open(path: string, opts: { fs?: Partial<LogFs> } = {}): Promise<EvidenceLog> {
    const fs: LogFs = { ...realFs, ...opts.fs };
    await mkdir(dirname(path), { recursive: true });
    const lockPath = `${path}.lock`;
    await takeLock(lockPath);
    try {
      let buf: Buffer = await readFile(path).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return Buffer.alloc(0);
        throw e;
      });

      // A crash mid-write leaves a final line with no newline that does not parse: set it aside.
      const lastNl = buf.lastIndexOf(0x0a);
      const tailBytes = buf.subarray(lastNl + 1);
      if (tailBytes.length > 0 && tailBytes.toString('utf8').trim() !== '') {
        let parses = true;
        try {
          JSON.parse(tailBytes.toString('utf8'));
        } catch {
          parses = false;
        }
        if (!parses) {
          await writeFile(`${path}.torn-${Date.now()}`, tailBytes);
          await fsTruncate(path, lastNl + 1);
          buf = buf.subarray(0, lastNl + 1);
        } else {
          // Whole record, only the newline was lost.
          const fh = await fsOpen(path, 'a');
          try {
            await fh.write('\n');
            await fh.sync();
          } finally {
            await fh.close();
          }
          buf = Buffer.concat([buf, Buffer.from('\n')]);
        }
      }

      const text = buf.toString('utf8');
      const check = verifyEvidenceLog(text, { prev: GENESIS, seq: 0 });
      if (!check.ok) throw Error(`EVIDENCE_LOG_CORRUPT: ${check.problems[0] ?? 'unknown'}`);
      const recent = text
        .split('\n')
        .filter((l) => l.trim() !== '')
        .slice(-TAIL_KEEP)
        .map((l) => deepFreeze(JSON.parse(l) as EvidenceRecord));
      return new EvidenceLog(path, lockPath, fs, check.head, check.records, buf.length, recent);
    } catch (e) {
      await unlink(lockPath).catch(() => undefined);
      throw e;
    }
  }

  slot(): { seq: number; prev: Hex } {
    return { seq: this.count, prev: this.headHash };
  }

  get head(): Hex {
    return this.headHash;
  }

  get records(): number {
    return this.count;
  }

  /** Runs fn after every earlier append has finished, so two callers can never take the same slot. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Validates (the record may come from another process), writes, fsyncs, and returns a frozen copy. */
  private async write(record: EvidenceRecord): Promise<{ hash: Hex; copy: EvidenceRecord }> {
    if (this.closed) throw Error('EVIDENCE_LOG_CLOSED');
    if (this.poisoned) throw Error('EVIDENCE_LOG_POISONED');
    assertJsonValue(record, 'record');
    const bad = recordShapeProblem(record);
    if (bad) throw Error(`EVIDENCE_RECORD_INVALID: ${bad}`);
    if (record.seq !== this.count || record.prev !== this.headHash) throw Error('EVIDENCE_SLOT_MISMATCH');
    const copy = deepFreeze(structuredClone(record));
    const data = Buffer.from(`${canonicalJson(copy)}\n`, 'utf8');
    const hash = recordHash(copy);

    // Memory and disk must not drift apart: on any failure put the file back to its last good length and
    // refuse further appends until the log is reopened (which re-verifies and repairs a torn tail).
    let fh: LogFile | null = null;
    try {
      fh = await this.fs.open(this.path, 'a');
      const { bytesWritten } = await fh.write(data);
      if (bytesWritten !== data.length) throw Error('EVIDENCE_WRITE_SHORT');
      await fh.sync();
      const done = fh;
      fh = null;
      await done.close();
    } catch (e) {
      this.poisoned = true;
      if (fh) await fh.close().catch(() => undefined);
      await this.fs.truncate(this.path, this.bytes).catch(() => undefined);
      throw e;
    }
    this.headHash = hash;
    this.count += 1;
    this.bytes += data.length;
    this.recent.push(copy);
    if (this.recent.length > TAIL_KEEP) this.recent.splice(0, this.recent.length - TAIL_KEEP);
    return { hash, copy };
  }

  append(record: EvidenceRecord): Promise<Hex> {
    return this.enqueue(async () => (await this.write(record)).hash);
  }

  appendGap(input: GapEvidenceInput): Promise<{ record: GapEvidence; hash: Hex }> {
    return this.enqueue(async () => {
      const { evidence } = buildGapEvidence(input, this.headHash, this.count);
      const { hash, copy } = await this.write(evidence);
      return { record: copy as GapEvidence, hash };
    });
  }

  appendEvent(e: Omit<AgentEvent, 'schema' | 'seq' | 'prev'>): Promise<{ record: AgentEvent; hash: Hex }> {
    return this.enqueue(async () => {
      const { record } = buildEvent({ seq: this.count, prev: this.headHash }, e);
      const { hash, copy } = await this.write(record);
      return { record: copy as AgentEvent, hash };
    });
  }

  /** Last n records, newest first. The records are frozen copies. */
  tail(n: number): EvidenceRecord[] {
    if (n <= 0) return [];
    return this.recent.slice(-n).reverse();
  }

  /** Idempotent. Removes the lock only if it still holds our pid. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.chain.catch(() => undefined);
      this.closed = true;
      if ((await readPid(this.lockPath)) === String(process.pid)) await unlink(this.lockPath).catch(() => undefined);
    })();
    return this.closing;
  }
}
