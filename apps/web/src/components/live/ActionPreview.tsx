import { useId } from 'react';
import { fieldLabel, formatFieldValue, isPreviewExpired, previewExpiry, type ChatPreview, type PreviewStatus } from '../../lib/liveChat';

const SIGNATURE_NOTE = "Needs the owner's signature: this loosens a limit, so it cannot apply from here.";
// The overlay is saved for the agent, which reads it on its next check, so say that and not "in force now".
const APPLIED_NOTE = 'Applied. The agent picks up the stricter limits on its next check.';
const FAILED_FALLBACK = 'The change was not confirmed.';

/**
 * One change the agent proposed, as the server built it: the limits that would move, from and to, and whether each
 * move is tighter or looser. The only button, Confirm, exists when the server says the change applies now and its
 * deadline is ahead. A looser change shows who has to sign it and offers nothing to press. `applied` is a status the
 * parent sets after the confirm request has succeeded; this component never decides it.
 */
export function ActionPreview({ preview, nowMs, status, message, onConfirm }: {
  preview: ChatPreview;
  nowMs: number;
  status: PreviewStatus;
  message?: string;
  onConfirm: (id: string) => void;
}) {
  const summaryId = useId();
  const expired = isPreviewExpired(nowMs, preview.expiresAtMs);
  const confirming = status === 'confirming';
  const applied = status === 'applied';
  // While the request is out the button stays (disabled), even if the deadline passes in the meantime.
  const showConfirm = preview.appliesNow && (confirming || (!applied && !expired));
  const statusText = applied ? APPLIED_NOTE : status === 'failed' ? message || FAILED_FALLBACK : confirming ? 'Waiting for the server.' : '';

  return (
    <div className="gt-preview" role="group" aria-labelledby={summaryId}>
      <p id={summaryId} className="gt-preview-summary">{preview.summary}</p>
      {preview.changes.length > 0 ? (
        <div className="gt-preview-scroll">
          <table className="gt-preview-table">
            <caption className="gt-sr-only">Limits this change would move</caption>
            <thead>
              <tr>
                <th scope="col">Field</th>
                <th scope="col">From</th>
                <th scope="col">To</th>
                <th scope="col">Direction</th>
              </tr>
            </thead>
            <tbody>
              {preview.changes.map((change, index) => (
                <tr key={`${change.field}-${index}`}>
                  <th scope="row">{fieldLabel(change.field)}</th>
                  <td className="gt-num">{formatFieldValue(change.field, change.from)}</td>
                  <td className="gt-num">{formatFieldValue(change.field, change.to)}</td>
                  <td>
                    <span className={`gt-chip ${change.direction === 'TIGHTER' ? 'gt-chip--good' : 'gt-chip--warn'}`}>{change.direction}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="gt-note">No limit would change.</p>
      )}
      {!preview.appliesNow && <p className="gt-preview-sign">{SIGNATURE_NOTE}</p>}
      {preview.notes && preview.notes.length > 0 && (
        <ul className="gt-preview-notes">
          {preview.notes.map((note, index) => (
            <li key={index}>{note}</li>
          ))}
        </ul>
      )}
      {!applied && <p className="gt-note">{`Policy v${preview.policyVersion} · ${previewExpiry(nowMs, preview.expiresAtMs)}`}</p>}
      {expired && !applied && preview.appliesNow && <p className="gt-note">Ask again for a fresh preview.</p>}
      {showConfirm && (
        <div className="gt-preview-actions">
          <button type="button" className="gt-btn gt-btn--primary" disabled={confirming} onClick={() => onConfirm(preview.id)}>
            {confirming ? 'Confirming…' : 'Confirm'}
          </button>
        </div>
      )}
      {/* Always present, so a screen reader hears the text appear. */}
      <p className={`gt-preview-status${applied ? ' gt-preview-status--applied' : status === 'failed' ? ' gt-preview-status--failed' : ''}`} role="status">{statusText}</p>
    </div>
  );
}
