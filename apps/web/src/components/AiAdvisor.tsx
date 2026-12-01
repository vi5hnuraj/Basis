import { units } from '../format';
import type { Decision } from '../../../server/ai-decision.js';
import { Row } from './ui';

/** Advisory-only model decision. It never executes anything; the rule-based decision above is separate. */
export function AiAdvisor({ busy, loading, decision, onAsk }: {
  busy: boolean;
  loading: boolean;
  decision: Decision | null;
  onAsk: () => void;
}) {
  const sell = decision?.direction === 'SELL';
  return (
    <details className="panel fold">
      <summary>
        <span className="fold-title">AI advisor</span>
        <span className="badge sim">SIMULATION</span>
      </summary>
      <div className="panel-body" aria-busy={loading}>
        <button className="primary" disabled={busy} onClick={onAsk}>Ask AI for a decision</button>
        {loading && <p className="small muted" role="status">Requesting an advisory decision…</p>}
        {decision && (
          <div aria-live="polite">
            <p><span className="badge">{decision.source === 'ai' ? `AI · ${decision.model}` : 'Rule fallback'}</span></p>
            <Row label="Action" value={decision.action} />
            <Row label="Suggested size" value={`${units(decision.suggestedAmountInRaw, sell ? 18 : 6)} ${sell ? 'WHSK' : 'USDT'}`} />
            <p>{decision.explanation}</p>
            {decision.fallbackReason && <Row label="Fallback reason" value={decision.fallbackReason} />}
            <Row label="Latency" value={`${decision.latencyMs} ms`} />
          </div>
        )}
        <p className="small muted">Advisory only · SIMULATION · Guard-bounded size · no transaction</p>
      </div>
    </details>
  );
}
