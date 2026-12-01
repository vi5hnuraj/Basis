import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import sample from '../fixtures/live-state.sample.json';
import type { DecisionKind, LiveDecision, LiveEvidence, LiveLimits, LiveState, Overlay } from '../../packages/shared/src/live';
import { DecisionTape, filterDecisions } from '../../apps/web/src/components/live/DecisionTape';
import { EvidenceHead } from '../../apps/web/src/components/live/EvidenceHead';
import { LimitsPanel } from '../../apps/web/src/components/live/LimitsPanel';
import { clock, timestamp } from '../../apps/web/src/format';
import { shortAddress, shortHash } from '../../apps/web/src/lib/liveFormat';

const state = sample as unknown as LiveState;
const EXPLORER = 'https://hashkey.blockscout.com';
const TX = `0x${'ab12'.repeat(16)}` as const; // 64 hex digits: a well-formed transaction hash
const ANCHOR_CONTRACT = '0x4a5b6c7d8e9f00112233445566778899aabbccdd'; // 40 hex digits: a well-formed address
const MINUS = '−';
const NOW = state.updatedAtMs + 3000;
const OVERLAY_AT = 1796088000000;

/** React escapes apostrophes and ampersands in text; compare against what a reader sees. */
const text = (html: string) => html.replaceAll('&#x27;', "'").replaceAll('&quot;', '"').replaceAll('&amp;', '&');

const renderTape = (decisions: LiveDecision[], explorer = EXPLORER) =>
  text(renderToStaticMarkup(React.createElement(DecisionTape, { decisions, explorer, nowMs: NOW })));
const renderLimits = (limits: LiveLimits | null, overlay: Overlay | null = null) =>
  text(renderToStaticMarkup(React.createElement(LimitsPanel, { limits, overlay })));
const renderEvidence = (evidence: LiveEvidence, anchorAddress: string | null = null, explorer = EXPLORER) =>
  text(renderToStaticMarkup(React.createElement(EvidenceHead, { evidence, explorer, anchorAddress })));

