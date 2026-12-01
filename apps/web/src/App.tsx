import { useState } from 'react';
import type { Decision } from '../../server/ai-decision.js';
import { request, requestDecision, downloadJson } from './api';
import { useSession } from './hooks/useSession';
import { human } from './lib/text';
import { CommandBar, type ControlAction } from './components/CommandBar';
import { NowStrip } from './components/NowStrip';
import { KpiStrip } from './components/KpiStrip';
import { ActivityFeed } from './components/ActivityFeed';
import { LimitsCard } from './components/LimitsCard';
import { PositionsCard } from './components/PositionsCard';
import { AiAdvisor } from './components/AiAdvisor';
import { Dialog } from './components/Dialog';
import { PolicyReview } from './components/PolicyReview';
import { EvidenceView } from './components/EvidenceView';
import { AboutView } from './components/AboutView';
import type { State, Draft, SimulationEvent } from './types';

const CONTROL_NOTICE: Record<ControlAction, string> = {
  RUN: 'Rule simulation started. No on-chain transaction was sent.',
  PAUSE: 'Session paused. No on-chain transaction was sent.',
  REDUCE_ONLY: 'New exposure stopped. Reduce-only is recorded on the simulation server; no on-chain transaction was sent.',
  WITHDRAW: 'Session closed and the synthetic balances returned. No on-chain transaction was sent.',
};

export function App({ initialState = null }: { initialState?: State | null } = {}) {
  const { state, setState, auth, setAuth, busy, error, notice, setNotice, endpoint, refresh, act } = useSession(initialState);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [drawer, setDrawer] = useState<SimulationEvent | 'proposal' | 'about' | null>(null);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [decisionLoading, setDecisionLoading] = useState(false);
  const mutationDisabled = !auth || busy || !!error || state?.status === 'CLOSED';

  function openSandbox() {
    void act(async () => {
      const result = await request<{ id: string; token: string; state: State }>('/api/simulations', { body: {} });
      setAuth({ id: result.id, token: result.token });
      setState(result.state);
      setDraft(null);
      setDecision(null);
      setNotice('Isolated synthetic session created. No wallet or real assets are connected.');
    });
  }

  function control(action: ControlAction) {
    if (!auth) return;
    void act(async () => {
      setState(await request<State>(`${endpoint}/control`, { token: auth.token, body: { action } }));
      setNotice(CONTROL_NOTICE[action]);
    });
  }

  /** The limits card builds and validates the command; the server still parses and checks it. */
  function preview(message: string) {
    if (!auth || !state) return;
    void act(async () => {
      const result = await request<Draft>(`${endpoint}/proposals`, { token: auth.token, body: { message, expectedVersion: state.policyVersion } });
      setDraft(result);
      setAccepted(false);
      setDrawer('proposal');
      await refresh();
    });
  }

  function confirm() {
    if (!auth || !draft || !accepted) return;
    void act(async () => {
      setState(await request<State>(`${endpoint}/proposals/${encodeURIComponent(draft.id)}/confirm`, { token: auth.token, body: { expectedVersion: draft.expectedPolicyVersion } }));
      setDraft(null);
      setDrawer(null);
      setNotice('Policy applied to the synthetic session only. Previous-version instructions are invalidated.');
    });
  }

  function exportEvidence() {
    void act(async () => {
      const evidence = await request<unknown>(auth ? `${endpoint}/evidence` : '/api/demo/evidence', { token: auth?.token });
      downloadJson(evidence, `basis-${state?.sessionId ?? 'demo'}-SIMULATION.json`);
      setNotice('Synthetic evidence downloaded. This is not a mainnet receipt.');
    });
  }

  function askDecision() {
    void act(async () => {
      setDecisionLoading(true);
      setDecision(null);
      try {
        setDecision(await requestDecision(endpoint, auth?.token));
      } finally {
        setDecisionLoading(false);
      }
    });
  }

  return (
    <div className="shell">
      <CommandBar state={state} hasSession={!!auth} busy={busy} mutationDisabled={mutationDisabled} onOpenSandbox={openSandbox} onControl={control} />
      <main>
        <div className="notice">
          <div>
            <strong>Synthetic data. No real funds, wallet or mainnet trades.</strong> B0 · DEX-valued in USDT — independent fair-value protection unavailable.
            {state && <> B1 is blocked: {human(state.oracle.reason)}.</>}
          </div>
          <span className="badge">B1 BLOCKED</span>
        </div>
        {error && (
          <div className="error" role="alert">
            {error}{' '}
            <button disabled={busy} onClick={() => void act(async () => { await refresh(); setNotice('Session state refreshed from server.'); })}>Refresh state</button>
          </div>
        )}
        {notice && <p className="success" role="status">{notice}</p>}
        {!state ? (
          <div className="loading" role="status">{error ? 'Session unavailable. Restore the API connection, then refresh.' : 'Loading the server session…'}</div>
        ) : (
          <>
            <NowStrip state={state} hasSession={!!auth} onInspect={setDrawer} />
            <KpiStrip state={state} />
            <div className="workspace">
              <div className="main-column">
                <ActivityFeed events={state.decisions} busy={busy} onInspect={setDrawer} onExport={exportEvidence} />
                <PositionsCard state={state} />
              </div>
              <aside className="side-column">
                <LimitsCard
                  state={state}
                  hasSession={!!auth}
                  mutationDisabled={mutationDisabled}
                  busy={busy}
                  hasDraft={!!draft}
                  onPreview={preview}
                  onReviewDraft={() => setDrawer('proposal')}
                />
                <AiAdvisor busy={busy} loading={decisionLoading} decision={decision} onAsk={askDecision} />
                {auth && state.status !== 'CLOSED' && (
                  <details className="panel fold">
                    <summary><span className="fold-title">Session options</span></summary>
                    <div className="panel-body">
                      <p className="small muted">Closing returns the illustrative balances and ends the session. No real assets move.</p>
                      <div className="actions" style={{ marginTop: 12 }}>
                        <button
                          disabled={mutationDisabled}
                          onClick={() => {
                            if (window.confirm('Close this synthetic session and return its illustrative balances? No real assets will move.')) control('WITHDRAW');
                          }}
                        >
                          Close & return synthetic balances
                        </button>
                        {(state.status === 'ACTIVE' || state.status === 'REDUCE_ONLY') && (
                          <button className="subtle" disabled={busy} onClick={openSandbox}>Create a fresh sandbox</button>
                        )}
                      </div>
                    </div>
                  </details>
                )}
              </aside>
            </div>
          </>
        )}
      </main>
      <footer className="footer">
        <span>BASIS sandbox · Target chain HSK 177 · Simulation only</span>
        <button className="subtle footer-link" onClick={() => setDrawer('about')}>Capabilities & limitations</button>
        <span>Build: {state?.buildSha ?? 'not supplied by server'}</span>
      </footer>
      {drawer && (
        <Dialog
          title={drawer === 'proposal' ? 'Review policy changes' : drawer === 'about' ? 'Capabilities & limitations' : 'Decision evidence'}
          error={error}
          busy={busy}
          onRefresh={() => void act(async () => { await refresh(); })}
          onClose={() => setDrawer(null)}
        >
          {drawer === 'proposal' && draft
            ? <PolicyReview draft={draft} state={state} accepted={accepted} onAccept={setAccepted} busy={busy} error={error} onConfirm={confirm} onDiscard={() => { setDraft(null); setDrawer(null); }} />
            : drawer === 'about'
              ? <AboutView />
              : typeof drawer === 'object'
                ? <EvidenceView event={drawer} />
                : null}
        </Dialog>
      )}
    </div>
  );
}
