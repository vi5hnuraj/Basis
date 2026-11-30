import { describe, expect, it } from 'vitest';
import {
  GENESIS,
  buildGapEvidence,
  canonicalJson,
  evidenceHash,
  recomputeEdge,
  verifyChain,
  verifyEvidenceLog,
  type GapEvidence,
  type GapEvidenceInput,
} from '../../packages/evidence/src/index.js';

const wad = (s: string) => BigInt(Math.round(Number(s) * 1e12)) * 10n ** 6n;

const input = (over: Partial<GapEvidenceInput> = {}): GapEvidenceInput => ({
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
    source: 'https://api-glb.hashkey.com/quote/v1/ticker/bookTicker?symbol=HSKUSDT',
    fetchedAtMs: 1_799_999_998_000,
    bookChangedAtMs: 1_799_999_997_000,
    bidWad: wad('0.0810'),
    askWad: wad('0.0814'),
    bidQty: '137.37',
    askQty: '1988.93',
    raw: [{ s: 'HSKUSDT', b: '0.0810', bq: '137.37', a: '0.0814', aq: '1988.93', t: 1_799_999_997_000 }],
  },
  quote: {
    direction: 'BUY',
    amountInRaw: 25_000_000n,
    poolOutRaw: 312_867_708_710_714_727_140n,
    quoter: '0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD',
  },
  params: { minNetEdgeBps: 50, safetyBufferBps: 10, maxQuoteSlippageBps: 100, gasUnits: 290_000n },
  decision: { action: 'SIGN', reasonCode: 'OK' },
  ...over,
});