/** Body rows of the tape. The header row has no class, so it is not counted. */
const tapeRows = (html: string) => (html.match(/<tr class="gt-tape-row/g) ?? []).length;

/** The text of the Base and Effective cells of one row of the limits table, markup stripped. */
function limitCells(html: string, label: string): string[] {
  const row = html.match(new RegExp(`<tr><th scope="row">${label}</th>(.*?)</tr>`))?.[1] ?? '';
  return [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((cell) => cell[1].replace(/<[^>]+>/g, ''));
}

/** A record with the sample's shape. Hash and time are derived from `seq`, so each one is unique and in order. */
const decisionAt = (seq: number, overrides: Partial<LiveDecision> = {}): LiveDecision => ({
  seq,
  hash: `0x${seq.toString(16).padStart(64, '0')}`,
  atMs: state.updatedAtMs - (100 - seq) * 1000,
  kind: 'HOLD',
  reason: 'EDGE_BELOW_MINIMUM',
  paper: true,
  ...overrides,
});

const limitsOf = () => structuredClone(state.limits!);

describe('DecisionTape', () => {
  it('is a labelled card with its note, a filter group and a captioned table', () => {
    const html = renderTape(state.recentDecisions);
    expect(html).toContain('aria-labelledby="gt-tape-title"');
    expect(html).toMatch(/<h2 id="gt-tape-title"[^>]*>Decision tape<\/h2>/);
    expect(html).toContain('Every row is a hash-chained evidence record, including every HOLD.');
    expect(html).toContain('role="group" aria-label="Filter decisions"');
    expect(html).toContain('<caption class="gt-sr-only">');
    for (const heading of ['Seq', 'Time (UTC)', 'Decision', 'Evidence', 'Reason', 'Transaction']) {
      expect(html).toContain(`>${heading}</th>`);
    }
    expect(html.match(/<th scope="col"/g)).toHaveLength(6);
    // The seq is the row header, so a screen reader announces which record each cell belongs to.
    expect(html.match(/<th scope="row"/g)).toHaveLength(state.recentDecisions.length);
  });

  it('lists every sample record newest first with its short evidence hash and a plain reason', () => {
    const html = renderTape(state.recentDecisions);
    expect(tapeRows(html)).toBe(state.recentDecisions.length);
    for (const decision of state.recentDecisions) expect(html).toContain(shortHash(decision.hash, 8, 6));
    expect(html).toContain('0x41a1b2…ccddee');
    expect(html.indexOf('0x41a1b2…ccddee')).toBeLessThan(html.indexOf('0x37a1b2…ccddee'));
    expect(html).toContain('>41</th>');
    expect(html).toContain('edge below minimum');
    expect(html).toContain('cooldown');
    expect(html).toContain('scheduled');
    expect(html).toContain('paper fill');
    // The full hash stays available as a tooltip on the short one.
    expect(html).toContain(`title="${state.recentDecisions[0].hash}"`);
  });

  it('names each decision with a chip in its tone, marking paper trades as paper', () => {
    const html = renderTape(state.recentDecisions);
    expect(html).toContain('<span class="gt-chip gt-chip--good">PAPER TRADE</span>');
    expect(html).toContain('<span class="gt-chip gt-chip--dim">HOLD</span>');
    expect(html).toContain('<span class="gt-chip gt-chip--info">ANCHOR</span>');
  });

  it('shows what the agent weighed next to the reason', () => {
    const html = renderTape(state.recentDecisions);
    expect(html).toContain('BUY 25.00 USDT · net +21 bps');
    expect(html).toContain('BUY 20.00 USDT · net +8 bps');
  });

  it('shows the time of day in UTC and keeps the date and the age in the tooltip', () => {
    const html = renderTape(state.recentDecisions);
    expect(html).toContain(`>${clock(state.updatedAtMs)}</time>`);
    // The sample time has milliseconds (.917); the tooltip still reads "UTC", not "...40.917Z".
    expect(html).toContain('title="2026-12-01 01:22:40 UTC · 3 s ago"');
    expect(html).toContain(timestamp(Math.floor(state.updatedAtMs / 1000)));
    // React writes the attribute as dateTime; HTML attribute names are case-insensitive.
    expect(html).toMatch(new RegExp(`datetime="${new Date(state.updatedAtMs).toISOString()}"`, 'i'));
  });

  it('gives a row with an unreadable time no machine-readable date instead of failing', () => {
    const html = renderTape([decisionAt(75, { atMs: Number.NaN })]);
    expect(html).toContain('>Unavailable</time>');
    expect(html).not.toMatch(/datetime=/i);
  });

  it('says a paper trade sent nothing, and links no transaction for any sample row', () => {
    const html = renderTape(state.recentDecisions);
    expect(html.match(/paper · nothing sent/g)).toHaveLength(1);
    expect(html).not.toContain('/tx/');
    expect(html).not.toContain('<a ');
  });

  it('starts on All, which is the only pressed filter', () => {
    const html = renderTape(state.recentDecisions);
    for (const label of ['All', 'Trades', 'Holds', 'Other']) expect(html).toContain(`>${label}</button>`);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-pressed="true">All<\/button>/);
  });

  it('links a real transaction to the explorer and drops the paper tag for it', () => {
    const real = structuredClone(state.recentDecisions);
    const trade = real.find((decision) => decision.kind === 'TRADE')!;
    trade.txHash = TX;
    trade.paper = false;
    const html = renderTape(real);
    expect(html).toContain(`href="${EXPLORER}/tx/${TX}"`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noreferrer noopener"');
    expect(html).toContain(`${shortHash(TX)}<span class="gt-sr-only"> (opens in a new tab)</span></a>`);
    expect(html).toContain('<span class="gt-chip gt-chip--good">TRADE</span>');
    expect(html).not.toContain('paper · nothing sent');
  });

  it('never builds a link from a malformed hash or a malformed explorer address', () => {
    const badHash = renderTape([decisionAt(61, { kind: 'TRADE', paper: false, txHash: '0x1234' as LiveDecision['txHash'] })]);
    expect(badHash).not.toContain('<a ');
    expect(badHash).toContain('<code>0x1234</code>');
    const badExplorer = renderTape([decisionAt(62, { kind: 'TRADE', paper: false, txHash: TX })], 'javascript:alert(1)');
    expect(badExplorer).not.toContain('<a ');
    expect(badExplorer).not.toContain('javascript');
  });

  it('shows a dash with text for screen readers where a row has no transaction', () => {
    const html = renderTape([decisionAt(63, { kind: 'REFUSED', reason: 'RISK_REFUSED' })]);
    expect(html).toContain('<span aria-hidden="true">—</span><span class="gt-sr-only">no transaction</span>');
    expect(html).toContain('risk refused');
    expect(html).toContain('<span class="gt-chip gt-chip--warn">REFUSED</span>');
  });

  it('tags only paper trades and exits as sent nothing, and never claims it for a row that is not paper', () => {
    const paperExit = renderTape([decisionAt(64, { kind: 'EXIT', reason: 'STOP_LOSS' })]);
    expect(paperExit).toContain('PAPER EXIT');
    expect(paperExit).toContain('paper · nothing sent');
    const paperHold = renderTape([decisionAt(65)]);
    expect(paperHold).not.toContain('paper · nothing sent');
    const unsentTrade = renderTape([decisionAt(66, { kind: 'TRADE', paper: false })]);
    expect(unsentTrade).not.toContain('paper · nothing sent');
    expect(unsentTrade).toContain('<span class="gt-chip gt-chip--good">TRADE</span>');
    expect(unsentTrade).toContain('no transaction');
  });

  it('reads a SELL amount in WHSK and a BUY amount in USDT', () => {
    const html = renderTape([
      decisionAt(70, { direction: 'SELL', amountInRaw: '313718395464250932767', netBps: -12 }),
      decisionAt(69, { direction: 'BUY', amountInRaw: '20000000', netBps: 0 }),
    ]);
    expect(html).toContain(`SELL 313.72 WHSK · net ${MINUS}12 bps`);
    expect(html).toContain('BUY 20.00 USDT · net 0 bps');
  });

  it('adds nothing after the reason when a record carries no direction or edge, and guesses no unit', () => {
    const bare = renderTape([decisionAt(71)]);
    expect(bare).toContain('edge below minimum');
    expect(bare).not.toContain('gt-tape-detail');
    const noDirection = renderTape([decisionAt(72, { amountInRaw: '20000000' })]);
    expect(noDirection).not.toContain('gt-tape-detail');
    expect(noDirection).not.toContain('USDT');
    expect(noDirection).not.toContain('WHSK');
    const edgeOnly = renderTape([decisionAt(73, { netBps: 8 })]);
    expect(edgeOnly).toContain('net +8 bps');
  });

  it('says Unavailable for an amount it cannot read instead of inventing one', () => {
    const html = renderTape([decisionAt(74, { direction: 'BUY', amountInRaw: 'not a number', netBps: 5 })]);
    expect(html).toContain('BUY Unavailable · net +5 bps');
  });

  it('shows the first 12 rows and offers the rest', () => {
    const many = Array.from({ length: 20 }, (_, i) => decisionAt(120 - i));
    const html = renderTape(many);
    expect(tapeRows(html)).toBe(12);
    expect(html).toContain('Show all (20)');
    expect(html).not.toContain('Show fewer');
    expect(html).toContain(shortHash(many[11].hash, 8, 6));
    expect(html).not.toContain(shortHash(many[12].hash, 8, 6));
  });

  it('offers no toggle for 12 rows or fewer', () => {
    const html = renderTape(Array.from({ length: 12 }, (_, i) => decisionAt(50 - i)));
    expect(tapeRows(html)).toBe(12);
    expect(html).not.toContain('Show all');
  });

  it('says so when there are no decisions, and offers nothing to filter or expand', () => {
    const html = renderTape([]);
    expect(html).toContain('No decisions yet.');
    expect(html).toMatch(/>Decision tape<\/h2>/);
    expect(html).not.toContain('<table');
    expect(html).not.toContain('Filter decisions');
    expect(html).not.toContain('Show all');
  });
});

describe('filterDecisions', () => {
  const kinds: DecisionKind[] = ['START', 'HOLD', 'TRADE', 'REFUSED', 'EXIT', 'TX_FAILED', 'REDUCE_ONLY', 'STOP', 'KILL', 'ANCHOR', 'SHUTDOWN'];
  const everything = kinds.map((kind, i) => decisionAt(i + 1, { kind }));
  const kindsOf = (decisions: LiveDecision[]) => decisions.map((decision) => decision.kind);

  it('keeps every row under All', () => {
    expect(filterDecisions(everything, 'ALL')).toEqual(everything);
  });

  it('keeps TRADE and EXIT under Trades', () => {
    expect(kindsOf(filterDecisions(everything, 'TRADES'))).toEqual(['TRADE', 'EXIT']);
  });

  it('keeps HOLD only under Holds', () => {
    expect(kindsOf(filterDecisions(everything, 'HOLDS'))).toEqual(['HOLD']);
  });

  it('puts every other kind under Other', () => {
    expect(kindsOf(filterDecisions(everything, 'OTHER'))).toEqual(['START', 'REFUSED', 'TX_FAILED', 'REDUCE_ONLY', 'STOP', 'KILL', 'ANCHOR', 'SHUTDOWN']);
  });

  it('puts each row under exactly one of Trades, Holds and Other, in order, without changing the list', () => {
    const before = everything.map((decision) => decision.seq);
    const parts = (['TRADES', 'HOLDS', 'OTHER'] as const).flatMap((filter) => filterDecisions(everything, filter));
    expect(parts.map((decision) => decision.seq).sort((a, b) => a - b)).toEqual(before);
    expect(everything.map((decision) => decision.seq)).toEqual(before);
    for (const filter of ['TRADES', 'HOLDS', 'OTHER'] as const) {
      const seqs = filterDecisions(everything, filter).map((decision) => decision.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    }
  });
});

describe('LimitsPanel', () => {
  it('is a labelled card with a limits table and a captioned budgets table', () => {
    const html = renderLimits(state.limits);
    expect(html).toContain('aria-labelledby="gt-limits-title"');
    expect(html).toMatch(/<h2 id="gt-limits-title"[^>]*>Limits<\/h2>/);
    for (const heading of ['Limit', 'Base', 'Effective']) expect(html).toContain(`>${heading}</th>`);
    expect(html).toContain('<caption class="gt-limits-caption">Session budgets and on-chain limits</caption>');
    expect(html.match(/<caption/g)).toHaveLength(2);
  });

  it('labels the sample as a virtual session, with its policy version and status', () => {
    const html = renderLimits(state.limits);
    expect(html).toContain('VIRTUAL SESSION LIMITS');
    expect(html).toContain('policy v1');
    expect(html).toContain('<span class="gt-chip gt-chip--good">ACTIVE</span>');
    expect(html).not.toContain('READ FROM THE GUARD');
    expect(html).toContain('No guard contract enforces them yet.');
  });

  it('lists every limit the owner can turn, base beside effective', () => {
    const html = renderLimits(state.limits);
    // Base and effective are equal in the sample, so nothing is marked tighter.
    expect(limitCells(html, 'Trade size')).toEqual(['25.00 USDT', '25.00 USDT']);
    expect(limitCells(html, 'Minimum net edge')).toEqual(['10 bps', '10 bps']);
    expect(limitCells(html, 'Cooldown')).toEqual(['1 min', '1 min']);
    expect(limitCells(html, 'WHSK cap')).toEqual(['1,500 WHSK', '1,500 WHSK']);
    expect(limitCells(html, 'Stop-loss')).toEqual(['1.50%', '1.50%']);
    expect(limitCells(html, 'Buys')).toEqual(['on', 'on']);
    expect(limitCells(html, 'Paused')).toEqual(['no', 'no']);
    expect(html).not.toContain('tighter');
  });

  it('shows the session budgets and the on-chain limits', () => {
    const html = renderLimits(state.limits);
    expect(html).toContain('>Buys this session</th><td class="gt-num">25.00 USDT of 200.00 USDT</td>');
    expect(html).toContain('>Buys today (UTC)</th><td class="gt-num">25.00 USDT of 100.00 USDT</td>');
    expect(html).toContain('>Max per trade</th><td class="gt-num">25.00 USDT</td>');
    expect(html).toContain('>Max inventory</th><td class="gt-num">1,500 WHSK</td>');
    expect(html).toContain('>Min interval</th><td class="gt-num">1 min</td>');
    expect(html).toContain('>Max slippage</th><td class="gt-num">1.00%</td>');
    expect(html).toContain(`>Authorization valid until</th><td class="gt-num">${timestamp(1796109000)}</td>`);
  });

  it('says there is no authorization time rather than printing 1970', () => {
    const html = renderLimits({ ...limitsOf(), validUntil: 0 });
    expect(html).toContain('>Authorization valid until</th><td class="gt-num">Unavailable</td>');
    expect(html).not.toContain('1970');
  });

  it('says there is no overlay, and that an overlay can only tighten', () => {
    const html = renderLimits(state.limits);
    expect(html).toContain('none, the agent runs at its base limits');
    expect(html).toContain("An overlay can only make a limit stricter and applies at once. Anything looser needs the owner's wallet signature.");
  });

  it('marks a tighter limit in words and lists the overlay chips, who set it and when', () => {
    const tight = limitsOf();
    tight.effective.tradeSizeQuoteRaw = '10000000';
    const overlay: Overlay = { policyVersion: '1', preset: 'CONSERVATIVE', tradeSizeQuoteRaw: '10000000', updatedAtMs: OVERLAY_AT, source: 'chat' };
    const html = renderLimits(tight, overlay);
    expect(html.match(/tighter/g)).toHaveLength(1);
    expect(html).toContain('<span class="gt-tag gt-tag--info">tighter</span>');
    // The word sits beside the effective value, so the base column stays as it was.
    expect(limitCells(html, 'Trade size')).toEqual(['25.00 USDT', '10.00 USDT tighter']);
    expect(limitCells(html, 'Cooldown')).toEqual(['1 min', '1 min']);
    expect(html).toContain('Preset conservative');
    expect(html).toContain('Trade size 10.00 USDT');
    expect(html).toContain(`set by chat at ${clock(OVERLAY_AT)} UTC`);
    expect(html).not.toContain('none, the agent runs');
  });

  it('spells out buys switched off and a pause in words', () => {
    const tight = limitsOf();
    tight.effective.buysEnabled = false;
    tight.effective.paused = true;
    const overlay: Overlay = { policyVersion: '1', preset: null, buysEnabled: false, paused: true, updatedAtMs: OVERLAY_AT, source: 'console' };
    const html = renderLimits(tight, overlay);
    expect(html.match(/tighter/g)).toHaveLength(2);
    expect(html).toContain('Buys off');
    expect(html).toContain('Paused yes');
    expect(html).toContain('set by console');
  });

  it('says an overlay that changes nothing changes nothing', () => {
    const overlay: Overlay = { policyVersion: '1', preset: null, updatedAtMs: OVERLAY_AT, source: 'file' };
    const html = renderLimits(state.limits, overlay);
    expect(html).toContain('no limit is tighter than its base');
    expect(html).toContain('set by file');
  });

  it('says the limits are read from the guard for an on-chain source', () => {
    const html = renderLimits({ ...limitsOf(), source: 'ONCHAIN' });
    expect(html).toContain('READ FROM THE GUARD');
    expect(html).not.toContain('VIRTUAL SESSION LIMITS');
    expect(html).not.toContain('No guard contract enforces them yet.');
  });

  it.each([
    ['REDUCE_ONLY', 'REDUCE ONLY', 'warn'],
    ['PAUSED', 'PAUSED', 'warn'],
    ['EXPIRED', 'EXPIRED', 'bad'],
    ['CLOSED', 'CLOSED', 'dim'],
    ['NONE', 'NO SESSION', 'dim'],
  ] as const)('shows the %s status as %s', (status, label, tone) => {
    expect(renderLimits({ ...limitsOf(), status })).toContain(`<span class="gt-chip gt-chip--${tone}">${label}</span>`);
  });

  it('shows no numbers at all when there are no limits', () => {
    const html = renderLimits(null);
    expect(html).toContain('Limits unavailable: there is no session yet.');
    expect(html).toContain('>Limits</h2>');
    expect(html).not.toContain('<table');
    expect(html).not.toContain('USDT');
    expect(html).not.toContain('policy v');
    // An overlay means nothing without limits to apply it to.
    const overlay: Overlay = { policyVersion: '1', preset: 'CONSERVATIVE', updatedAtMs: OVERLAY_AT, source: 'chat' };
    expect(renderLimits(null, overlay)).not.toContain('set by');
  });
});

describe('EvidenceHead', () => {
  it('is a labelled card with the record count, the whole head hash and the verify link', () => {
    const html = renderEvidence(state.evidence);
    expect(html).toContain('aria-labelledby="gt-evidence-title"');
    expect(html).toMatch(/<h2 id="gt-evidence-title"[^>]*>Evidence<\/h2>/);
    expect(html).toContain('<dd class="gt-evidence-count gt-num">42</dd>');
    expect(html).toContain(`<code class="gt-evidence-head">${state.evidence.head}</code>`);
    expect(html).toContain('<a class="gt-link" href="#/verify">');
    expect(html).toContain('Verify this log in your browser');
    expect(html).toContain(
      'Every decision, including every HOLD and refusal, is a hash-chained record. The head is anchored on-chain once an anchor contract is deployed.',
    );
  });

  it('shows the last anchor of a paper run as recorded, not sent, with no transaction link', () => {
    const html = renderEvidence(state.evidence);
    const anchor = state.evidence.lastAnchor!;
    expect(html).toContain(`seq ${anchor.seq}`);
    expect(html).toContain(shortHash(anchor.head, 8, 6));
    expect(html).toContain('0x39a1b2…ccddee');
    expect(html).toContain(`${clock(anchor.atMs)} UTC`);
    expect(html).toContain('<span class="gt-tag">PAPER · recorded, not sent</span>');
    expect(html).not.toContain('/tx/');
    expect(html).not.toContain('No anchor yet.');
    expect(html).not.toContain('Transaction');
  });

  it('says the anchor contract is not deployed when there is no address, and links no explorer page', () => {
    const html = renderEvidence(state.evidence, null);
    expect(html).toContain('Anchor contract not deployed');
    expect(html).not.toContain('/address/');
    expect(html.match(/<a /g)).toHaveLength(1);
  });

  it('links the anchor contract on the explorer when there is one', () => {
    const html = renderEvidence(state.evidence, ANCHOR_CONTRACT);
    expect(html).toContain(`href="${EXPLORER}/address/${ANCHOR_CONTRACT}"`);
    expect(html).toContain(`${shortAddress(ANCHOR_CONTRACT)}<span class="gt-sr-only"> (opens in a new tab)</span></a>`);
    expect(html).not.toContain('not deployed');
  });

  it('shows an address the explorer helper rejects without a link', () => {
    const html = renderEvidence(state.evidence, '0x1234');
    expect(html).toContain('<code>0x1234</code>');
    expect(html).not.toContain('/address/');
    expect(html.match(/<a /g)).toHaveLength(1);
  });

  it('links the transaction of an anchor that was sent, and says nothing about paper', () => {
    const sent = structuredClone(state.evidence);
    sent.lastAnchor = { ...sent.lastAnchor!, txHash: TX, blockNumber: '30870600', paper: false };
    const html = renderEvidence(sent);
    expect(html).toContain(`href="${EXPLORER}/tx/${TX}"`);
    expect(html).toContain(`${shortHash(TX)}<span class="gt-sr-only"> (opens in a new tab)</span></a>`);
    expect(html).not.toContain('PAPER');
  });

  it('says Unavailable for the transaction of an anchor that was sent but has no hash', () => {
    const sent = structuredClone(state.evidence);
    sent.lastAnchor = { ...sent.lastAnchor!, txHash: null, paper: false };
    const html = renderEvidence(sent);
    expect(html).toContain('Transaction <span class="gt-dim">Unavailable</span>');
    expect(html).not.toContain('PAPER');
  });

  it('says there is no anchor yet', () => {
    const html = renderEvidence({ ...state.evidence, lastAnchor: null });
    expect(html).toContain('No anchor yet.');
    expect(html).not.toContain('PAPER');
    expect(html).not.toContain('seq ');
  });

  it('groups thousands in the record count and says Unavailable for a count it cannot read', () => {
    expect(renderEvidence({ ...state.evidence, records: 1234 })).toContain('>1,234</dd>');
    expect(renderEvidence({ ...state.evidence, records: Number.NaN })).toContain('>Unavailable</dd>');
  });
});

describe('honesty', () => {
  const sentTrade = structuredClone(state.recentDecisions);
  sentTrade.find((decision) => decision.kind === 'TRADE')!.txHash = TX;
  const variants: [string, string][] = [
    ['tape, sample', renderTape(state.recentDecisions)],
    ['tape, with a transaction', renderTape(sentTrade)],
    ['tape, empty', renderTape([])],
    ['tape, 20 rows', renderTape(Array.from({ length: 20 }, (_, i) => decisionAt(120 - i)))],
    ['limits, sample', renderLimits(state.limits)],
    ['limits, on-chain', renderLimits({ ...limitsOf(), source: 'ONCHAIN' })],
    ['limits, none', renderLimits(null)],
    ['evidence, sample', renderEvidence(state.evidence)],
    ['evidence, with a contract', renderEvidence(state.evidence, ANCHOR_CONTRACT)],
    ['evidence, no anchor', renderEvidence({ ...state.evidence, lastAnchor: null })],
  ];

  it.each(variants)('never prints the word LIVE or a dollar sign: %s', (_name, html) => {
    expect(html).not.toMatch(/LIVE/);
    expect(html).not.toContain('$');
  });
});
