import type { ReactNode } from 'react';
import type { LiveExchange, LiveGap, LiveMarket, LivePool } from '../../../../../packages/shared/src/live';
import { formatBps, formatPercentBps, formatPriceWad, formatQty, formatUsdt } from '../../lib/liveFormat';

const groupThousands = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** One titled block of the ticker. The title names the source, so no number is ever shown without one. */
function Group({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <div className="gt-card gt-ticker-group" role="group" aria-labelledby={id}>
      <h2 className="gt-title" id={id}>{title}</h2>
      {children}
    </div>
  );
}

function Unavailable() {
  return <p className="gt-ticker-na">Unavailable</p>;
}

function BookSide({ label, priceWad, quantity, depthRaw }: { label: string; priceWad: string; quantity: string; depthRaw: string }) {
  const size = formatQty(quantity);
  return (
    <div className="gt-ticker-col">
      <dt className="gt-ticker-label">{label}</dt>
      <dd className="gt-ticker-price gt-num">{formatPriceWad(priceWad)}</dd>
      <dd className="gt-ticker-sub gt-num">{size === 'Unavailable' ? size : `${size} HSK`}</dd>
      <dd className="gt-ticker-sub gt-num">{`depth ${formatUsdt(depthRaw)}`}</dd>
    </div>
  );
}

function ExchangeGroup({ exchange }: { exchange: LiveExchange | null }) {
  return (
    <Group id="gt-ticker-exchange" title="HashKey Global HSKUSDT">
      {exchange ? (
        <>
          <dl className="gt-ticker-cols">
            <BookSide label="Bid" priceWad={exchange.bidWad} quantity={exchange.bidQty} depthRaw={exchange.bidDepthQuoteRaw} />
            <BookSide label="Ask" priceWad={exchange.askWad} quantity={exchange.askQty} depthRaw={exchange.askDepthQuoteRaw} />
          </dl>
          <dl className="gt-ticker-meta">
            <div>
              <dt>Spread</dt>
              <dd className="gt-num">{formatBps(exchange.spreadBps, { signed: false })}</dd>
            </div>
          </dl>
          <p className="gt-note">USDT per HSK. Size and depth are the top of the book only.</p>
        </>
      ) : (
        <Unavailable />
      )}
    </Group>
  );
}

function PoolGroup({ pool }: { pool: LivePool | null }) {
  const block = pool && /^\d+$/.test(pool.blockNumber) ? groupThousands(pool.blockNumber) : '—';
  return (
    <Group id="gt-ticker-pool" title="HSKSwap pool WHSK/USDT">
      {pool ? (
        <>
          <dl className="gt-ticker-cols gt-ticker-cols--one">
            <div className="gt-ticker-col">
              <dt className="gt-ticker-label">Price</dt>
              <dd className="gt-ticker-price gt-num">{formatPriceWad(pool.priceWad)}</dd>
              <dd className="gt-ticker-sub">USDT per WHSK, before fee and price impact</dd>
            </div>
          </dl>
          <dl className="gt-ticker-meta">
            <div>
              <dt>Fee</dt>
              {/* The pool fee is in hundredths of a basis point: 3000 is 30 bps, 0.30%. */}
              <dd className="gt-num">{formatPercentBps(pool.fee / 100)}</dd>
            </div>
            <div>
              <dt>Block</dt>
              <dd className="gt-num">{block}</dd>
            </div>
          </dl>
        </>
      ) : (
        <Unavailable />
      )}
    </Group>
  );
}

function GapSide({ label, bps }: { label: string; bps: number }) {
  // Only a favourable gap gets the good colour; the sign is in the text, so colour is never the only signal.
  const tone = Number.isFinite(bps) && bps > 0 ? 'gt-good' : 'gt-dim';
  return (
    <div className="gt-ticker-col">
      <dt className="gt-ticker-label">{label}</dt>
      <dd className={`gt-ticker-price gt-num ${tone}`}>{formatBps(bps)}</dd>
    </div>
  );
}

function GapGroup({ gap }: { gap: LiveGap | null }) {
  return (
    <Group id="gt-ticker-gap" title="Raw gap before costs">
      {gap ? (
        <dl className="gt-ticker-cols">
          <GapSide label="Buy on pool, value at bid" bps={gap.buyVsBidBps} />
          <GapSide label="Sell on pool, value at ask" bps={gap.sellVsAskBps} />
        </dl>
      ) : (
        <Unavailable />
      )}
      <p className="gt-note">Before gas, fees and price impact. The edge meters include them.</p>
    </Group>
  );
}

/** Exchange book, pool price and the raw gap between them. A group whose source is missing says so and shows no number. */
export function GapTicker({ market }: { market: LiveMarket }) {
  return (
    <section className="gt-ticker" aria-label="Prices">
      <ExchangeGroup exchange={market.exchange} />
      <PoolGroup pool={market.pool} />
      <GapGroup gap={market.gap} />
    </section>
  );
}
