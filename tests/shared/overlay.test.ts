import { describe, expect, it } from 'vitest';
import { RISK_PRESETS, type EffectiveLimits, type Overlay, type RiskPreset } from '../../packages/shared/src/live.js';
import { LIMIT_KEYS, applyOverlay, compareLimits, limitChanges, mergeOverlays, parseOverlay, presetOverlay } from '../../packages/shared/src/overlay.js';

const base: EffectiveLimits = {
  tradeSizeQuoteRaw: '25000000',
  minNetEdgeBps: 10,
  cooldownSec: 60,
  inventoryCapRaw: '1500000000000000000000',
  stopLossBps: 150,
  buysEnabled: true,
  paused: false,
};
const overlay = (fields: Partial<EffectiveLimits>, policyVersion = '1'): Overlay => ({ policyVersion, preset: null, ...fields, updatedAtMs: 1, source: 'chat' });

type Case = [keyof EffectiveLimits, string | number | boolean, string | number | boolean];
// [field, a value stricter than the base, a value looser than that stricter value]
const cases: Case[] = [
  ['tradeSizeQuoteRaw', '10000000', '50000000'],
  ['minNetEdgeBps', 50, 5],
  ['cooldownSec', 900, 30],
  ['inventoryCapRaw', '500000000000000000000', '5000000000000000000000'],
  ['stopLossBps', 100, 300],
  ['buysEnabled', false, true],
  ['paused', true, false],
];

describe('applyOverlay', () => {
  it('returns the base when there is no overlay', () => {
    expect(applyOverlay(base, null, '1')).toEqual(base);
  });

  it.each(cases)('%s: a stricter value applies, a looser one never does', (field, stricter, looser) => {
    const tightened = applyOverlay(base, overlay({ [field]: stricter }), '1');
    expect(tightened[field]).toBe(stricter);
    expect({ ...tightened, [field]: base[field] }).toEqual(base);
    const strictBase = { ...base, [field]: stricter } as EffectiveLimits;
    expect(applyOverlay(strictBase, overlay({ [field]: looser }), '1')).toEqual(strictBase);
  });

  it('compares raw amounts as numbers, not as text', () => {
    // As text '10000000' sorts before '9000000'; as numbers 10 USDT is looser than 9 USDT.
    const nine = { ...base, tradeSizeQuoteRaw: '9000000' };
    expect(applyOverlay(nine, overlay({ tradeSizeQuoteRaw: '10000000' }), '1').tradeSizeQuoteRaw).toBe('9000000');
    expect(applyOverlay(base, overlay({ inventoryCapRaw: '999999999999999999999' }), '1').inventoryCapRaw).toBe('999999999999999999999');
  });

  it('ignores an overlay made for another policy version, even a malformed one', () => {
    const strict = overlay({ tradeSizeQuoteRaw: '1', minNetEdgeBps: 999, cooldownSec: 86400, inventoryCapRaw: '1', stopLossBps: 1, buysEnabled: false, paused: true }, '2');
    expect(applyOverlay(base, strict, '1')).toEqual(base);
    expect(applyOverlay(base, { ...overlay({}, '2'), cooldownSec: -5 } as Overlay, '1')).toEqual(base);
  });

  it('refuses a malformed limit field or an unknown key instead of guessing', () => {
    for (const bad of [{ tradeSizeQuoteRaw: '1e6' }, { tradeSizeQuoteRaw: '-5' }, { cooldownSec: -1 }, { minNetEdgeBps: 2.5 }, { paused: 'yes' }, { pause: true }]) {
      expect(() => applyOverlay(base, { ...overlay({}), ...bad } as unknown as Overlay, '1')).toThrow('OVERLAY_INVALID');
    }
    expect(() => applyOverlay({ ...base, stopLossBps: Number.NaN }, null, '1')).toThrow('LIMITS_INVALID');
  });

  it('accepts a hand-written overlay without metadata and does not mutate its inputs', () => {
    const handWritten = { policyVersion: '1', paused: true } as unknown as Overlay;
    const copy = structuredClone(handWritten);
    const baseCopy = structuredClone(base);
    expect(applyOverlay(base, handWritten, '1').paused).toBe(true);
    expect(handWritten).toEqual(copy);
    expect(base).toEqual(baseCopy);
  });
});

