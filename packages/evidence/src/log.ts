import { mkdir, open, readFile, truncate, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Hex } from 'viem';
import {
  GENESIS,
  buildEvent,
  buildGapEvidence,
  canonicalJson,
  recordHash,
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

/** Takes `<path>.lock` holding our pid. A live holder refuses; a stale lock is taken over. */
async function takeLock(lockPath: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(lockPath, String(process.pid), { flag: 'wx' });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const pid = Number.parseInt((await readFile(lockPath, 'utf8').catch(() => '')).trim(), 10);
    if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) throw Error('EVIDENCE_LOG_LOCKED');
    await unlink(lockPath).catch(() => undefined);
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

  private constructor(
    private readonly path: string,
    private readonly lockPath: string,
    private headHash: Hex,
    private count: number,
    private recent: EvidenceRecord[],
  ) {}

  static async open(path: string): Promise<EvidenceLog> {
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
          await truncate(path, lastNl + 1);
          buf = buf.subarray(0, lastNl + 1);
        } else {
          // Whole record, only the newline was lost.
          const fh = await open(path, 'a');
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
        .map((l) => JSON.parse(l) as EvidenceRecord);
      return new EvidenceLog(path, lockPath, check.head, check.records, recent);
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

  private async write(record: EvidenceRecord): Promise<Hex> {
    if (this.closed) throw Error('EVIDENCE_LOG_CLOSED');
    if (record.seq !== this.count || record.prev !== this.headHash) throw Error('EVIDENCE_SLOT_MISMATCH');
    const line = `${canonicalJson(record)}\n`;
    const hash = recordHash(record);
    const fh = await open(this.path, 'a');
    try {
      await fh.write(line);
      await fh.sync();
    } finally {
      await fh.close();
    }
    this.headHash = hash;
    this.count += 1;
    this.recent.push(record);
    if (this.recent.length > TAIL_KEEP) this.recent.splice(0, this.recent.length - TAIL_KEEP);
    return hash;
  }

  append(record: EvidenceRecord): Promise<Hex> {
    return this.enqueue(() => this.write(record));
  }

  appendGap(input: GapEvidenceInput): Promise<{ record: GapEvidence; hash: Hex }> {
    return this.enqueue(async () => {
      const { evidence, hash } = buildGapEvidence(input, this.headHash, this.count);
      await this.write(evidence);
      return { record: evidence, hash };
    });
  }

  appendEvent(e: Omit<AgentEvent, 'schema' | 'seq' | 'prev'>): Promise<{ record: AgentEvent; hash: Hex }> {
    return this.enqueue(async () => {
      const { record, hash } = buildEvent({ seq: this.count, prev: this.headHash }, e);
      await this.write(record);
      return { record, hash };
    });
  }

  /** Last n records, newest first. */
  tail(n: number): EvidenceRecord[] {
    if (n <= 0) return [];
    return this.recent.slice(-n).reverse();
  }

  async close(): Promise<void> {
    await this.chain.catch(() => undefined);
    this.closed = true;
    await unlink(this.lockPath).catch(() => undefined);
  }
}
