import { describe, expect, it } from 'vitest';
import { ExchangeFeed, depthQuoteRaw, type FeedConfig } from '../../packages/exchange/src/feed.js';

const T0 = 1_796_000_000_000;

interface Step {
  status?: number;
  body?: unknown;
  throws?: string;
}

const row = (over: Record<string, unknown> = {}) => ({
  s: 'HSKUSDT',
  b: '0.0798',
  bq: '253.21',
  a: '0.0802',
  aq: '1825',
  t: T0 - 5_000,
  ...over,
});

/** A fake exchange that plays one scripted step per request and a clock the test moves by hand. */
function rig(steps: Step[], cfg: Partial<FeedConfig> = {}) {
  let clock = T0;
  let calls = 0;
  const fetchFn = (async () => {
    const step = steps[Math.min(calls, steps.length - 1)]!;
    calls += 1;
    if (step.throws) throw Error(step.throws);
    const status = step.status ?? 200;
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(step.body ?? [row()]) };
  }) as unknown as typeof fetch;
  const feed = new ExchangeFeed({
    maxBookAgeMs: 60_000,
    backoffBaseMs: 5_000,
    backoffMaxMs: 40_000,
    fetch: fetchFn,
    now: () => clock,
    ...cfg,
  });
  return {
    feed,
    calls: () => calls,
    advance: (ms: number) => {
      clock += ms;
    },
    set: (ms: number) => {
      clock = ms;
    },
    clock: () => clock,
  };
}

const err = (code: string): Step => ({ throws: code });

describe('depthQuoteRaw', () => {
  it('floors a fractional quantity exactly', () => {
    // 253.21 HSK x 0.0798 USDT = 20.206158 USDT -> 20_206_758 raw
    expect(depthQuoteRaw('253.21', 79_800_000_000_000_000n)).toBe(20_206_158n);
    // 1 HSK x 0.0799999 -> 79_999.9 raw, floored
    expect(depthQuoteRaw('1', 79_999_900_000_000_000n)).toBe(79_999n);
  });

  it('handles a large quantity without losing precision', () => {
    // 123456789012.123456789 HSK x 0.08 = 9876543120.96987654312 USDT -> floor in 6 decimals
    expect(depthQuoteRaw('123456789012.123456789', 80_000_000_000_000_000n)).toBe(9_876_543_120_969_876n);
  });

  it('rejects a malformed quantity', () => {
    expect(() => depthQuoteRaw('abc', 1n)).toThrow('INVALID_AMOUNT');
    expect(() => depthQuoteRaw('-1', 1n)).toThrow('INVALID_AMOUNT');
  });
});

describe('ExchangeFeed success path', () => {
  it('returns a sample with depth and book age, and no previous on the first call', async () => {
    const r = rig([{}]);
    const res = await r.feed.next();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.previous).toBeNull();
    expect(res.sample.bookAgeMs).toBe(5_000);
    expect(res.sample.bidDepthQuoteRaw).toBe(20_206_158n);
    expect(res.sample.askDepthQuoteRaw).toBe(146_365_000n); // 1825 x 0.0802
    expect(res.sample.venue).toBe('HASHKEY_GLOBAL');
    expect(r.feed.last).toBe(res.sample);
    expect(r.feed.failures).toBe(0);
  });

  it('keeps previous and last in step, including when the book did not change', async () => {
    const r = rig([{ body: [row({ t: T0 - 5_000 })] }, { body: [row({ t: T0 - 5_000 })] }, { body: [row({ t: T0 + 4_000 })] }]);
    const a = await r.feed.next();
    r.advance(5_000);
    const b = await r.feed.next();
    r.advance(5_000);
    const c = await r.feed.next();
    if (!a.ok || !b.ok || !c.ok) throw Error('expected three successes');
    expect(b.previous).toBe(a.sample);
    expect(c.previous).toBe(b.sample);
    expect(r.feed.last).toBe(c.sample);
    expect(c.sample.bookAgeMs).toBe(6_000);
  });
});

