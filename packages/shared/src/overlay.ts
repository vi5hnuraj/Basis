import { RISK_PRESETS, type EffectiveLimits, type Overlay, type RiskPreset } from './live.js';

/**
 * The owner's overlay: a restriction on the running agent that can only make each limit stricter than the base
 * (what the on-chain policy and the agent's configuration allow). Pure and browser-safe, so the strategy process,
 * the server and the console apply it the same way.
 *
 * Stricter means: a smaller trade size, a larger minimum net edge, a longer cooldown, a smaller WHSK cap, a smaller
 * stop-loss, buys off, paused on.
 */
export type LimitKey = keyof EffectiveLimits;

/** Every knob, in display order. */
export const LIMIT_KEYS: readonly LimitKey[] = Object.freeze([
  'tradeSizeQuoteRaw',
  'minNetEdgeBps',
  'cooldownSec',
  'inventoryCapRaw',
  'stopLossBps',
  'buysEnabled',
  'paused',
] as const);

type Rule = 'smallerRaw' | 'larger' | 'smaller' | 'falseWins' | 'trueWins';
const RULES: Readonly<Record<LimitKey, Rule>> = Object.freeze({
  tradeSizeQuoteRaw: 'smallerRaw',
  minNetEdgeBps: 'larger',
  cooldownSec: 'larger',
  inventoryCapRaw: 'smallerRaw',
  stopLossBps: 'smaller',
  buysEnabled: 'falseWins',
  paused: 'trueWins',
});

const OVERLAY_KEYS = new Set<string>(['policyVersion', 'preset', 'updatedAtMs', 'source', ...LIMIT_KEYS]);
const SOURCES = new Set<string>(['chat', 'console', 'file']);
const RAW = /^(0|[1-9][0-9]*)$/;

function validValue(key: LimitKey, v: unknown): boolean {
  switch (key) {
    case 'tradeSizeQuoteRaw':
    case 'inventoryCapRaw':
      return typeof v === 'string' && v.length <= 78 && RAW.test(v);
    case 'minNetEdgeBps':
      return Number.isSafeInteger(v);
    case 'cooldownSec':
    case 'stopLossBps':
      return Number.isSafeInteger(v) && (v as number) >= 0;
    case 'buysEnabled':
    case 'paused':
      return typeof v === 'boolean';
  }
}

function setLimit<K extends LimitKey>(target: Partial<EffectiveLimits>, key: K, value: EffectiveLimits[K]): void {
  target[key] = value;
}

/** 1 when `a` is stricter than `b`, -1 when looser, 0 when equal. Both values must already be valid. */
export function compareStrictness<K extends LimitKey>(key: K, a: EffectiveLimits[K], b: EffectiveLimits[K]): -1 | 0 | 1 {
  if (a === b) return 0;
  switch (RULES[key]) {
    case 'smallerRaw': {
      // Decimal strings compare as numbers: '9' is smaller than '10'.
      const x = BigInt(a as string);
      const y = BigInt(b as string);
      return x === y ? 0 : x < y ? 1 : -1;
    }
    case 'smaller':
      return (a as number) < (b as number) ? 1 : -1;
    case 'larger':
      return (a as number) > (b as number) ? 1 : -1;
    case 'falseWins':
      return a === false ? 1 : -1;
    case 'trueWins':
      return a === true ? 1 : -1;
  }
}

/** A validated copy of a full set of limits. Throws LIMITS_INVALID. */
function checkLimits(limits: EffectiveLimits): EffectiveLimits {
  if (limits === null || typeof limits !== 'object') throw Error('LIMITS_INVALID');
  const out: Partial<EffectiveLimits> = {};
  for (const key of LIMIT_KEYS) {
    const v = limits[key];
    if (!validValue(key, v)) throw Error('LIMITS_INVALID');
    setLimit(out, key, v);
  }
  return out as EffectiveLimits;
}

/**
 * Strict validation of an overlay as read from a file or a request. Unknown keys are refused because they may be a
 * misspelled restriction the owner believes is in force. Returns a clean copy. Throws OVERLAY_INVALID.
 */
