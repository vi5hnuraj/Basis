import { percent, units } from '../format';
import type { State } from '../types';

const clamp = (bps: number) => Math.max(0, Math.min(100, bps / 100));

/** Portfolio value, P&L and the WHSK allocation against its target band. */
export function KpiStrip({ state }: { state: State }) {
  const quote = BigInt(state.balances.quoteRaw);
  const risk = BigInt(state.balances.riskRaw) / 10n ** 12n;
  const total = quote + risk;
  const weight = total > 0n ? Number((risk * 10000n) / total) : 0;
  const target = state.strategy.targetRiskWeightBps;
  const band = state.strategy.rebalanceBandBps;
  const netUnavailable = units(state.accounting.estimatedNetPnl) === 'Unavailable';
  return (
    <section className="kpis" aria-labelledby="overview-heading">
      <h2 id="overview-heading" className="sr-only">Session overview</h2>
      <div className="kpi-grid">
        <div className="kpi">
          <p className="caption">PORTFOLIO VALUE</p>
          <p className="kpi-value">{units(total.toString())}<small>USDT</small></p>
          <p className="caption">Fixed 1 WHSK = 1 USDT · not a live DEX quote</p>
        </div>
        <div className="kpi">
          <p className="caption">REALIZED TRADING P&L</p>
          <p className="kpi-value">{units(state.accounting.realizedTradingPnl)}<small>USDT</small></p>
        </div>
        <div className="kpi">
          <p className="caption">UNREALIZED TRADING P&L</p>
          <p className="kpi-value">{units(state.accounting.unrealizedTradingPnl)}<small>USDT</small></p>
        </div>
        <div className="kpi">
          <p className="caption">NET AFTER COSTS</p>
          <p className={`kpi-value${netUnavailable ? ' is-unavailable' : ''}`}>{units(state.accounting.estimatedNetPnl)}</p>
          {netUnavailable && <p className="caption">Cost coverage incomplete</p>}
        </div>
        <div className="kpi kpi-allocation">
          <div className="split small">
            <span>WHSK allocation <strong>{percent(weight)}</strong></span>
            <span className="muted">Target {percent(target)} ± {percent(band)}</span>
          </div>
          <div
            className="meter"
            role="meter"
            aria-label="WHSK allocation"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={weight / 100}
            aria-valuetext={`${percent(weight)} in WHSK, target ${percent(target)} plus or minus ${percent(band)}`}
          >
            <div className="meter-band" style={{ left: `${clamp(target - band)}%`, width: `${clamp(target + band) - clamp(target - band)}%` }} />
            <div className="meter-fill" style={{ width: `${clamp(weight)}%` }} />
            <div className="meter-target" style={{ left: `${clamp(target)}%` }} />
          </div>
          <div className="split caption">
            <span>{units(state.balances.riskRaw, 18)} WHSK</span>
            <span>{units(state.balances.quoteRaw)} USDT</span>
          </div>
        </div>
      </div>
    </section>
  );
}
