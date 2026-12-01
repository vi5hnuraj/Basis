import React from 'react';
import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Hex } from 'viem';
import {
  GENESIS,
  buildEvent,
  buildGapEvidence,
  canonicalJson,
  recordHash,
  type AgentEvent,
  type GapEvidence,
  type GapEvidenceInput,
} from '../../packages/evidence/src/index';
import type { LiveAnchor, LiveState } from '../../packages/shared/src/live';
import sampleJson from '../fixtures/live-state.sample.json';
import { LogResult, VerifyPage } from '../../apps/web/src/components/live/VerifyPage';
import { liveViewOf } from '../../apps/web/src/hooks/useLive';
import {
  buildExampleLog,
  fetchEvidence,
  parseRecords,
  runVerification,
  tamperOneByte,
  type VerifyReport,
} from '../../apps/web/src/lib/liveVerify';

const sample = sampleJson as unknown as LiveState;

afterEach(() => vi.unstubAllGlobals());

const check = (report: VerifyReport, id: string) => report.checks.find((c) => c.id === id)!;
const status = (report: VerifyReport, id: string) => check(report, id).status;
const anchorOf = (head: string): LiveAnchor => ({ seq: 1, head: head as Hex, txHash: null, blockNumber: null, atMs: 0, paper: true });
/** Every position at which two strings of the same length differ. */
const diffs = (a: string, b: string) => [...a].flatMap((c, i) => (c === b[i] ? [] : [i]));

/** n chained agent events from genesis, written the way the agent writes them: one canonical JSON record per line. */
function eventChain(n: number, serialise: (record: AgentEvent) => string = canonicalJson) {
  const lines: string[] = [];
  const hashes: Hex[] = [];
  let prev: Hex = GENESIS;
  for (let seq = 0; seq < n; seq++) {
    const { record, hash } = buildEvent(
      { seq, prev },
      { atMs: 1_800_000_000_000 + seq * 10_000, chainId: 177, kind: seq === 0 ? 'START' : 'HOLD', block: null, data: { reason: 'TEST' } },
    );
    lines.push(serialise(record));
    hashes.push(hash);
    prev = hash;
  }
  return { text: `${lines.join('\n')}\n`, hashes, head: prev };
}

const wad = (s: string) => BigInt(Math.round(Number(s) * 1e12)) * 10n ** 6n;

const gapInput = (over: Partial<GapEvidenceInput> = {}): GapEvidenceInput => ({
  decidedAtMs: 1_800_000_000_000,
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
    source: 'https://example.invalid/bookTicker?symbol=HSKUSDT',
    fetchedAtMs: 1_799_999_998_000,
    bookChangedAtMs: 1_799_999_997_000,
    bidWad: wad('0.0810'),
    askWad: wad('0.0814'),
    bidQty: '137.37',
    askQty: '1988.93',
    raw: [{ s: 'HSKUSDT', b: '0.0810', bq: '137.37', a: '0.0814', aq: '1988.93', t: 1_799_999_997_000 }],
  },
  quote: { direction: 'BUY', amountInRaw: 25_000_000n, poolOutRaw: 312_867_708_710_714_727_140n, quoter: '0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD' },
  params: { minNetEdgeBps: 50, safetyBufferBps: 10, maxQuoteSlippageBps: 100, gasUnits: 290_000n },
  decision: { action: 'SIGN', reasonCode: 'OK' },
  ...over,
});

const startEvent = (prev: Hex) =>
  buildEvent({ seq: 0, prev }, { atMs: 1_800_000_000_000, chainId: 177, kind: 'START', block: null, data: { reason: 'TEST' } });

/** START, a gap record, a HOLD event, a second gap record: both kinds in one chain. */
function mixedChain() {
  const start = startEvent(GENESIS);
  const gapA = buildGapEvidence(gapInput(), start.hash, 1);
  const hold = buildEvent(
    { seq: 2, prev: gapA.hash },
    { atMs: 1_800_000_010_000, chainId: 177, kind: 'HOLD', block: null, data: { reason: 'TEST' } },
  );
  const gapB = buildGapEvidence(gapInput({ decidedAtMs: 1_800_000_020_000 }), hold.hash, 3);
  const records = [start.record, gapA.evidence, hold.record, gapB.evidence];
  const hashes = [start.hash, gapA.hash, hold.hash, gapB.hash];
  return { records, hashes, text: `${records.map((r) => canonicalJson(r)).join('\n')}\n`, head: gapB.hash };
}

