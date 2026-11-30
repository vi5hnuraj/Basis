import { displayState, stateLabel, statePhrase } from '../lib/nextStep';
import type { State } from '../types';
import { DecorativeMark } from './ui';

export type ControlAction = 'RUN' | 'PAUSE' | 'REDUCE_ONLY' | 'WITHDRAW';

/**
 * Sticky top bar: who and what state the session is in, and the controls that change that state.
 * Only the controls that make sense for the current state are shown.
 */
export function CommandBar({ state, hasSession, busy, mutationDisabled, onOpenSandbox, onControl }: {
  state: State | null;
  hasSession: boolean;
  busy: boolean;
  mutationDisabled: boolean;
  onOpenSandbox: () => void;
  onControl: (action: ControlAction) => void;
}) {
  const display = displayState(state, hasSession);
  const status = state?.status;
  const live = status === 'ACTIVE' || status === 'REDUCE_ONLY';
  const running = state?.running === true;
  const phrase = statePhrase[display];
  return (
    <header className="cmdbar">
      <div className="cmdbar-id">
        <h1 className="brand">
          <span className="brandmark" aria-hidden="true"><DecorativeMark kind="arrow" /></span>
          BASIS sandbox
        </h1>
        <span className={`badge state-${display.toLowerCase()}`}>{stateLabel[display]}</span>
        <span className="badge sim">SIMULATION</span>
        {hasSession && <span className="badge">PRIVATE SANDBOX</span>}
        {state && <span className="caption">Policy v{state.policyVersion}</span>}
        {phrase && <span className="small muted cmdbar-phrase">{phrase}</span>}
      </div>
      <div className="actions">
        {!hasSession && <button className="primary" disabled={busy} onClick={onOpenSandbox}>Open synthetic sandbox</button>}
        {hasSession && live && !running && <button className="accent" disabled={mutationDisabled} onClick={() => onControl('RUN')}>Start rule simulation</button>}
        {hasSession && status === 'ACTIVE' && <button disabled={mutationDisabled} onClick={() => onControl('REDUCE_ONLY')}>Stop new exposure</button>}
        {hasSession && live && <button className="danger" disabled={busy} onClick={() => onControl('PAUSE')}>Pause session</button>}
        {hasSession && state && !live && <button className="primary" disabled={busy} onClick={onOpenSandbox}>Create a fresh sandbox</button>}
      </div>
    </header>
  );
}
