import { useState } from 'react';
import type { DecisionKind, LiveDecision } from '../../../../../packages/shared/src/live';
import { clock, timestamp } from '../../format';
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

/** Rows shown before "Show all". The server sends at most 50. */
const COLLAPSED_ROWS = 12;

export type TapeFilter = 'ALL' | 'TRADES' | 'HOLDS' | 'OTHER';

const FILTERS: { value: TapeFilter; label: string }[] = [
  { value: 'ALL', label: 'All' },
  { value: 'TRADES', label: 'Trades' },
  { value: 'HOLDS', label: 'Holds' },
  { value: 'OTHER', label: 'Other' },
];

const isTrade = (kind: DecisionKind) => kind === 'TRADE' || kind === 'EXIT';

/**
 * Trades are TRADE and EXIT, holds are HOLD, and everything else (refusals, failed sends, stops, anchors, start and
 * shutdown) is Other, so every row falls under exactly one of the three. Rows are filtered, never merged.
 */
export function filterDecisions(decisions: LiveDecision[], filter: TapeFilter): LiveDecision[] {
  switch (filter) {
    case 'ALL':
      return decisions;
    case 'TRADES':
      return decisions.filter((decision) => isTrade(decision.kind));
    case 'HOLDS':
      return decisions.filter((decision) => decision.kind === 'HOLD');
    case 'OTHER':
      return decisions.filter((decision) => !isTrade(decision.kind) && decision.kind !== 'HOLD');
  }
}

/** A BUY spends USDT and a SELL spends WHSK, so the same raw field is read in two units. */
function amountText(decision: LiveDecision): string | null {
  if (!decision.direction || decision.amountInRaw == null) return null;
  return decision.direction === 'BUY' ? formatUsdt(decision.amountInRaw) : formatWhsk(decision.amountInRaw);
}

/** "BUY 25.00 USDT · net +21 bps": what the agent weighed, for the records that carry it. */
function detailText(decision: LiveDecision): string | null {
  const parts: string[] = [];
  if (decision.direction) {
    const amount = amountText(decision);
    parts.push(amount ? `${decision.direction} ${amount}` : decision.direction);
  }
  if (decision.netBps != null) parts.push(`net ${formatBps(decision.netBps)}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** The `dateTime` of a <time>. `toISOString` throws on an invalid date, so an unreadable timestamp gets none. */
function isoTime(atMs: number): string | undefined {
  const date = new Date(atMs);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** "2026-12-01 01:22:40 UTC". `timestamp` only drops the milliseconds when they are .000, so it is given whole seconds. */
const utcTimestamp = (atMs: number) => timestamp(Math.floor(atMs / 1000));

/**
 * A real transaction links to the explorer. A paper trade or exit says outright that nothing was sent. Every other row
 * has no transaction and shows a dash, with text for screen readers. A hash the explorer helper rejects is shown
 * without a link: no link is better than a wrong one.
 */
function TransactionCell({ decision, explorer }: { decision: LiveDecision; explorer: string }) {
  const { txHash } = decision;
  if (txHash) {
    const href = explorerUrl(explorer, 'tx', txHash);
    return (
      <td className="gt-tape-tx">
        {href ? (
          <a className="gt-link gt-num" href={href} target="_blank" rel="noreferrer noopener">
            {shortHash(txHash)}
            <span className="gt-sr-only"> (opens in a new tab)</span>
          </a>
        ) : (
          <code>{shortHash(txHash)}</code>
        )}
      </td>
    );
  }
  if (decision.paper && isTrade(decision.kind)) {
    return (
      <td className="gt-tape-tx">
        <span className="gt-tag">paper · nothing sent</span>
      </td>
    );
  }
  return (
    <td className="gt-tape-tx gt-tape-tx--none">
      <span aria-hidden="true">—</span>
      <span className="gt-sr-only">no transaction</span>
    </td>
  );
}

function TapeRow({ decision, explorer, nowMs }: { decision: LiveDecision; explorer: string; nowMs: number }) {
  const badge = decisionBadge(decision);
  const detail = detailText(decision);
  // The cell shows the time of day only; the tooltip carries the full UTC date and how old the row is.
  const when = `${utcTimestamp(decision.atMs)} · ${formatAge(dataAgeSeconds(nowMs, decision.atMs))}`;
  return (
    <tr className="gt-tape-row">
      <th scope="row" className="gt-tape-seq gt-num">
        {decision.seq}
      </th>
      <td className="gt-tape-time gt-num">
        <time dateTime={isoTime(decision.atMs)} title={when}>
          {clock(decision.atMs)}
        </time>
      </td>
      <td className="gt-tape-kind">
        <span className={`gt-chip gt-chip--${badge.tone}`}>{badge.label}</span>
      </td>
      <td className="gt-tape-evidence">
        <code title={decision.hash}>{shortHash(decision.hash, 8, 6)}</code>
      </td>
      <td className="gt-tape-reason">
        <span>{reasonLabel(decision.reason)}</span>
        {detail && (
          <>
            {' '}
            <span className="gt-tape-detail gt-num">{detail}</span>
          </>
        )}
      </td>
      <TransactionCell decision={decision} explorer={explorer} />
    </tr>
  );
}

/** The agent's recent decisions, newest first. `decisions` is the server's `recentDecisions` (at most 50). */
export function DecisionTape({ decisions, explorer, nowMs }: { decisions: LiveDecision[]; explorer: string; nowMs: number }) {
  const [filter, setFilter] = useState<TapeFilter>('ALL');
  const [showAll, setShowAll] = useState(false);
  const rows = filterDecisions(decisions, filter);
  const visible = showAll ? rows : rows.slice(0, COLLAPSED_ROWS);

  return (
    <section className="gt-card gt-tape" aria-labelledby="gt-tape-title">
      <div className="gt-card-head">
        <h2 id="gt-tape-title" className="gt-title">
          Decision tape
        </h2>
        {decisions.length > 0 && (
          <div className="gt-filters" role="group" aria-label="Filter decisions">
            {FILTERS.map(({ value, label }) => (
              <button key={value} type="button" className="gt-filter" aria-pressed={filter === value} onClick={() => setFilter(value)}>
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      <p className="gt-note gt-tape-note">Every row is a hash-chained evidence record, including every HOLD.</p>
      {decisions.length === 0 && <p className="gt-tape-empty">No decisions yet.</p>}
      {decisions.length > 0 && rows.length === 0 && <p className="gt-tape-empty">No decisions match this filter.</p>}
      {rows.length > 0 && (
        <table className="gt-tape-table">
          <caption className="gt-sr-only">Recent decisions of the agent, newest first. Each row is one record in the evidence log.</caption>
          <thead>
            <tr>
              <th scope="col" className="gt-tape-fit">
                Seq
              </th>
              <th scope="col" className="gt-tape-fit">
                Time (UTC)
              </th>
              <th scope="col" className="gt-tape-fit">
                Decision
              </th>
              <th scope="col" className="gt-tape-fit">
                Evidence
              </th>
              <th scope="col">Reason</th>
              <th scope="col" className="gt-tape-fit">
                Transaction
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.map((decision) => (
              <TapeRow key={decision.seq} decision={decision} explorer={explorer} nowMs={nowMs} />
            ))}
          </tbody>
        </table>
      )}
      {rows.length > COLLAPSED_ROWS && (
        <div className="gt-tape-more">
          <button type="button" className="gt-btn" onClick={() => setShowAll((open) => !open)}>
            {showAll ? 'Show fewer' : `Show all (${rows.length})`}
          </button>
        </div>
      )}
    </section>
  );
}
