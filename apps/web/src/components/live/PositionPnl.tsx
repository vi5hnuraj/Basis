import type { LivePosition } from '../../../../../packages/shared/src/live';
import { formatBps, formatUsdt, formatWhsk, signTone } from '../../lib/liveFormat';

const CAPTION =
  'Marked to what the pool would pay for the whole WHSK position at the decision block, because the pool is the only place the guard can sell. ' +
  'The exchange bid value is shown beside it and never used for the stop. The position is never hedged.';

const PNL_WORD = { good: 'up', bad: 'down', dim: 'flat' } as const;

function PositionBody({ position }: { position: LivePosition }) {
  const pnl = formatUsdt(position.pnlQuoteRaw, { signed: true });
  const tone = signTone(position.pnlQuoteRaw);
  // The word goes with the colour so a P&L is never told by colour alone. An unreadable amount gets no word.
  const word = pnl === 'Unavailable' ? null : PNL_WORD[tone];

  return (
    <>
      {position.virtual && <p className="gt-note gt-pos-virtual">Virtual session: these balances are not real.</p>}

      <div className="gt-pos-stats">
        <div className="gt-pos-stat">
          <p className="gt-pos-big gt-num">{formatUsdt(position.equityQuoteRaw)}</p>
          <p className="gt-pos-label">Equity, marked to the pool exit quote</p>
        </div>
        <div className="gt-pos-stat">
          <p className={`gt-pos-big gt-num gt-${tone}`}>{pnl}</p>
          <p className="gt-pos-label">P&amp;L since start</p>
          <p className={`gt-pos-sub gt-num gt-${tone}`}>{word ? `${formatBps(position.pnlBps)} · ${word}` : formatBps(position.pnlBps)}</p>
        </div>
        <div className="gt-pos-stat">
          <p className="gt-pos-mid gt-num">{formatUsdt(position.exchangeBidValueQuoteRaw)}</p>
          <p className="gt-pos-label">At the exchange bid</p>
          <p className="gt-pos-sub gt-dim">WHSK holding only</p>
        </div>
      </div>

      <dl className="gt-pos-facts">
        <div>
          <dt>USDT balance</dt>
          <dd className="gt-num">{formatUsdt(position.quoteBalanceRaw)}</dd>
        </div>
        <div>
          <dt>WHSK balance</dt>
          <dd className="gt-num">{formatWhsk(position.riskBalanceRaw)}</dd>
        </div>
        <div>
          <dt>Start equity</dt>
          <dd className="gt-num">{formatUsdt(position.startEquityQuoteRaw)}</dd>
        </div>
        <div>
          <dt>Peak equity</dt>
          <dd className="gt-num">{formatUsdt(position.peakEquityQuoteRaw)}</dd>
        </div>
        <div>
          <dt>Drawdown from peak</dt>
          <dd className="gt-num">{formatBps(position.drawdownBps, { signed: false })}</dd>
        </div>
      </dl>

      <p className="gt-note">{CAPTION}</p>
    </>
  );
}

/** Balances, equity and P&L. The UNHEDGED tag is always there; virtual balances say so. */
export function PositionPnl({ position }: { position: LivePosition | null }) {
  return (
    <section className="gt-card gt-pos" aria-labelledby="gt-pos-title">
      <div className="gt-card-head">
        <h2 className="gt-title" id="gt-pos-title">Position and P&amp;L</h2>
        <div className="gt-pos-tags">
          <span className="gt-tag">UNHEDGED</span>
          {position?.virtual && <span className="gt-tag gt-tag--info">VIRTUAL</span>}
        </div>
      </div>
      {position ? <PositionBody position={position} /> : <p className="gt-note">No position yet.</p>}
    </section>
  );
}
