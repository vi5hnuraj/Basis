import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { LimitsCard, PolicyEditor } from '../../apps/web/src/components/LimitsCard';
import {
  buildPolicyMessage,
  changedFields,
  fieldsFromState,
  validateFields,
  type PolicyField,
  type PolicyFields,
} from '../../apps/web/src/lib/policyForm';
import type { State } from '../../apps/web/src/types';
import { SimulationSession } from '../../apps/worker/src/simulation';
import { parsePolicyProposal } from '../../packages/shared/src/index';

const state: State = new SimulationSession('t').getState();
const live: PolicyFields = { target: '30', buy: '2', cooldown: '60', slippage: '0.3' };

const TARGET_ERROR = 'Target must be between 0 and 100%, with at most two decimals.';
const SLIPPAGE_ERROR = 'Slippage must be between 0 and 5%, with at most two decimals.';
const COOLDOWN_ERROR = 'Cooldown must be a whole number of seconds.';
const COOLDOWN_MAX_ERROR = 'Cooldown must be at most 86,400 seconds (24 hours).';
const AMOUNT_ERROR = 'Enter a non-negative decimal amount, not scientific notation.';
const PRECISION_ERROR = 'Use at most 6 decimal places.';
const TOO_LARGE_ERROR = 'Single buy is too large.';

const errorOf = (field: PolicyField, value: string) => validateFields({ ...live, [field]: value })[field];

// Integer arithmetic only, so it does not share a failure mode with the code under test.
function percentText(bps: number, padded = false): string {
  const whole = Math.floor(bps / 100);
  const fraction = String(bps % 100).padStart(2, '0');
  const short = fraction.replace(/0+$/, '');
  if (padded) return `${whole}.${fraction}`;
  return short ? `${whole}.${short}` : String(whole);
}

// The server's answer to a message: its READY draft, or null when it throws or does not understand it.
function draftOf(message: string) {
  try {
    const draft = parsePolicyProposal(message, { policy: state.policy, strategy: state.strategy }, { expectedVersion: '1', quoteDecimals: 6 });
    return draft.status === 'READY' ? draft : null;
  } catch {
    return null;
  }
}

type Draft = NonNullable<ReturnType<typeof draftOf>>;

const patchValue: Record<PolicyField, (draft: Draft) => unknown> = {
  target: draft => draft.strategyPatch.targetRiskWeightBps,
  buy: draft => draft.chainPatch.maxBuyPerTradeQuoteRaw,
  cooldown: draft => draft.chainPatch.minTradeIntervalSec,
  slippage: draft => draft.chainPatch.maxQuoteSlippageBps,
};

// Written out here, not taken from the code under test, so the grammar is checked from outside.
const rawClause: Record<PolicyField, (text: string) => string> = {
  target: text => `target ${text}%`,
  buy: text => `buy limit ${text} USDT`,
  cooldown: text => `cooldown ${text} seconds`,
  slippage: text => `slippage ${text}%`,
};

/**
 * Every place the form and the server parser disagree for one field. A "good" value must pass the form
 * and produce a READY draft with the expected patch; a "bad" value must fail the form and the parser.
 */
function disagreements(field: PolicyField, good: [string, unknown][], bad: string[]): string[] {
  const found: string[] = [];
  for (const [text, expected] of good) {
    const current = { ...live, [field]: text };
    const message = buildPolicyMessage(live, current);
    const draft = message === null ? null : draftOf(message);
    if (validateFields(current)[field] !== undefined) found.push(`${field} "${text}": the form rejects it`);
    else if (draft === null) found.push(`${field} "${text}": no READY draft from ${JSON.stringify(message)}`);
    else if (patchValue[field](draft) !== expected) found.push(`${field} "${text}": patch ${String(patchValue[field](draft))}, expected ${String(expected)}`);
  }
  for (const text of bad) {
    if (validateFields({ ...live, [field]: text })[field] === undefined) found.push(`${field} "${text}": the form accepts it`);
    if (draftOf(rawClause[field](text)) !== null) found.push(`${field} "${text}": the server accepts it`);
  }
  return found;
}

