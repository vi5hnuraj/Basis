import { useMemo, useState } from 'react';
import { clock } from '../format';
import { groupActivity, pageActivity } from '../lib/activity';
import type { ActivityFilter, ActivityRow } from '../lib/activity';
import type { SimulationEvent } from '../types';

const filters: { value: ActivityFilter; label: string }[] = [
  { value: 'ALL', label: 'All' },
  { value: 'SIMULATED_FILL', label: 'Rebalances' },
  { value: 'HOLD', label: 'Holds' },
  { value: 'REJECTED', label: 'Rejected' },
];

function FeedRow({ row, onInspect }: { row: ActivityRow; onInspect: (event: SimulationEvent) => void }) {
  // A run sits at the time of its newest hold; its text carries the whole span.
  const newest = row.kind === 'hold-run' ? row.last : row.event;
  const time = clock(newest.at);
  const text = row.kind === 'hold-run' ? `${row.summary} · ${clock(row.first.at)} to ${time}` : row.summary;
  return (
    <li className="feed-row">
      <time dateTime={time === 'Unavailable' ? undefined : newest.at}>{time}</time>
      <span className={`feed-chip ${row.tone}`}>{row.label}</span>
      <span className="feed-text">{text}</span>
      <button className="subtle" onClick={() => onInspect(newest)}>Evidence</button>
    </li>
  );
}

/** The session's decisions, newest first, with repeated holds folded into one row. `events` is oldest first. */
export function ActivityFeed({ events, busy, onInspect, onExport }: {
  events: SimulationEvent[];
  busy: boolean;
  onInspect: (event: SimulationEvent) => void;
  onExport: () => void;
}) {
  const [filter, setFilter] = useState<ActivityFilter>('ALL');
  const [showAll, setShowAll] = useState(false);
  const rows = useMemo(() => groupActivity(events, filter), [events, filter]);
  const { visible, expandable, capped } = pageActivity(rows, showAll);
  return (
    <section className="panel feed-panel" aria-labelledby="activity-heading">
      <div className="panel-head feed-head">
        <h2 id="activity-heading">Activity & evidence</h2>
        <div className="feed-tools">
          <div className="feed-filters" role="group" aria-label="Filter activity">
            {filters.map(({ value, label }) => (
              <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>
            ))}
          </div>
          <button className="subtle" disabled={busy} onClick={onExport}>Export session evidence</button>
        </div>
      </div>
      <div className="panel-body feed-body">
        {visible.length > 0
          ? <ol className="feed">{visible.map(row => <FeedRow key={row.key} row={row} onInspect={onInspect} />)}</ol>
          : <p className="empty">No matching decisions yet.</p>}
        {expandable && (
          <div className="feed-more">
            <button className="subtle" onClick={() => setShowAll(open => !open)}>{showAll ? 'Show fewer' : 'Show more'}</button>
            {capped && <p className="helper">Showing the latest 200 entries. The export includes the full server evidence history.</p>}
          </div>
        )}
      </div>
      <div className="footnote">No signatures, broadcast, receipts or chain confirmations are simulated as real facts. Times are UTC.</div>
    </section>
  );
}
