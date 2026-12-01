import { readFileSync } from 'node:fs';
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import sample from '../fixtures/live-state.sample.json';
import type { LiveDecision, LiveEdge, LiveMarket, LivePosition, LiveState } from '../../packages/shared/src/live';
import { EdgeMeter } from '../../apps/web/src/components/live/EdgeMeter';
import { GapTicker } from '../../apps/web/src/components/live/GapTicker';
import { LastDecision } from '../../apps/web/src/components/live/LastDecision';
import { LiveBar } from '../../apps/web/src/components/live/LiveBar';
import { PositionPnl } from '../../apps/web/src/components/live/PositionPnl';

const state = sample as unknown as LiveState;
const MINUS = '−';
const GUARD = '0x1111111111111111111111111111111111111111';
const POOL = '0x2222222222222222222222222222222222222222';
const EXPLORER = 'https://hashkey.blockscout.com';

type BarProps = Parameters<typeof LiveBar>[0];
const bar = (overrides: Partial<BarProps> = {}) =>
  renderToStaticMarkup(
    React.createElement(LiveBar, { state, quality: 'fresh', nowMs: state.updatedAtMs + 3000, sample: true, error: null, ...overrides }),
  );
const ticker = (market: LiveMarket) => renderToStaticMarkup(React.createElement(GapTicker, { market }));
const meter = (edge: LiveEdge | undefined, direction: 'BUY' | 'SELL') => renderToStaticMarkup(React.createElement(EdgeMeter, { edge, direction }));
const position = (value: LivePosition | null) => renderToStaticMarkup(React.createElement(PositionPnl, { position: value }));
const decision = (value: LiveDecision | null, nowMs = state.updatedAtMs + 3000) =>
  renderToStaticMarkup(React.createElement(LastDecision, { decision: value, explorer: EXPLORER, nowMs }));

const buy = state.edges.find((edge) => edge.direction === 'BUY')!;
const sell = state.edges.find((edge) => edge.direction === 'SELL')!;
const sampleMarket = state.market;
const samplePosition = state.position!;
const sampleDecision = state.lastDecision!;
const count = (html: string, text: string) => html.split(text).length - 1;

