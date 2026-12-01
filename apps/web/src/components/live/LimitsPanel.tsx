import type { LiveLimits, Overlay, SessionStatus } from '../../../../../packages/shared/src/live';
import { clock, timestamp } from '../../format';
import { formatPercentBps, formatSeconds, formatUsdt, formatWhsk, limitRows, overlayChips } from '../../lib/liveFormat';

type Tone = 'good' | 'warn' | 'bad' | 'dim';

const STATUS: Record<SessionStatus, { label: string; tone: Tone }> = {
  ACTIVE: { label: 'ACTIVE', tone: 'good' },
  REDUCE_ONLY: { label: 'REDUCE ONLY', tone: 'warn' },
  PAUSED: { label: 'PAUSED', tone: 'warn' },
  EXPIRED: { label: 'EXPIRED', tone: 'bad' },
  CLOSED: { label: 'CLOSED', tone: 'dim' },
  NONE: { label: 'NO SESSION', tone: 'dim' },
};

/** A virtual session is a paper one: its limits are the agent's own, so the chip says so instead of "from the guard". */
const sourceLabel = (source: LiveLimits['source']) => (source === 'ONCHAIN' ? 'READ FROM THE GUARD' : 'VIRTUAL SESSION LIMITS');

function budgetRows(limits: LiveLimits): { label: string; value: string }[] {
  return [
    {
      label: 'Buys this session',
      value: `${formatUsdt(limits.sessionGrossBuyQuoteRaw)} of ${formatUsdt(limits.maxSessionGrossBuyQuoteRaw)}`,
    },
    {
      label: 'Buys today (UTC)',
      value: `${formatUsdt(limits.dayGrossBuyQuoteRaw)} of ${formatUsdt(limits.maxUtcDayGrossBuyQuoteRaw)}`,
    },
    { label: 'Max per trade', value: formatUsdt(limits.maxBuyPerTradeQuoteRaw) },
    { label: 'Max inventory', value: formatWhsk(limits.maxRiskInventoryRaw, { decimals: 0 }) },
    { label: 'Min interval', value: formatSeconds(limits.minTradeIntervalSec) },
    { label: 'Max slippage', value: formatPercentBps(limits.maxQuoteSlippageBps) },
    // A zero here means no authorization was read; timestamp(0) would print 1970.
    { label: 'Authorization valid until', value: limits.validUntil > 0 ? timestamp(limits.validUntil) : 'Unavailable' },
  ];
}

/** What the owner's overlay changed, who set it and when. Without an overlay it says the base limits apply. */
function OverlaySummary({ chips, overlay }: { chips: string[]; overlay: Overlay | null }) {
  return (
    <div className="gt-limits-overlay">
      <span className="gt-limits-label">Overlay</span>
      {chips.length > 0 && (
        <ul className="gt-limits-overlay-chips" aria-label="What the overlay changed">
          {chips.map((chip) => (
            <li key={chip}>
              <span className="gt-chip gt-chip--info">{chip}</span>
            </li>
          ))}
        </ul>
      )}
      {chips.length === 0 && (
        <span className="gt-dim">{overlay ? 'no limit is tighter than its base' : 'none, the agent runs at its base limits'}</span>
      )}
      {overlay && <span className="gt-dim">{`set by ${overlay.source} at ${clock(overlay.updatedAtMs)} UTC`}</span>}
    </div>
  );
}

/** What the agent may do: each limit as the base allows it and as the agent uses it now, plus the session's budgets. */
export function LimitsPanel({ limits, overlay }: { limits: LiveLimits | null; overlay: Overlay | null }) {
  if (!limits) {
    return (
      <section className="gt-card gt-limits" aria-labelledby="gt-limits-title">
        <div className="gt-card-head">
          <h2 id="gt-limits-title" className="gt-title">
            Limits
          </h2>
        </div>
        <p className="gt-note">Limits unavailable: there is no session yet.</p>
      </section>
    );
  }

  const status = STATUS[limits.status] ?? { label: String(limits.status), tone: 'dim' };
  const sourceTone = limits.source === 'ONCHAIN' ? 'info' : 'warn';

  return (
    <section className="gt-card gt-limits" aria-labelledby="gt-limits-title">
      <div className="gt-card-head">
        <h2 id="gt-limits-title" className="gt-title">
          Limits
        </h2>
        <div className="gt-limits-chips">
          <span className={`gt-chip gt-chip--${sourceTone}`}>{sourceLabel(limits.source)}</span>
          <span className="gt-chip gt-chip--dim">{`policy v${limits.policyVersion}`}</span>
          <span className={`gt-chip gt-chip--${status.tone}`}>{status.label}</span>
        </div>
      </div>

      <table className="gt-limits-table">
        <caption className="gt-sr-only">
          The limits the agent works within. Base is what its configuration and session allow; effective is what it uses now, after any overlay.
        </caption>
        <thead>
          <tr>
            <th scope="col">Limit</th>
            <th scope="col">Base</th>
            <th scope="col">Effective</th>
          </tr>
        </thead>
        <tbody>
          {limitRows(limits).map((row) => (
            <tr key={row.key}>
              <th scope="row">{row.label}</th>
              <td className="gt-limits-base gt-num">{row.base}</td>
              <td className="gt-num">
                <span className="gt-limits-value">{row.effective}</span>
                {row.tighter && (
                  <>
                    {' '}
                    <span className="gt-tag gt-tag--info">tighter</span>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <OverlaySummary chips={overlayChips(limits, overlay)} overlay={overlay} />

      <table className="gt-limits-table gt-limits-budgets">
        <caption className="gt-limits-caption">Session budgets and on-chain limits</caption>
        <tbody>
          {budgetRows(limits).map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              <td className="gt-num">{row.value}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {limits.source === 'VIRTUAL' && (
        <p className="gt-note gt-limits-note">Virtual session: the agent applies these limits itself. No guard contract enforces them yet.</p>
      )}
      <p className="gt-note gt-limits-note">
        An overlay can only make a limit stricter and applies at once. Anything looser needs the owner's wallet signature.
      </p>
    </section>
  );
}
