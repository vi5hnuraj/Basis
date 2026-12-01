import { describe, it, expect } from 'vitest';
import sample from '../fixtures/live-state.sample.json';
import type { LiveLimits, LiveState, Overlay } from '../../packages/shared/src/live';
import {
  agentStateBadge,
  dataAgeSeconds,
  decisionBadge,
  directionLabel,
  edgeProgress,
  edgeText,
  edgeTone,
  explorerUrl,
  formatAge,
  formatBps,
  formatPercentBps,
  formatPriceWad,
  formatQty,
  formatSeconds,
  formatUsdt,
  formatWhsk,
  freshness,
  limitRows,
  modeBadge,
  overlayChips,
  reasonLabel,
  shortAddress,
  shortHash,
  signTone,
} from '../../apps/web/src/lib/liveFormat';

const state = sample as unknown as LiveState;
const MINUS = '−';

describe('basis points', () => {
  it('signs, rounds and handles missing values', () => {
    expect(formatBps(8)).toBe('+8 bps');
    expect(formatBps(-105)).toBe(`${MINUS}105 bps`);
    expect(formatBps(0)).toBe('0 bps');
    expect(formatBps(8.4)).toBe('+8 bps');
    expect(formatBps(15, { signed: false })).toBe('15 bps');
    expect(formatBps(15, { unit: false })).toBe('+15');
    expect(formatBps(null)).toBe('Unavailable');
    expect(formatBps(Number.NaN)).toBe('Unavailable');
  });
  it('formats percentages and durations', () => {
    expect(formatPercentBps(150)).toBe('1.50%');
    expect(formatPercentBps(30)).toBe('0.30%');
    expect(formatSeconds(60)).toBe('1 min');
    expect(formatSeconds(300)).toBe('5 min');
    expect(formatSeconds(90)).toBe('90 s');
    expect(formatSeconds(45)).toBe('45 s');
  });
});

describe('USDT and WHSK from raw units', () => {
  it('shows USDT with two decimals and a true minus', () => {
    expect(formatUsdt('25000000')).toBe('25.00 USDT');
    expect(formatUsdt('-152749')).toBe(`${MINUS}0.15 USDT`);
    expect(formatUsdt('152749', { signed: true })).toBe('+0.15 USDT');
    expect(formatUsdt('1234567890')).toBe('1,234.57 USDT');
    expect(formatUsdt('20206158')).toBe('20.21 USDT');
    expect(formatUsdt('25000000', { unit: false })).toBe('25.00');
    expect(formatUsdt('152749', { decimals: 6 })).toBe('0.152749 USDT');
  });
  it('never prints a signed zero and never rounds a missing value into a number', () => {
    expect(formatUsdt('0')).toBe('0.00 USDT');
    expect(formatUsdt('-4999')).toBe('0.00 USDT');
    expect(formatUsdt('-4999', { signed: true })).toBe('0.00 USDT');
    expect(formatUsdt(null)).toBe('Unavailable');
    expect(formatUsdt(undefined)).toBe('Unavailable');
    expect(formatUsdt('abc')).toBe('Unavailable');
    expect(formatUsdt('1.5')).toBe('Unavailable');
  });
  it('keeps very large amounts exact', () => {
    expect(formatUsdt('9007199254740993000001', { decimals: 6 })).toBe('9,007,199,254,740,993.000001 USDT');
  });
  it('shows WHSK from 18-decimal raw units and keeps tiny balances visible', () => {
    expect(formatWhsk('313718395464250932767')).toBe('313.72 WHSK');
    expect(formatWhsk('0')).toBe('0.00 WHSK');
    expect(formatWhsk('123000000000000')).toBe('0.000123 WHSK');
    expect(formatWhsk('1500000000000000000000', { decimals: 0 })).toBe('1,500 WHSK');
    expect(formatWhsk(null)).toBe('Unavailable');
  });
  it('shows prices from an 18-decimal wad and exchange quantities as served', () => {
    expect(formatPriceWad('79445473881646793')).toBe('0.07945');
    expect(formatPriceWad('79800000000000000')).toBe('0.07980');
    expect(formatPriceWad('79445473881646793', 6)).toBe('0.079445');
    expect(formatPriceWad(null)).toBe('Unavailable');
    expect(formatQty('5043.68')).toBe('5,043.68');
    expect(formatQty('253.21')).toBe('253.21');
    expect(formatQty('1000')).toBe('1,000');
    expect(formatQty('x')).toBe('Unavailable');
  });
});