describe('LiveBar', () => {
  it('labels the paper sample as paper, as sample data and as frozen', () => {
    const html = bar();
    expect(html).toContain('BASIS');
    expect(html).toContain('AI trading agent · HSK Chain 177');
    expect(html).toContain('PAPER · VIRTUAL SESSION');
    expect(html).toContain('class="gt-chip gt-chip--warn gt-bar-mode"');
    expect(html).toContain('Real exchange and pool prices; virtual balances and a virtual session.');
    expect(html).toContain('RUNNING');
    expect(html).toContain('class="gt-chip gt-chip--good"');
    expect(html).toContain('<span class="gt-tag">SAMPLE DATA</span>');
    expect(html).toContain('sample · frozen');
    expect(html).not.toContain('FRESH');
    expect(html).not.toContain('connection problem');
  });

  it('links the block and says plainly which contracts are not there', () => {
    const html = bar();
    expect(html).toContain('30,870,512');
    expect(html).toContain('href="https://hashkey.blockscout.com/block/30870512"');
    expect(html).toContain('Guard not deployed');
    expect(html).toContain('Anchor not deployed');
    // The sample's pool is the zero address, which is "not set" and never a link.
    expect(html).toContain('Pool unavailable');
    expect(html).not.toContain('/address/');
    expect(html).toContain('href="#/verify"');
    expect(html).toContain('href="#/sandbox"');
  });

  it('shows the block as a dash when the pool was not read', () => {
    const html = bar({ state: { ...state, market: { ...state.market, pool: null } } });
    expect(html).toContain('Block —');
    expect(html).not.toContain('/block/');
  });

  it.each(['PAPER_ONCHAIN', 'PAPER_VIRTUAL', 'READ_ONLY', 'RECORDED'] as const)('never says LIVE for mode %s', (mode) => {
    expect(bar({ state: { ...state, mode }, sample: false })).not.toContain('LIVE');
    expect(bar({ state: { ...state, mode }, sample: true })).not.toContain('LIVE');
  });

  it('gives each non-live mode its own tone and its sentence', () => {
    expect(bar({ state: { ...state, mode: 'PAPER_ONCHAIN' } })).toContain('PAPER · ON-CHAIN GUARD');
    const readOnly = bar({ state: { ...state, mode: 'READ_ONLY' } });
    expect(readOnly).toContain('READ-ONLY MAINNET');
    expect(readOnly).toContain('class="gt-chip gt-chip--info gt-bar-mode"');
    expect(readOnly).toContain('Prices only. No agent is running.');
    const recorded = bar({ state: { ...state, mode: 'RECORDED' } });
    expect(recorded).toContain(`RECORDED ${new Date(state.updatedAtMs).toISOString().slice(0, 10)}`);
    expect(recorded).toContain('class="gt-chip gt-chip--dim gt-bar-mode"');
  });

  it('says LIVE MAINNET only for mode LIVE, and links the guard on the explorer', () => {
    const html = bar({ state: { ...state, mode: 'LIVE', guard: GUARD, pool: POOL }, sample: false });
    expect(html).toContain('LIVE MAINNET');
    expect(html).toContain('class="gt-chip gt-chip--accent gt-bar-mode"');
    expect(html).toContain('Real transactions on HSK Chain.');
    expect(html).toContain(`href="https://hashkey.blockscout.com/address/${GUARD}" target="_blank" rel="noopener noreferrer"`);
    expect(html).toContain(`href="https://hashkey.blockscout.com/address/${POOL}" target="_blank" rel="noopener noreferrer"`);
    expect(html).toContain('0x1111…1111');
    expect(html).toContain(`full address ${GUARD}`);
    expect(html).not.toContain('Guard not deployed');
    expect(html).toContain('Anchor not deployed');
    expect(html).not.toContain('SAMPLE DATA');
    expect(html).not.toContain('sample · frozen');
  });

  it('counts the age of real data and calls an old reading stale', () => {
    const fresh = bar({ sample: false });
    expect(fresh).toContain('FRESH · 3 s ago');
    expect(fresh).toContain('Data age: ');
    const quiet = bar({ sample: false, quality: 'fresh', nowMs: state.updatedAtMs + 120_000 });
    expect(quiet).toContain('STALE · 2 min ago');
    const stale = bar({ sample: false, quality: 'stale' });
    expect(stale).toContain('STALE');
    expect(stale).not.toContain('FRESH');
    const none = bar({ sample: false, quality: 'unavailable' });
    expect(none).toContain('NO DATA');
    expect(none).toContain('gt-chip--bad');
  });

  it('shows a connection problem beside the last state it holds', () => {
    const html = bar({ error: 'The server did not answer.' });
    expect(html).toContain('<span class="gt-chip gt-chip--warn">connection problem</span>');
    expect(html).toContain('PAPER · VIRTUAL SESSION');
  });

  it('shows an address the explorer link cannot be built from as text, not as "not deployed"', () => {
    const html = bar({ state: { ...state, guard: 'not-an-address-at-all' }, sample: false });
    expect(html).toContain('Guard');
    expect(html).not.toContain('Guard not deployed');
    expect(html).not.toContain('not-an-address-at-all');
    expect(html).not.toContain('/address/not-an');
  });

  it('shows only the brand, NO DATA and the links without a state', () => {
    const html = bar({ state: null, quality: null, sample: false, error: 'The server did not answer.' });
    expect(html).toContain('BASIS');
    expect(html).toContain('<span class="gt-chip gt-chip--bad">NO DATA</span>');
    expect(html).toContain('href="#/verify"');
    expect(html).toContain('href="#/sandbox"');
    for (const absent of ['PAPER', 'Block', 'Guard', 'Pool', 'SAMPLE DATA', 'AI trading agent']) expect(html).not.toContain(absent);
  });

  it('says it is loading, not that there is no data, before the first answer', () => {
    const html = bar({ state: null, quality: null, sample: false, error: null });
    expect(html).toContain('LOADING');
    expect(html).not.toContain('NO DATA');
    expect(html).toContain('href="#/verify"');
  });

  it('is a header with a labelled navigation', () => {
    const html = bar();
    expect(html.startsWith('<header class="gt-bar">')).toBe(true);
    expect(html).toContain('<nav class="gt-bar-nav" aria-label="Pages">');
  });
});

