import type { LiveView } from '../../hooks/useLive';
import { dataAgeSeconds, formatAge, freshness } from '../../lib/liveFormat';
import { ChatPanel } from './ChatPanel';
import { DecisionTape } from './DecisionTape';
import { EdgeMeter } from './EdgeMeter';
import { EvidenceHead } from './EvidenceHead';
import { GapTicker } from './GapTicker';
import { LastDecision } from './LastDecision';
import { LimitsPanel } from './LimitsPanel';
import { LiveBar } from './LiveBar';
import { PositionPnl } from './PositionPnl';

/**
 * The terminal page: the bar and the ticker across the top, then the edge meters, the last decision and the
 * position above the fold, the tape and the limits below, and the chat beside them. Every number comes from the
 * LiveState the agent wrote; when there is none the page says so and shows no numbers at all.
 */
export function GapTerminal({ live }: { live: LiveView }) {
  const { state, quality, nowMs, sample, error, loading } = live;
  const age = state ? dataAgeSeconds(nowMs, state.updatedAtMs) : null;
  const fresh = state ? freshness(quality, age, state.agent.loopIntervalMs) : null;
  const noData = !loading && (state === null || quality === 'unavailable');
  const stale = !sample && !noData && fresh?.tone === 'stale';

  return (
    <div className="gt-root">
      <div className="gt-page">
        <LiveBar state={state} quality={quality} nowMs={nowMs} sample={sample} error={error} />
        <div className="gt-rows">
          {sample && (
            <div className="gt-banner gt-banner--sample" role="status">
              <span className="gt-tag">SAMPLE DATA</span>
              <span>This page is showing a bundled sample, not a reading. Nothing here is current.</span>
            </div>
          )}
          {stale && (
            <div className="gt-banner gt-banner--stale" role="status">
              <span className="gt-tag">STALE</span>
              <span>The last update from the agent was {formatAge(age)}. Everything below is the last data received, not what is happening now.</span>
            </div>
          )}
          {noData && (
            <div className="gt-banner gt-banner--down" role="status">
              <span className="gt-tag">NO DATA</span>
              <span>
                The agent is offline and no price observer is running, or the server could not be reached. Nothing is shown here instead of made-up numbers.
                {error ? ` (${error})` : ''}
              </span>
              <button type="button" className="gt-btn" onClick={() => void live.refresh()}>Try again</button>
            </div>
          )}
          {state && !noData && <GapTicker market={state.market} />}
        </div>

        {loading && !state && <p className="gt-note" role="status">Loading the terminal…</p>}

        {state && !noData && (
          <div className="gt-body">
            <div className="gt-main">
              <div className="gt-pair gt-edges">
                <EdgeMeter direction="BUY" edge={state.edges.find((edge) => edge.direction === 'BUY')} />
                <EdgeMeter direction="SELL" edge={state.edges.find((edge) => edge.direction === 'SELL')} />
              </div>
              <div className="gt-pair gt-now">
                <LastDecision decision={state.lastDecision} explorer={state.explorer} nowMs={nowMs} />
                <PositionPnl position={state.position} />
              </div>
              <div className="gt-tape-wrap">
                <DecisionTape decisions={state.recentDecisions} explorer={state.explorer} nowMs={nowMs} />
              </div>
              <div className="gt-pair gt-docs">
                <LimitsPanel limits={state.limits} overlay={state.overlay} />
                <EvidenceHead evidence={state.evidence} explorer={state.explorer} anchorAddress={state.anchor} />
              </div>
            </div>
            <aside className="gt-aside" aria-label="Chat">
              <ChatPanel sample={sample} nowMs={nowMs} />
            </aside>
          </div>
        )}

        <footer className="gt-footer">
          BASIS · Target chain HSK 177 · The mode badge is set by the agent, never by this page. Paper, virtual and sample data are
          never shown as real trading. The position is never hedged.
        </footer>
      </div>
    </div>
  );
}
