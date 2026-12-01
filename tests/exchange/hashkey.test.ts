import { describe, expect, it } from 'vitest';
import {
  HASHKEY_GLOBAL_ORIGIN,
  fetchBookTicker,
  midWad,
  parseBookTicker,
  spreadBps,
} from '../../packages/exchange/src/index.js';

// Real response shape, captured from https://api-glb.hashkey.com on 2026-11-30.
const SAMPLE = [{ s: 'HSKUSDT', b: '0.0798', bq: '1642.19', a: '0.0802', aq: '1825', t: 1796042237801 }];
const WAD = 10n ** 18n;

const reply = (body: unknown, init: { ok?: boolean; status?: number; text?: string } = {}) =>
  (async () => ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    text: async () => init.text ?? JSON.stringify(body),
  })) as unknown as typeof fetch;

describe('parseBookTicker', () => {
  it('reads the real array payload into exact 18-decimal prices', () => {
    const q = parseBookTicker(SAMPLE);
    expect(q.symbol).toBe('HSKUSDT');
    expect(q.bidWad).toBe(79800000000000000n); // 0.0798
    expect(q.askWad).toBe(80200000000000000n); // 0.0802
    expect(q.bidQty).toBe('1642.19');
    expect(q.askQty).toBe('1825');
    expect(q.bookChangedAtMs).toBe(1796042237801);
  });

  it('derives mid and spread in integer math', () => {
    const q = parseBookTicker(SAMPLE);
    expect(midWad(q)).toBe(80000000000000000n); // 0.0800
    expect(spreadBps(q)).toBe(50n); // 0.0004 / 0.08
  });

  it.each([
    ['not an array', { s: 'HSKUSDT' }, 'EXCHANGE_BAD_PAYLOAD'],
    ['empty array', [], 'EXCHANGE_BAD_PAYLOAD'],
    ['null', null, 'EXCHANGE_BAD_PAYLOAD'],
    ['entry is not an object', ['x'], 'EXCHANGE_BAD_PAYLOAD'],
  ])('rejects a malformed payload: %s', (_name, body, code) => {
    expect(() => parseBookTicker(body)).toThrow(code);
  });

  it('rejects another symbol, including the silent lowercase failure that returns price 0', () => {
    const silent = [{ s: 'hskusdt', b: '0', bq: '0', a: '0', aq: '0', t: 1796042237801 }];
    expect(() => parseBookTicker(silent)).toThrow('EXCHANGE_SYMBOL_MISMATCH');
    expect(() => parseBookTicker([{ ...SAMPLE[0], s: 'ETHUSDT' }])).toThrow('EXCHANGE_SYMBOL_MISMATCH');
  });

  it('rejects non-positive prices even when the symbol is right', () => {
    expect(() => parseBookTicker([{ ...SAMPLE[0], b: '0' }])).toThrow('EXCHANGE_PRICE_NONPOSITIVE');
    expect(() => parseBookTicker([{ ...SAMPLE[0], a: '0.0000' }])).toThrow('EXCHANGE_PRICE_NONPOSITIVE');
  });

  it('rejects crossed and locked books', () => {
    expect(() => parseBookTicker([{ ...SAMPLE[0], b: '0.0810', a: '0.0802' }])).toThrow('EXCHANGE_BOOK_CROSSED');
    expect(() => parseBookTicker([{ ...SAMPLE[0], b: '0.0802', a: '0.0802' }])).toThrow('EXCHANGE_BOOK_CROSSED');
  });

  it.each([
    ['scientific notation', { b: '8e-2' }],
    ['negative', { b: '-0.0798' }],
    ['non-numeric', { a: 'abc' }],
    ['number instead of string', { b: 0.0798 }],
    ['more than 18 decimals', { b: '0.0798000000000000001' }],
    ['zero quantity', { bq: '0' }],
    ['missing field', { aq: undefined }],
  ])('rejects an invalid field: %s', (_name, patch) => {
    expect(() => parseBookTicker([{ ...SAMPLE[0], ...patch }])).toThrow(/EXCHANGE_FIELD_INVALID|EXCHANGE_PRICE_NONPOSITIVE/);
  });

  it('rejects a bad timestamp', () => {
    expect(() => parseBookTicker([{ ...SAMPLE[0], t: '1796042237801' }])).toThrow('EXCHANGE_TIMESTAMP_INVALID');
    expect(() => parseBookTicker([{ ...SAMPLE[0], t: 0 }])).toThrow('EXCHANGE_TIMESTAMP_INVALID');
    expect(() => parseBookTicker([{ ...SAMPLE[0], t: 1.5 }])).toThrow('EXCHANGE_TIMESTAMP_INVALID');
  });
});

