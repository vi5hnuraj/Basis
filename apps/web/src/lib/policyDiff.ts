import { units, percent } from '../format';
import type { State, Draft } from '../types';

export const fieldLabel: Record<string, string> = {
  targetRiskWeightBps: 'WHSK target weight',
  maxBuyPerTradeQuoteRaw: 'Single buy limit',
  minTradeIntervalSec: 'Trade cooldown',
  maxQuoteSlippageBps: 'Quote slippage',
  riskEnabled: 'Allow new exposure',
};

export function impact(key: string, current: unknown, next: unknown): string {
  if (String(current) === String(next)) return 'Unchanged';
  if (key === 'riskEnabled') return next ? 'New exposure enabled' : 'New exposure blocked';
  const raised = BigInt(String(next)) > BigInt(String(current));
  if (key === 'targetRiskWeightBps') return raised ? 'Higher target exposure' : 'Lower target exposure';
  if (key === 'maxBuyPerTradeQuoteRaw') return raised ? 'Larger buys permitted' : 'Smaller buy cap';
  if (key === 'minTradeIntervalSec') return raised ? 'Less frequent trades' : 'More frequent trades permitted';
  if (key === 'maxQuoteSlippageBps') return raised ? 'Wider price tolerance' : 'Tighter price tolerance';
  return 'Review changed limit';
}

export function displayField(key: string, value: unknown): string {
  if (key.endsWith('Bps')) return percent(Number(value));
  if (key.endsWith('QuoteRaw')) return `${units(String(value))} USDT`;
  if (key.endsWith('Sec')) return `${value} seconds`;
  return String(value);
}

/** Current vs proposed value for every limit a draft changes. */
export function buildDiff(draft: Draft | null, state: State | null) {
  if (!draft || !state) return [];
  return [
    ...Object.entries(draft.strategyPatch).map(([key, value]) => ({ key, current: state.strategy[key as keyof State['strategy']], value })),
    ...Object.entries(draft.chainPatch).map(([key, value]) => ({ key, current: state.policy[key as keyof State['policy']], value })),
  ];
}
