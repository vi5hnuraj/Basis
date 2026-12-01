import {
  GENESIS,
  buildEvent,
  canonicalJson,
  recordHash,
  verifyEvidenceLog,
  type AgentEvent,
  type EvidenceRecord,
  type LogCheck,
} from '../../../../packages/evidence/src/index';
import type { LiveAnchor } from '../../../../packages/shared/src/live';

/**
 * Browser-side verification of a BASIS evidence log. The pure functions here run the same code the command-line
 * verifier runs (hashing, the chain, the edge model) and add what only a page can show: how the log compares with
 * what the server advertises, and a one-byte tamper demonstration.
 *
 * Imports are kept to the evidence index (viem, canonicalize and the edge model: nothing that needs Node) so the
 * file bundles for the browser. The log writer in packages/evidence/src/log.ts uses the file system and must never
 * be imported here.
 */

export type CheckStatus = 'pass' | 'fail' | 'skip';

export interface VerifyCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface VerifyReport {
  /** True when no check failed and the log holds at least one record. */
  ok: boolean;
  records: number;
  /** The head computed from the log: the hash of its last record (genesis for an empty log). */
  head: string;
  problems: string[];
  checks: VerifyCheck[];
  gapRecords: number;
  eventRecords: number;
}

/** What the server says about its own log. Every field is optional; a missing one skips its check. */
export interface Advertised {
  head?: string | null;
  records?: number | null;
  anchor?: LiveAnchor | null;
  /**
   * Set when the server's numbers were read before the log was downloaded. A running agent keeps appending, so the
   * log may then hold more records than advertised; that is expected. The advertised head must still be the hash of
   * the record at the advertised position, and the log may not be shorter than advertised.
   */
  logMayBeNewer?: boolean;
}

export type EvidenceFetch = { kind: 'text'; text: string } | { kind: 'none' };

const GENESIS_HASH: string = GENESIS;
const EVIDENCE_PATH = '/api/live/evidence';
const GAP_SCHEMA = 'basis-gap-evidence/1';
const EVENT_SCHEMA = 'basis-event/1';

/** The JSON object on one line, or null when the line is not valid JSON or not an object. */
function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The records in a JSONL log. Blank lines and lines that are not JSON objects are skipped (the checks report them). */
export function parseRecords(text: string): EvidenceRecord[] {
  const records: EvidenceRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const value = parseLine(line);
    if (value !== null) records.push(value as unknown as EvidenceRecord);
  }
  return records;
}

const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);
const lower = (hash: string | null | undefined) => (typeof hash === 'string' && hash !== '' ? hash.toLowerCase() : null);

/** A record's hash, or null when canonical JSON cannot represent it (a lone surrogate, for example). */
function safeHash(record: EvidenceRecord): string | null {
  try {
    return recordHash(record).toLowerCase();
  } catch {
    return null;
  }
}

const check = (id: string, label: string, status: CheckStatus, detail: string): VerifyCheck => ({ id, label, status, detail });

/** The first few problems, joined, so a long list stays readable in one line of detail. */
function summarise(problems: string[], limit = 2): string {
  const shown = problems.slice(0, limit).join('; ');
  return problems.length > limit ? `${shown}; and ${problems.length - limit} more` : shown;
}

const CHAIN_PROBLEM = /^record (\d+): chain broken \((\w+)\)/;

/** Turns "record 3: chain broken (PREV_MISMATCH)" into what it means; falls back to the raw text. */
function explainChainBreak(problem: string): string {
  const match = CHAIN_PROBLEM.exec(problem);
  if (!match) return problem;
  const at = Number(match[1]);
  if (at === 0) return 'Record 0 does not start the log: it must be sequence 0 and carry the genesis hash as its previous hash.';
  if (match[2] === 'SEQ_MISMATCH') {
    return `Record ${at} does not follow record ${at - 1}: its sequence number is out of order, so a record was changed, removed or added.`;
  }
  return `Record ${at} does not carry the hash of record ${at - 1}: one of them was changed after it was written.`;
}

/** Splits verifyEvidenceLog's problems by the check they belong to. Anything that is not a chain or edge problem is a format problem. */
function sortProblems(problems: string[]) {
  const sorted = { parse: [] as string[], chain: [] as string[], edges: [] as string[] };
  for (const problem of problems) {
    if (problem.includes('chain broken')) sorted.chain.push(problem);
    else if (problem.includes('does not recompute')) sorted.edges.push(problem);
    else sorted.parse.push(problem);
  }
  return sorted;
}

