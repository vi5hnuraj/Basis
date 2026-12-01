import { useCallback, useEffect, useRef, useState } from 'react';
import { liveDataMode, type LiveEnvelope, type LiveState } from '../../../../packages/shared/src/live';
import type { Quality } from '../../../../packages/shared/src/index';
import { request } from '../api';

export const LIVE_POLL_MS = 2500;

/** What the live pages render. Components take this (or slices of it), so they can be rendered without a network. */
export interface LiveView {
  /** The latest state the browser holds. Null before the first answer, or when the server has none. */
  state: LiveState | null;
  envelope: LiveEnvelope | null;
  /** The envelope's own quality. 'unavailable' when nothing could be read; never a guess. */
  quality: Quality | null;
  /** The last request error. It clears on the next success; the previous state stays on screen, labelled by its age. */
  error: string | null;
  /** True only for the fixture view (`#/?fixture=1`): sample data, never to be shown as live. */
  sample: boolean;
  /** Wall clock, refreshed every second, so ages keep counting between polls. */
  nowMs: number;
  /** When the browser last received an answer from the server. */
  receivedAtMs: number | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

/** The envelope used for the sample view. Its source says 'synthetic' so nothing downstream mistakes it for a reading. */
export function sampleEnvelope(state: LiveState): LiveEnvelope {
  return {
    dataMode: liveDataMode(state.mode),
    chainId: 177,
    buildSha: 'sample',
    account: null,
    sessionId: null,
    policyVersion: state.limits?.policyVersion ?? null,
    observedAt: new Date(state.updatedAtMs).toISOString(),
    blockNumber: state.market.pool?.blockNumber ?? null,
    blockHash: state.market.pool?.blockHash ?? null,
    source: 'synthetic',
    quality: 'fresh',
    data: state,
  };
}

/** A LiveView from a fixed state, for tests and previews. Pass `overrides` to change any field. */
export function liveViewOf(state: LiveState | null, overrides: Partial<LiveView> = {}): LiveView {
  const envelope = state ? sampleEnvelope(state) : null;
  return {
    state,
    envelope,
    quality: envelope?.quality ?? null,
    error: null,
    sample: true,
    nowMs: state ? state.updatedAtMs + 3000 : Date.now(),
    receivedAtMs: state ? state.updatedAtMs + 1000 : null,
    loading: false,
    refresh: async () => {},
    ...overrides,
  };
}

/**
 * Polls GET /api/live every 2.5 s. A newer request always wins over an older answer (the same generation guard as
 * useSession), and a failed request keeps the last state on screen with the error beside it, so age and quality
 * tell the truth instead of the page going blank or showing invented numbers.
 */
export function useLive(options: { fixture?: boolean; pollMs?: number } = {}): LiveView {
  const { fixture = false, pollMs = LIVE_POLL_MS } = options;
  const [envelope, setEnvelope] = useState<LiveEnvelope | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [receivedAtMs, setReceivedAtMs] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const generation = useRef(0);
  const loadRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    let live = true;
    const load = async () => {
      const mine = ++generation.current;
      try {
        let next: LiveEnvelope;
        if (fixture) {
          const sample = (await import('../../../../tests/fixtures/live-state.sample.json')).default as unknown as LiveState;
          next = sampleEnvelope(sample);
        } else {
          next = await request<LiveEnvelope>('/api/live');
        }
        if (live && mine === generation.current) {
          setEnvelope(next);
          setError(null);
          setReceivedAtMs(Date.now());
          setLoading(false);
        }
      } catch (e) {
        if (live && mine === generation.current) {
          setError(e instanceof Error ? e.message : 'The live data request failed.');
          setLoading(false);
        }
      }
    };
    loadRef.current = load;
    void load();
    const timer = fixture ? undefined : setInterval(() => void load(), pollMs);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [fixture, pollMs]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const refresh = useCallback(() => loadRef.current(), []);
  return {
    state: envelope?.data ?? null,
    envelope,
    quality: envelope?.quality ?? null,
    error,
    sample: fixture,
    nowMs,
    receivedAtMs,
    loading,
    refresh,
  };
}
