import { timestamp } from '../format';
import { countDecisions, describeFill, latestDecision } from '../lib/activity';
import { displayState, nextStep } from '../lib/nextStep';
import { human } from '../lib/text';
import type { SimulationEvent, State } from '../types';
import { DecorativeMark } from './ui';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the rule did last, what it has done so far, and what the viewer can do next. */
export function NowStrip({ state, hasSession, onInspect }: {
  state: State;
  hasSession: boolean;
  onInspect: (event: SimulationEvent) => void;
}) {
  const latest = latestDecision(state.decisions);
  const { fills, holds, rejected } = countDecisions(state.decisions);
  const display = displayState(state, hasSession);
  const headline = latest?.type === 'SIMULATED_FILL' ? 'REBALANCE' : latest?.type ?? 'Waiting to start';
  const fill = latest?.type === 'SIMULATED_FILL' ? describeFill(latest) : null;
  const sentence = latest?.type === 'HOLD'
    ? 'No legal candidate within the current limits. Waiting is a valid result; no trade was sent.'
    : latest?.type === 'SIMULATED_FILL'
      ? `${fill ? `${fill}. ` : ''}The deterministic rule selected a bounded rebalance and updated the synthetic ledger. No blockchain transaction occurred.`
      : latest
        ? human(latest.reason)
        : 'Open an isolated sandbox and start the rule-based simulation to inspect a decision.';
  return (
    <section className="now" aria-labelledby="latest-decision-heading">
      <div className="decision-mark" aria-hidden="true">
        <DecorativeMark kind={latest?.type === 'SIMULATED_FILL' ? 'arrow' : 'pause'} />
      </div>
      <div className="now-main">
        <div className="now-eyebrow">
          <h2 id="latest-decision-heading">Latest decision</h2>
          <span className="caption">RULE-BASED · NOT AI</span>
          {latest && <span className="badge sim">SYNTHETIC</span>}
        </div>
        <h3 className="now-headline">{headline}</h3>
        <p className="now-sentence">{sentence}</p>
        <p className="caption">
          {plural(fills, 'rebalance', 'rebalances')} · {plural(holds, 'hold', 'holds')}
          {rejected > 0 && ` · ${rejected} rejected`} · Source: synthetic server ledger · Last event {timestamp(state.decisions.at(-1)?.at)}
        </p>
      </div>
      <div className="now-next">
        <p className="caption">WHAT NEXT</p>
        <p className="small">{nextStep({ display, latestType: latest?.type, fills })}</p>
        {latest && <button className="subtle" onClick={() => onInspect(latest)}>Inspect decision</button>}
      </div>
    </section>
  );
}
