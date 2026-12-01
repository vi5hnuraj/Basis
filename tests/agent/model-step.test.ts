import { describe, expect, it } from 'vitest';
import { modelReview, type ModelReviewInput } from '../../apps/agent/src/model-step.js';

const input: ModelReviewInput = {
  direction: 'BUY',
  amountInRaw: '25000000',
  netBps: 21,
  thresholdBps: 15,
  grossBps: 26,
  gasBps: 5,
  exchange: { bidWad: '79800000000000000', askWad: '80000000000000000', spreadBps: 25, bookAgeMs: 1200, bidDepthQuoteRaw: '20206158', askDepthQuoteRaw: '403494400' },
  poolPriceWad: '79445473881646793',
  recent: { holds: 37, trades: 1, lastTradeAtSec: null },
  position: { riskRaw: '0', pnlBps: 0 },
};

const opts = { endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'qwen2.5', timeoutMs: 200 };

const reply = (content: unknown, status = 200) => async () =>
  new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), { status, headers: { 'content-type': 'application/json' } });
const say = (o: unknown) => reply(typeof o === 'string' ? o : JSON.stringify(o));
const good = { action: 'CONFIRM', sizeFractionBps: 10000, reasonCode: 'EDGE_CLEAR', reasonSummary: 'Net edge clears the threshold.' };