describe('parseRecords', () => {
  it('keeps JSON objects and skips blank lines, scalars, arrays and text', () => {
    const text = ['{"a":1}', '', '   ', '[1,2]', '42', 'null', 'not json', '"text"', '{"b":2}'].join('\r\n');
    expect(parseRecords(text)).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('reads an empty text, and a text with no trailing newline', () => {
    expect(parseRecords('')).toEqual([]);
    expect(parseRecords('\n\n')).toEqual([]);
    expect(parseRecords('{"a":1}')).toEqual([{ a: 1 }]);
  });

  it('returns the records of a real chain in order', () => {
    const { text } = eventChain(3);
    expect(parseRecords(text).map((r) => r.seq)).toEqual([0, 1, 2]);
  });
});

describe('runVerification on a valid log', () => {
  const logs: [string, { text: string; head: string }][] = [
    ['a chain built with buildEvent', eventChain(4)],
    ['the example log', { text: buildExampleLog(), head: '' }],
  ];

  it.each(logs)('passes %s with the expected counts, head and the three core checks', (_name, log) => {
    const report = runVerification(log.text);
    expect(report.ok).toBe(true);
    expect(report.records).toBe(4);
    expect(report.eventRecords).toBe(4);
    expect(report.gapRecords).toBe(0);
    expect(report.problems).toEqual([]);
    if (log.head) expect(report.head).toBe(log.head);
    expect(report.head).toMatch(/^0x[0-9a-f]{64}$/);
    expect(status(report, 'parse')).toBe('pass');
    expect(status(report, 'chain')).toBe('pass');
    expect(status(report, 'edges')).toBe('pass');
  });

  it('lists the seven checks in order and skips what it was not given', () => {
    const report = runVerification(eventChain(4).text);
    expect(report.checks.map((c) => c.id)).toEqual(['parse', 'chain', 'edges', 'head', 'count', 'anchor', 'onchain']);
    for (const id of ['head', 'count', 'anchor', 'onchain']) expect(status(report, id)).toBe('skip');
    for (const c of report.checks) {
      expect(c.label).not.toBe('');
      expect(c.detail).not.toBe('');
    }
  });

  it('never claims the on-chain check: it is always skipped, with its reason', () => {
    const chain = eventChain(4);
    const given = { head: chain.head, records: 4, anchor: anchorOf(chain.hashes[1]!) };
    for (const report of [runVerification(chain.text), runVerification(chain.text, given), runVerification(buildExampleLog())]) {
      expect(status(report, 'onchain')).toBe('skip');
      expect(check(report, 'onchain').detail).toBe('Not checked on this page yet: that a TradeExecuted log on HSK Chain carries this evidence hash.');
    }
  });

  it('does not depend on key order, whitespace or the line ending', () => {
    const plain = eventChain(4, (record) => JSON.stringify(record));
    expect(runVerification(plain.text).ok).toBe(true);
    expect(runVerification(plain.text).head).toBe(plain.head);
    expect(runVerification(plain.text.replaceAll('\n', '\r\n')).ok).toBe(true);
    expect(runVerification(plain.text.trimEnd()).ok).toBe(true);
    expect(runVerification(`\n\n${plain.text}\n\n`).ok).toBe(true);
  });

  it('counts the records of both kinds and recomputes the edge of every gap record', () => {
    const { text, head } = mixedChain();
    const report = runVerification(text);
    expect(report).toMatchObject({ ok: true, records: 4, gapRecords: 2, eventRecords: 2, head });
    expect(status(report, 'edges')).toBe('pass');
    expect(check(report, 'edges').detail).toContain('2 gap records');
  });

  it('says there was no edge to recompute when the log holds no gap records', () => {
    expect(check(runVerification(eventChain(2).text), 'edges').detail).toContain('no gap records');
  });
});

describe('the head and count checks', () => {
  const chain = eventChain(4);

  it('pass when the advertised head and count match', () => {
    const report = runVerification(chain.text, { head: chain.head, records: 4 });
    expect(status(report, 'head')).toBe('pass');
    expect(status(report, 'count')).toBe('pass');
    expect(report.ok).toBe(true);
  });

  it('compare hashes without regard to the case of the hex digits', () => {
    const upper = `0x${chain.head.slice(2).toUpperCase()}`;
    expect(status(runVerification(chain.text, { head: upper }), 'head')).toBe('pass');
  });

  it('fail on a wrong head and say so in the problems', () => {
    const report = runVerification(chain.text, { head: `0x${'ab'.repeat(32)}`, records: 4 });
    expect(status(report, 'head')).toBe('fail');
    expect(status(report, 'count')).toBe('pass');
    expect(report.ok).toBe(false);
    expect(report.problems.join('\n')).toMatch(/head does not match/);
  });

  it('fail on a wrong count, too many or too few', () => {
    for (const records of [3, 5, 0, 999]) {
      const report = runVerification(chain.text, { head: chain.head, records });
      expect(status(report, 'count')).toBe('fail');
      expect(status(report, 'head')).toBe('pass');
      expect(report.ok).toBe(false);
      expect(report.problems.join('\n')).toMatch(/record count does not match/);
    }
  });

  it('skip when nothing, null or a non-number is given', () => {
    for (const given of [{}, { head: null, records: null }, { head: '', records: Number.NaN }, { records: 1.5 }]) {
      const report = runVerification(chain.text, given);
      expect(status(report, 'head')).toBe('skip');
      expect(status(report, 'count')).toBe('skip');
    }
  });
});

describe('a log that is newer than what the server last reported', () => {
  const chain = eventChain(4);

  it('is not a failure when the advertised head sits at the advertised position', () => {
    const report = runVerification(chain.text, { head: chain.hashes[1], records: 2, logMayBeNewer: true });
    expect(status(report, 'head')).toBe('pass');
    expect(status(report, 'count')).toBe('pass');
    expect(report.ok).toBe(true);
    expect(check(report, 'head').detail).toContain('record #1');
    expect(check(report, 'head').detail).toContain('2 newer records');
    expect(check(report, 'count').detail).toContain('2 newer records');
  });

  it('is still strict by default: the same numbers fail without the flag', () => {
    const report = runVerification(chain.text, { head: chain.hashes[1], records: 2 });
    expect(status(report, 'head')).toBe('fail');
    expect(status(report, 'count')).toBe('fail');
  });

  it('is equal to the strict result when the log has exactly the advertised length', () => {
    const report = runVerification(chain.text, { head: chain.head, records: 4, logMayBeNewer: true });
    expect(status(report, 'head')).toBe('pass');
    expect(check(report, 'head').detail).not.toContain('newer');
    expect(status(report, 'count')).toBe('pass');
  });

  it('still fails when the advertised head is not at the advertised position', () => {
    expect(status(runVerification(chain.text, { head: chain.hashes[2], records: 2, logMayBeNewer: true }), 'head')).toBe('fail');
    expect(status(runVerification(chain.text, { head: `0x${'ab'.repeat(32)}`, records: 2, logMayBeNewer: true }), 'head')).toBe('fail');
  });

  it('fails when the log is shorter than what the server reported', () => {
    const report = runVerification(chain.text, { head: chain.head, records: 5, logMayBeNewer: true });
    expect(status(report, 'count')).toBe('fail');
    expect(status(report, 'head')).toBe('fail');
    expect(report.ok).toBe(false);
  });

  it('finds the advertised head anywhere in the log when no count was advertised', () => {
    expect(status(runVerification(chain.text, { head: chain.hashes[2], logMayBeNewer: true }), 'head')).toBe('pass');
    expect(status(runVerification(chain.text, { head: `0x${'ab'.repeat(32)}`, logMayBeNewer: true }), 'head')).toBe('fail');
  });

  it('accepts a log that has grown from empty', () => {
    const report = runVerification(chain.text, { head: GENESIS, records: 0, logMayBeNewer: true });
    expect(status(report, 'head')).toBe('pass');
    expect(status(report, 'count')).toBe('pass');
  });
});

describe('the anchor check', () => {
  const chain = eventChain(4);

  it('passes when the anchored head is the hash of a record, and says which', () => {
    const report = runVerification(chain.text, { anchor: anchorOf(chain.hashes[2]!) });
    expect(status(report, 'anchor')).toBe('pass');
    expect(check(report, 'anchor').detail).toBe('anchored head is record #2');
    expect(report.ok).toBe(true);
  });

  it('passes for the head itself, and for an anchor written in capitals', () => {
    expect(check(runVerification(chain.text, { anchor: anchorOf(chain.head) }), 'anchor').detail).toBe('anchored head is record #3');
    const upper = `0x${chain.hashes[0]!.slice(2).toUpperCase()}`;
    expect(check(runVerification(chain.text, { anchor: anchorOf(upper) }), 'anchor').detail).toBe('anchored head is record #0');
  });

  it('fails when the anchored head is in no record', () => {
    const report = runVerification(chain.text, { anchor: anchorOf(`0x${'ab'.repeat(32)}`) });
    expect(status(report, 'anchor')).toBe('fail');
    expect(check(report, 'anchor').detail).toBe('the anchored head is not in this log');
    expect(report.problems).toContain('the anchored head is not in this log');
    expect(report.ok).toBe(false);
  });

  it('is skipped without an anchor', () => {
    expect(status(runVerification(chain.text, { anchor: null }), 'anchor')).toBe('skip');
    expect(status(runVerification(chain.text), 'anchor')).toBe('skip');
  });
});

describe('logs that cannot pass', () => {
  it('an empty log is not ok', () => {
    for (const text of ['', '\n', '  \n\t\n']) {
      const report = runVerification(text);
      expect(report.ok).toBe(false);
      expect(report.records).toBe(0);
      expect(report.problems).toContain('no records');
      expect(report.head).toBe(GENESIS);
      for (const id of ['parse', 'chain', 'edges']) expect(status(report, id)).toBe('skip');
    }
  });

  it('a garbage line is a problem and fails the parse check, and the records around it still verify', () => {
    const { text } = eventChain(4);
    const lines = text.trimEnd().split('\n');
    const report = runVerification([...lines.slice(0, 2), 'this is not json', ...lines.slice(2), ''].join('\n'));
    expect(report.ok).toBe(false);
    expect(report.records).toBe(4);
    expect(status(report, 'parse')).toBe('fail');
    expect(check(report, 'parse').detail).toContain('line 3: not valid JSON');
    expect(report.problems).toContain('line 3: not valid JSON');
    expect(status(report, 'chain')).toBe('pass');
  });

  it('a log of nothing but garbage fails the parse check and has nothing else to check', () => {
    const report = runVerification('hello\n[1,2]\n7\n');
    expect(report.ok).toBe(false);
    expect(report.records).toBe(0);
    expect(status(report, 'parse')).toBe('fail');
    expect(status(report, 'chain')).toBe('skip');
    expect(report.problems).toContain('no records');
  });

  it('a record that is damaged but still chains cannot make the log pass', () => {
    const { text } = eventChain(3);
    const lines = text.trimEnd().split('\n');
    const last = JSON.parse(lines[2]!) as Record<string, unknown>;
    last.data = 5;
    const report = runVerification([lines[0], lines[1], JSON.stringify(last), ''].join('\n'));
    expect(report.ok).toBe(false);
    expect(status(report, 'chain')).toBe('pass');
    expect(status(report, 'parse')).toBe('fail');
    expect(report.problems.join('\n')).toMatch(/record 2/);
  });

  it('every problem lands on a failed check, so ok is false whenever there is one', () => {
    const { text } = eventChain(4);
    const tampered = tamperOneByte(text).text;
    for (const t of [tampered, `${text}garbage\n`, text.replace('"seq":2', '"seq":7')]) {
      const report = runVerification(t);
      expect(report.problems.length).toBeGreaterThan(0);
      expect(report.ok).toBe(false);
      expect(report.checks.some((c) => c.status === 'fail')).toBe(true);
    }
  });

  it('turns a log that cannot even be hashed into a failed check instead of throwing', () => {
    // JSON allows a lone surrogate escape; canonical JSON does not.
    const record = { ...JSON.parse(eventChain(1).text), data: { x: 'LONE' } };
    const text = `${JSON.stringify(record).replace('LONE', '\\ud800')}\n`;
    const report = runVerification(text);
    expect(report.ok).toBe(false);
    expect(status(report, 'parse')).toBe('fail');
    expect(report.problems.join('\n')).toMatch(/could not process the log/);
  });

  it('pins the start to genesis: a log that lost its first records does not pass', () => {
    const { text } = eventChain(4);
    const cut = `${text.trimEnd().split('\n').slice(1).join('\n')}\n`;
    const report = runVerification(cut);
    expect(report.ok).toBe(false);
    expect(status(report, 'chain')).toBe('fail');
    expect(check(report, 'chain').detail).toMatch(/Record 0 does not start the log/);
  });

  it('says what a broken link means in plain words', () => {
    const { text } = eventChain(4);
    const lines = text.trimEnd().split('\n');
    const edited = JSON.parse(lines[1]!) as Record<string, unknown>;
    edited.atMs = 5;
    const report = runVerification([lines[0], JSON.stringify(edited), lines[2], lines[3], ''].join('\n'));
    expect(status(report, 'chain')).toBe('fail');
    expect(check(report, 'chain').detail).toBe('Record 2 does not carry the hash of record 1: one of them was changed after it was written.');
    expect(report.problems).toContain('record 2: chain broken (PREV_MISMATCH)');
  });

  it('says a record was removed from the middle', () => {
    const { text } = eventChain(5);
    const lines = text.trimEnd().split('\n');
    lines.splice(2, 1);
    const report = runVerification(`${lines.join('\n')}\n`);
    expect(status(report, 'chain')).toBe('fail');
    expect(check(report, 'chain').detail).toContain('Record 2 does not follow record 1');
  });
});

describe('the edge check', () => {
  it('fails when a recorded input was forged and the chain was rebuilt around it', () => {
    // A forger who recomputes every later hash still cannot make the old result follow from the new bid.
    const start = startEvent(GENESIS);
    const gap = buildGapEvidence(gapInput(), start.hash, 1);
    const forged: GapEvidence = {
      ...gap.evidence,
      exchange: { ...gap.evidence.exchange, bidWad: wad('0.0830').toString(), askWad: wad('0.0834').toString() },
    };
    const next = buildGapEvidence(gapInput({ decidedAtMs: 1_800_000_010_000 }), recordHash(forged), 2);
    const text = [start.record, forged, next.evidence].map((r) => canonicalJson(r)).join('\n');
    const report = runVerification(`${text}\n`);
    expect(report.ok).toBe(false);
    expect(status(report, 'chain')).toBe('pass');
    expect(status(report, 'edges')).toBe('fail');
    expect(check(report, 'edges').detail).toContain('1 of 2 gap records does not recompute');
    expect(report.problems.join('\n')).toMatch(/record 1: edge does not recompute/);
  });

  it('fails when a number inside the last record is flipped, which only the edge check and the head can see', () => {
    const { text, head } = mixedChain();
    // The last netBps in the log, set to a number the recorded inputs do not produce.
    const flipped = text.replace(/"netBps":"\d+"(?![\s\S]*"netBps")/, '"netBps":"999"');
    expect(flipped).not.toBe(text);
    const report = runVerification(flipped, { head, records: 4 });
    expect(status(report, 'chain')).toBe('pass');
    expect(status(report, 'edges')).toBe('fail');
    expect(status(report, 'head')).toBe('fail');
    expect(report.ok).toBe(false);
  });

  it('fails the chain as well when the flipped number is in an earlier record', () => {
    const { text } = mixedChain();
    const flipped = text.replace(/"netBps":"\d+"/, '"netBps":"999"');
    const report = runVerification(flipped);
    expect(status(report, 'edges')).toBe('fail');
    expect(status(report, 'chain')).toBe('fail');
  });
});

describe('tamperOneByte', () => {
  const logs: [string, string][] = [
    ['a canonical event chain', eventChain(4).text],
    ['an event chain in insertion order', eventChain(4, (r) => JSON.stringify(r)).text],
    ['the example log', buildExampleLog()],
    ['a chain that starts with a gap record', `${[buildGapEvidence(gapInput(), GENESIS, 0).evidence].map((r) => canonicalJson(r)).join('\n')}\n`],
    ['a mixed chain', mixedChain().text],
  ];

  it.each(logs)('changes exactly one character of the first record of %s and keeps it valid JSON', (_name, text) => {
    const { text: after, where } = tamperOneByte(text);
    expect(after).toHaveLength(text.length);
    const changed = diffs(text, after);
    expect(changed).toHaveLength(1);
    const first = text.split('\n')[0]!;
    expect(changed[0]!).toBeLessThan(first.length);
    expect(where).toBe(`record 0, character ${changed[0]}`);
    expect(() => JSON.parse(after.split('\n')[0]!)).not.toThrow();
    expect(JSON.parse(after.split('\n')[0]!)).not.toEqual(JSON.parse(first));
    expect(after.split('\n').slice(1)).toEqual(text.split('\n').slice(1));
  });

  it('changes the record timestamp when there is one, not the sequence number that ends a canonical line', () => {
    const event = tamperOneByte(eventChain(2).text).text.split('\n')[0]!;
    expect(JSON.parse(event)).toMatchObject({ seq: 0, atMs: 1_800_000_000_001 });
    const gap = tamperOneByte(mixedChain().text.split('\n').slice(1).join('\n')).text.split('\n')[0]!;
    expect(JSON.parse(gap)).toMatchObject({ decidedAtMs: 1_800_000_000_001, seq: 1 });
  });

  it('turns a digit into the next digit and a 9 into a 0', () => {
    expect(tamperOneByte('{"n":41}\n').text).toBe('{"n":42}\n');
    expect(tamperOneByte('{"n":19}\n').text).toBe('{"n":10}\n');
    expect(tamperOneByte('{"atMs":9}\n').text).toBe('{"atMs":0}\n');
    expect(tamperOneByte('{"atMs":129,"n":5}\n').text).toBe('{"atMs":120,"n":5}\n');
  });

  it('falls back to a digit, then to a lowercase hex letter, when there is no timestamp', () => {
    expect(tamperOneByte('{"a":1,"b":22}').text).toBe('{"a":1,"b":23}');
    const letters = tamperOneByte('{"k":"abc"}\n');
    expect(letters).toEqual({ text: '{"k":"abd"}\n', where: 'record 0, character 8' });
    expect(tamperOneByte('{"k":"abf"}').text).toBe('{"k":"aba"}');
  });

  it('never breaks the JSON: it tries the next position instead', () => {
    // The b of the escape \b is the last hex letter, but \c is not valid JSON, so the a before it changes instead.
    const text = '{"m":"a","k":"\\b"}\n';
    expect(tamperOneByte(text).text).toBe('{"m":"b","k":"\\b"}\n');
    // With nothing else to change, the log comes back untouched rather than broken.
    expect(tamperOneByte('{"k":"\\b"}\n')).toEqual({ text: '{"k":"\\b"}\n', where: 'no record to change' });
  });

  it('works on the first record only, and leaves garbage and blank lines before it alone', () => {
    const { text } = eventChain(3);
    const padded = `not json\n\n${text}`;
    const { text: after, where } = tamperOneByte(padded);
    const changed = diffs(padded, after);
    expect(changed).toHaveLength(1);
    expect(changed[0]!).toBeGreaterThan('not json\n\n'.length);
    expect(where).toMatch(/^record 0, character \d+$/);
    expect(after.startsWith('not json\n\n')).toBe(true);
    expect(after.split('\n').slice(3)).toEqual(text.split('\n').slice(1));
  });

  it('keeps Windows line endings', () => {
    const text = eventChain(3).text.replaceAll('\n', '\r\n');
    const { text: after } = tamperOneByte(text);
    expect(diffs(text, after)).toHaveLength(1);
    expect(after.split('\r\n')).toHaveLength(text.split('\r\n').length);
  });

  it('returns a log with no record untouched, and says so', () => {
    for (const text of ['', '\n', 'not json\n', '[1,2]\n']) {
      expect(tamperOneByte(text)).toEqual({ text, where: 'no record to change' });
    }
  });

  it.each([2, 3, 4, 10])('makes a log of %i records fail the chain check', (n) => {
    const { text } = eventChain(n);
    expect(runVerification(text).ok).toBe(true);
    const report = runVerification(tamperOneByte(text).text);
    expect(status(report, 'chain')).toBe('fail');
    expect(report.ok).toBe(false);
    expect(check(report, 'chain').detail).toBe('Record 1 does not carry the hash of record 0: one of them was changed after it was written.');
  });

  it('makes the mixed chain and the example log fail the chain check', () => {
    for (const text of [mixedChain().text, buildExampleLog()]) {
      expect(status(runVerification(tamperOneByte(text).text), 'chain')).toBe('fail');
    }
  });

  it('makes a one-record log fail the head check when the head is advertised', () => {
    const one = eventChain(1);
    expect(runVerification(one.text, { head: one.head, records: 1 }).ok).toBe(true);
    for (const logMayBeNewer of [false, true]) {
      const report = runVerification(tamperOneByte(one.text).text, { head: one.head, records: 1, logMayBeNewer });
      expect(status(report, 'head')).toBe('fail');
      expect(report.ok).toBe(false);
    }
  });

  it('cannot be seen in a one-record log with nothing to compare it with', () => {
    // This is a limit of the checks, not of the demonstration: the page says so instead of calling it detected.
    const one = eventChain(1);
    expect(runVerification(tamperOneByte(one.text).text).ok).toBe(true);
  });

  it('leaves the head of a longer log alone, because only the first record changed: the chain check is what sees it', () => {
    const { text, head } = mixedChain();
    const report = runVerification(tamperOneByte(text).text, { head, records: 4 });
    expect(status(report, 'chain')).toBe('fail');
    expect(status(report, 'head')).toBe('pass');
  });
});

describe('fetchEvidence', () => {
  const textResponse = (body: string, init: ResponseInit = {}) =>
    new Response(body, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, ...init });

  it('reads the log as text from /api/live/evidence', async () => {
    const fetcher = vi.fn().mockResolvedValue(textResponse('{"a":1}\n'));
    vi.stubGlobal('fetch', fetcher);
    await expect(fetchEvidence()).resolves.toEqual({ kind: 'text', text: '{"a":1}\n' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![0]).toBe('/api/live/evidence');
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ cache: 'no-store' });
  });

  it('hands the abort signal to fetch', async () => {
    const fetcher = vi.fn().mockResolvedValue(textResponse('x'));
    vi.stubGlobal('fetch', fetcher);
    const controller = new AbortController();
    await fetchEvidence(controller.signal);
    expect(fetcher.mock.calls[0]![1].signal).toBe(controller.signal);
  });

  it('treats a 404 as no log yet', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"code":"NOT_FOUND"}', { status: 404 })));
    await expect(fetchEvidence()).resolves.toEqual({ kind: 'none' });
  });

  it('treats a web page where the log should be as no server, not as a broken log', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })));
    await expect(fetchEvidence()).resolves.toEqual({ kind: 'none' });
  });

  it('throws a plain message for any other HTTP failure', async () => {
    for (const code of [500, 502, 403]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('boom', { status: code })));
      await expect(fetchEvidence()).rejects.toThrow(`HTTP ${code}`);
    }
  });

  it('throws a plain message when the server cannot be reached, not the browser error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    await expect(fetchEvidence()).rejects.toThrow('The evidence log could not be reached. Check the connection and try again.');
  });

  it('lets an abort through untouched, so the caller can tell it from a failure', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError')));
    await expect(fetchEvidence(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('works with a minimal response object that has no headers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'abc' }));
    await expect(fetchEvidence()).resolves.toEqual({ kind: 'text', text: 'abc' });
  });

  it("keeps an empty body as empty text: deciding what that means is the page's job", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(textResponse('')));
    await expect(fetchEvidence()).resolves.toEqual({ kind: 'text', text: '' });
  });
});