describe('form values from the live policy', () => {
  it('starts a new session at the values the server really has, not at invented ones', () => {
    expect(fieldsFromState(state)).toEqual({ target: '30', buy: '2', cooldown: '60', slippage: '0.3' });
  });
  it('shows a confirmed policy at full precision and without thousands separators', () => {
    const session = new SimulationSession('confirmed');
    const draft = session.proposePolicy('target 20.05%; buy limit 1234.567891 USDT; cooldown 0 seconds; slippage 0.05%');
    expect(fieldsFromState(session.confirmPolicy(draft.id))).toEqual({ target: '20.05', buy: '1234.567891', cooldown: '0', slippage: '0.05' });
  });
  it('is exact for every basis point', () => {
    const wrong: string[] = [];
    for (let bps = 0; bps <= 10000; bps++) {
      const fake = { strategy: { targetRiskWeightBps: bps }, policy: { maxQuoteSlippageBps: bps, maxBuyPerTradeQuoteRaw: '1', minTradeIntervalSec: 0 } } as unknown as State;
      const fields = fieldsFromState(fake);
      if (fields.target !== percentText(bps) || fields.slippage !== percentText(bps)) wrong.push(`${bps}: ${fields.target} / ${fields.slippage}`);
    }
    expect(wrong).toEqual([]);
  });
  it('leaves a missing amount blank instead of printing the word Unavailable into an input', () => {
    const missing = { strategy: { targetRiskWeightBps: 3000 }, policy: { maxQuoteSlippageBps: 30, maxBuyPerTradeQuoteRaw: null, minTradeIntervalSec: 60 } } as unknown as State;
    expect(fieldsFromState(missing).buy).toBe('');
  });
});

describe('changed fields', () => {
  it('reports nothing for the live values', () => {
    expect(changedFields(live, { ...live })).toEqual([]);
  });
  it('compares numerically: 30 is 30.0, 2 is 2.000000, 60 is 060, 0.3 is 0.30, and spaces do not count', () => {
    expect(changedFields(live, { target: '30.0', buy: '2.000000', cooldown: '060', slippage: '0.30' })).toEqual([]);
    expect(changedFields(live, { ...live, target: ' 30 ' })).toEqual([]);
  });
  it('reports the fields that differ, in form order', () => {
    expect(changedFields(live, { ...live, slippage: '0.5', target: '20' })).toEqual(['target', 'slippage']);
    expect(changedFields(live, { target: '31', buy: '3', cooldown: '61', slippage: '0.31' })).toEqual(['target', 'buy', 'cooldown', 'slippage']);
  });
  it('counts invalid input as changed, even when it is identical on both sides', () => {
    expect(changedFields(live, { ...live, cooldown: '1.5' })).toEqual(['cooldown']);
    expect(changedFields({ ...live, buy: 'abc' }, { ...live, buy: 'abc' })).toEqual(['buy']);
    expect(changedFields(live, { ...live, target: '' })).toEqual(['target']);
  });
});

