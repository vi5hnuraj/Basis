import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultLiveDir, type ObserverDeps, type ObserverSample } from '../../apps/server/live-source.js';
import { registerLiveRoutes } from '../../apps/server/live-routes.js';
import type { LiveState, Overlay } from '../../packages/shared/src/live.js';

const sample: LiveState = JSON.parse(readFileSync(path.resolve('tests/fixtures/live-state.sample.json'), 'utf8'));
const NOW = 1_800_000_000_000;

const fakeSample = (): ObserverSample => ({
  exchange: sample.market.exchange!,
  pool: sample.market.pool!,
  gasPriceWei: '500000000000',
  buyOutRaw: '312000000000000000000',
  sellBackRaw: '24800000',
});

function fakeObserver(extra: Partial<ObserverDeps> = {}) {
  const calls = { n: 0 };
  const deps: ObserverDeps = {
    sample: async () => {
      calls.n++;
      return fakeSample();
    },
    intervalMs: 5,
    activeWindowMs: 120_000,
    ...extra,
  };
  return { deps, calls };
}

let dir: string;
const sources: { close(): void }[] = [];
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'basis-live-'));
});
afterEach(async () => {
  for (const s of sources.splice(0)) s.close();
  await rm(dir, { recursive: true, force: true });
});

const writeState = (over: Partial<LiveState> = {}) => writeFile(path.join(dir, 'state.json'), JSON.stringify({ ...sample, ...over }));

async function build(opts: { observer?: ObserverDeps | null; now?: () => number } = {}) {
  const { createLiveSource: make } = await import('../../apps/server/live-source.js');
  const source = make({ dir, observer: opts.observer ?? null, now: opts.now ?? (() => NOW) });
  sources.push(source);
  const app = Fastify({ logger: false });
  await registerLiveRoutes(app, source);
  return { app, source };
}

