import type { State } from '../types';

export type DisplayState = 'EXAMPLE' | 'READY' | 'RUNNING' | 'REDUCE_ONLY' | 'PAUSED' | 'CLOSED';

/** The one state a viewer should read: server status plus the running flag, or "example" without a session. */
export function displayState(state: State | null, hasSession: boolean): DisplayState {
  if (!hasSession || !state) return 'EXAMPLE';
  if (state.status === 'CLOSED') return 'CLOSED';
  if (state.status === 'PAUSED') return 'PAUSED';
  if (state.status === 'REDUCE_ONLY') return 'REDUCE_ONLY';
  return state.running === true ? 'RUNNING' : 'READY';
}

export const stateLabel: Record<DisplayState, string> = {
  EXAMPLE: 'READ-ONLY EXAMPLE',
  READY: 'READY',
  RUNNING: 'RUNNING',
  REDUCE_ONLY: 'REDUCE ONLY',
  PAUSED: 'PAUSED',
  CLOSED: 'CLOSED',
};

/** Plain-language status line, using the upstream UX spec's wording where it defines one. */
export const statePhrase: Record<DisplayState, string> = {
  EXAMPLE: '',
  READY: 'The rule simulation has not started',
  RUNNING: 'Simulated trading within approved limits',
  REDUCE_ONLY: 'New exposure is blocked',
  PAUSED: 'Automated trading is paused',
  CLOSED: 'Session closed',
};

/** One sentence on what to do next. It states facts about the session; it never invents a cause. */
export function nextStep({ display, latestType, fills }: { display: DisplayState; latestType?: string; fills: number }): string {
  switch (display) {
    case 'EXAMPLE':
      return 'Open a synthetic sandbox to change the limits and run the simulation.';
    case 'READY':
      return 'Review the limits, then start the rule simulation. One start runs the rule checks on the server; there are no per-trade clicks.';
    case 'REDUCE_ONLY':
      return 'Reduce-only is recorded before an exit is attempted. It does not guarantee a fill.';
    case 'PAUSED':
      return 'A paused session cannot restart. Create a fresh sandbox to continue.';
    case 'CLOSED':
      return 'The illustrative balances were returned. Create a fresh sandbox to try again.';
    case 'RUNNING':
      if (!latestType) return 'Waiting for the first decision.';
      if (latestType === 'SIMULATED_FILL') return 'A bounded rebalance was simulated. The rule checks again on the next cycle.';
      if (latestType === 'REJECTED') return 'The risk check rejected the last candidate. Nothing was traded.';
      return fills > 0
        ? 'Nothing to do right now. Change the limits to see it act again.'
        : 'Nothing to do yet. The rule checks again on the next cycle.';
  }
}