export function parseOverlay(value: unknown): Overlay {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw Error('OVERLAY_INVALID');
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) if (!OVERLAY_KEYS.has(key)) throw Error('OVERLAY_INVALID');
  if (typeof v.policyVersion !== 'string' || v.policyVersion.length === 0 || v.policyVersion.length > 78) throw Error('OVERLAY_INVALID');
  if (v.preset !== null && !(typeof v.preset === 'string' && Object.hasOwn(RISK_PRESETS, v.preset))) throw Error('OVERLAY_INVALID');
  if (!Number.isSafeInteger(v.updatedAtMs) || (v.updatedAtMs as number) < 0) throw Error('OVERLAY_INVALID');
  if (typeof v.source !== 'string' || !SOURCES.has(v.source)) throw Error('OVERLAY_INVALID');
  const out: Overlay = { policyVersion: v.policyVersion, preset: v.preset as RiskPreset | null, updatedAtMs: v.updatedAtMs as number, source: v.source as Overlay['source'] };
  for (const key of LIMIT_KEYS) {
    const field = v[key];
    if (field === undefined) continue;
    if (!validValue(key, field)) throw Error('OVERLAY_INVALID');
    setLimit(out, key, field as EffectiveLimits[typeof key]);
  }
  return out;
}

/**
 * Field-wise stricter of the base and the overlay. An overlay made for another policy version is ignored: a new
 * policy discards it. Only the limit fields of the overlay are checked here (a hand-written file may lack the
 * metadata); a malformed limit field or an unknown key throws OVERLAY_INVALID, and the caller should then hold.
 */
export function applyOverlay(base: EffectiveLimits, overlay: Overlay | null, policyVersion: string): EffectiveLimits {
  const out = checkLimits(base);
  if (overlay === null || overlay === undefined || overlay.policyVersion !== policyVersion) return out;
  if (typeof overlay !== 'object') throw Error('OVERLAY_INVALID');
  for (const key of Object.keys(overlay)) if (!OVERLAY_KEYS.has(key)) throw Error('OVERLAY_INVALID');
  for (const key of LIMIT_KEYS) {
    const v = overlay[key];
    if (v === undefined) continue;
    if (!validValue(key, v)) throw Error('OVERLAY_INVALID');
    if (compareStrictness(key, v, out[key]) > 0) setLimit(out, key, v);
  }
  return out;
}

/**
 * Classifies each proposed field against `base`. Only fields present in `proposed` are listed; a field equal to the
 * base is `unchanged`. Throws LIMITS_INVALID on a malformed value.
 */
export function compareLimits(
  base: EffectiveLimits,
  proposed: Partial<EffectiveLimits>,
): { tighter: (keyof EffectiveLimits)[]; looser: (keyof EffectiveLimits)[]; unchanged: (keyof EffectiveLimits)[] } {
  const b = checkLimits(base);
  const out = { tighter: [] as LimitKey[], looser: [] as LimitKey[], unchanged: [] as LimitKey[] };
  for (const key of LIMIT_KEYS) {
    const v = proposed[key];
    if (v === undefined) continue;
    if (!validValue(key, v)) throw Error('LIMITS_INVALID');
    const c = compareStrictness(key, v, b[key]);
    (c > 0 ? out.tighter : c < 0 ? out.looser : out.unchanged).push(key);
  }
  return out;
}

/** The preset's five values as an overlay; buys and pause are left as they are. `applyOverlay` clips it to the base. */
export function presetOverlay(preset: RiskPreset, policyVersion: string, nowMs: number, source: Overlay['source']): Overlay {
  if (typeof preset !== 'string' || !Object.hasOwn(RISK_PRESETS, preset)) throw Error('UNKNOWN_PRESET');
  return { policyVersion, preset, ...RISK_PRESETS[preset], updatedAtMs: nowMs, source };
}

const PRESET_KEYS = ['tradeSizeQuoteRaw', 'minNetEdgeBps', 'cooldownSec', 'inventoryCapRaw', 'stopLossBps'] as const;

/**
 * The first candidate preset whose five values the overlay gives, or null. With `base`, both sides are compared after
 * clipping to it (what the agent would use); without it, the overlay must hold the preset's exact values.
 */