describe('validation', () => {
  it('accepts the live values and each end of every range the server accepts', () => {
    expect(validateFields(live)).toEqual({});
    expect(validateFields({ target: '0', buy: '0', cooldown: '0', slippage: '0' })).toEqual({});
    expect(validateFields({ target: '100', buy: '0.000001', cooldown: '86400', slippage: '5' })).toEqual({});
    expect(validateFields({ target: ' 20 ', buy: ' 1.5 ', cooldown: ' 300 ', slippage: ' 0.5 ' })).toEqual({});
  });
  it('rejects a bad target: blank, negative, scientific, three decimals, over 100%', () => {
    for (const value of ['', ' ', '-1', '1e2', '20.123', '100.01', '101', '.5', '5.', 'abc', '20%']) expect(errorOf('target', value)).toBe(TARGET_ERROR);
  });
  it('rejects a bad slippage, including the 5% ceiling the server enforces', () => {
    for (const value of ['', '-0.1', '1e-1', '0.001', '5.01', '6', '100', '.5', 'abc']) expect(errorOf('slippage', value)).toBe(SLIPPAGE_ERROR);
  });
  it('rejects a bad cooldown: not a whole number, or more than a day', () => {
    for (const value of ['', '-1', '1.5', '1e3', '3 0', 'abc']) expect(errorOf('cooldown', value)).toBe(COOLDOWN_ERROR);
    for (const value of ['86401', '9'.repeat(30)]) expect(errorOf('cooldown', value)).toBe(COOLDOWN_MAX_ERROR);
  });
  it('rejects a bad single buy with the amount parser\'s own message', () => {
    for (const value of ['', '-1', '1e6', 'Infinity', '.5', '5.', '1,5', 'abc']) expect(errorOf('buy', value)).toBe(AMOUNT_ERROR);
    expect(errorOf('buy', '0.0000001')).toBe(PRECISION_ERROR);
    expect(errorOf('buy', `1${'0'.repeat(72)}`)).toBe(TOO_LARGE_ERROR);
  });
  it('reports each invalid field on its own and says nothing about the valid ones', () => {
    const errors = validateFields({ target: '101', buy: '2', cooldown: '1.5', slippage: '0.3' });
    expect(errors).toEqual({ target: TARGET_ERROR, cooldown: COOLDOWN_ERROR });
  });
});

describe('policy message', () => {
  it('contains only the changed clauses', () => {
    expect(buildPolicyMessage(live, { ...live, target: '20' })).toBe('target 20%');
    expect(buildPolicyMessage(live, { ...live, buy: '1' })).toBe('buy limit 1 USDT');
    expect(buildPolicyMessage(live, { ...live, cooldown: '300' })).toBe('cooldown 300 seconds');
    expect(buildPolicyMessage(live, { ...live, slippage: '0.5' })).toBe('slippage 0.5%');
    expect(buildPolicyMessage(live, { ...live, target: '20', cooldown: '300' })).toBe('target 20%; cooldown 300 seconds');
  });
  it('keeps one fixed clause order and uses all four when all four change', () => {
    expect(buildPolicyMessage(live, { target: '20', buy: '1', cooldown: '300', slippage: '0.5' })).toBe('target 20%; buy limit 1 USDT; cooldown 300 seconds; slippage 0.5%');
    expect(buildPolicyMessage(live, { ...live, slippage: '1', buy: '3' })).toBe('buy limit 3 USDT; slippage 1%');
  });
  it('is null when nothing changed, including a change that only rewrites the same number', () => {
    expect(buildPolicyMessage(live, { ...live })).toBeNull();
    expect(buildPolicyMessage(live, { target: '30.0', buy: '2.0', cooldown: '060', slippage: '0.30' })).toBeNull();
  });
  it('is null while any field is invalid, even when another field changed', () => {
    expect(buildPolicyMessage(live, { ...live, target: '20', cooldown: '1.5' })).toBeNull();
    expect(buildPolicyMessage(live, { ...live, slippage: '6' })).toBeNull();
    expect(buildPolicyMessage(live, { ...live, buy: '' })).toBeNull();
  });
  it('sends the trimmed value', () => {
    expect(buildPolicyMessage(live, { ...live, target: ' 20 ' })).toBe('target 20%');
  });
});

