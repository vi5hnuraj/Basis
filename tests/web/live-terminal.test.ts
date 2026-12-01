import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import sample from '../fixtures/live-state.sample.json';
import type { LiveState } from '../../packages/shared/src/live';
import { GapTerminal } from '../../apps/web/src/components/live/GapTerminal';
import { liveViewOf, sampleEnvelope } from '../../apps/web/src/hooks/useLive';
import { parseHash, Root } from '../../apps/web/src/Root';

const state = sample as unknown as LiveState;
const render = (live: ReturnType<typeof liveViewOf>) => renderToStaticMarkup(React.createElement(GapTerminal, { live }));

describe('hash routes', () => {
  it('opens the terminal by default and knows the other two pages', () => {
    expect(parseHash('')).toEqual({ route: 'terminal', fixture: false });
    expect(parseHash('#/')).toEqual({ route: 'terminal', fixture: false });
    expect(parseHash('#/verify')).toEqual({ route: 'verify', fixture: false });
    expect(parseHash('#/verify/')).toEqual({ route: 'verify', fixture: false });
    expect(parseHash('#/sandbox')).toEqual({ route: 'sandbox', fixture: false });
    expect(parseHash('#/nothing-here')).toEqual({ route: 'terminal', fixture: false });
  });
  it('treats the fixture view as an explicit switch', () => {
    expect(parseHash('#/?fixture=1')).toEqual({ route: 'terminal', fixture: true });
    expect(parseHash('#/?fixture=0').fixture).toBe(false);
    expect(parseHash('#/verify?fixture=1')).toEqual({ route: 'verify', fixture: true });
  });
  it('renders the sandbox console, the terminal and the Verify page from the hash', () => {
    const sandbox = renderToStaticMarkup(React.createElement(Root, { initialHash: '#/sandbox' }));
    expect(sandbox).toContain('BASIS sandbox');
    expect(sandbox).not.toContain('gt-root');
    const terminal = renderToStaticMarkup(React.createElement(Root, { initialHash: '#/' }));
    expect(terminal).toContain('gt-root');
    expect(terminal).toContain('Loading the terminal');
    const verify = renderToStaticMarkup(React.createElement(Root, { initialHash: '#/verify' }));
    expect(verify).toContain('Verify the evidence log');
  });
});

describe('the sample envelope', () => {
  it('is marked synthetic so nothing downstream takes it for a reading', () => {
    const envelope = sampleEnvelope(state);
    expect(envelope.source).toBe('synthetic');
    expect(envelope.dataMode).toBe('MAINNET_READONLY');
    expect(envelope.data).toBe(state);
    expect(envelope.blockNumber).toBe('30870512');
  });
});

describe('the terminal with the sample state', () => {
  const html = render(liveViewOf(state));
  it('labels the data as sample and the mode as paper', () => {
    expect(html).toContain('SAMPLE DATA');
    expect(html).toContain('PAPER · VIRTUAL SESSION');
    expect(html).toContain('RUNNING');
    expect(html).toContain('VIRTUAL');
  });
  it('always says the position is unhedged and never calls paper live', () => {
    expect(html).toContain('UNHEDGED');
    expect(html).not.toMatch(/LIVE/);
    expect(html).not.toContain('$');
  });
  it('shows the edge meter text, the tape, the limits, the evidence and the chat', () => {
    expect(html).toContain('net +8 bps, needs 15 · HOLD');
    expect(html).toContain('Decision tape');
    expect(html).toContain('Limits');
    expect(html).toContain('Evidence');
    expect(html).toContain('Chat with the agent');
    expect(html).toContain('href="#/verify"');
  });
});

describe('the terminal in other states', () => {
  it('says LIVE MAINNET only for a live agent reading real data', () => {
    const live = { ...state, mode: 'LIVE' as const, guard: '0x1111111111111111111111111111111111111111' };
    const html = render(liveViewOf(live, { sample: false }));
    expect(html).toContain('LIVE MAINNET');
    expect(html).not.toContain('SAMPLE DATA');
    expect(html).toContain('https://hashkey.blockscout.com/address/0x1111111111111111111111111111111111111111');
  });
  it('labels data that stopped arriving as stale and says it is not current', () => {
    const html = render(liveViewOf(state, { sample: false, quality: 'stale', nowMs: state.updatedAtMs + 120_000 }));
    expect(html).toContain('STALE');
    expect(html).toContain('not what is happening now');
    expect(html).not.toContain('SAMPLE DATA');
  });
  it('shows no numbers at all when there is no data', () => {
    const html = render(liveViewOf(null, { sample: false, loading: false, error: 'The server did not answer.' }));
    expect(html).toContain('NO DATA');
    expect(html).toContain('Try again');
    expect(html).toContain('The server did not answer.');
    expect(html).not.toContain('Decision tape');
    expect(html).not.toContain('UNHEDGED');
  });
  it('shows a loading note before the first answer', () => {
    const html = render(liveViewOf(null, { sample: false, loading: true }));
    expect(html).toContain('Loading the terminal');
    expect(html).not.toContain('NO DATA');
  });
});
