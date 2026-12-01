import type { LiveEdge } from '../../../../../packages/shared/src/live';
import {
  directionLabel,
  edgeProgress,
  edgeText,
  edgeTone,
  formatBps,
  formatUsdt,
  formatWhsk,
  reasonLabel,
} from '../../lib/liveFormat';

type Tone = ReturnType<typeof edgeTone>;

const FILL_CLASS: Record<Tone, string> = {
  go: 'gt-edge-fill--go',
  near: 'gt-edge-fill--near',
  hold: 'gt-edge-fill--hold',
};

const CHIP_CLASS: Record<Tone, string> = {
  go: 'gt-chip--good',
  near: 'gt-chip--warn',
  hold: 'gt-chip--dim',
};

function EdgeBody({ edge, direction, label }: { edge: LiveEdge; direction: 'BUY' | 'SELL'; label: string }) {
  const tone = edgeTone(edge);
  // A BUY spends USDT and receives WHSK; a SELL is the other way round.
  const formatIn = direction === 'BUY' ? formatUsdt : formatWhsk;
  const formatOut = direction === 'BUY' ? formatWhsk : formatUsdt;
  // A reading that is not a number gets the text only: a bar at zero would be a number nobody measured.
  const measured = Number.isFinite(edge.netBps) && Number.isFinite(edge.thresholdBps);
  const max = Math.max(edge.thresholdBps, 1);
  const now = Math.min(max, Math.max(0, Math.round(edge.netBps)));
  const width = Math.round(edgeProgress(edge) * 1000) / 10;

  return (
    <>
      <p className="gt-edge-line gt-num">{edgeText(edge)}</p>
      {measured && (
        <div>
          <div
            className="gt-edge-track"
            role="meter"
            aria-label={`${label} net edge`}
            aria-valuemin={0}
            aria-valuemax={max}
            aria-valuenow={now}
            aria-valuetext={edgeText(edge)}
          >
            <div className={`gt-edge-fill ${FILL_CLASS[tone]}`} style={{ width: `${width}%` }} />
            <span className="gt-edge-tick" aria-hidden="true" />
          </div>
          <div className="gt-edge-scale gt-num" aria-hidden="true">
            <span>0</span>
            <span>{`${edge.thresholdBps} bps`}</span>
          </div>
        </div>
      )}
      <p className="gt-edge-stack gt-num">
        {`gross ${formatBps(edge.grossBps)} − gas ${formatBps(edge.gasBps, { signed: false })} = net ${formatBps(edge.netBps)}`}
      </p>
      <p className="gt-edge-size">
        <span className="gt-dim">Trade size </span>
        <span className="gt-num">{formatIn(edge.amountInRaw)}</span>
      </p>
      <p className="gt-note">
        Pool pays <span className="gt-num">{formatOut(edge.poolOutRaw)}</span>, exchange implies{' '}
        <span className="gt-num">{formatOut(edge.impliedOutRaw)}</span>
      </p>
    </>
  );
}

/** How far one direction's net edge is from the bar it has to clear, with the costs that were taken off. */
export function EdgeMeter({ edge, direction }: { edge: LiveEdge | undefined; direction: 'BUY' | 'SELL' }) {
  const titleId = `gt-edge-${direction.toLowerCase()}`;
  const label = directionLabel(direction);
  return (
    <section className="gt-card gt-edge" aria-labelledby={titleId}>
      <div className="gt-card-head">
        <h2 className="gt-title" id={titleId}>{label}</h2>
        {edge && <span className={`gt-chip ${CHIP_CLASS[edgeTone(edge)]}`}>{reasonLabel(edge.reason)}</span>}
      </div>
      {edge ? <EdgeBody edge={edge} direction={direction} label={label} /> : <p className="gt-note">Not evaluated on the latest tick.</p>}
    </section>
  );
}