describe('live source and routes', () => {
  it('serves a fresh agent file with the right envelope', async () => {
    await writeState({ updatedAtMs: NOW - 5_000 });
    const { app } = await build();
    const body = (await app.inject('/api/live')).json();
    expect(body.quality).toBe('fresh');
    expect(body.dataMode).toBe('MAINNET_READONLY');
    expect(body.chainId).toBe(177);
    expect(body.source).toBe('rpc');
    expect(body.sessionId).toBeNull();
    expect(body.policyVersion).toBe('1');
    expect(body.observedAt).toBe(new Date(NOW - 5_000).toISOString());
    expect(body.blockNumber).toBe(sample.market.pool!.blockNumber);
    expect(body.blockHash).toBe(sample.market.pool!.blockHash);
    expect(body.account).toBeNull();
    expect(body.data.mode).toBe('PAPER_VIRTUAL');
  });

  it('stale file plus observer serves READ_ONLY from the observer', async () => {
    await writeState({ updatedAtMs: NOW - 120_000 });
    const { deps, calls } = fakeObserver();
    const { app } = await build({ observer: deps });
    const body = (await app.inject('/api/live')).json();
    expect(calls.n).toBe(1);
    expect(body.data.mode).toBe('READ_ONLY');
    expect(body.data.agent.state).toBe('OFFLINE');
    expect(body.source).toBe('quote');
    expect(body.quality).toBe('fresh');
    expect(body.data.recentDecisions).toEqual([]);
    expect(body.data.position).toBeNull();
    expect(body.data.limits).toBeNull();
    expect(body.data.market.gap).not.toBeNull();
    expect(body.data.edges.map((e: { direction: string }) => e.direction)).toEqual(['BUY', 'SELL']);
    expect(body.data.edges[0].thresholdBps).toBe(15);
    expect(body.data.edges[0].amountInRaw).toBe('25000000');
  });

  it('stale file without observer is returned as stale', async () => {
    await writeState({ updatedAtMs: NOW - 120_000 });
    const { app } = await build();
    const body = (await app.inject('/api/live')).json();
    expect(body.quality).toBe('stale');
    expect(body.data.mode).toBe('PAPER_VIRTUAL');
  });

  it('nothing at all is unavailable with an OFFLINE agent', async () => {
    const { app } = await build();
    const body = (await app.inject('/api/live')).json();
    expect(body.quality).toBe('unavailable');
    expect(body.data.agent.state).toBe('OFFLINE');
    expect(body.data.market.exchange).toBeNull();
    expect(body.data.recentDecisions).toEqual([]);
  });

  it('a malformed file counts as missing and says so', async () => {
    await writeFile(path.join(dir, 'state.json'), '{"schema": "basis-live-st');
    const { app } = await build();
    const body = (await app.inject('/api/live')).json();
    expect(body.quality).toBe('unavailable');
    expect(body.data.agent.lastError).toBe('STATE_FILE_MALFORMED');
    expect((await app.inject('/api/live/decisions')).json()).toEqual({ decisions: [] });
  });

  it('observer failure with no sample yields unavailable, never fake data', async () => {
    const { deps } = fakeObserver({
      sample: async () => {
        throw Error('EXCHANGE_UNAVAILABLE: down');
      },
    });
    const { app } = await build({ observer: deps });
    const body = (await app.inject('/api/live')).json();
    expect(body.quality).toBe('unavailable');
    expect(body.data.agent.lastError).toContain('EXCHANGE_UNAVAILABLE');
    expect(body.data.market.exchange).toBeNull();
  });

  it('the observer stays idle without requests', async () => {
    const { deps, calls } = fakeObserver();
    await build({ observer: deps });
    await new Promise((r) => setTimeout(r, 60));
    expect(calls.n).toBe(0);
  });

  it('the observer stays idle while the agent is fresh', async () => {
    await writeState({ updatedAtMs: NOW - 1_000 });
    const { deps, calls } = fakeObserver();
    const { app } = await build({ observer: deps });
    await app.inject('/api/live');
    await new Promise((r) => setTimeout(r, 60));
    await app.inject('/api/live');
    expect(calls.n).toBe(0);
  });

  it('the observer samples in the background after a request, then stops when requests stop', async () => {
    let t = NOW;
    const { deps, calls } = fakeObserver({ intervalMs: 5, activeWindowMs: 100 });
    const { app } = await build({ observer: deps, now: () => t });
    await app.inject('/api/live');
    expect(calls.n).toBe(1);
    t += 50;
    await new Promise((r) => setTimeout(r, 40));
    expect(calls.n).toBeGreaterThan(1);
    t += 1_000; // request window has passed
    await new Promise((r) => setTimeout(r, 30));
    const settled = calls.n;
    await new Promise((r) => setTimeout(r, 40));
    expect(calls.n).toBe(settled);
  });

  it('decisions honour the limit and validate it', async () => {
    await writeState({ updatedAtMs: NOW });
    const { app } = await build();
    expect((await app.inject('/api/live/decisions')).json().decisions.length).toBe(Math.min(50, sample.recentDecisions.length));
    expect((await app.inject('/api/live/decisions?limit=1')).json().decisions).toEqual([sample.recentDecisions[0]]);
    for (const bad of ['0', '201', 'abc', '-1', '1.5', '']) {
      const r = await app.inject(`/api/live/decisions?limit=${bad}`);
      expect(r.statusCode, bad).toBe(400);
      expect(r.json()).toMatchObject({ code: 'INVALID_LIMIT', retryable: false });
    }
    expect((await app.inject('/api/live/decisions?limit=200')).statusCode).toBe(200);
  });

  it('evidence is text/plain, no-store, and 404 when absent', async () => {
    const { app } = await build();
    const missing = await app.inject('/api/live/evidence');
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe('NOT_FOUND');
    const text = '{"seq":0}\n{"seq":1}\n';
    await writeFile(path.join(dir, 'evidence.jsonl'), text);
    const ok = await app.inject('/api/live/evidence');
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toContain('text/plain');
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body).toBe(text);
  });

  it('overlay round trips and starts empty', async () => {
    const { source } = await build();
    expect(await source.overlay()).toBeNull();
    const next: Overlay = { policyVersion: '1', preset: 'CONSERVATIVE', cooldownSec: 900, paused: true, updatedAtMs: NOW, source: 'console' };
    await source.writeOverlay(next);
    expect(await source.overlay()).toEqual(next);
    await source.writeOverlay({ ...next, paused: false });
    expect((await source.overlay())?.paused).toBe(false);
  });
  it('a timestamp more than 5 s in the future is not fresh', async () => {
    await writeState({ updatedAtMs: NOW + 6_000 });
    const { app } = await build();
    expect((await app.inject('/api/live')).json().quality).toBe('stale');
    await writeState({ updatedAtMs: NOW + 4_000 });
    expect((await app.inject('/api/live')).json().quality).toBe('fresh');
  });

  it('a stale agent without observer is shown OFFLINE, never RUNNING', async () => {
    await writeState({ updatedAtMs: NOW - 120_000 });
    const { app } = await build();
    const body = (await app.inject('/api/live')).json();
    expect(sample.agent.state).toBe('RUNNING');
    expect(body.quality).toBe('stale');
    expect(body.data.agent.state).toBe('OFFLINE');
    expect(body.data.agent.lastError).toBe('STATE_STALE: last update 120 s ago');
    expect(body.data.market).toEqual(sample.market);
  });

  it('an old observer sample turns stale', async () => {
    let t = NOW;
    const { deps } = fakeObserver({ intervalMs: 1_000_000 });
    const { app } = await build({ observer: deps, now: () => t });
    expect((await app.inject('/api/live')).json().quality).toBe('fresh');
    t += 3_000_001;
    expect((await app.inject('/api/live')).json().quality).toBe('stale');
  });

  it('a plausible but broken file counts as malformed', async () => {
    const broken = { ...sample, updatedAtMs: NOW, counters: { ticks: 1 } };
    await writeFile(path.join(dir, 'state.json'), JSON.stringify(broken));
    const { app } = await build();
    const body = (await app.inject('/api/live')).json();
    expect(body.quality).toBe('unavailable');
    expect(body.data.agent.lastError).toBe('STATE_FILE_MALFORMED');
  });

  it('overlay(): missing is null, corrupt or wrong-shaped throws OVERLAY_INVALID without contents', async () => {
    const { source } = await build();
    expect(await source.overlay()).toBeNull();
    await writeFile(path.join(dir, 'overlay.json'), '{"secret-ish": tru');
    await expect(source.overlay()).rejects.toThrow('OVERLAY_INVALID: not valid JSON');
    await writeFile(path.join(dir, 'overlay.json'), '{"preset":"BALANCED"}');
    await expect(source.overlay()).rejects.toThrow('OVERLAY_INVALID: wrong shape');
    await expect(source.overlay()).rejects.not.toThrow(/BALANCED/);
  });

  it('defaultLiveDir honours BASIS_LIVE_DIR and defaults to data/live under the repo', () => {
    expect(defaultLiveDir({ BASIS_LIVE_DIR: path.join(tmpdir(), 'x-live') })).toBe(path.resolve(tmpdir(), 'x-live'));
    expect(defaultLiveDir({})).toBe(path.resolve('data/live'));
  });
});