describe('buildExampleLog', () => {
  const text = buildExampleLog();
  const records = parseRecords(text);

  it('is four chained agent events: START, HOLD, HOLD, ANCHOR', () => {
    expect(records).toHaveLength(4);
    expect(records.map((r) => (r as AgentEvent).kind)).toEqual(['START', 'HOLD', 'HOLD', 'ANCHOR']);
    expect(records.every((r) => r.schema === 'basis-event/1')).toBe(true);
    expect(records.map((r) => r.seq)).toEqual([0, 1, 2, 3]);
    expect(records[0]!.prev).toBe(GENESIS);
  });

  it('verifies, with no market numbers in it', () => {
    const report = runVerification(text);
    expect(report).toMatchObject({ ok: true, records: 4, eventRecords: 4, gapRecords: 0 });
    for (const r of records) expect((r as AgentEvent).data).toEqual({ reason: 'EXAMPLE' });
    expect(text).not.toMatch(/bid|ask|Wad|pool/i);
  });

  it('is written like the agent writes its log: one canonical record per line, a newline at the end', () => {
    expect(text.endsWith('\n')).toBe(true);
    for (const line of text.trimEnd().split('\n')) expect(canonicalJson(JSON.parse(line))).toBe(line);
  });

  it('is the same every time, so its head is stable', () => {
    expect(buildExampleLog()).toBe(text);
    expect(runVerification(buildExampleLog()).head).toBe(runVerification(text).head);
  });
});