/**
 * Where the advertised head sits in the log: its record position, -1 for genesis (an empty log), or null when it is
 * not there. With an advertised count the head must be at exactly that position.
 */
function locateHead(want: string, wantRecords: number | null, hashes: (string | null)[]): number | null {
  if (wantRecords !== null) {
    if (wantRecords === 0) return want === GENESIS_HASH ? -1 : null;
    const at = wantRecords - 1;
    return at < hashes.length && hashes[at] === want ? at : null;
  }
  const found = hashes.lastIndexOf(want);
  if (found >= 0) return found;
  return want === GENESIS_HASH ? -1 : null;
}

const LABELS = {
  parse: 'Every line is a well-formed record',
  chain: 'Each record carries the hash of the one before it',
  edges: 'Every edge recomputes from its recorded inputs',
  head: 'The head matches the head the server reports',
  count: "The record count matches the server's count",
  anchor: 'The last anchored head is a record in this log',
  onchain: 'A TradeExecuted log on HSK Chain carries the evidence hash',
} as const;

const ONCHAIN_DETAIL = 'Not checked on this page yet: that a TradeExecuted log on HSK Chain carries this evidence hash.';

/**
 * Verifies a JSONL evidence log in the browser. It never throws: a log that cannot be processed is a failed check.
 *
 * The chain is pinned to genesis (sequence 0, previous hash all zeros) because the server serves the whole log: a
 * log that starts later has lost its beginning, and that must not read as intact.
 */