function presetLabel(candidates: (RiskPreset | null)[], overlay: Overlay, base: EffectiveLimits | undefined): RiskPreset | null {
  for (const preset of candidates) {
    if (preset === null) continue;
    try {
      if (base) {
        const got = applyOverlay(base, overlay, overlay.policyVersion);
        const want = applyOverlay(base, presetOverlay(preset, overlay.policyVersion, 0, 'chat'), overlay.policyVersion);
        if (PRESET_KEYS.every((k) => got[k] === want[k])) return preset;
      } else if (PRESET_KEYS.every((k) => overlay[k] === RISK_PRESETS[preset][k])) {
        return preset;
      }
    } catch {
      // A malformed base gives no label.
    }
  }
  return null;
}

/**
 * Field-wise stricter of the overlay in force and a new one. An overlay in force for another policy version is
 * dropped. A preset label (the new one first, then the one in force) is kept only when the merged fields give that
 * preset's values, clipped to `base` when it is passed; otherwise it is null. Throws OVERLAY_INVALID when either
 * overlay is malformed.
 */
export function mergeOverlays(current: Overlay | null, next: Overlay, base?: EffectiveLimits): Overlay {
  const n = parseOverlay(next);
  const c = current === null || current === undefined || current.policyVersion !== n.policyVersion ? null : parseOverlay(current);
  const out: Overlay = { policyVersion: n.policyVersion, preset: null, updatedAtMs: n.updatedAtMs, source: n.source };
  for (const key of LIMIT_KEYS) {
    const a = c?.[key];
    const b = n[key];
    const v = a === undefined ? b : b === undefined ? a : compareStrictness(key, b, a) > 0 ? b : a;
    if (v !== undefined) setLimit(out, key, v);
  }
  out.preset = presetLabel([n.preset, c?.preset ?? null], out, base);
  return out;
}

/** The write tools that build an `ActionPreview`. */
export type PreviewTool = 'set_position_size' | 'set_trade_frequency' | 'set_risk_appetite' | 'set_target_assets' | 'pause_trading';

export interface PreviewChange {
  field: LimitKey;
  /** The value in force now (the effective limits, plus an overlay written since the agent's last tick). */
  from: string | number | boolean;
  to: string | number | boolean;
  direction: 'TIGHTER' | 'LOOSER';
  /** LOOSER only: `to` is also looser than the base, which only the owner can change (on-chain policy or agent configuration). */
  pastBase: boolean;
}

/** A change the chat prepared. It does nothing until the owner confirms it, and the server builds every number in it. */
export interface ActionPreview {
  id: string;
  tool: PreviewTool;
  summary: string;
  changes: PreviewChange[];
  /** Nothing is looser: confirming applies it at once. */
  appliesNow: boolean;
  /** Something is looser: confirming is refused (see `notes` for what the owner can do instead). */
  needsOwnerSignature: boolean;
  /** The fields this preview sets. Confirming merges them, field-wise stricter, into the overlay in force. */
  overlay: Overlay;
  policyVersion: string;
  expiresAtMs: number;
  /** Plain-language reasons, built from the server's numbers, for each change that cannot be applied here. */
  notes: string[];
}

/** One `PreviewChange` per requested field that differs from `current`; looser ones are also checked against `base`. */
export function limitChanges(current: EffectiveLimits, base: EffectiveLimits, requested: Partial<EffectiveLimits>): PreviewChange[] {
  const cur = checkLimits(current);
  const b = checkLimits(base);
  const changes: PreviewChange[] = [];
  for (const key of LIMIT_KEYS) {
    const to = requested[key];
    if (to === undefined) continue;
    if (!validValue(key, to)) throw Error('LIMITS_INVALID');
    const c = compareStrictness(key, to, cur[key]);
    if (c === 0) continue;
    changes.push({ field: key, from: cur[key], to, direction: c > 0 ? 'TIGHTER' : 'LOOSER', pastBase: c < 0 && compareStrictness(key, to, b[key]) < 0 });
  }
  return changes;
}