describe('hashes and explorer links', () => {
  it('shortens hashes and addresses', () => {
    expect(shortHash(state.lastDecision!.hash)).toBe('0x41a1…ddee');
    expect(shortHash(state.lastDecision!.hash, 8, 6)).toBe('0x41a1b2…ccddee');
    expect(shortHash(null)).toBe('—');
    expect(shortHash('0x12')).toBe('0x12');
    expect(shortAddress('0x1111111111111111111111111111111111111111')).toBe('0x1111…1111');
  });
  it('links only values that look right, and only to an https explorer', () => {
    const base = 'https://hashkey.blockscout.com';
    const address = '0x1111111111111111111111111111111111111111';
    const tx = `0x${'ab'.repeat(32)}`;
    expect(explorerUrl(base, 'address', address)).toBe(`${base}/address/${address}`);
    expect(explorerUrl(`${base}/`, 'tx', tx)).toBe(`${base}/tx/${tx}`);
    expect(explorerUrl(base, 'block', '30870512')).toBe(`${base}/block/30870512`);
    expect(explorerUrl(base, 'tx', address)).toBeNull();
    expect(explorerUrl(base, 'address', 'javascript:alert(1)')).toBeNull();
    expect(explorerUrl(base, 'block', '12x')).toBeNull();
    expect(explorerUrl('http://hashkey.blockscout.com', 'block', '1')).toBeNull();
    expect(explorerUrl(base, 'address', null)).toBeNull();
  });
});

describe('data age and freshness', () => {
  it('counts whole seconds and never goes negative', () => {
    expect(dataAgeSeconds(state.updatedAtMs + 3000, state.updatedAtMs)).toBe(3);
    expect(dataAgeSeconds(state.updatedAtMs - 5000, state.updatedAtMs)).toBe(0);
    expect(dataAgeSeconds(1000, null)).toBeNull();
  });
  it('words the age', () => {
    expect(formatAge(3)).toBe('3 s ago');
    expect(formatAge(125)).toBe('2 min ago');
    expect(formatAge(3700)).toBe('1 h 1 min ago');
    expect(formatAge(7200)).toBe('2 h ago');
    expect(formatAge(90000)).toBe('1 d ago');
    expect(formatAge(null)).toBe('unknown age');
  });
  it('lets the server decide, but never calls an old reading fresh', () => {
    expect(freshness('fresh', 3)).toEqual({ tone: 'fresh', label: 'FRESH · 3 s ago' });
    expect(freshness('fresh', 40, 10_000).tone).toBe('stale');
    expect(freshness('fresh', 45, 20_000).tone).toBe('fresh');
    expect(freshness('stale', 5)).toEqual({ tone: 'stale', label: 'STALE · 5 s ago' });
    expect(freshness('unavailable', null)).toEqual({ tone: 'unavailable', label: 'NO DATA' });
    expect(freshness(null, null).tone).toBe('unavailable');
    expect(freshness('pending', 1).label).toBe('PENDING');
    expect(freshness('reorged', 1).label).toBe('REORGED');
  });
});

describe('mode and agent state labels', () => {
  it('labels every mode and calls only real transactions live', () => {
    expect(modeBadge('LIVE')).toMatchObject({ label: 'LIVE MAINNET', tone: 'live', isLive: true });
    expect(modeBadge('PAPER_ONCHAIN')).toMatchObject({ label: 'PAPER · ON-CHAIN GUARD', tone: 'paper', isLive: false });
    expect(modeBadge('PAPER_VIRTUAL')).toMatchObject({ label: 'PAPER · VIRTUAL SESSION', tone: 'paper', isLive: false });
    expect(modeBadge('READ_ONLY')).toMatchObject({ label: 'READ-ONLY MAINNET', tone: 'readonly', isLive: false });
    expect(modeBadge('RECORDED', state.updatedAtMs)).toMatchObject({ label: 'RECORDED 2026-12-01', tone: 'recorded', isLive: false });
    expect(modeBadge('RECORDED').label).toBe('RECORDED');
  });
  it('never puts the word LIVE on anything that is not live', () => {
    for (const mode of ['PAPER_ONCHAIN', 'PAPER_VIRTUAL', 'READ_ONLY', 'RECORDED'] as const) {
      const badge = modeBadge(mode, state.updatedAtMs);
      expect(`${badge.label} ${badge.detail}`).not.toMatch(/LIVE/);
    }
  });
  it('maps each agent state', () => {
    expect(agentStateBadge('RUNNING')).toEqual({ label: 'RUNNING', tone: 'good' });
    expect(agentStateBadge('REDUCE_ONLY').label).toBe('REDUCE ONLY');
    expect(agentStateBadge('OFFLINE').tone).toBe('bad');
    expect(agentStateBadge('STOPPED').tone).toBe('dim');
    expect(agentStateBadge('PAUSED').tone).toBe('warn');
    expect(agentStateBadge('STARTING').tone).toBe('warn');
  });
});