export function runVerification(text: string, advertised: Advertised = {}): VerifyReport {
  const records = parseRecords(text);
  const gapRecords = records.filter((r) => r.schema === GAP_SCHEMA).length;
  const eventRecords = records.filter((r) => r.schema === EVENT_SCHEMA).length;

  let log: LogCheck;
  try {
    log = verifyEvidenceLog(text, { prev: GENESIS, seq: 0 });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    const problem = `could not process the log: ${message}`;
    const dependent = 'Not run: the log could not be processed.';
    return {
      ok: false,
      records: records.length,
      head: GENESIS_HASH,
      problems: [problem],
      checks: [
        check('parse', LABELS.parse, 'fail', problem),
        check('chain', LABELS.chain, 'skip', dependent),
        check('edges', LABELS.edges, 'skip', dependent),
        check('head', LABELS.head, 'skip', dependent),
        check('count', LABELS.count, 'skip', dependent),
        check('anchor', LABELS.anchor, 'skip', dependent),
        check('onchain', LABELS.onchain, 'skip', ONCHAIN_DETAIL),
      ],
      gapRecords,
      eventRecords,
    };
  }

  const total = log.records;
  const empty = total === 0;
  const sorted = sortProblems(log.problems);
  const extraProblems: string[] = [];

  // Hash every record once, and only when a comparison with the server needs it.
  let hashes: (string | null)[] | null = null;
  const hashesOfLog = () => (hashes ??= records.map(safeHash));

  const parseCheck = empty && sorted.parse.length === 0
    ? check('parse', LABELS.parse, 'skip', 'There are no lines to read.')
    : sorted.parse.length > 0
      ? check('parse', LABELS.parse, 'fail', `${sorted.parse.length} ${plural(sorted.parse.length, 'problem')}: ${summarise(sorted.parse)}`)
      : check('parse', LABELS.parse, 'pass', `${total} ${plural(total, 'line')} read, each a well-formed record.`);

  const chainCheck = empty
    ? check('chain', LABELS.chain, 'skip', 'There are no records to link.')
    : sorted.chain.length > 0
      ? check('chain', LABELS.chain, 'fail', explainChainBreak(sorted.chain[0]!))
      : check(
          'chain',
          LABELS.chain,
          'pass',
          total === 1
            ? 'The only record starts at genesis (sequence 0).'
            : `${total} records, sequence 0 to ${total - 1}, each carrying the hash of the record before it, starting from genesis.`,
        );

  // A gap record counts as recomputed only when it was readable: damaged ones are reported under the format check.
  const unreadable = new Set<number>();
  for (const problem of sorted.parse) {
    const at = /^record (\d+):/.exec(problem);
    if (at) unreadable.add(Number(at[1]));
  }
  const recomputed = records.reduce((n, r, i) => n + (r.schema === GAP_SCHEMA && !unreadable.has(i) ? 1 : 0), 0);
  const edgesCheck = empty
    ? check('edges', LABELS.edges, 'skip', 'There are no records to recompute.')
    : sorted.edges.length > 0
      ? check(
          'edges',
          LABELS.edges,
          'fail',
          `${sorted.edges.length} of ${recomputed} gap ${plural(recomputed, 'record')} ${plural(sorted.edges.length, 'does', 'do')} not recompute: ${summarise(sorted.edges)}`,
        )
      : check(
          'edges',
          LABELS.edges,
          'pass',
          recomputed === 0
            ? 'This log has no gap records, so there was no edge to recompute.'
            : `Recomputed the edge of ${recomputed} gap ${plural(recomputed, 'record')} from their recorded inputs; every result matched.`,
        );

  const growth = advertised.logMayBeNewer === true;
  const wantHead = lower(advertised.head);
  const wantRecords =
    typeof advertised.records === 'number' && Number.isInteger(advertised.records) && advertised.records >= 0 ? advertised.records : null;

  let headCheck: VerifyCheck;
  if (wantHead === null) {
    headCheck = check('head', LABELS.head, 'skip', 'No head was given to compare with.');
  } else if (!growth) {
    const same = log.head.toLowerCase() === wantHead;
    if (!same) extraProblems.push(`head does not match: the log ends at ${log.head} but the server reports ${wantHead}`);
    headCheck = same
      ? check('head', LABELS.head, 'pass', 'The head computed from the log equals the head the server reports.')
      : check('head', LABELS.head, 'fail', 'The head computed from the log differs from the head the server reports.');
  } else {
    const at = locateHead(wantHead, wantRecords, hashesOfLog());
    if (at === null) {
      extraProblems.push(`head does not match: the head the server reported (${wantHead}) is not in this log`);
      headCheck = check('head', LABELS.head, 'fail', 'The head the server reported is not in this log.');
    } else if (at === total - 1) {
      headCheck = check('head', LABELS.head, 'pass', 'The head computed from the log equals the head the server reports.');
    } else {
      const newer = total - 1 - at;
      headCheck = check(
        'head',
        LABELS.head,
        'pass',
        `The head the server reported is ${at < 0 ? 'genesis, before the first record' : `record #${at}`}. The log has ${newer} newer ${plural(newer, 'record')}, written after the server reported it.`,
      );
    }
  }

  let countCheck: VerifyCheck;
  if (wantRecords === null) {
    countCheck = check('count', LABELS.count, 'skip', 'No record count was given to compare with.');
  } else if (total === wantRecords) {
    countCheck = check('count', LABELS.count, 'pass', `The log has ${total} ${plural(total, 'record')}, the same as the server reports.`);
  } else if (growth && total > wantRecords) {
    const newer = total - wantRecords;
    countCheck = check(
      'count',
      LABELS.count,
      'pass',
      `The log has ${total} records; the server reported ${wantRecords}. The log has ${newer} newer ${plural(newer, 'record')}, written after the server reported its count.`,
    );
  } else {
    extraProblems.push(`record count does not match: the log has ${total} ${plural(total, 'record')} but the server reports ${wantRecords}`);
    countCheck = check('count', LABELS.count, 'fail', `The log has ${total} ${plural(total, 'record')} but the server reports ${wantRecords}.`);
  }

  let anchorCheck: VerifyCheck;
  if (!advertised.anchor) {
    anchorCheck = check('anchor', LABELS.anchor, 'skip', 'No anchor was given to look for.');
  } else {
    const want = lower(advertised.anchor.head);
    const at = want === null ? -1 : hashesOfLog().indexOf(want);
    if (at < 0) {
      extraProblems.push('the anchored head is not in this log');
      anchorCheck = check('anchor', LABELS.anchor, 'fail', 'the anchored head is not in this log');
    } else {
      anchorCheck = check('anchor', LABELS.anchor, 'pass', `anchored head is record #${at}`);
    }
  }

  const checks = [
    parseCheck,
    chainCheck,
    edgesCheck,
    headCheck,
    countCheck,
    anchorCheck,
    check('onchain', LABELS.onchain, 'skip', ONCHAIN_DETAIL),
  ];
  const problems = [...log.problems, ...extraProblems];
  if (empty) problems.push('no records');

  return {
    ok: !empty && checks.every((c) => c.status !== 'fail'),
    records: total,
    head: log.head,
    problems,
    checks,
    gapRecords,
    eventRecords,
  };
}

