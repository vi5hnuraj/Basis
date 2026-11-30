import { useEffect, useRef, useState } from 'react';
import { request } from '../api';
import type { Auth, State } from '../types';

/**
 * Server session state, polling and the one-mutation-at-a-time guard.
 * The request-generation counter makes a stale poll response lose against any newer request.
 */
export function useSession(initialState: State | null = null) {
  const [state, setState] = useState<State | null>(initialState);
  const [auth, setAuth] = useState<Auth | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const busyRef = useRef(false);
  const requestGeneration = useRef(0);
  const endpoint = auth ? `/api/simulations/${encodeURIComponent(auth.id)}` : '/api/demo';

  const refresh = async () => {
    const generation = ++requestGeneration.current;
    const next = await request<State>(endpoint, { token: auth?.token });
    if (generation === requestGeneration.current) setState(next);
    return next;
  };

  useEffect(() => {
    let live = true;
    const load = async (initial = false) => {
      if (!initial && busyRef.current) return;
      const generation = ++requestGeneration.current;
      try {
        const data = await request<State>(endpoint, { token: auth?.token });
        if (live && generation === requestGeneration.current) {
          setState(data);
          if (initial) setError(null);
        }
      } catch (e) {
        if (live && generation === requestGeneration.current) setError(e instanceof Error ? e.message : 'Session connection failed.');
      }
    };
    void load(true);
    const timer = auth ? setInterval(() => void load(), 2500) : undefined;
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [endpoint, auth?.token]);

  async function act(fn: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    requestGeneration.current++;
    setBusy(true);
    setError(null);
    setNotice('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed. No result is confirmed.');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return { state, setState, auth, setAuth, busy, error, notice, setNotice, endpoint, refresh, act };
}