describe('presetOverlay', () => {
  it.each(['CONSERVATIVE', 'BALANCED', 'AGGRESSIVE'] as RiskPreset[])('%s takes its five values from RISK_PRESETS and leaves buys and pause alone', (preset) => {
    const o = presetOverlay(preset, '7', 1234, 'console');
    expect(o).toEqual({ policyVersion: '7', preset, ...RISK_PRESETS[preset], updatedAtMs: 1234, source: 'console' });
    expect('buysEnabled' in o || 'paused' in o).toBe(false);
  });

  it('is clipped to the base: AGGRESSIVE never loosens it', () => {
    expect(applyOverlay(base, presetOverlay('AGGRESSIVE', '1', 5, 'chat'), '1')).toEqual(base);
  });

  it('CONSERVATIVE tightens every field it names; buys and pause stay as the base has them', () => {
    expect(applyOverlay(base, presetOverlay('CONSERVATIVE', '1', 5, 'chat'), '1')).toEqual({ ...RISK_PRESETS.CONSERVATIVE, buysEnabled: true, paused: false });
    const strictBase = { ...base, buysEnabled: false, paused: true };
    expect(applyOverlay(strictBase, presetOverlay('BALANCED', '1', 5, 'chat'), '1')).toMatchObject({ buysEnabled: false, paused: true, minNetEdgeBps: 25, cooldownSec: 300 });
  });

  it('refuses an unknown preset', () => {
    expect(() => presetOverlay('YOLO' as RiskPreset, '1', 5, 'chat')).toThrow('UNKNOWN_PRESET');
    expect(() => presetOverlay('toString' as RiskPreset, '1', 5, 'chat')).toThrow('UNKNOWN_PRESET');
  });
});

describe('compareLimits', () => {
  it('classifies only the proposed fields', () => {
    expect(compareLimits(base, { tradeSizeQuoteRaw: '10000000', minNetEdgeBps: 5, cooldownSec: 60, paused: true, buysEnabled: true })).toEqual({
      tighter: ['tradeSizeQuoteRaw', 'paused'],
      looser: ['minNetEdgeBps'],
      unchanged: ['cooldownSec', 'buysEnabled'],
    });
    expect(compareLimits(base, {})).toEqual({ tighter: [], looser: [], unchanged: [] });
  });

  it.each(cases)('%s: stricter is tighter, the base value is unchanged', (field, stricter) => {
    expect(compareLimits(base, { [field]: stricter }).tighter).toEqual([field]);
    expect(compareLimits(base, { [field]: base[field] }).unchanged).toEqual([field]);
    expect(compareLimits({ ...base, [field]: stricter } as EffectiveLimits, { [field]: base[field] }).looser).toEqual([field]);
  });

  it('refuses a malformed proposed value', () => {
    expect(() => compareLimits(base, { tradeSizeQuoteRaw: '10.5' })).toThrow('LIMITS_INVALID');
  });
});