describe('canonicalJson', () => {
  it('is independent of key order (RFC 8785)', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
  it('refuses values it cannot represent', () => {
    expect(() => canonicalJson(undefined)).toThrow('EVIDENCE_NOT_CANONICAL');
  });
});

describe('buildGapEvidence', () => {
  it('computes the result with the same edge model a live run uses', () => {
    const { evidence } = buildGapEvidence(input(), GENESIS, 0);
    expect(evidence.schema).toBe('basis-gap-evidence/1');
    expect(evidence.result).toMatchObject({
      impliedOutRaw: '308641975308641975309',
      grossBps: '136',
      gasQuoteRaw: '11775',
      gasBps: '5',
      netBps: '121',
      minOutRaw: '310339506172839506174',
      action: 'TRADE',
      reason: 'OK',
    });
  });

  it('stores every bigint as a decimal string so the record is plain JSON', () => {
    const { evidence } = buildGapEvidence(input(), GENESIS, 0);
    expect(() => JSON.stringify(evidence)).not.toThrow();
    expect(evidence.exchange.bidWad).toBe('81000000000000000');
    expect(evidence.gasPriceWei).toBe('500001000000');
    expect(evidence.params.gasUnits).toBe('290000');
  });

  it('hashes to a bytes32 that survives a JSON round trip', () => {
    const { evidence, hash } = buildGapEvidence(input(), GENESIS, 0);
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(evidenceHash(JSON.parse(JSON.stringify(evidence)) as GapEvidence)).toBe(hash);
  });

  it('records a refusal whose inputs the edge model rejects, instead of throwing', () => {
    const bad = input({ exchange: { ...input().exchange, bidWad: wad('0.0820'), askWad: wad('0.0810') } });
    const { evidence } = buildGapEvidence({ ...bad, decision: { action: 'REFUSE', reasonCode: 'EDGE_INPUT_INVALID' } }, GENESIS, 0);
    expect(evidence.result).toBeNull();
    expect(evidence.decision.action).toBe('REFUSE');
  });

  it('changes the hash when any recorded fact changes', () => {
    const base = buildGapEvidence(input(), GENESIS, 0).hash;
    const variants: Partial<GapEvidenceInput>[] = [
      { decidedAtMs: 1_800_000_000_001 },
      { gasPriceWei: 500_001_000_001n },
      { exchange: { ...input().exchange, bidWad: wad('0.0811') } },
      { quote: { ...input().quote, poolOutRaw: 312_867_708_710_714_727_141n } },
      { decision: { action: 'REFUSE', reasonCode: 'X' } },
      { block: { ...input().block, number: '30856450' } },
    ];
    for (const v of variants) expect(buildGapEvidence(input(v), GENESIS, 0).hash).not.toBe(base);
    expect(buildGapEvidence(input(), GENESIS, 1).hash).not.toBe(base); // seq is part of the record
    expect(buildGapEvidence(input(), `0x${'11'.repeat(32)}`, 0).hash).not.toBe(base); // so is prev
  });
});

describe('recomputeEdge', () => {
  it('agrees with an untouched record', () => {
    const { evidence } = buildGapEvidence(input(), GENESIS, 0);
    expect(recomputeEdge(evidence)).toEqual({ ok: true, mismatches: [] });
  });

  it('flags a result that was edited after the fact', () => {
    const { evidence } = buildGapEvidence(input(), GENESIS, 0);
    const forged = { ...evidence, result: { ...evidence.result!, netBps: '500' } };
    const r = recomputeEdge(forged);
    expect(r.ok).toBe(false);
    expect(r.mismatches).toContain('netBps');
  });

  it('flags an exchange price that was edited after the fact', () => {
    const { evidence } = buildGapEvidence(input(), GENESIS, 0);
    const forged = { ...evidence, exchange: { ...evidence.exchange, bidWad: wad('0.0830').toString(), askWad: wad('0.0834').toString() } };
    const r = recomputeEdge(forged);
    expect(r.ok).toBe(false);
    expect(r.mismatches).toEqual(expect.arrayContaining(['grossBps', 'impliedOutRaw']));
  });

  it('flags a forgery that leaves the book crossed, because the recorded result cannot have come from it', () => {
    const { evidence } = buildGapEvidence(input(), GENESIS, 0);
    const forged = { ...evidence, exchange: { ...evidence.exchange, bidWad: wad('0.0830').toString() } };
    expect(recomputeEdge(forged)).toEqual({ ok: false, mismatches: ['result'] });
  });

  it('flags a refusal whose recorded result would have been a trade', () => {
    const { evidence } = buildGapEvidence(input(), GENESIS, 0);
    const forged = { ...evidence, result: null };
    expect(recomputeEdge(forged).ok).toBe(false);
  });
});

describe('verifyChain', () => {
  const chainOf = (n: number) => {
    const out: GapEvidence[] = [];
    let prev = GENESIS;
    for (let i = 0; i < n; i++) {
      const { evidence, hash } = buildGapEvidence(input({ decidedAtMs: 1_800_000_000_000 + i * 10_000 }), prev, i);
      out.push(evidence);
      prev = hash;
    }
    return out;
  };

  it('accepts an intact chain and returns its head', () => {
    const list = chainOf(4);
    const r = verifyChain(list, { prev: GENESIS, seq: 0 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.head).toBe(evidenceHash(list[3]!));
  });

  it('finds the first record after an edited one', () => {
    const list = chainOf(4);
    list[1] = { ...list[1]!, decision: { action: 'SIGN', reasonCode: 'EDITED' } };
    expect(verifyChain(list, { prev: GENESIS, seq: 0 })).toEqual({ ok: false, brokenAt: 2, reason: 'PREV_MISMATCH' });
  });

  it('finds a deleted record, which would otherwise hide a declined trade', () => {
    const list = chainOf(4);
    list.splice(1, 1);
    const r = verifyChain(list, { prev: GENESIS, seq: 0 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.brokenAt).toBe(1);
  });

  it('checks the first record against a start point, such as genesis or an on-chain hash', () => {
    const list = chainOf(2);
    expect(verifyChain(list, { prev: `0x${'22'.repeat(32)}`, seq: 0 })).toMatchObject({ ok: false, brokenAt: 0 });
  });

  it('accepts an empty log', () => {
    expect(verifyChain([], { prev: GENESIS, seq: 0 })).toEqual({ ok: true, head: GENESIS });
  });
});

describe('verifyEvidenceLog', () => {
  it('checks the chain and recomputes every edge from JSONL text', () => {
    const a = buildGapEvidence(input(), GENESIS, 0);
    const b = buildGapEvidence(input({ decidedAtMs: 1_800_000_010_000 }), a.hash, 1);
    const text = `${JSON.stringify(a.evidence)}\n${JSON.stringify(b.evidence)}\n`;
    const r = verifyEvidenceLog(text);
    expect(r).toMatchObject({ ok: true, records: 2, head: b.hash });
    expect(r.problems).toEqual([]);
  });

  it('reports every problem it finds', () => {
    const a = buildGapEvidence(input(), GENESIS, 0);
    const forged = { ...a.evidence, result: { ...a.evidence.result!, netBps: '999' } };
    const r = verifyEvidenceLog(`${JSON.stringify(forged)}\nnot json\n`);
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/record 0.*netBps/);
    expect(r.problems.join('\n')).toMatch(/line 2.*not valid JSON/);
  });
});