describe('GapTicker', () => {
  it('shows the book, the pool price and the raw gap, each under its source', () => {
    const html = ticker(sampleMarket);
    expect(html).toContain('aria-label="Prices"');
    expect(html).toContain('HashKey Global HSKUSDT');
    expect(html).toContain('HSKSwap pool WHSK/USDT');
    expect(html).toContain('Raw gap before costs');
    for (const shown of ['0.07980', '0.08000', '253.21 HSK', '5,043.68 HSK', 'depth 20.21 USDT', 'depth 403.49 USDT', '25 bps']) {
      expect(html).toContain(shown);
    }
    for (const shown of ['0.07945', '0.30%', '30,870,512']) expect(html).toContain(shown);
    expect(html).toContain('Before gas, fees and price impact. The edge meters include them.');
  });

  it('gives the favourable gap the good colour and the other one the dim colour, with the sign in the text', () => {
    const html = ticker(sampleMarket);
    expect(html).toContain('+44 bps');
    expect(html).toContain(`${MINUS}69 bps`);
    expect(html).toMatch(/class="[^"]*gt-good[^"]*">\+44 bps</);
    expect(html).toMatch(new RegExp(`class="[^"]*gt-dim[^"]*">${MINUS}69 bps<`));
    expect(html).not.toMatch(new RegExp(`gt-good[^>]*>${MINUS}69`));
  });

  it('has three labelled groups', () => {
    const html = ticker(sampleMarket);
    expect(count(html, 'role="group"')).toBe(3);
    for (const id of ['gt-ticker-exchange', 'gt-ticker-pool', 'gt-ticker-gap']) {
      expect(html).toContain(`aria-labelledby="${id}"`);
      expect(html).toContain(`id="${id}"`);
    }
  });

  it('says Unavailable for a missing exchange and shows none of its numbers', () => {
    const html = ticker({ ...sampleMarket, exchange: null });
    expect(count(html, 'Unavailable')).toBe(1);
    expect(html).not.toContain('0.07980');
    expect(html).not.toContain('253.21');
    expect(html).not.toContain('25 bps');
    expect(html).toContain('0.07945');
  });

  it('says Unavailable for a missing pool or gap, group by group', () => {
    const noPool = ticker({ ...sampleMarket, pool: null });
    expect(count(noPool, 'Unavailable')).toBe(1);
    expect(noPool).not.toContain('0.07945');
    expect(noPool).not.toContain('0.30%');
    expect(noPool).toContain('0.07980');
    const noGap = ticker({ ...sampleMarket, gap: null });
    expect(count(noGap, 'Unavailable')).toBe(1);
    expect(noGap).not.toContain('+44');
    expect(noGap).not.toContain('69 bps');
  });

  it('shows no number at all when the market is empty', () => {
    const html = ticker({ exchange: null, pool: null, gap: null, gasPriceWei: null });
    expect(count(html, 'Unavailable')).toBe(3);
    const text = html.replace(/<[^>]*>/g, ' ');
    expect(text).not.toMatch(/\d/);
  });
});

