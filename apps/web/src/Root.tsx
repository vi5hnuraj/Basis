import { useEffect, useState } from 'react';
import { App } from './App';
import { GapTerminal } from './components/live/GapTerminal';
import { VerifyPage } from './components/live/VerifyPage';
import { useLive } from './hooks/useLive';
import './live.css';

export type Route = 'terminal' | 'verify' | 'sandbox';

export interface ParsedHash {
  route: Route;
  /** `#/?fixture=1`: show the bundled sample state, labelled SAMPLE DATA. A development switch, never a default. */
  fixture: boolean;
}

/** `#/` and an empty hash are the terminal; `#/verify`; `#/sandbox` (the older console). Anything else is the terminal. */
export function parseHash(hash: string): ParsedHash {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const [path = '', query = ''] = raw.split('?');
  const params = new URLSearchParams(query);
  const clean = path.replace(/\/+$/, '');
  const route: Route = clean === '/verify' ? 'verify' : clean === '/sandbox' ? 'sandbox' : 'terminal';
  return { route, fixture: params.get('fixture') === '1' };
}

const TITLES: Record<Route, string | null> = {
  terminal: 'BASIS · Terminal',
  verify: 'BASIS · Verify',
  // The sandbox keeps the title the page was served with.
  sandbox: null,
};

/** The terminal and the Verify page share one polling hook; the sandbox does not poll the live routes at all. */
function LiveRoutes({ route, fixture }: { route: 'terminal' | 'verify'; fixture: boolean }) {
  const live = useLive({ fixture });
  return route === 'verify' ? <VerifyPage live={live} /> : <GapTerminal live={live} />;
}

export function Root({ initialHash }: { initialHash?: string }) {
  const [hash, setHash] = useState(() => initialHash ?? (typeof window === 'undefined' ? '' : window.location.hash));
  const { route, fixture } = parseHash(hash);

  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  useEffect(() => {
    const original = document.title;
    const title = TITLES[route];
    if (title) document.title = title;
    return () => {
      document.title = original;
    };
  }, [route]);

  if (route === 'sandbox') return <App />;
  return <LiveRoutes route={route} fixture={fixture} />;
}