describe('spreadBps and midWad', () => {
  it('floors the spread and mid', () => {
    const q = { bidWad: 1n * WAD, askWad: 1n * WAD + 3n };
    expect(midWad(q)).toBe(1n * WAD + 1n); // floor((2*WAD + 3) / 2)
    expect(spreadBps(q)).toBe(0n);
  });

  it('reports a wide book', () => {
    // 2.2% spread seen on the real book: bid 0.0785, ask 0.0803.
    const q = parseBookTicker([{ ...SAMPLE[0], b: '0.0785', a: '0.0803' }]);
    expect(spreadBps(q)).toBe(226n);
  });
});

describe('fetchBookTicker', () => {
  it('requests the uppercase symbol on the HashKey Global origin and keeps the raw body', async () => {
    let seen = '';
    let init: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL, i?: RequestInit) => {
      seen = String(url);
      init = i;
      return { ok: true, status: 200, text: async () => JSON.stringify(SAMPLE) };
    }) as unknown as typeof fetch;
    const ticks = [1_800_000_000_000, 1_800_000_000_120];
    const q = await fetchBookTicker({ fetch: fetchImpl, now: () => ticks.shift()! });
    expect(seen).toBe(`${HASHKEY_GLOBAL_ORIGIN}/quote/v1/ticker/bookTicker?symbol=HSKUSDT`);
    expect(init?.redirect).toBe('error');
    expect(q.venue).toBe('HASHKEY_GLOBAL');
    expect(q.fetchedAtMs).toBe(1_800_000_000_120);
    expect(q.roundTripMs).toBe(120);
    expect(q.source).toBe(seen);
    expect(q.raw).toEqual(SAMPLE);
    expect(q.bidWad).toBe(79800000000000000n);
  });

  it.each([429, 418, 403, 500])('turns HTTP %i into a typed error (back off, never retry hot)', async (status) => {
    await expect(fetchBookTicker({ fetch: reply(null, { ok: false, status }) })).rejects.toThrow(`EXCHANGE_HTTP_${status}`);
  });

  it('times out when the exchange hangs', async () => {
    const hang = (() => new Promise(() => {})) as unknown as typeof fetch;
    await expect(fetchBookTicker({ fetch: hang, timeoutMs: 25 })).rejects.toThrow('EXCHANGE_TIMEOUT');
  });

  it('rejects an oversized response', async () => {
    await expect(fetchBookTicker({ fetch: reply(null, { text: 'x'.repeat(70_000) }) })).rejects.toThrow(
      'EXCHANGE_RESPONSE_TOO_LARGE',
    );
  });

  it('rejects a body that is not JSON', async () => {
    await expect(fetchBookTicker({ fetch: reply(null, { text: '<html>blocked</html>' }) })).rejects.toThrow(
      'EXCHANGE_BAD_PAYLOAD',
    );
  });

  it('refuses lookalike or insecure origins', async () => {
    for (const baseUrl of ['https://api-glb.hashkey.com.evil.test', 'http://api-glb.hashkey.com', 'https://evil.test']) {
      await expect(fetchBookTicker({ baseUrl, fetch: reply(SAMPLE) })).rejects.toThrow('EXCHANGE_ORIGIN_NOT_ALLOWED');
    }
  });

  it('allows another origin only when it is listed explicitly', async () => {
    const q = await fetchBookTicker({
      baseUrl: 'http://127.0.0.1:8080',
      allowedOrigins: ['http://127.0.0.1:8080'],
      fetch: reply(SAMPLE),
    });
    expect(q.askWad).toBe(80200000000000000n);
  });

  it('refuses a symbol that could change the request or hit the silent price-0 path', async () => {
    for (const symbol of ['hskusdt', 'HSKUSDT&x=1', 'HSK USDT', '', 'HSK_USDT']) {
      await expect(fetchBookTicker({ symbol, fetch: reply(SAMPLE) })).rejects.toThrow('EXCHANGE_SYMBOL_INVALID');
    }
  });
});