describe('EdgeMeter', () => {
  it('shows the BUY edge as the agent compared it, with the bar it has to clear', () => {
    const html = meter(buy, 'BUY');
    expect(html).toContain('BUY on the pool');
    expect(html).toContain('net +8 bps, needs 15 · HOLD');
    expect(html).toContain('role="meter"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="15"');
    expect(html).toContain('aria-valuenow="8"');
    expect(html).toContain('aria-valuetext="net +8 bps, needs 15 · HOLD"');
    expect(html).toContain('width:53.3%');
    expect(html).toContain('gt-edge-fill--near');
    expect(html).toContain('edge below minimum');
  });

  it('shows the cost stack, the size and what the pool pays against what the exchange implies for a BUY', () => {
    const html = meter(buy, 'BUY');
    expect(html).toContain(`gross +13 bps ${MINUS} gas 5 bps = net +8 bps`);
    expect(html).toContain('20.00 USDT');
    expect(html).toContain('Pool pays <span class="gt-num">250.97 WHSK</span>');
    expect(html).toContain('<span class="gt-num">250.63 WHSK</span>');
  });

  it('shows the SELL edge in the other units', () => {
    const html = meter(sell, 'SELL');
    expect(html).toContain('SELL on the pool');
    expect(html).toContain(`net ${MINUS}105 bps, needs 15 · HOLD`);
    expect(html).toContain('aria-valuenow="0"');
    expect(html).toContain('width:0%');
    expect(html).toContain('gt-edge-fill--hold');
    expect(html).toContain(`gross ${MINUS}100 bps ${MINUS} gas 5 bps = net ${MINUS}105 bps`);
    expect(html).toContain('313.72 WHSK');
    expect(html).toContain('<span class="gt-num">24.85 USDT</span>');
    expect(html).toContain('<span class="gt-num">25.10 USDT</span>');
  });

  it('fills the bar and clamps the reading at the threshold once the edge clears it', () => {
    const html = meter({ ...buy, netBps: 21, action: 'TRADE', reason: 'EDGE_CLEARS_THRESHOLD' }, 'BUY');
    expect(html).toContain('net +21 bps, needs 15 · TRADE');
    expect(html).toContain('aria-valuenow="15"');
    expect(html).toContain('width:100%');
    expect(html).toContain('gt-edge-fill--go');
    expect(html).toContain('gt-chip--good');
    expect(html).toContain('edge clears threshold');
  });

  it('keeps a held edge above the threshold amber, with the reason that held it', () => {
    const html = meter({ ...buy, netBps: 20, action: 'HOLD', reason: 'COOLDOWN' }, 'BUY');
    expect(html).toContain('net +20 bps, needs 15 · HOLD');
    expect(html).toContain('gt-edge-fill--near');
    expect(html).toContain('cooldown');
  });

  it('says it was not evaluated and shows no number when there is no edge', () => {
    const html = meter(undefined, 'BUY');
    expect(html).toContain('BUY on the pool');
    expect(html).toContain('Not evaluated on the latest tick.');
    expect(html).not.toContain('role="meter"');
    expect(html).not.toContain('bps');
    expect(html.replace(/<[^>]*>/g, ' ')).not.toMatch(/\d/);
  });

  it('draws no meter for a reading that is not a number', () => {
    const html = meter({ ...buy, netBps: Number.NaN }, 'BUY');
    expect(html).toContain('net Unavailable');
    expect(html).not.toContain('role="meter"');
    expect(html).not.toContain('aria-valuenow');
  });

  it('labels each card by its own heading', () => {
    const html = meter(buy, 'BUY') + meter(sell, 'SELL');
    for (const id of ['gt-edge-buy', 'gt-edge-sell']) {
      expect(html).toContain(`aria-labelledby="${id}"`);
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('aria-label="BUY on the pool net edge"');
  });
});

describe('LastDecision', () => {
  it('shows a paper hold with its reason, its time, its evidence and that nothing was sent', () => {
    const html = decision(sampleDecision);
    expect(html).toContain('Last decision');
    expect(html).toContain('class="gt-chip gt-chip--dim">HOLD<');
    expect(html).toContain('edge below minimum');
    expect(html).toContain('01:22:40 UTC');
    expect(html).toMatch(/datetime="2026-12-01T01:22:40\.917Z"/i);
    expect(html).toContain('3 s ago');
    expect(html).toContain('BUY');
    expect(html).toContain('20.00 USDT');
    expect(html).toContain('+8 bps');
    expect(html).toContain('evidence #41');
    expect(html).toContain('<span class="gt-num">0x41a1b2…ccddee</span>');
    expect(html).toContain('<span class="gt-tag">PAPER · nothing sent</span>');
    expect(html).not.toContain('Transaction');
  });

  it('links the transaction of a real trade and drops the paper tag', () => {
    const txHash = `0x${'ab'.repeat(32)}` as const;
    const html = decision({ ...sampleDecision, kind: 'TRADE', paper: false, txHash, direction: 'SELL', amountInRaw: '313718395464250932767' });
    expect(html).toContain('class="gt-chip gt-chip--good">TRADE<');
    expect(html).toContain(`href="https://hashkey.blockscout.com/tx/${txHash}" target="_blank" rel="noopener noreferrer"`);
    expect(html).toContain('0xababab…ababab');
    expect(html).toContain('SELL');
    expect(html).toContain('313.72 WHSK');
    expect(html).not.toContain('PAPER');
  });

  it('reads a paper trade as paper', () => {
    const html = decision({ ...sampleDecision, kind: 'TRADE', reason: 'PAPER_FILL' });
    expect(html).toContain('PAPER TRADE');
    expect(html).toContain('paper fill');
    expect(html).toContain('PAPER · nothing sent');
  });

  it('shows a transaction hash the explorer link cannot be built from as text, without a link', () => {
    const html = decision({ ...sampleDecision, paper: false, txHash: '0x1234' });
    expect(html).toContain('Transaction');
    expect(html).toContain('0x1234');
    expect(html).not.toContain('/tx/');
  });

  it('shows no size when there is no direction to give it a unit', () => {
    const html = decision({ ...sampleDecision, direction: undefined });
    expect(html).not.toContain('20.00');
    expect(html).not.toContain('Direction');
  });

  it('survives a time it cannot read', () => {
    const html = decision({ ...sampleDecision, atMs: Number.NaN });
    expect(html).toContain('Unavailable');
    expect(html).toContain('unknown age');
    expect(html).toContain('evidence #41');
  });

  it('says there is no decision yet', () => {
    const html = decision(null);
    expect(html).toContain('Last decision');
    expect(html).toContain('No decision yet.');
    expect(html).not.toContain('evidence');
  });
});

describe('PositionPnl', () => {
  it('shows the virtual position marked to the pool, with the exchange bid beside it', () => {
    const html = position(samplePosition);
    expect(html).toContain('Position and P&amp;L');
    expect(html).toContain('<span class="gt-tag">UNHEDGED</span>');
    expect(html).toContain('<span class="gt-tag gt-tag--info">VIRTUAL</span>');
    expect(html).toContain('Virtual session: these balances are not real.');
    expect(html).toContain('74.85 USDT');
    expect(html).toContain('Equity, marked to the pool exit quote');
    expect(html).toContain('At the exchange bid');
    expect(html).toContain('25.03 USDT');
    expect(html).toContain('50.00 USDT');
    expect(html).toContain('313.72 WHSK');
    expect(count(html, '75.00 USDT')).toBe(2);
    expect(html).toContain('Drawdown from peak');
  });

  it('tells a loss by sign, colour and the word down', () => {
    const html = position(samplePosition);
    expect(html).toContain(`${MINUS}0.15 USDT`);
    expect(html).toContain(`${MINUS}20 bps · down`);
    expect(html).toMatch(new RegExp(`class="gt-pos-big gt-num gt-bad">${MINUS}0.15 USDT<`));
  });

  it('tells a gain by sign, colour and the word up', () => {
    const html = position({ ...samplePosition, virtual: false, equityQuoteRaw: '75500000', pnlQuoteRaw: '500000', pnlBps: 67 });
    expect(html).toContain('+0.50 USDT');
    expect(html).toContain('+67 bps · up');
    expect(html).toMatch(/class="gt-pos-big gt-num gt-good">\+0\.50 USDT</);
    expect(html).not.toContain('VIRTUAL');
    expect(html).not.toContain('Virtual session');
    expect(html).toContain('UNHEDGED');
  });

  it('calls no change flat', () => {
    const html = position({ ...samplePosition, equityQuoteRaw: '75000000', pnlQuoteRaw: '0', pnlBps: 0 });
    expect(html).toContain('0 bps · flat');
  });

  it('says Unavailable when the book was not readable', () => {
    const html = position({ ...samplePosition, exchangeBidValueQuoteRaw: null });
    expect(html).toContain('Unavailable');
    expect(html).not.toContain('25.03');
    expect(html).toContain('74.85 USDT');
  });

  it('carries the caption on how the position is marked and that it is never hedged', () => {
    const html = position(samplePosition);
    expect(html).toContain(
      'Marked to what the pool would pay for the whole WHSK position at the decision block, because the pool is the only place the guard can sell. ' +
        'The exchange bid value is shown beside it and never used for the stop. The position is never hedged.',
    );
  });

  it('is still tagged UNHEDGED with no position, and shows no amount', () => {
    const html = position(null);
    expect(html).toContain('<span class="gt-tag">UNHEDGED</span>');
    expect(html).toContain('No position yet.');
    expect(html).not.toContain('VIRTUAL');
    expect(html).not.toContain('USDT');
    expect(html).toContain('aria-labelledby="gt-pos-title"');
    expect(html).toContain('id="gt-pos-title"');
  });
});

describe('honesty across the top of the terminal', () => {
  const paper = [
    bar(),
    ticker(sampleMarket),
    meter(buy, 'BUY'),
    meter(sell, 'SELL'),
    meter(undefined, 'SELL'),
    decision(sampleDecision),
    decision(null),
    position(samplePosition),
    position(null),
  ];

  it('never writes a dollar sign', () => {
    for (const html of paper) expect(html).not.toContain('$');
  });

  it('never writes the word LIVE for paper data', () => {
    for (const html of paper) expect(html).not.toContain('LIVE');
  });

  it('never writes the word live in any case for paper data', () => {
    for (const html of paper) expect(html).not.toMatch(/live/i);
  });
});


describe('the stylesheet behind the top of the terminal', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const classesIn = (css: string) => new Set(Array.from(css.matchAll(/\.(gt-[a-z0-9-]+)/g), (match) => match[1]!));
  const topCss = read('../../apps/web/src/components/live/gt-top.css');
  const written = (() => {
    const live: LiveState = { ...state, mode: 'LIVE', guard: GUARD, pool: POOL, anchor: GUARD };
    const trade: LiveDecision = { ...sampleDecision, kind: 'TRADE', paper: false, txHash: `0x${'ab'.repeat(32)}` };
    const renders = [
      bar(),
      bar({ state: live, sample: false }),
      bar({ state: { ...state, pool: 'odd', guard: 'odd' }, sample: false, quality: 'stale', error: 'x' }),
      bar({ state: null, quality: null, error: null }),
      bar({ state: null, quality: null, error: 'x' }),
      ticker(sampleMarket),
      ticker({ exchange: null, pool: null, gap: null, gasPriceWei: null }),
      meter(buy, 'BUY'),
      meter(sell, 'SELL'),
      meter({ ...buy, netBps: 21, action: 'TRADE' }, 'BUY'),
      meter(undefined, 'BUY'),
      decision(sampleDecision),
      decision(trade),
      decision(null),
      position(samplePosition),
      position({ ...samplePosition, virtual: false, pnlQuoteRaw: '500000' }),
      position({ ...samplePosition, pnlQuoteRaw: '0' }),
      position(null),
    ];
    const names = new Set<string>();
    for (const html of renders) {
      for (const match of html.matchAll(/class="([^"]*)"/g)) {
        for (const name of match[1]!.split(/\s+/)) if (name.startsWith('gt-')) names.add(name);
      }
    }
    return names;
  })();

  it('defines every class the components write, in live.css or gt-top.css', () => {
    const defined = classesIn(read('../../apps/web/src/live.css') + topCss);
    expect([...written].filter((name) => !defined.has(name))).toEqual([]);
  });

  it('defines no class in gt-top.css that nothing writes', () => {
    // gt-root is the scope the page puts on its root element; the components never write it.
    expect([...classesIn(topCss)].filter((name) => name !== 'gt-root' && !written.has(name))).toEqual([]);
  });

  it('keeps every selector under .gt-root and writes no dollar sign', () => {
    expect(topCss).not.toContain('$');
    const rules = topCss.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media[^{]*\{/g, '');
    const selectors = rules.split('}').map((block) => block.split('{')[0]!.trim()).filter(Boolean);
    for (const selector of selectors.flatMap((list) => list.split(','))) expect(selector.trim()).toMatch(/^\.gt-root\s/);
  });
});