describe('agreement with the server parser', () => {
  it('turns a message with all four clauses into a READY draft with exactly the expected patch', () => {
    const message = buildPolicyMessage({ target: '99', buy: '99', cooldown: '9', slippage: '1' }, { target: '20', buy: '1', cooldown: '300', slippage: '0.3' });
    expect(message).toBe('target 20%; buy limit 1 USDT; cooldown 300 seconds; slippage 0.3%');
    const draft = draftOf(message ?? '');
    expect(draft?.status).toBe('READY');
    expect(draft?.strategyPatch).toEqual({ targetRiskWeightBps: 2000 });
    expect(draft?.chainPatch).toEqual({ maxBuyPerTradeQuoteRaw: '1000000', minTradeIntervalSec: 300, maxQuoteSlippageBps: 30 });
  });
  it('changes only the limit that was edited', () => {
    const patches = (current: PolicyFields) => {
      const draft = draftOf(buildPolicyMessage(live, current) ?? '');
      return { strategy: draft?.strategyPatch, chain: draft?.chainPatch };
    };
    expect(patches({ ...live, target: '20' })).toEqual({ strategy: { targetRiskWeightBps: 2000 }, chain: {} });
    expect(patches({ ...live, buy: '1' })).toEqual({ strategy: {}, chain: { maxBuyPerTradeQuoteRaw: '1000000' } });
    expect(patches({ ...live, cooldown: '300' })).toEqual({ strategy: {}, chain: { minTradeIntervalSec: 300 } });
    expect(patches({ ...live, slippage: '0.5' })).toEqual({ strategy: {}, chain: { maxQuoteSlippageBps: 50 } });
  });
  it('agrees on every basis point of the target, up to 100% and the first one past it', () => {
    const good: [string, number][] = [[' 20 ', 2000], ['\t20.5\n', 2050]];
    const bad = ['', ' ', '-1', '1e2', '20.123', '.5', '5.', 'abc', '20%', '101', '1000'];
    for (let bps = 0; bps <= 10001; bps++) {
      if (bps === 3000) continue; // the live value: there is no clause to send
      for (const text of [percentText(bps), percentText(bps, true)]) {
        if (bps <= 10000) good.push([text, bps]);
        else bad.push(text);
      }
    }
    expect(disagreements('target', good, bad)).toEqual([]);
  });
  it('agrees on every basis point of the slippage, up to the 5% ceiling and the first one past it', () => {
    const good: [string, number][] = [];
    const bad = ['', '-0.1', '1e-1', '0.001', '.5', 'abc', '6', '100'];
    for (let bps = 0; bps <= 501; bps++) {
      if (bps === 30) continue; // the live value
      for (const text of [percentText(bps), percentText(bps, true)]) {
        if (bps <= 500) good.push([text, bps]);
        else bad.push(text);
      }
    }
    expect(disagreements('slippage', good, bad)).toEqual([]);
  });
  it('agrees on the cooldown, including zero and the one-day ceiling', () => {
    const good: [string, number][] = [['0', 0], ['1', 1], ['300', 300], ['0300', 300], ['86400', 86400]];
    const bad = ['', '-1', '1.5', '1e3', '3 0', 'abc', '86401', '9'.repeat(30)];
    expect(disagreements('cooldown', good, bad)).toEqual([]);
  });
  it('agrees on the single buy, including zero, six decimals and the uint256 boundary', () => {
    const max = (1n << 256n) - 1n;
    const text = (raw: bigint) => `${raw / 1000000n}.${String(raw % 1000000n).padStart(6, '0')}`;
    const good: [string, string][] = [
      ['0', '0'],
      ['1', '1000000'],
      ['2.5', '2500000'],
      ['0.000001', '1'],
      ['1234.567891', '1234567891'],
      ['01', '1000000'],
      ['1.50', '1500000'],
      [text(max), max.toString()],
    ];
    const bad = ['', '-1', '1e6', 'Infinity', '.5', '5.', '1,5', 'abc', '0.0000001', `1${'0'.repeat(72)}`, text(max + 1n)];
    expect(disagreements('buy', good, bad)).toEqual([]);
  });
});

const cardProps = (props: Partial<Parameters<typeof LimitsCard>[0]> = {}): Parameters<typeof LimitsCard>[0] => ({
  state,
  hasSession: false,
  mutationDisabled: true,
  busy: false,
  hasDraft: false,
  onPreview: () => {},
  onReviewDraft: () => {},
  ...props,
});
const card = (props: Partial<Parameters<typeof LimitsCard>[0]> = {}) => renderToStaticMarkup(React.createElement(LimitsCard, cardProps(props)));

const editor = (props: Partial<Parameters<typeof PolicyEditor>[0]> = {}) =>
  renderToStaticMarkup(
    React.createElement(PolicyEditor, {
      mode: 'guided',
      onMode: () => {},
      live,
      fields: live,
      onField: () => {},
      text: '',
      onText: () => {},
      disabled: false,
      busy: false,
      hasDraft: false,
      onPreview: () => {},
      onReviewDraft: () => {},
      onCancel: () => {},
      ...props,
    }),
  );

