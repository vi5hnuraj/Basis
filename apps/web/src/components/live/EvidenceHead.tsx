import type { ReactNode } from 'react';
import type { LiveAnchor, LiveEvidence } from '../../../../../packages/shared/src/live';
import { clock } from '../../format';
import { explorerUrl, shortAddress, shortHash } from '../../lib/liveFormat';

/** The anchor's transaction: a link when it is real, the plain hash when the helper will not link it, nothing for paper. */
function anchorTransaction(anchor: LiveAnchor, explorer: string): ReactNode {
  const href = explorerUrl(explorer, 'tx', anchor.txHash);
  if (href) {
    return (
      <a className="gt-link gt-num" href={href} target="_blank" rel="noreferrer noopener">
        {shortHash(anchor.txHash)}
        <span className="gt-sr-only"> (opens in a new tab)</span>
      </a>
    );
  }
  if (anchor.txHash) return <code>{shortHash(anchor.txHash)}</code>;
  return anchor.paper ? null : <span className="gt-dim">Unavailable</span>;
}

function LastAnchor({ anchor, explorer }: { anchor: LiveAnchor; explorer: string }) {
  const transaction = anchorTransaction(anchor, explorer);
  return (
    <>
      <span className="gt-evidence-line">
        <span className="gt-num">{`seq ${anchor.seq}`}</span>
        <span>
          {'anchored head '}
          <code>{shortHash(anchor.head, 8, 6)}</code>
        </span>
        <span className="gt-num">{`${clock(anchor.atMs)} UTC`}</span>
      </span>
      <span className="gt-evidence-line">
        {anchor.paper && <span className="gt-tag">PAPER · recorded, not sent</span>}
        {transaction && (
          <span>
            {'Transaction '}
            {transaction}
          </span>
        )}
      </span>
    </>
  );
}

/** Where the hash chain stands: how many records, the head, the last anchor and the contract that holds anchors. */
export function EvidenceHead({ evidence, explorer, anchorAddress }: { evidence: LiveEvidence; explorer: string; anchorAddress: string | null }) {
  const contractHref = anchorAddress ? explorerUrl(explorer, 'address', anchorAddress) : null;
  const records = Number.isFinite(evidence.records) ? evidence.records.toLocaleString('en-US') : 'Unavailable';

  return (
    <section className="gt-card gt-evidence" aria-labelledby="gt-evidence-title">
      <div className="gt-card-head">
        <h2 id="gt-evidence-title" className="gt-title">
          Evidence
        </h2>
      </div>

      <dl className="gt-evidence-list">
        <div className="gt-evidence-item">
          <dt className="gt-evidence-label">Records</dt>
          <dd className="gt-evidence-count gt-num">{records}</dd>
        </div>
        <div className="gt-evidence-item">
          <dt className="gt-evidence-label">Head hash</dt>
          <dd>
            <code className="gt-evidence-head">{evidence.head || 'Unavailable'}</code>
          </dd>
        </div>
        <div className="gt-evidence-item">
          <dt className="gt-evidence-label">Last anchor</dt>
          <dd className="gt-evidence-anchor">
            {evidence.lastAnchor ? <LastAnchor anchor={evidence.lastAnchor} explorer={explorer} /> : <span className="gt-dim">No anchor yet.</span>}
          </dd>
        </div>
      </dl>

      {anchorAddress ? (
        <p className="gt-evidence-contract">
          {'Anchor contract '}
          {contractHref ? (
            <a className="gt-link gt-num" href={contractHref} target="_blank" rel="noreferrer noopener">
              {shortAddress(anchorAddress)}
              <span className="gt-sr-only"> (opens in a new tab)</span>
            </a>
          ) : (
            <code>{shortAddress(anchorAddress)}</code>
          )}
        </p>
      ) : (
        <p className="gt-evidence-contract gt-dim">Anchor contract not deployed</p>
      )}

      <p className="gt-evidence-verify">
        <a className="gt-link" href="#/verify">
          Verify this log in your browser
        </a>
      </p>
      <p className="gt-note">
        Every decision, including every HOLD and refusal, is a hash-chained record. The head is anchored on-chain once an anchor contract is
        deployed.
      </p>
    </section>
  );
}
