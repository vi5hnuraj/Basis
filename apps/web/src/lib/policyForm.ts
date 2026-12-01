import { decimalToRaw, units } from '../format';
import type { State } from '../types';

export type PolicyFields = { target: string; buy: string; cooldown: string; slippage: string };
export type PolicyField = keyof PolicyFields;

// Ceilings that parsePolicyProposal enforces on the server (packages/shared). Keep them in step.
const MAX_TARGET_BPS = 10000n;
const MAX_SLIPPAGE_BPS = 500n;
const MAX_COOLDOWN_SEC = 86400n;
const UINT256_MAX = (1n << 256n) - 1n;

const FIELD_ORDER: PolicyField[] = ['target', 'buy', 'cooldown', 'slippage'];

type Parsed = { value: bigint } | { error: string };

/** Percent text with at most two decimals, as exact basis points. */
function parsePercent(text: string, maxBps: bigint, error: string): Parsed {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return { error };
  const bps = BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
  return bps <= maxBps ? { value: bps } : { error };
}

function parseBuy(text: string): Parsed {
  try {
    const raw = BigInt(decimalToRaw(text));
    return raw <= UINT256_MAX ? { value: raw } : { error: 'Single buy is too large.' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Enter a valid amount.' };
  }
}

function parseCooldown(text: string): Parsed {
  if (!/^\d+$/.test(text)) return { error: 'Cooldown must be a whole number of seconds.' };
  const seconds = BigInt(text);
  return seconds <= MAX_COOLDOWN_SEC ? { value: seconds } : { error: 'Cooldown must be at most 86,400 seconds (24 hours).' };
}

const parsers: Record<PolicyField, (text: string) => Parsed> = {
  target: text => parsePercent(text, MAX_TARGET_BPS, 'Target must be between 0 and 100%, with at most two decimals.'),
  buy: parseBuy,
  cooldown: parseCooldown,
  slippage: text => parsePercent(text, MAX_SLIPPAGE_BPS, 'Slippage must be between 0 and 5%, with at most two decimals.'),
};

// Surrounding spaces are forgiven here and never reach the message.
const parse = (name: PolicyField, text: string) => parsers[name](text.trim());

const clauses: Record<PolicyField, (value: string) => string> = {
  target: value => `target ${value}%`,
  buy: value => `buy limit ${value} USDT`,
  cooldown: value => `cooldown ${value} seconds`,
  slippage: value => `slippage ${value}%`,
};

// Full precision without thousands separators, so the text survives decimalToRaw.
function amountText(raw: string): string {
  const text = units(raw, 6, 6);
  return text === 'Unavailable' ? '' : text.replace(/,/g, '');
}

/** Form values for the live policy: nothing is pre-filled that the user did not choose. */
export function fieldsFromState(state: State): PolicyFields {
  const { policy, strategy } = state;
  return {
    target: String(strategy.targetRiskWeightBps / 100),
    buy: amountText(policy.maxBuyPerTradeQuoteRaw),
    cooldown: String(policy.minTradeIntervalSec),
    slippage: String(policy.maxQuoteSlippageBps / 100),
  };
}

/** One message per invalid field. The rules are the server parser's, so nothing valid is blocked. */
export function validateFields(fields: PolicyFields): Partial<Record<PolicyField, string>> {
  const errors: Partial<Record<PolicyField, string>> = {};
  for (const name of FIELD_ORDER) {
    const parsed = parse(name, fields[name]);
    if ('error' in parsed) errors[name] = parsed.error;
  }
  return errors;
}

/** Fields whose value differs from the live one, compared as numbers. Invalid input counts as changed. */
export function changedFields(initial: PolicyFields, current: PolicyFields): PolicyField[] {
  return FIELD_ORDER.filter(name => {
    const before = parse(name, initial[name]);
    const after = parse(name, current[name]);
    return 'error' in before || 'error' in after || before.value !== after.value;
  });
}

/** Only the changed clauses, in the grammar the server accepts. Null when there is nothing valid to send. */
export function buildPolicyMessage(initial: PolicyFields, current: PolicyFields): string | null {
  if (Object.keys(validateFields(current)).length > 0) return null;
  const changed = changedFields(initial, current);
  if (changed.length === 0) return null;
  return changed.map(name => clauses[name](current[name].trim())).join('; ');
}
