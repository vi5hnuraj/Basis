import type { LiveDecision } from '../../../../../packages/shared/src/live';
import { clock } from '../../format';
import {
  dataAgeSeconds,
  decisionBadge,
  explorerUrl,
  formatAge,
  formatBps,
  formatUsdt,
  formatWhsk,
  reasonLabel,
  shortHash,
} from '../../lib/liveFormat';

/** Null for a time `Date` cannot represent, so a bad timestamp prints "Unavailable" instead of throwing. */
function isoOf(ms: number): string | null {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The size in the unit its direction implies: a BUY spends USDT, a SELL spends WHSK. With no direction there is no unit to show. */
function sizeOf(decision: LiveDecision): string | null {
  if (decision.amountInRaw === undefined) return null;
  if (decision.direction === 'BUY') return formatUsdt(decision.amountInRaw);
  if (decision.direction === 'SELL') return formatWhsk(decision.amountInRaw);
  return null;
}

function DecisionBody({ decision, explorer, nowMs }: { decision: LiveDecision; explorer: string; nowMs: number }) {
  const iso = isoOf(decision.atMs);
  const age = formatAge(dataAgeSeconds(nowMs, decision.atMs));
  const size = sizeOf(decision);
  const facts: { label: string; value: string }[] = [];
  if (decision.direction) facts.push({ label: 'Direction', value: decision.direction });
  if (size) facts.push({ label: 'Size', value: size });
  if (decision.netBps !== undefined) facts.push({ label: 'Net edge', value: formatBps(decision.netBps) });
  const txUrl = decision.txHash ? explorerUrl(explorer, 'tx', decision.txHash) : null;

  return (
    <>
      <p className="gt-last-reason">{reasonLabel(decision.reason)}</p>
      <p className="gt-last-when">
        {iso ? <time dateTime={iso}>{`${clock(decision.atMs)} UTC`}</time> : <span>Unavailable</span>}
        <span>{age}</span>
        {decision.paper && <span className="gt-tag">PAPER · nothing sent</span>}
      </p>
      {facts.length > 0 && (
        <dl className="gt-last-facts">
          {facts.map((fact) => (
            <div key={fact.label}>
              <dt>{fact.label}</dt>
              <dd className="gt-num">{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="gt-last-ref">
        <span>{`evidence #${decision.seq}`}</span>
        <span className="gt-num">{shortHash(decision.hash, 8, 6)}</span>
        {decision.txHash && txUrl && (
          <a className="gt-link" href={txUrl} target="_blank" rel="noopener noreferrer">
            Transaction <span className="gt-num">{shortHash(decision.txHash, 8, 6)}</span>
            <span className="gt-sr-only"> (opens in a new tab)</span>
          </a>
        )}
        {/* A hash the explorer link cannot be built from is still shown, unlinked. */}
        {decision.txHash && !txUrl && (
          <span>
            Transaction <span className="gt-num">{shortHash(decision.txHash, 8, 6)}</span>
          </span>
        )}
      </p>
    </>
  );
}

/** What the agent decided on the latest tick, and the evidence record that holds it. */
export function LastDecision({ decision, explorer, nowMs }: { decision: LiveDecision | null; explorer: string; nowMs: number }) {
  const badge = decision ? decisionBadge(decision) : null;
  return (
    <section className="gt-card gt-last" aria-labelledby="gt-last-title">
      <div className="gt-card-head">
        <h2 className="gt-title" id="gt-last-title">Last decision</h2>
        {badge && <span className={`gt-chip gt-chip--${badge.tone}`}>{badge.label}</span>}
      </div>
      {decision ? <DecisionBody decision={decision} explorer={explorer} nowMs={nowMs} /> : <p className="gt-note">No decision yet.</p>}
    </section>
  );
}