const HEX_LETTERS = 'abcdef';

/** Positions in a line worth changing, best first. */
function candidates(line: string): number[] {
  const out: number[] = [];
  // The record's own timestamp first: that is an edit to a recorded fact. The last digit of a canonical line is the
  // sequence number, and changing that shows a numbering error rather than a changed record.
  const stamp = /"(?:atMs|decidedAtMs)"\s*:\s*(\d+)/.exec(line);
  if (stamp) out.push(stamp.index + stamp[0].length - 1);
  for (let i = line.length - 1; i >= 0; i--) if (line[i]! >= '0' && line[i]! <= '9') out.push(i);
  for (let i = line.length - 1; i >= 0; i--) if (HEX_LETTERS.includes(line[i]!)) out.push(i);
  return out;
}

/** Changes one character of a record's line so it is still a different, valid JSON object. */
function changeOneCharacter(line: string): { at: number; to: string } | null {
  const before = parseLine(line);
  if (before === null) return null;
  const original = JSON.stringify(before);
  for (const at of candidates(line)) {
    const c = line[at]!;
    const to = c >= '0' && c <= '9' ? String((Number(c) + 1) % 10) : HEX_LETTERS[(HEX_LETTERS.indexOf(c) + 1) % HEX_LETTERS.length]!;
    const after = parseLine(`${line.slice(0, at)}${to}${line.slice(at + 1)}`);
    // A change that breaks the JSON, or that parses to the same record, would not show what a real edit shows.
    if (after !== null && JSON.stringify(after) !== original) return { at, to };
  }
  return null;
}

/**
 * Changes exactly one character in the first record's line and says where. A digit goes up by one (9 becomes 0), so
 * the line stays valid JSON; the record's timestamp is preferred, then the last digit, then a lowercase hex letter.
 * A log with no record to change comes back untouched.
 */
export function tamperOneByte(text: string): { text: string; where: string } {
  let offset = 0;
  for (const line of text.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    if (parseLine(line) === null) continue;
    const change = changeOneCharacter(line);
    if (change === null) break;
    return {
      text: `${text.slice(0, start + change.at)}${change.to}${text.slice(start + change.at + 1)}`,
      where: `record 0, character ${change.at}`,
    };
  }
  return { text, where: 'no record to change' };
}

/**
 * Downloads the evidence log as text. A 404 (no log yet) or a host that answers with a web page instead (no live
 * routes) is `none`; any other failure throws an Error whose message can be shown as it is.
 */
export async function fetchEvidence(signal?: AbortSignal): Promise<EvidenceFetch> {
  let response: Response;
  try {
    response = await fetch(EVIDENCE_PATH, { signal, cache: 'no-store', headers: { Accept: 'text/plain' } });
  } catch (error) {
    // An aborted request is the caller's own doing: pass it on as it is so the caller can tell.
    if (signal?.aborted) throw error;
    throw new Error('The evidence log could not be reached. Check the connection and try again.');
  }
  if (response.status === 404) return { kind: 'none' };
  if (!response.ok) throw new Error(`The server could not return the evidence log (HTTP ${response.status}).`);
  if (response.headers?.get('content-type')?.includes('text/html')) return { kind: 'none' };
  try {
    return { kind: 'text', text: await response.text() };
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('The evidence log was interrupted while loading. Try again.');
  }
}

const EXAMPLE_KINDS: AgentEvent['kind'][] = ['START', 'HOLD', 'HOLD', 'ANCHOR'];

/**
 * A four-record chain of agent events from genesis, so the page can show verification and tampering with no server.
 * It holds no market data: the times count up from the epoch and the only content is the word EXAMPLE. It is
 * deterministic, so its head is the same every time.
 */
export function buildExampleLog(): string {
  const lines: string[] = [];
  let prev = GENESIS;
  EXAMPLE_KINDS.forEach((kind, seq) => {
    const { record, hash } = buildEvent({ seq, prev }, { atMs: seq * 1000, chainId: 177, kind, block: null, data: { reason: 'EXAMPLE' } });
    lines.push(canonicalJson(record));
    prev = hash;
  });
  return `${lines.join('\n')}\n`;
}
