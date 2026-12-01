import type { Quality } from '../../../../packages/shared/src/index';
import type {
  AgentRunState,
  EffectiveLimits,
  LiveDecision,
  LiveEdge,
  LiveLimits,
  LiveMode,
  Overlay,
} from '../../../../packages/shared/src/live';

/**
 * Display helpers for the live terminal. Token amounts stay in bigint end to end (never floating point);
 * only basis points and ages, which are small numbers, use plain numbers.
 */
const MINUS = '−';
const isRaw = (value: unknown): value is string => typeof value === 'string' && /^-?\d+$/.test(value);
const groupThousands = (whole: string) => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const pow10 = (n: number) => 10n ** BigInt(n);

interface ScaleOptions {
  /** Digits after the point. */
  decimals?: number;
  /** Put a plus sign on positive values (P&L). */
  signed?: boolean;
  /** Append the unit. Default true. */
  unit?: boolean;
}

/** `raw` has `decimalsIn` decimals; the result is rounded half up to `decimals` and never drops a real sign. */
function formatScaled(raw: string | null | undefined, decimalsIn: number, unit: string, options: ScaleOptions, minTiny?: number): string {
  if (!isRaw(raw)) return 'Unavailable';
  const value = BigInt(raw);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  let decimals = options.decimals ?? 2;
  let scaled = (abs * pow10(decimals) + pow10(decimalsIn) / 2n) / pow10(decimalsIn);
  // A small non-zero amount must not read as 0.00: show more digits instead.
  if (scaled === 0n && abs > 0n && minTiny !== undefined && decimals < minTiny) {
    decimals = minTiny;
    scaled = (abs * pow10(decimals) + pow10(decimalsIn) / 2n) / pow10(decimalsIn);
  }
  const whole = groupThousands((scaled / pow10(decimals)).toString());
  const fraction = decimals > 0 ? `.${(scaled % pow10(decimals)).toString().padStart(decimals, '0')}` : '';
  const sign = scaled === 0n ? '' : negative ? MINUS : options.signed ? '+' : '';
  return `${sign}${whole}${fraction}${options.unit === false ? '' : ` ${unit}`}`;
}

/** USDT raw (6 decimals) as "25.00 USDT". Negative values use a true minus sign. */
export function formatUsdt(raw: string | null | undefined, options: ScaleOptions = {}): string {
  return formatScaled(raw, 6, 'USDT', options);
}

/** WHSK raw (18 decimals) as "313.72 WHSK". A tiny non-zero balance shows six digits, never "0.00". */
export function formatWhsk(raw: string | null | undefined, options: ScaleOptions = {}): string {
  return formatScaled(raw, 18, 'WHSK', options, 6);
}

/** Marginal price in USDT per token from an 18-decimal wad: "0.07945". */
export function formatPriceWad(wad: string | null | undefined, decimals = 5): string {
  return formatScaled(wad, 18, '', { decimals, unit: false });
}

/** An exchange quantity already served as a decimal string ("5043.68"): thousands separators only. */
export function formatQty(quantity: string | null | undefined): string {
  if (typeof quantity !== 'string' || !/^\d+(\.\d+)?$/.test(quantity)) return 'Unavailable';
  const [whole, fraction] = quantity.split('.');
  return `${groupThousands(whole!)}${fraction ? `.${fraction}` : ''}`;
}

/** Whole basis points: "+8 bps", "−105 bps", "0 bps". */
export function formatBps(bps: number | null | undefined, options: { signed?: boolean; unit?: boolean } = {}): string {
  if (bps == null || !Number.isFinite(bps)) return 'Unavailable';
  const rounded = Math.round(bps);
  const sign = rounded < 0 ? MINUS : options.signed !== false && rounded > 0 ? '+' : '';
  return `${sign}${Math.abs(rounded)}${options.unit === false ? '' : ' bps'}`;
}

/** Basis points as a percentage with two decimals: 150 becomes "1.50%". */
export function formatPercentBps(bps: number | null | undefined): string {
  if (bps == null || !Number.isFinite(bps)) return 'Unavailable';
  return `${(bps / 100).toFixed(2)}%`;
}

/** Seconds as "60 s" or "5 min" when it divides evenly. */
export function formatSeconds(seconds: number): string {
  if (!Number.isFinite(seconds)) return 'Unavailable';
  return seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
}