const previewButton = (html: string) => /<button[^>]*>Preview policy changes<\/button>/.exec(html)?.[0] ?? '';
const inputs = (html: string) => html.match(/<input[^>]*>/g) ?? [];

describe('limits card, example view', () => {
  const html = card();
  it('shows the read-only box, the badge and the validity details, and offers no way to edit', () => {
    expect(html).toContain('Trading limits');
    expect(html).toContain('B0 · BOUNDED');
    expect(html).toContain('You’re viewing a read-only example. Open a synthetic sandbox to change its limits. Public demo state cannot be changed.');
    expect(html).toContain('Validity &amp; exit limits');
    expect(html).not.toContain('Change limits');
    expect(html).not.toContain('Preview policy changes');
    expect(html).not.toContain('<form');
  });
  it('lists the eight limits with the values and formatting of the live policy', () => {
    for (const [label, value] of [
      ['Target / rebalance band', '30% / ±5%'],
      ['Buy budget used', '0 / 10 USDT'],
      ['Single buy limit', '2 USDT'],
      ['WHSK inventory cap', '100 WHSK'],
      ['Minimum interval', '60 seconds'],
      ['Slippage / quote age', '0.3% / 30s'],
      ['New exposure', 'Allowed within limits'],
      ['Daily buy budget', '0 / 5 USDT'],
    ]) {
      expect(html).toContain(`<dt>${label}</dt><dd>${value}</dd>`);
    }
    expect(html).toContain('2100-01-01 00:00:00 UTC');
    expect(html).toContain('10 WHSK / 10s');
  });
  it('keeps the footnote and never prints a dollar sign', () => {
    expect(html).toContain('Selling does not replenish the cumulative gross buy budget. Synthetic checks are not proof of deployed on-chain protection.');
    expect(html).not.toContain('$');
  });
  it('says Unavailable for an unknown amount instead of 0', () => {
    const unknown = { ...state, budgets: { ...state.budgets, sessionGrossBuyQuoteRaw: null } } as unknown as State;
    const unknownHtml = card({ state: unknown });
    expect(unknownHtml).toContain('Unavailable / 10 USDT');
    expect(unknownHtml).not.toContain('0 / 10 USDT');
  });
  it('shows New exposure as Blocked once the session is no longer active', () => {
    const paused = { ...state, status: 'PAUSED' } as unknown as State;
    expect(card({ state: paused })).toContain('<dt>New exposure</dt><dd>Blocked</dd>');
  });
});

describe('limits card, session view', () => {
  it('offers Change limits, collapsed, with the editor closed', () => {
    const html = card({ hasSession: true, mutationDisabled: false });
    expect(html).toContain('Change limits');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('aria-controls');
    expect(html).not.toContain('read-only example');
    expect(html).not.toContain('Preview policy changes');
    expect(html).not.toContain('$');
  });
  it('disables Change limits while the session cannot be changed', () => {
    const html = card({ hasSession: true, mutationDisabled: true });
    expect(/<button[^>]*>Change limits<\/button>/.exec(html)?.[0]).toContain('disabled=""');
  });
});

