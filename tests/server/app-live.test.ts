import { describe, expect, it } from 'vitest';
import { createApp } from '../../apps/server/app.js';
import sample from '../fixtures/live-state.sample.json';
import type { LiveEnvelope, LiveSource, LiveState } from '../../packages/shared/src/live.js';

const state = sample as unknown as LiveState;

function fakeSource(onClose: () => void): LiveSource & { close(): void } {
  const envelope: LiveEnvelope = {
    dataMode: 'MAINNET_READONLY',
    chainId: 177,
    buildSha: 'test',
    account: null,
    sessionId: null,
    policyVersion: '1',
    observedAt: new Date(state.updatedAtMs).toISOString(),
    blockNumber: state.market.pool?.blockNumber ?? null,
    blockHash: state.market.pool?.blockHash ?? null,
    source: 'rpc',
    quality: 'fresh',
    data: state,
  };
  return {
    current: async () => envelope,
    decisions: async (limit) => state.recentDecisions.slice(0, limit),
    evidenceText: async () => null,
    overlay: async () => null,
    writeOverlay: async () => {},
    close: onClose,
  };
}

describe('createApp with a live source', () => {
  it('serves the live routes and closes the source with the app', async () => {
    let closed = false;
    const app = createApp({ live: fakeSource(() => (closed = true)) });
    const live = await app.inject({ method: 'GET', url: '/api/live' });
    expect(live.statusCode).toBe(200);
    expect(live.json().data.mode).toBe('PAPER_VIRTUAL');
    const decisions = await app.inject({ method: 'GET', url: '/api/live/decisions?limit=2' });
    expect(decisions.json().decisions).toHaveLength(2);
    const evidence = await app.inject({ method: 'GET', url: '/api/live/evidence' });
    expect(evidence.statusCode).toBe(404);
    await app.close();
    expect(closed).toBe(true);
  });

  it('mounts the chat next to the live routes and answers without a model', async () => {
    const app = createApp({ live: fakeSource(() => {}), chat: { model: null, allowWrites: false } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { origin: 'http://localhost:3100', 'content-type': 'application/json' },
      payload: { messages: [{ role: 'user', content: "What's my position?" }] },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.fallback).toBe(true);
    expect(body.model).toBeNull();
    expect(typeof body.reply).toBe('string');
    const confirm = await app.inject({ method: 'POST', url: '/api/live/actions/nope/confirm', headers: { origin: 'http://localhost:3100', 'content-type': 'application/json' }, payload: {} });
    expect(confirm.statusCode).toBe(403);
    await app.close();
  });

  it('has no live routes without a source', async () => {
    const app = createApp();
    const res = await app.inject({ method: 'GET', url: '/api/live' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
