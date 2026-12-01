import type { Quality } from '../../../../../packages/shared/src/index';
import type { LiveState } from '../../../../../packages/shared/src/live';
import {
  agentStateBadge,
  dataAgeSeconds,
  explorerUrl,
  freshness,
  modeBadge,
  shortAddress,
  type Freshness,
  type ModeBadge,
} from '../../lib/liveFormat';

const MODE_CHIP: Record<ModeBadge['tone'], string> = {
  live: 'gt-chip--accent',
  paper: 'gt-chip--warn',
  readonly: 'gt-chip--info',
  recorded: 'gt-chip--dim',
};

const AGE_CHIP: Record<Freshness['tone'], string> = {
  fresh: 'gt-chip--good',
  stale: 'gt-chip--warn',
  unavailable: 'gt-chip--bad',
};

const groupThousands = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// address(0) is what a contract field holds before anything is deployed. It is "not set", never a link.
const ZERO_ADDRESS = /^0x0{40}$/i;

function BarNav() {
  return (
    <nav className="gt-bar-nav" aria-label="Pages">
      <a className="gt-bar-link" href="#/verify">Verify</a>
      <a className="gt-bar-link" href="#/sandbox">Sandbox</a>
    </nav>
  );
}

/** The block the pool was read at, linked to the explorer. */
function BlockFact({ blockNumber, explorer }: { blockNumber: string | undefined; explorer: string }) {
  if (!blockNumber || !/^\d+$/.test(blockNumber)) return <span className="gt-bar-fact gt-dim">Block —</span>;
  const label = groupThousands(blockNumber);
  const href = explorerUrl(explorer, 'block', blockNumber);
  if (!href) return <span className="gt-bar-fact gt-dim">Block <span className="gt-num">{label}</span></span>;
  return (
    <a className="gt-bar-fact gt-link" href={href} target="_blank" rel="noopener noreferrer">
      Block <span className="gt-num">{label}</span>
      <span className="gt-sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** A contract on the explorer. Without an address there is nothing to link, so the text says why. */
function AddressFact({ label, address, explorer, missing }: { label: string; address: string | null; explorer: string; missing: string }) {
  if (!address || ZERO_ADDRESS.test(address)) return <span className="gt-bar-fact gt-dim">{missing}</span>;
  const href = explorerUrl(explorer, 'address', address);
  // An address the explorer link cannot be built from is still shown, unlinked, rather than called "not deployed".
  if (!href) return <span className="gt-bar-fact gt-dim">{label} <span className="gt-num">{shortAddress(address)}</span></span>;
  return (
    <a className="gt-bar-fact gt-link" href={href} target="_blank" rel="noopener noreferrer">
      {label} <span className="gt-num">{shortAddress(address)}</span>
      <span className="gt-sr-only">, full address {address}, opens in a new tab</span>
    </a>
  );
}

/**
 * The bar across the top: what the data is (mode), what the agent is doing, how old the numbers are and where to check
 * them. Paper, virtual and sample data say so here; only mode LIVE ever reads as live.
 */
export function LiveBar({ state, quality, nowMs, sample, error }: {
  state: LiveState | null;
  quality: Quality | null;
  nowMs: number;
  sample: boolean;
  error: string | null;
}) {
  if (state === null) {
    // With no state and no error the first request is still in flight; "no data" is for when it failed.
    const waiting = error === null;
    return (
      <header className="gt-bar">
        <div className="gt-bar-row">
          <div className="gt-bar-lead">
            <span className="gt-bar-brand">BASIS</span>
            {waiting ? <span className="gt-chip gt-chip--dim">LOADING</span> : <span className="gt-chip gt-chip--bad">NO DATA</span>}
          </div>
          <BarNav />
        </div>
      </header>
    );
  }

  const mode = modeBadge(state.mode, state.updatedAtMs);
  const agent = agentStateBadge(state.agent.state);
  const age = freshness(quality, dataAgeSeconds(nowMs, state.updatedAtMs), state.agent.loopIntervalMs);

  // Two rows, so the layout does not depend on how many items happen to fit: what this is and what it means on top,
  // how old it is and where to check it below.
  return (
    <header className="gt-bar">
      <div className="gt-bar-row">
        <div className="gt-bar-lead">
          <div className="gt-bar-id">
            <span className="gt-bar-brand">BASIS</span>
            <span className="gt-bar-sub">AI trading agent · HSK Chain 177</span>
          </div>
          <span className={`gt-chip ${MODE_CHIP[mode.tone]} gt-bar-mode`}>{mode.label}</span>
          <span className={`gt-chip gt-chip--${agent.tone}`}>
            <span className="gt-sr-only">Agent state: </span>
            <span>{agent.label}</span>
          </span>
        </div>

        <div className="gt-bar-note">
          {sample && <span className="gt-tag">SAMPLE DATA</span>}
          <span className="gt-bar-detail">{mode.detail}</span>
        </div>
      </div>

      <div className="gt-bar-row">
        <div className="gt-bar-data">
          <BlockFact blockNumber={state.market.pool?.blockNumber} explorer={state.explorer} />
          {sample ? (
            <span className="gt-chip gt-chip--dim">
              <span className="gt-sr-only">Data age: </span>
              <span>sample · frozen</span>
            </span>
          ) : (
            <span className={`gt-chip ${AGE_CHIP[age.tone]}`}>
              <span className="gt-sr-only">Data age: </span>
              <span>{age.label}</span>
            </span>
          )}
          {error !== null && <span className="gt-chip gt-chip--warn">connection problem</span>}
        </div>

        <div className="gt-bar-links">
          <AddressFact label="Guard" address={state.guard} explorer={state.explorer} missing="Guard not deployed" />
          <AddressFact label="Pool" address={state.pool} explorer={state.explorer} missing="Pool unavailable" />
          <AddressFact label="Anchor" address={state.anchor} explorer={state.explorer} missing="Anchor not deployed" />
        </div>

        <BarNav />
      </div>
    </header>
  );
}