/** Every non-type import in a file, split into the files it reaches and the packages it needs. */
function importsOf(file: string) {
  const source = readFileSync(file, 'utf8');
  const found = { files: [] as string[], packages: [] as string[], unresolved: [] as string[] };
  // `import type` and `export type` vanish when the file is built, so they cannot pull anything in.
  const pattern = /^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"]/gm;
  for (const match of source.matchAll(pattern)) {
    const specifier = match[1]!;
    if (!specifier.startsWith('.')) {
      found.packages.push(specifier);
      continue;
    }
    const base = resolve(dirname(file), specifier);
    const target = [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}.tsx`, resolve(base, 'index.ts')].find(
      (candidate) => /\.tsx?$/.test(candidate) && existsSync(candidate),
    );
    if (target) found.files.push(target);
    else found.unresolved.push(specifier);
  }
  return found;
}

describe('what the page pulls into the browser', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const entries = [
    resolve(here, '../../apps/web/src/lib/liveVerify.ts'),
    resolve(here, '../../apps/web/src/components/live/VerifyPage.tsx'),
  ];
  const visited = new Set<string>();
  const packages = new Set<string>();
  const unresolved: string[] = [];
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const found = importsOf(file);
    found.packages.forEach((p) => packages.add(p));
    unresolved.push(...found.unresolved);
    queue.push(...found.files);
  }

  it('reaches every file it imports', () => {
    expect(unresolved).toEqual([]);
    expect(visited.size).toBeGreaterThan(3);
  });

  it('needs only react, viem and canonicalize: nothing from Node', () => {
    expect([...packages].sort()).toEqual(['canonicalize', 'react', 'viem']);
    for (const p of packages) {
      expect(p.startsWith('node:')).toBe(false);
      expect(builtinModules).not.toContain(p);
    }
  });

  it('never reaches the log writer, which uses the file system', () => {
    const files = [...visited].map((f) => f.replaceAll('\\', '/'));
    expect(files.some((f) => f.endsWith('packages/evidence/src/index.ts'))).toBe(true);
    expect(files.some((f) => f.endsWith('packages/evidence/src/log.ts'))).toBe(false);
  });
});

describe('the Verify page with the sample state', () => {
  const html = renderToStaticMarkup(React.createElement(VerifyPage, { live: liveViewOf(sample) }));

  it('has the title, the plain explanation and the limits box', () => {
    expect(html).toContain('Verify the evidence log');
    expect(html).toContain('Every decision, including every HOLD, is a hash-chained record.');
    expect(html).toContain('it recomputes every hash and every edge. Nothing you do here is sent anywhere.');
    expect(html).toContain('What this does not prove');
    expect(html).toContain('attested by the operator');
    expect(html).toContain('it cannot show that the exchange quoted those numbers');
    expect(html).toContain('The on-chain check of trades is not done on this page yet.');
  });

  it('says it is sample data with no evidence log, and offers the example instead of fetching', () => {
    expect(html).toContain('This page is showing sample data, which has no evidence log.');
    expect(html).toContain('Use an example log');
    expect(html).toContain('Tamper one byte');
    expect(html).not.toContain('role="switch"');
    expect(html).not.toContain('ALL CHECKS PASS');
    expect(html).not.toContain('Loading the evidence log');
  });

  it('shows the last anchor from the sample state as paper, never as sent, and labels it sample', () => {
    expect(html).toContain('Last anchor');
    expect(html).toContain('PAPER · recorded, not sent');
    expect(html).toContain('SAMPLE DATA');
    expect(html).toContain('0x39a1b2…ccddee');
    expect(html).not.toContain('/tx/');
  });

  it('never says LIVE and has no dollar sign', () => {
    expect(html).not.toMatch(/LIVE/);
    expect(html).not.toContain('$');
  });

  it('has one h1, an h2 for each section, a way back, and a live region for status changes', () => {
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html.match(/<h2[\s>]/g)).toHaveLength(3);
    expect(html).toContain('href="#/"');
    expect(html).toContain('← Terminal');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('<main');
    expect(html).toContain('gt-root');
  });
});

describe('the Verify page in its other states', () => {
  const render = (live: ReturnType<typeof liveViewOf>) => renderToStaticMarkup(React.createElement(VerifyPage, { live }));

  it('says it is loading before the log has come, without offering the example yet', () => {
    const html = render(liveViewOf(sample, { sample: false }));
    expect(html).toContain('Loading the evidence log');
    expect(html).not.toContain('Use an example log');
    expect(html).not.toContain('SAMPLE DATA');
    expect(html).not.toContain('This page is showing sample data');
  });

  it('renders for the first poll too, when there is no state yet', () => {
    const html = render(liveViewOf(null, { sample: false, loading: true }));
    expect(html).toContain('Verify the evidence log');
    expect(html).toContain('Loading the evidence log');
    expect(html).toContain('Loading…');
  });

  it('says the anchor is unavailable when the state could not be read, and has no anchor yet when there is none', () => {
    expect(render(liveViewOf(null, { sample: false, loading: false }))).toContain('Not available: the server state could not be read.');
    const none: LiveState = { ...sample, evidence: { ...sample.evidence, lastAnchor: null } };
    const html = render(liveViewOf(none, { sample: false }));
    expect(html).toContain('No anchor yet');
    expect(html).not.toContain('PAPER');
  });

  it('links a sent anchor to its transaction on the explorer and does not call it paper', () => {
    const sent: LiveAnchor = {
      seq: 60,
      head: `0x${'ab'.repeat(32)}`,
      txHash: `0x${'cd'.repeat(32)}`,
      blockNumber: '30870600',
      atMs: 1_796_088_000_000,
      paper: false,
    };
    const withTx: LiveState = { ...sample, evidence: { ...sample.evidence, lastAnchor: sent } };
    const html = render(liveViewOf(withTx, { sample: false }));
    expect(html).toContain(`href="https://hashkey.blockscout.com/tx/0x${'cd'.repeat(32)}"`);
    expect(html).toContain('This page does not look it up on HSK Chain.');
    expect(html).not.toContain('PAPER');
    expect(html).not.toMatch(/LIVE/);
    expect(html).not.toContain('$');
  });

  it('shows the anchor time in whole seconds and in UTC', () => {
    expect(render(liveViewOf(sample))).toContain('2026-12-01 01:22:30 UTC');
  });

  it('shows no link when the transaction hash is not one', () => {
    const odd: LiveAnchor = { seq: 1, head: `0x${'ab'.repeat(32)}`, txHash: null, blockNumber: null, atMs: 1_796_088_000_000, paper: false };
    const html = render(liveViewOf({ ...sample, evidence: { ...sample.evidence, lastAnchor: odd } }, { sample: false }));
    expect(html).toContain('No transaction hash recorded');
    expect(html).not.toContain('/tx/');
  });
});

describe('the Verify page with the example open', () => {
  const render = (live: ReturnType<typeof liveViewOf>, props: { initialExample?: boolean; initialTamper?: boolean } = {}) =>
    renderToStaticMarkup(React.createElement(VerifyPage, { live, initialExample: true, ...props }));

  it('labels the example, says it is not the agent\'s, and offers to close it', () => {
    const html = render(liveViewOf(sample));
    expect(html).toContain('EXAMPLE LOG · built in this page, not the agent&#x27;s data');
    expect(html).toContain('These results say nothing about the agent&#x27;s log.');
    expect(html).toContain('Close the example');
    expect(html).toContain('ALL CHECKS PASS');
    expect(html).toContain('role="switch"');
    expect(html).not.toContain('Use an example log');
    // The example does not make the sample state any less sample.
    expect(html).toContain('This page is showing sample data, which has no evidence log.');
    expect(html).not.toMatch(/LIVE/);
    expect(html).not.toContain('$');
  });

  it('never looks like a download from the server', () => {
    const html = render(liveViewOf(sample, { sample: false }));
    expect(html).toContain('EXAMPLE LOG');
    expect(html).not.toContain('Re-verify');
    expect(html).not.toContain('Downloaded from this server');
    expect(html).not.toContain('SAMPLE DATA');
  });

  it('turns bad with the tamper switch on, and says where the byte was changed', () => {
    const html = render(liveViewOf(sample), { initialTamper: true });
    expect(html).toContain('VERIFICATION FAILED');
    expect(html).not.toContain('ALL CHECKS PASS');
    expect(html).toMatch(/record 0, character \d+/);
    expect(html).toMatch(/<input[^>]*checked/);
    expect(html).toContain('Failing check: <strong>chain</strong>');
  });

  it('is off until asked for, and the switch is off', () => {
    const html = render(liveViewOf(sample));
    expect(html).not.toMatch(/<input[^>]*checked/);
    expect(html).not.toContain('VERIFICATION FAILED');
  });
});

describe('the outcome of one log', () => {
  const show = (report: VerifyReport, tampered: { where: string; changed: boolean } | null = null) =>
    renderToStaticMarkup(React.createElement(LogResult, { report, tampered, onTamperChange: () => {} }));

  it('says ALL CHECKS PASS for a valid log, lists every check in words, and says what was not checked', () => {
    const report = runVerification(buildExampleLog());
    const html = show(report);
    expect(html).toContain('ALL CHECKS PASS');
    expect(html).not.toContain('VERIFICATION FAILED');
    expect(html).toContain('gt-verify-result--good');
    expect(html.match(/<li class="gt-verify-check /g)).toHaveLength(7);
    for (const c of report.checks) expect(html).toContain(c.label.replace("'", '&#x27;'));
    expect(html).toContain('3 checks ran and passed. 4 not checked on this page');
    expect(html).toContain('pass');
    expect(html).toContain('not checked');
    expect(html).not.toContain('fail<');
    expect(html).toContain('Not checked on this page yet: that a TradeExecuted log on HSK Chain carries this evidence hash.');
    expect(html).not.toContain('Problems found');
  });

  it('shows the head in full and the record counts', () => {
    const report = runVerification(mixedChain().text);
    const html = show(report);
    expect(html).toContain(report.head);
    expect(html).toContain('2 gap records, 2 events');
  });

  it('has a real switch with a visible label, off by default', () => {
    const html = show(runVerification(buildExampleLog()));
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*role="switch"|<input[^>]*role="switch"[^>]*type="checkbox"/);
    expect(html).toContain('Tamper one byte before verifying');
    expect(html).not.toMatch(/<input[^>]*checked/);
    expect(html).toContain('aria-describedby');
    expect(html).not.toContain('gt-verify-tamper');
  });

  it('turns bad with the words VERIFICATION FAILED, the place of the byte and the failing check when it is tampered with', () => {
    const text = buildExampleLog();
    const tampered = tamperOneByte(text);
    const report = runVerification(tampered.text);
    const html = show(report, { where: tampered.where, changed: true });
    expect(html).toContain('VERIFICATION FAILED');
    expect(html).not.toContain('ALL CHECKS PASS');
    expect(html).toContain('gt-verify-result--bad');
    expect(html).toMatch(/<input[^>]*checked/);
    expect(html).toContain(tampered.where);
    expect(html).toContain('Failing check: <strong>chain</strong>');
    expect(html).toContain('1 check failed: chain.');
    expect(html).toContain('gt-verify-check--fail');
    expect(html).toContain('>fail<');
    expect(html).toContain('Problems found');
    expect(html).toContain('record 1: chain broken (PREV_MISMATCH)');
  });

  it('does not call a tamper detected when no check failed, and says why in the one-record case', () => {
    const one = eventChain(1);
    const tampered = tamperOneByte(one.text);
    const html = show(runVerification(tampered.text), { where: tampered.where, changed: true });
    expect(html).toContain('gt-verify-tamper--missed');
    expect(html).toContain('with one record and no head to compare it with, nothing can show that it changed');
    expect(html).toContain('ALL CHECKS PASS');
  });

  it('shows the first problems of a badly broken file and the count of the rest', () => {
    const garbage = Array.from({ length: 120 }, (_, i) => `garbage ${i}`).join('\n');
    const report = runVerification(`${eventChain(2).text}${garbage}\n`);
    expect(report.problems.filter((p) => p.endsWith('not valid JSON'))).toHaveLength(120);
    const html = show(report);
    expect(html.match(/<li><code>/g)).toHaveLength(20);
    expect(html).toContain('and 100 more');
    // The parse check keeps its own detail short too.
    expect(check(report, 'parse').detail).toContain('and 118 more');
  });

  it('says so when there was no record to change', () => {
    const html = show(runVerification(buildExampleLog()), { where: 'no record to change', changed: false });
    expect(html).toContain('There was no record to change');
  });

  it('shows the action buttons it is given', () => {
    const html = renderToStaticMarkup(
      React.createElement(LogResult, {
        report: runVerification(buildExampleLog()),
        tampered: null,
        onTamperChange: () => {},
        actions: React.createElement('button', { type: 'button' }, 'Re-verify'),
      }),
    );
    expect(html).toContain('Re-verify');
  });

  it('never says LIVE and has no dollar sign, in either result', () => {
    const text = buildExampleLog();
    const tampered = tamperOneByte(text);
    for (const html of [show(runVerification(text)), show(runVerification(tampered.text), { where: tampered.where, changed: true })]) {
      expect(html).not.toMatch(/LIVE/);
      expect(html).not.toContain('$');
    }
  });
});
