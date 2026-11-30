import { describe, it, expect } from 'vitest';
import { displayState, nextStep, stateLabel } from '../../apps/web/src/lib/nextStep';
import { countDecisions, describeFill, latestDecision } from '../../apps/web/src/lib/activity';
import type { SimulationEvent, State } from '../../apps/web/src/types';

const session = (status: string, running = false) => ({ status, running }) as unknown as State;
const event = (type: string, details: Record<string, unknown> = {}, id = type): SimulationEvent =>
  ({ id, at: '2026-12-01T00:00:00.000Z', type, reason: 'X', dataMode: 'SIMULATION', txHash: null, details });

describe('display state', () => {
  it('is "example" without a session and follows status and the running flag with one', () => {
    expect(displayState(null, false)).toBe('EXAMPLE');
    expect(displayState(session('ACTIVE'), false)).toBe('EXAMPLE');
    expect(displayState(session('ACTIVE'), true)).toBe('READY');
    expect(displayState(session('ACTIVE', true), true)).toBe('RUNNING');
    expect(displayState(session('REDUCE_ONLY', true), true)).toBe('REDUCE_ONLY');
    expect(displayState(session('PAUSED', true), true)).toBe('PAUSED');
    expect(displayState(session('CLOSED'), true)).toBe('CLOSED');
  });
  it('labels every state', () => {
    expect(stateLabel.REDUCE_ONLY).toBe('REDUCE ONLY');
    expect(Object.values(stateLabel).every(Boolean)).toBe(true);
  });
});

describe('next step', () => {
  it('tells an example viewer to open a sandbox and a ready session to start', () => {
    expect(nextStep({ display: 'EXAMPLE', fills: 0 })).toMatch(/Open a synthetic sandbox/);
    expect(nextStep({ display: 'READY', fills: 0 })).toMatch(/start the rule simulation/);
  });
  it('explains an ended session without promising a restart', () => {
    expect(nextStep({ display: 'PAUSED', fills: 0 })).toMatch(/cannot restart/);
    expect(nextStep({ display: 'CLOSED', fills: 2 })).toMatch(/fresh sandbox/);
  });
  it('describes a running session from its last decision and never invents a cause', () => {
    expect(nextStep({ display: 'RUNNING', fills: 0 })).toMatch(/first decision/);
    expect(nextStep({ display: 'RUNNING', latestType: 'SIMULATED_FILL', fills: 1 })).toMatch(/rebalance was simulated/);
    expect(nextStep({ display: 'RUNNING', latestType: 'REJECTED', fills: 1 })).toMatch(/Nothing was traded/);
    expect(nextStep({ display: 'RUNNING', latestType: 'HOLD', fills: 3 })).toMatch(/Change the limits/);
    expect(nextStep({ display: 'RUNNING', latestType: 'HOLD', fills: 0 })).not.toMatch(/Change the limits/);
  });
});

describe('decision helpers', () => {
  it('formats a buy and a sell fill from the candidate, and refuses malformed records', () => {
    const buy = event('SIMULATED_FILL', { candidate: { direction: 'BUY', amountInRaw: '2000000', referenceAmountOutRaw: '2000000000000000000' } });
    const sell = event('SIMULATED_FILL', { candidate: { direction: 'SELL', amountInRaw: '1500000000000000000', referenceAmountOutRaw: '1500000' } });
    expect(describeFill(buy)).toBe('Buy 2 USDT → 2 WHSK');
    expect(describeFill(sell)).toBe('Sell 1.5 WHSK → 1.5 USDT');
    expect(describeFill(event('SIMULATED_FILL'))).toBeNull();
    expect(describeFill(event('SIMULATED_FILL', { candidate: { direction: 'BUY', amountInRaw: 5 } }))).toBeNull();
    expect(describeFill(event('SIMULATED_FILL', { candidate: { direction: 'HOLD', amountInRaw: '1', referenceAmountOutRaw: '1' } }))).toBeNull();
  });
  it('counts rule decisions and finds the latest one, ignoring lifecycle events', () => {
    const events = [event('CREATED'), event('HOLD'), event('SIMULATED_FILL'), event('HOLD'), event('POLICY_DRAFT'), event('REJECTED'), event('PAUSED')];
    expect(countDecisions(events)).toEqual({ fills: 1, holds: 2, rejected: 1 });
    expect(latestDecision(events)?.type).toBe('REJECTED');
    expect(latestDecision([event('CREATED')])).toBeUndefined();
  });
});