describe('ExchangeFeed back-off', () => {
  it('429 backs off exponentially, never fetches inside the window, and caps', async () => {
    const r = rig([{ status: 429 }]);
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await r.feed.next();
      expect(res).toMatchObject({ ok: false, reason: 'EXCHANGE_RATE_LIMITED', detail: 'EXCHANGE_HTTP_429' });
      if (res.ok || res.retryAtMs === null) throw Error('expected a back-off');
      delays.push(res.retryAtMs - r.clock());
      // Inside the window: refused without a fetch.
      const calls = r.calls();
      r.advance(1);
      const inside = await r.feed.next();
      expect(inside).toMatchObject({ ok: false, reason: 'EXCHANGE_BACKING_OFF', retryAtMs: res.retryAtMs });
      expect(r.calls()).toBe(calls);
      r.set(res.retryAtMs);
    }
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 40_000, 40_000]);
    expect(r.feed.failures).toBe(6);
  });

  it('resumes fetching exactly at retryAtMs', async () => {
    const r = rig([{ status: 429 }, {}]);
    const first = await r.feed.next();
    if (first.ok || first.retryAtMs === null) throw Error('expected a back-off');
    r.set(first.retryAtMs - 1);
    expect((await r.feed.next()).ok).toBe(false);
    expect(r.calls()).toBe(1);
    r.set(first.retryAtMs);
    expect((await r.feed.next()).ok).toBe(true);
    expect(r.calls()).toBe(2);
  });

  it('418 goes straight to the maximum back-off', async () => {
    const r = rig([{ status: 418 }]);
    const res = await r.feed.next();
    expect(res).toEqual({ ok: false, reason: 'EXCHANGE_BLOCKED', detail: 'EXCHANGE_HTTP_418', retryAtMs: T0 + 40_000 });
    expect(r.feed.failures).toBe(1);
  });

  it('other errors report the code, and back off only from the third in a row', async () => {
    const r = rig([err('EXCHANGE_TIMEOUT'), { status: 500 }, err('EXCHANGE_BAD_PAYLOAD')]);
    const one = await r.feed.next();
    expect(one).toEqual({ ok: false, reason: 'EXCHANGE_ERROR', detail: 'EXCHANGE_TIMEOUT', retryAtMs: null });
    const two = await r.feed.next();
    expect(two).toEqual({ ok: false, reason: 'EXCHANGE_ERROR', detail: 'EXCHANGE_HTTP_500', retryAtMs: null });
    const three = await r.feed.next();
    // third failure: 5_000 * 2^(3-1) = 20_000
    expect(three).toEqual({ ok: false, reason: 'EXCHANGE_ERROR', detail: 'EXCHANGE_BAD_PAYLOAD', retryAtMs: T0 + 20_000 });
    expect(r.calls()).toBe(3);
    expect((await r.feed.next()).ok).toBe(false);
    expect(r.calls()).toBe(3);
  });

  it('a crossed book counts as a plain error', async () => {
    const r = rig([{ body: [row({ b: '0.0810' })] }]);
    expect(await r.feed.next()).toMatchObject({ ok: false, reason: 'EXCHANGE_ERROR', detail: 'EXCHANGE_BOOK_CROSSED' });
    expect(r.feed.failures).toBe(1);
  });

  it('a success resets the failure count and the schedule', async () => {
    const r = rig([{ status: 429 }, { status: 429 }, {}, { status: 429 }]);
    const a = await r.feed.next();
    if (a.ok || a.retryAtMs === null) throw Error('x');
    r.set(a.retryAtMs);
    const b = await r.feed.next();
    if (b.ok || b.retryAtMs === null) throw Error('x');
    expect(b.retryAtMs - r.clock()).toBe(10_000);
    r.set(b.retryAtMs);
    expect((await r.feed.next()).ok).toBe(true);
    expect(r.feed.failures).toBe(0);
    const d = await r.feed.next();
    if (d.ok || d.retryAtMs === null) throw Error('x');
    expect(d.retryAtMs - r.clock()).toBe(5_000); // back to the base delay
  });
});

describe('ExchangeFeed staleness', () => {
  it('refuses a book stamped more than 2 s ahead of our clock, and accepts exactly 2 s', async () => {
    const r = rig([{ body: [row({ t: T0 + 2_001 })] }, { body: [row({ t: T0 + 2_000 })] }]);
    expect(await r.feed.next()).toMatchObject({ ok: false, reason: 'EXCHANGE_BOOK_FUTURE', retryAtMs: null });
    expect(r.feed.last).toBeNull();
    const ok = await r.feed.next();
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.sample.bookAgeMs).toBe(-2_000);
  });

  it('refuses a book older than maxBookAgeMs, and accepts exactly the limit', async () => {
    const r = rig([{ body: [row({ t: T0 - 60_001 })] }, { body: [row({ t: T0 - 60_000 })] }]);
    expect(await r.feed.next()).toMatchObject({ ok: false, reason: 'EXCHANGE_BOOK_STALE', retryAtMs: null });
    expect((await r.feed.next()).ok).toBe(true);
  });

  it('refuses a book change time that went backwards and keeps the last good sample', async () => {
    const r = rig([{ body: [row({ t: T0 - 1_000 })] }, { body: [row({ t: T0 - 3_000 })] }, { body: [row({ t: T0 - 1_000 })] }]);
    const good = await r.feed.next();
    if (!good.ok) throw Error('expected success');
    r.advance(1_000);
    expect(await r.feed.next()).toMatchObject({ ok: false, reason: 'EXCHANGE_BOOK_BACKWARDS', retryAtMs: null });
    expect(r.feed.last).toBe(good.sample);
    // equal is not backwards
    const again = await r.feed.next();
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.previous).toBe(good.sample);
  });

  it('none of the three refusals starts a back-off, and the next call fetches again', async () => {
    const r = rig([
      { body: [row({ t: T0 + 5_000 })] },
      { body: [row({ t: T0 - 90_000 })] },
      { body: [row({ t: T0 - 1_000 })] },
    ]);
    expect((await r.feed.next()).ok).toBe(false);
    expect((await r.feed.next()).ok).toBe(false);
    expect(r.calls()).toBe(2);
    expect((await r.feed.next()).ok).toBe(true);
    expect(r.calls()).toBe(3);
  });

  it('a stale book does not replace last or previous', async () => {
    const r = rig([{ body: [row({ t: T0 - 1_000 })] }, { body: [row({ t: T0 - 1_000 })] }]);
    const good = await r.feed.next();
    if (!good.ok) throw Error('expected success');
    r.advance(120_000);
    expect(await r.feed.next()).toMatchObject({ ok: false, reason: 'EXCHANGE_BOOK_STALE' });
    expect(r.feed.last).toBe(good.sample);
  });
});