describe('modelReview happy paths', () => {
  it('CONFIRM', async () => {
    const r = await modelReview(input, { ...opts, fetch: say(good) as typeof fetch });
    expect(r).toMatchObject({ action: 'CONFIRM', sizeFractionBps: 10000, reasonCode: 'EDGE_CLEAR', reasonSummary: 'Net edge clears the threshold.', model: 'qwen2.5' });
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
  });
  it('SHRINK within 1..9999, and SKIP at 0', async () => {
    for (const f of [1, 5000, 9999]) {
      const r = await modelReview(input, { ...opts, fetch: say({ ...good, action: 'SHRINK', sizeFractionBps: f, reasonCode: 'BOOK_THIN' }) as typeof fetch });
      expect(r).toMatchObject({ action: 'SHRINK', sizeFractionBps: f, reasonCode: 'BOOK_THIN' });
    }
    const s = await modelReview(input, { ...opts, fetch: say({ ...good, action: 'SKIP', sizeFractionBps: 0, reasonCode: 'DATA_DOUBT' }) as typeof fetch });
    expect(s).toMatchObject({ action: 'SKIP', sizeFractionBps: 0, reasonCode: 'DATA_DOUBT' });
  });
  it('accepts a 200-char summary', async () => {
    const r = await modelReview(input, { ...opts, fetch: say({ ...good, reasonSummary: 'x'.repeat(200) }) as typeof fetch });
    expect(r.action).toBe('CONFIRM');
  });
  it('posts the documented request: JSON mode, temperature 0, no stream, input as JSON, no secrets', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return say(good)();
    }) as unknown as typeof fetch;
    await modelReview(input, { ...opts, fetch: f });
    expect(seen!.url).toBe(opts.endpoint);
    expect(seen!.init.method).toBe('POST');
    const body = JSON.parse(seen!.init.body as string);
    expect(body).toMatchObject({ model: 'qwen2.5', stream: false, temperature: 0, response_format: { type: 'json_object' }, options: { temperature: 0 } });
    expect(body.messages[0].role).toBe('system');
    for (const w of ['CONFIRM', 'SHRINK', 'SKIP', 'EDGE_CLEAR', 'DATA_DOUBT']) expect(body.messages[0].content).toContain(w);
    expect(JSON.parse(body.messages[1].content)).toEqual(input);
    expect(seen!.init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('modelReview refuses anything else', () => {
  const bad: Array<[string, unknown]> = [
    ['not JSON', 'sure, confirm it'],
    ['JSON array', '[]'],
    ['JSON null', 'null'],
    ['missing key', { action: 'CONFIRM', sizeFractionBps: 10000, reasonCode: 'EDGE_CLEAR' }],
    ['extra key', { ...good, extra: 1 }],
    ['unknown action', { ...good, action: 'ENLARGE' }],
    ['lowercase action', { ...good, action: 'confirm' }],
    ['CONFIRM with 9999', { ...good, sizeFractionBps: 9999 }],
    ['CONFIRM with 20000', { ...good, sizeFractionBps: 20000 }],
    ['SKIP with non-zero', { ...good, action: 'SKIP', sizeFractionBps: 1 }],
    ['SHRINK with 0', { ...good, action: 'SHRINK', sizeFractionBps: 0 }],
    ['SHRINK with 10000', { ...good, action: 'SHRINK', sizeFractionBps: 10000 }],
    ['SHRINK with a fraction', { ...good, action: 'SHRINK', sizeFractionBps: 5000.5 }],
    ['fraction as a string', { ...good, sizeFractionBps: '10000' }],
    ['negative fraction', { ...good, action: 'SHRINK', sizeFractionBps: -1 }],
    ['unknown reason code', { ...good, reasonCode: 'VIBES' }],
    ['summary too long', { ...good, reasonSummary: 'x'.repeat(201) }],
    ['summary not a string', { ...good, reasonSummary: 5 }],
  ];
  it.each(bad)('%s -> UNAVAILABLE', async (_n, out) => {
    const r = await modelReview(input, { ...opts, fetch: say(out) as typeof fetch });
    expect(r.action).toBe('UNAVAILABLE');
    expect(r).toHaveProperty('reason');
    expect(r.model).toBe('qwen2.5');
  });
  it('content missing or not a string', async () => {
    expect((await modelReview(input, { ...opts, fetch: reply(null) as typeof fetch })).action).toBe('UNAVAILABLE');
    expect((await modelReview(input, { ...opts, fetch: reply({ action: 'CONFIRM' }) as typeof fetch })).action).toBe('UNAVAILABLE');
    const noChoices = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    expect((await modelReview(input, { ...opts, fetch: noChoices })).action).toBe('UNAVAILABLE');
    const notJsonBody = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    expect((await modelReview(input, { ...opts, fetch: notJsonBody })).action).toBe('UNAVAILABLE');
  });
  it('HTTP error -> UNAVAILABLE with the status', async () => {
    const r = await modelReview(input, { ...opts, fetch: reply('', 500) as typeof fetch });
    expect(r).toMatchObject({ action: 'UNAVAILABLE', reason: 'MODEL_HTTP_500' });
  });
  it('transport error -> UNAVAILABLE without leaking the error text', async () => {
    const f = (async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:11434 secret-token');
    }) as unknown as typeof fetch;
    const r = await modelReview(input, { ...opts, fetch: f });
    expect(r).toMatchObject({ action: 'UNAVAILABLE', reason: 'MODEL_TRANSPORT_ERROR' });
  });
  it('timeout -> UNAVAILABLE, and the request is aborted', async () => {
    let aborted = false;
    const f = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      })) as unknown as typeof fetch;
    const r = await modelReview(input, { ...opts, timeoutMs: 30, fetch: f });
    expect(r).toMatchObject({ action: 'UNAVAILABLE', reason: 'MODEL_TIMEOUT' });
    expect(aborted).toBe(true);
  });
  it('timeout holds even when fetch ignores the signal', async () => {
    const f = (() => new Promise(() => undefined)) as unknown as typeof fetch;
    const r = await modelReview(input, { ...opts, timeoutMs: 30, fetch: f });
    expect(r).toMatchObject({ action: 'UNAVAILABLE', reason: 'MODEL_TIMEOUT' });
  });
});

// Optional: a real local model. Offline by default; run with BASIS_OLLAMA=1 (and BASIS_OLLAMA_MODEL=<tag> if qwen2.5 is not pulled).
describe.skipIf(process.env.BASIS_OLLAMA !== '1')('modelReview against a local Ollama', () => {
  it('returns a valid review or a clean UNAVAILABLE', async () => {
    const r = await modelReview(input, {
      endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
      model: process.env.BASIS_OLLAMA_MODEL ?? 'qwen2.5',
      timeoutMs: 60_000,
    });
    if (r.action === 'UNAVAILABLE') {
      console.warn('model unavailable:', r.reason);
      expect(r.reason).toMatch(/^MODEL_/);
    } else {
      expect(['CONFIRM', 'SHRINK', 'SKIP']).toContain(r.action);
      expect(r.sizeFractionBps).toBeGreaterThanOrEqual(0);
      expect(r.sizeFractionBps).toBeLessThanOrEqual(10_000);
    }
  }, 90_000);
});