export function shortHash(hash: string | null | undefined, head = 6, tail = 4): string {
  if (!hash) return '—';
  return hash.length <= head + tail + 1 ? hash : `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

export function shortAddress(address: string | null | undefined): string {
  return shortHash(address, 6, 4);
}

export type ExplorerKind = 'address' | 'tx' | 'block';

/** A Blockscout link, or null when the value does not look like what the kind needs (no link is better than a wrong one). */
export function explorerUrl(explorer: string, kind: ExplorerKind, value: string | null | undefined): string | null {
  if (!value || !/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/?$/.test(explorer)) return null;
  const shape = kind === 'block' ? /^\d+$/ : kind === 'tx' ? /^0x[0-9a-fA-F]{64}$/ : /^0x[0-9a-fA-F]{40}$/;
  return shape.test(value) ? `${explorer.replace(/\/$/, '')}/${kind}/${value}` : null;
}

/** Age in whole seconds, never negative; null when there is no timestamp. */
export function dataAgeSeconds(nowMs: number, atMs: number | null | undefined): number | null {
  if (atMs == null || !Number.isFinite(atMs)) return null;
  return Math.max(0, Math.floor((nowMs - atMs) / 1000));
}

export function formatAge(seconds: number | null): string {
  if (seconds == null) return 'unknown age';
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return minutes > 0 ? `${hours} h ${minutes} min ago` : `${hours} h ago`;
  }
  return `${Math.floor(seconds / 86400)} d ago`;
}

export interface Freshness {
  tone: 'fresh' | 'stale' | 'unavailable';
  label: string;
}

/**
 * The server's quality is the authority, but a browser that stopped receiving updates must not go on calling old data
 * fresh, so an age beyond the server's own freshness window (3 loop intervals, at least 30 s) also reads stale.
 */
export function freshness(quality: Quality | null | undefined, ageSeconds: number | null, loopIntervalMs = 10_000): Freshness {
  if (quality == null || quality === 'unavailable') return { tone: 'unavailable', label: 'NO DATA' };
  if (quality === 'pending') return { tone: 'stale', label: 'PENDING' };
  if (quality === 'reorged') return { tone: 'stale', label: 'REORGED' };
  const windowSeconds = Math.max(3 * loopIntervalMs, 30_000) / 1000;
  if (quality === 'stale' || (ageSeconds != null && ageSeconds > windowSeconds)) return { tone: 'stale', label: `STALE · ${formatAge(ageSeconds)}` };
  return { tone: 'fresh', label: `FRESH · ${formatAge(ageSeconds)}` };
}

export interface ModeBadge {
  label: string;
  tone: 'live' | 'paper' | 'readonly' | 'recorded';
  /** One plain sentence on what the mode means. */
  detail: string;
  /** True only for real transactions. Paper, read-only and recorded data are never shown as live. */
  isLive: boolean;
}

export function modeBadge(mode: LiveMode, atMs?: number): ModeBadge {
  switch (mode) {
    case 'LIVE':
      return { label: 'LIVE MAINNET', tone: 'live', detail: 'Real transactions on HSK Chain.', isLive: true };
    case 'PAPER_ONCHAIN':
      return { label: 'PAPER · ON-CHAIN GUARD', tone: 'paper', detail: 'Reads the deployed guard and signs intents that cannot be mined. Nothing is sent.', isLive: false };
    case 'PAPER_VIRTUAL':
      return { label: 'PAPER · VIRTUAL SESSION', tone: 'paper', detail: 'Real exchange and pool prices; virtual balances and a virtual session.', isLive: false };
    case 'READ_ONLY':
      return { label: 'READ-ONLY MAINNET', tone: 'readonly', detail: 'Prices only. No agent is running.', isLive: false };
    case 'RECORDED': {
      const date = atMs != null && Number.isFinite(atMs) ? ` ${new Date(atMs).toISOString().slice(0, 10)}` : '';
      return { label: `RECORDED${date}`, tone: 'recorded', detail: 'A replay of a recorded file.', isLive: false };
    }
  }
}

export function agentStateBadge(state: AgentRunState): { label: string; tone: 'good' | 'warn' | 'bad' | 'dim' } {
  switch (state) {
    case 'RUNNING':
      return { label: 'RUNNING', tone: 'good' };
    case 'STARTING':
      return { label: 'STARTING', tone: 'warn' };
    case 'PAUSED':
      return { label: 'PAUSED', tone: 'warn' };
    case 'REDUCE_ONLY':
      return { label: 'REDUCE ONLY', tone: 'warn' };
    case 'STOPPED':
      return { label: 'STOPPED', tone: 'dim' };
    case 'OFFLINE':
      return { label: 'OFFLINE', tone: 'bad' };
  }
}

export const directionLabel = (direction: 'BUY' | 'SELL'): string => (direction === 'BUY' ? 'BUY on the pool' : 'SELL on the pool');

/** "net +8 bps, needs 15 · HOLD": the number the agent compared and the bar it needs to clear. */
export function edgeText(edge: LiveEdge): string {
  return `net ${formatBps(edge.netBps)}, needs ${edge.thresholdBps} · ${edge.action}`;
}

/** How far net edge has come toward the threshold, 0 to 1. */
export function edgeProgress(edge: LiveEdge): number {
  if (!(edge.thresholdBps > 0)) return edge.netBps > 0 ? 1 : 0;
  return Math.min(1, Math.max(0, edge.netBps / edge.thresholdBps));
}

export function edgeTone(edge: LiveEdge): 'go' | 'near' | 'hold' {
  if (edge.action === 'TRADE') return 'go';
  return edge.netBps > 0 ? 'near' : 'hold';
}

/** NO_LEGAL_CANDIDATE becomes "no legal candidate". */
export function reasonLabel(reason: string): string {
  return reason.toLowerCase().replaceAll('_', ' ');
}

export function decisionBadge(decision: Pick<LiveDecision, 'kind' | 'paper'>): { label: string; tone: 'good' | 'bad' | 'warn' | 'dim' | 'info' } {
  const paper = decision.paper ? 'PAPER ' : '';
  switch (decision.kind) {
    case 'TRADE':
      return { label: `${paper}TRADE`, tone: 'good' };
    case 'EXIT':
      return { label: `${paper}EXIT`, tone: 'info' };
    case 'HOLD':
      return { label: 'HOLD', tone: 'dim' };
    case 'REFUSED':
      return { label: 'REFUSED', tone: 'warn' };
    case 'TX_FAILED':
      return { label: 'TX FAILED', tone: 'bad' };
    case 'REDUCE_ONLY':
      return { label: 'REDUCE ONLY', tone: 'warn' };
    case 'STOP':
      return { label: 'STOP', tone: 'warn' };
    case 'KILL':
      return { label: 'KILL', tone: 'bad' };
    case 'ANCHOR':
      return { label: 'ANCHOR', tone: 'info' };
    case 'START':
      return { label: 'START', tone: 'info' };
    case 'SHUTDOWN':
      return { label: 'SHUTDOWN', tone: 'dim' };
  }
}

/** Sign of a signed raw amount, for colouring P&L. */
export function signTone(raw: string | null | undefined): 'good' | 'bad' | 'dim' {
  if (!isRaw(raw)) return 'dim';
  const value = BigInt(raw);
  return value > 0n ? 'good' : value < 0n ? 'bad' : 'dim';
}

const LIMIT_LABELS: Record<keyof EffectiveLimits, string> = {
  tradeSizeQuoteRaw: 'Trade size',
  minNetEdgeBps: 'Minimum net edge',
  cooldownSec: 'Cooldown',
  inventoryCapRaw: 'WHSK cap',
  stopLossBps: 'Stop-loss',
  buysEnabled: 'Buys',
  paused: 'Paused',
};

const LIMIT_ORDER: (keyof EffectiveLimits)[] = ['tradeSizeQuoteRaw', 'minNetEdgeBps', 'cooldownSec', 'inventoryCapRaw', 'stopLossBps', 'buysEnabled', 'paused'];

function formatLimit(key: keyof EffectiveLimits, value: EffectiveLimits[keyof EffectiveLimits]): string {
  switch (key) {
    case 'tradeSizeQuoteRaw':
      return formatUsdt(value as string);
    case 'minNetEdgeBps':
      return formatBps(value as number, { signed: false });
    case 'cooldownSec':
      return formatSeconds(value as number);
    case 'inventoryCapRaw':
      return formatWhsk(value as string, { decimals: 0 });
    case 'stopLossBps':
      return formatPercentBps(value as number);
    case 'buysEnabled':
      return value ? 'on' : 'off';
    case 'paused':
      return value ? 'yes' : 'no';
  }
}

export interface LimitRow {
  key: keyof EffectiveLimits;
  label: string;
  base: string;
  effective: string;
  /** The overlay made this limit stricter than the base. */
  tighter: boolean;
}

/** Base against effective for every limit the owner can turn. */
export function limitRows(limits: LiveLimits): LimitRow[] {
  return LIMIT_ORDER.map((key) => ({
    key,
    label: LIMIT_LABELS[key],
    base: formatLimit(key, limits.base[key]),
    effective: formatLimit(key, limits.effective[key]),
    tighter: String(limits.base[key]) !== String(limits.effective[key]),
  }));
}

/** Short chips naming what the owner's overlay changed ("Trade size 10.00 USDT"), plus the preset when there is one. */
export function overlayChips(limits: LiveLimits | null, overlay: Overlay | null): string[] {
  if (!limits) return [];
  const chips = limitRows(limits).filter((row) => row.tighter).map((row) => `${row.label} ${row.effective}`);
  if (overlay?.preset) chips.unshift(`Preset ${overlay.preset.toLowerCase()}`);
  return chips;
}
