import { buildDiff, displayField, fieldLabel, impact } from '../lib/policyDiff';
import { human } from '../lib/text';
import type { Draft, State } from '../types';

/** The versioned diff, the explicit B0 acknowledgement and the confirm / discard actions. */
export function PolicyReview({ draft, state, accepted, onAccept, busy, error, onConfirm, onDiscard }: {
  draft: Draft;
  state: State | null;
  accepted: boolean;
  onAccept: (value: boolean) => void;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onDiscard: () => void;
}) {
  const diff = buildDiff(draft, state);
  const stale = draft.expectedPolicyVersion !== state?.policyVersion;
  return (
    <>
      <p style={{ margin: '20px 0' }} className="small">Policy v{draft.expectedPolicyVersion} → v{(BigInt(draft.expectedPolicyVersion) + 1n).toString()}. All unlisted limits remain unchanged.</p>
      {draft.status !== 'READY'
        ? <div className="error">{human(draft.status)}. {draft.warnings.join(' ')}</div>
        : <>
          <div className="scroll-table">
            <table>
              <thead><tr><th>Limit</th><th>Current</th><th>Proposed</th><th>Effect</th></tr></thead>
              <tbody>
                {diff.map(row => (
                  <tr key={row.key}>
                    <td>{fieldLabel[row.key] ?? row.key}</td>
                    <td>{displayField(row.key, row.current)}</td>
                    <td><strong>{displayField(row.key, row.value)}</strong></td>
                    <td>{impact(row.key, row.current, row.value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="helper">Effect: the new version invalidates previous-version instructions. Lower target weight can allow bounded sells; stopping new risk is not the same as pausing all automation.</p>
          <label className="checkbox">
            <input type="checkbox" checked={accepted} onChange={e => onAccept(e.target.checked)} />
            <span>I explicitly choose B0 bounded execution for this synthetic session. It has no independent fair-price protection. This is not wallet authorization or a chain transaction.</span>
          </label>
          {stale && <p className="error">The policy version changed. Close this draft and generate a new preview.</p>}
          <button className="primary full" disabled={busy || !!error || !accepted || stale} onClick={onConfirm}>Confirm synthetic policy</button>
        </>}
      <button className="full" style={{ marginTop: 10 }} onClick={onDiscard}>Discard draft · keep current policy</button>
    </>
  );
}