describe('edge meter text', () => {
  const [buy, sell] = state.edges;
  it('says what the agent compared and what it needed', () => {
    expect(edgeText(buy!)).toBe('net +8 bps, needs 10 · HOLD');
    expect(edgeText(sell!)).toBe(`net ${MINUS}105 bps, needs 10 · HOLD`);
    expect(edgeText({ ...buy!, netBps: 21, action: 'TRADE' })).toBe('net +21 bps, needs 10 · TRADE');
  });
  it('measures progress toward the threshold, clamped to 0..1', () => {
    expect(edgeProgress(buy!)).toBeCloseTo(8 / 10, 5);
    expect(edgeProgress(sell!)).toBe(0);
    expect(edgeProgress({ ...buy!, netBps: 99 })).toBe(1);
    expect(edgeProgress({ ...buy!, thresholdBps: 0, netBps: 3 })).toBe(1);
    expect(edgeProgress({ ...buy!, thresholdBps: 0, netBps: -3 })).toBe(0);
  });
  it('tones the meter and names the direction and reason', () => {
    expect(edgeTone(buy!)).toBe('near');
    expect(edgeTone(sell!)).toBe('hold');
    expect(edgeTone({ ...buy!, action: 'TRADE' })).toBe('go');
    expect(directionLabel('BUY')).toBe('BUY on the pool');
    expect(directionLabel('SELL')).toBe('SELL on the pool');
    expect(reasonLabel('EDGE_BELOW_MINIMUM')).toBe('edge below minimum');
  });
});

describe('decision badges and tones', () => {
  it('marks paper trades as paper', () => {
    expect(decisionBadge({ kind: 'TRADE', paper: true })).toEqual({ label: 'PAPER TRADE', tone: 'good' });
    expect(decisionBadge({ kind: 'TRADE', paper: false })).toEqual({ label: 'TRADE', tone: 'good' });
    expect(decisionBadge({ kind: 'EXIT', paper: true }).label).toBe('PAPER EXIT');
    expect(decisionBadge({ kind: 'HOLD', paper: true })).toEqual({ label: 'HOLD', tone: 'dim' });
    expect(decisionBadge({ kind: 'TX_FAILED', paper: false })).toEqual({ label: 'TX FAILED', tone: 'bad' });
    expect(decisionBadge({ kind: 'REFUSED', paper: true }).tone).toBe('warn');
  });
  it('colours P&L by sign', () => {
    expect(signTone('-152749')).toBe('bad');
    expect(signTone('5')).toBe('good');
    expect(signTone('0')).toBe('dim');
    expect(signTone(null)).toBe('dim');
  });
});

describe('limits and overlay chips', () => {
  const limits = state.limits as LiveLimits;
  it('shows base and effective for every limit', () => {
    const rows = limitRows(limits);
    expect(rows.map((row) => row.label)).toEqual(['Trade size', 'Minimum net edge', 'Cooldown', 'WHSK cap', 'Stop-loss', 'Buys', 'Paused']);
    expect(rows.find((row) => row.key === 'tradeSizeQuoteRaw')).toMatchObject({ base: '25.00 USDT', effective: '25.00 USDT', tighter: false });
    expect(rows.find((row) => row.key === 'minNetEdgeBps')).toMatchObject({ base: '10 bps' });
    expect(rows.find((row) => row.key === 'cooldownSec')).toMatchObject({ base: '1 min' });
    expect(rows.find((row) => row.key === 'inventoryCapRaw')).toMatchObject({ base: '1,500 WHSK' });
    expect(rows.find((row) => row.key === 'stopLossBps')).toMatchObject({ base: '1.50%' });
    expect(rows.find((row) => row.key === 'buysEnabled')).toMatchObject({ base: 'on' });
    expect(rows.find((row) => row.key === 'paused')).toMatchObject({ base: 'no' });
    expect(rows.some((row) => row.tighter)).toBe(false);
  });
  it('flags what an overlay tightened and names the preset', () => {
    const tightened: LiveLimits = { ...limits, effective: { ...limits.effective, tradeSizeQuoteRaw: '10000000', buysEnabled: false } };
    const rows = limitRows(tightened);
    expect(rows.find((row) => row.key === 'tradeSizeQuoteRaw')).toMatchObject({ base: '25.00 USDT', effective: '10.00 USDT', tighter: true });
    expect(rows.find((row) => row.key === 'buysEnabled')).toMatchObject({ base: 'on', effective: 'off', tighter: true });
    const overlay: Overlay = { policyVersion: '1', preset: 'CONSERVATIVE', tradeSizeQuoteRaw: '10000000', updatedAtMs: state.updatedAtMs, source: 'chat' };
    expect(overlayChips(tightened, overlay)).toEqual(['Preset conservative', 'Trade size 10.00 USDT', 'Buys off']);
    expect(overlayChips(limits, null)).toEqual([]);
    expect(overlayChips(null, overlay)).toEqual([]);
  });
});