describe('policy editor, guided mode', () => {
  it('prefills the four inputs from the live policy, with the old labels, and offers no preview yet', () => {
    const html = editor();
    for (const label of ['WHSK target (%)', 'Single buy (USDT)', 'Cooldown (seconds)', 'Slippage (%)']) expect(html).toContain(label);
    expect(inputs(html).map(tag => /value="([^"]*)"/.exec(tag)?.[1])).toEqual(['30', '2', '60', '0.3']);
    expect(previewButton(html)).toContain('disabled=""');
    expect(html).not.toContain('aria-invalid');
    expect(html).not.toContain('Changed from');
  });
  it('marks a changed field in words and enables the preview', () => {
    const html = editor({ fields: { ...live, target: '20' } });
    expect(html).toContain('limits-changed');
    expect(html).toContain('Changed from 30%');
    expect(previewButton(html)).not.toContain('disabled');
  });
  it('shows the error under an invalid field, linked to the input, and blocks the preview', () => {
    const html = editor({ fields: { ...live, target: '101', buy: '1' } });
    const errorId = /<p id="([^"]+)" class="limits-field-error">/.exec(html)?.[1];
    expect(html).toContain(TARGET_ERROR);
    expect(errorId).toBeTruthy();
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
    expect(inputs(html).find(tag => tag.includes('aria-invalid="true"'))).toContain(`aria-describedby="${errorId}"`);
    expect(previewButton(html)).toContain('disabled=""');
    expect(html).not.toContain('role="alert"');
  });
  it('groups the controls and reports the active mode with aria-pressed', () => {
    const html = editor();
    expect(html).toContain('aria-label="Editing mode"');
    expect(html).toContain('aria-label="Limits to change"');
    expect(/<button[^>]*>Guided controls<\/button>/.exec(html)?.[0]).toContain('aria-pressed="true"');
    expect(/<button[^>]*>Text commands<\/button>/.exec(html)?.[0]).toContain('aria-pressed="false"');
  });
  it('locks the inputs and the preview while the session cannot be changed, and says when it is waiting', () => {
    const locked = editor({ disabled: true, fields: { ...live, target: '20' } });
    expect(inputs(locked)).toHaveLength(4);
    expect(inputs(locked).every(tag => tag.includes('disabled=""'))).toBe(true);
    expect(previewButton(locked)).toContain('disabled=""');
    const busy = editor({ busy: true, fields: { ...live, target: '20' } });
    expect(busy).toContain('Waiting for server…');
    expect(busy).not.toContain('>Preview policy changes<');
  });
  it('keeps Cancel available and shows Review saved draft only when a draft exists', () => {
    const withDraft = editor({ hasDraft: true, disabled: true });
    expect(withDraft).toContain('>Review saved draft<');
    expect(withDraft).toContain('>Cancel<');
    expect(/<button[^>]*>Cancel<\/button>/.exec(withDraft)?.[0]).not.toContain('disabled');
    expect(editor()).not.toContain('Review saved draft');
  });
  it('states that the preview changes nothing and never prints a dollar sign', () => {
    const html = editor({ fields: { ...live, target: '20' } });
    expect(html).toContain('Preview only. The current policy stays in force until you explicitly confirm the versioned diff.');
    expect(html).not.toContain('$');
  });
});

describe('policy editor, text mode', () => {
  it('starts empty with the English placeholder and no preview', () => {
    const html = editor({ mode: 'text' });
    expect(html).toContain('Explicit policy commands');
    expect(html).toContain('placeholder="target 20%; buy limit 1 USDT; cooldown 300 seconds; slippage 0.3%"');
    expect(html).toContain('></textarea>');
    expect(previewButton(html)).toContain('disabled=""');
    expect(/<button[^>]*>Text commands<\/button>/.exec(html)?.[0]).toContain('aria-pressed="true"');
    expect(inputs(html)).toHaveLength(0);
  });
  it('keeps the typed text and enables the preview once there is something to send', () => {
    const html = editor({ mode: 'text', text: '目标仓位 20%; 冷却 300 秒' });
    expect(html).toContain('>目标仓位 20%; 冷却 300 秒</textarea>');
    expect(previewButton(html)).not.toContain('disabled');
    expect(previewButton(editor({ mode: 'text', text: '  \n ' }))).toContain('disabled=""');
  });
  it('documents the English and 中文 syntax and the all-or-nothing rule', () => {
    const html = editor({ mode: 'text' });
    expect(html).toContain('Supported English / 中文 syntax');
    expect(html).toContain('target 20%; buy limit 1 USDT; cooldown 300 seconds; slippage 0.3%<br/>');
    expect(html).toContain('目标仓位 20%; 单笔买入 1 USDT; 冷却 300 秒; 滑点 0.3%<br/>');
    expect(html).toContain('stop new risk / 停止新增风险');
    expect(html).toContain('Separate commands with semicolons. Any unrecognized clause blocks the entire draft. This is a deterministic parser, not AI or open-ended chat.');
    expect(html).not.toContain('$');
  });
});
