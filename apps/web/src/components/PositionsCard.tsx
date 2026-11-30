import { units } from '../format';
import { human } from '../lib/text';
import type { State } from '../types';
import { Row } from './ui';

/** Balances, cost basis and every cost line. Unknown costs stay "Unavailable", never zero. */
export function PositionsCard({ state }: { state: State }) {
  return (
    <details className="panel fold">
      <summary>
        <span className="fold-title">Positions & costs</span>
        <span className="caption">balances, cost basis, cost coverage</span>
      </summary>
      <div className="panel-body">
        <Row label="USDT balance" value={`${units(state.balances.quoteRaw)} USDT`} />
        <Row label="WHSK balance" value={`${units(state.balances.riskRaw, 18)} WHSK`} />
        <Row label="WHSK cost basis" value={`${units(state.accounting.costBasisQuoteRaw)} USDT`} />
        <Row label="Trading P&L (before costs)" value={`${units(state.accounting.tradingPnl)} USDT`} />
        {state.accounting.costs.map((cost, i) => (
          <Row
            key={i}
            label={`${human(cost.kind)} costs (${cost.nativeUnit})`}
            value={cost.nativeRaw === null ? 'Unavailable · not incurred / unverified' : cost.nativeRaw}
          />
        ))}
        <Row label="Setup costs" value="Unavailable · no deployment" />
        <p className="helper">Initial synthetic allocation: 20 USDT. Capital movements are not profit. Fees are not represented as zero; net P&L remains unavailable without complete cost coverage.</p>
      </div>
    </details>
  );
}