describe('mergeOverlays', () => {
  it('keeps the stricter value of each field and the union of the fields', () => {
    const current = { ...overlay({ tradeSizeQuoteRaw: '5000000', cooldownSec: 900 }), preset: 'CONSERVATIVE' as const };
    const next = { ...overlay({ tradeSizeQuoteRaw: '10000000', paused: true }), updatedAtMs: 9 };
    // The merged values are not CONSERVATIVE's, so the label goes.
    expect(mergeOverlays(current, next)).toEqual({ policyVersion: '1', preset: null, tradeSizeQuoteRaw: '5000000', cooldownSec: 900, paused: true, updatedAtMs: 9, source: 'chat' });
  });

  it('keeps a preset label only while the merged fields give that preset', () => {
    const balanced = presetOverlay('BALANCED', '1', 1, 'chat');
    expect(mergeOverlays(null, balanced).preset).toBe('BALANCED');
    // Pausing does not touch the five preset fields.
    expect(mergeOverlays(balanced, overlay({ paused: true })).preset).toBe('BALANCED');
    expect(mergeOverlays(balanced, overlay({ tradeSizeQuoteRaw: '5000000' })).preset).toBeNull();
    // The stricter preset wins field by field, and so does its label.
    expect(mergeOverlays(presetOverlay('CONSERVATIVE', '1', 1, 'chat'), presetOverlay('AGGRESSIVE', '1', 2, 'chat')).preset).toBe('CONSERVATIVE');
    // A label claimed by a partial overlay is dropped.
    expect(mergeOverlays(null, { ...overlay({ cooldownSec: 300 }), preset: 'BALANCED' }).preset).toBeNull();
  });

  it('compares after clipping to the base when the base is given', () => {
    // AGGRESSIVE clipped to this base is the base itself.
    expect(mergeOverlays(null, presetOverlay('AGGRESSIVE', '1', 1, 'chat'), base).preset).toBe('AGGRESSIVE');
    // BALANCED's 25 USDT and 1,500 WHSK equal the base, so its two tightened fields are enough.
    expect(mergeOverlays(null, { ...overlay({ minNetEdgeBps: 25, cooldownSec: 300 }), preset: 'BALANCED' }, base).preset).toBe('BALANCED');
    expect(mergeOverlays(overlay({ cooldownSec: 900 }), presetOverlay('BALANCED', '1', 1, 'chat'), base).preset).toBeNull();
    expect(mergeOverlays(null, presetOverlay('BALANCED', '1', 1, 'chat'), { ...base, stopLossBps: Number.NaN }).preset).toBeNull();
  });

  it('drops an overlay in force for another policy version', () => {
    expect(mergeOverlays(overlay({ paused: true }, '0'), overlay({ cooldownSec: 300 }))).toEqual(overlay({ cooldownSec: 300 }));
  });

  it('refuses to merge into a malformed overlay', () => {
    expect(() => mergeOverlays({ ...overlay({}), cooldownSec: -5 } as Overlay, overlay({ paused: true }))).toThrow('OVERLAY_INVALID');
  });
});

describe('parseOverlay', () => {
  it('returns a clean copy of a valid overlay and refuses anything else', () => {
    expect(parseOverlay(presetOverlay('BALANCED', '1', 3, 'file'))).toEqual(presetOverlay('BALANCED', '1', 3, 'file'));
    for (const bad of [null, [], 'x', { ...overlay({}), source: 'model' }, { ...overlay({}), preset: 'YOLO' }, { ...overlay({}), extra: 1 }, { ...overlay({}), policyVersion: '' }]) {
      expect(() => parseOverlay(bad)).toThrow('OVERLAY_INVALID');
    }
  });
});

describe('limitChanges', () => {
  it('marks tighter, looser within the base, and looser past the base', () => {
    expect(limitChanges(base, base, { tradeSizeQuoteRaw: '10000000' })).toEqual([{ field: 'tradeSizeQuoteRaw', from: '25000000', to: '10000000', direction: 'TIGHTER', pastBase: false }]);
    expect(limitChanges(base, base, { tradeSizeQuoteRaw: '50000000' })).toEqual([{ field: 'tradeSizeQuoteRaw', from: '25000000', to: '50000000', direction: 'LOOSER', pastBase: true }]);
    const current = { ...base, tradeSizeQuoteRaw: '5000000' };
    expect(limitChanges(current, base, { tradeSizeQuoteRaw: '10000000' })).toEqual([{ field: 'tradeSizeQuoteRaw', from: '5000000', to: '10000000', direction: 'LOOSER', pastBase: false }]);
    expect(limitChanges(base, base, { tradeSizeQuoteRaw: '25000000', paused: false })).toEqual([]);
  });

  it('lists the knobs in display order', () => {
    expect(LIMIT_KEYS).toEqual(['tradeSizeQuoteRaw', 'minNetEdgeBps', 'cooldownSec', 'inventoryCapRaw', 'stopLossBps', 'buysEnabled', 'paused']);
  });
});
