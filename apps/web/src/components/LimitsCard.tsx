import { useEffect, useId, useRef, useState } from 'react';
import { percent, timestamp, units } from '../format';
import {
  buildPolicyMessage,
  changedFields,
  fieldsFromState,
  validateFields,
  type PolicyField,
  type PolicyFields,
} from '../lib/policyForm';
import type { State } from '../types';
import { Row } from './ui';

type Mode = 'guided' | 'text';

const GUIDED_FIELDS: { name: PolicyField; label: string; inputMode: 'decimal' | 'numeric'; unit: string }[] = [
  { name: 'target', label: 'WHSK target (%)', inputMode: 'decimal', unit: '%' },
  { name: 'buy', label: 'Single buy (USDT)', inputMode: 'decimal', unit: ' USDT' },
  { name: 'cooldown', label: 'Cooldown (seconds)', inputMode: 'numeric', unit: ' seconds' },
  { name: 'slippage', label: 'Slippage (%)', inputMode: 'decimal', unit: '%' },
];

/** The eight limits as label and value. Unknown amounts read "Unavailable", never 0. */
function limitRows(state: State): [string, string][] {
  const { policy, strategy, budgets } = state;
  return [
    ['Target / rebalance band', `${percent(strategy.targetRiskWeightBps)} / ±${percent(strategy.rebalanceBandBps)}`],
    ['Buy budget used', `${units(budgets.sessionGrossBuyQuoteRaw)} / ${units(policy.maxSessionGrossBuyQuoteRaw)} USDT`],
    ['Single buy limit', `${units(policy.maxBuyPerTradeQuoteRaw)} USDT`],
    ['WHSK inventory cap', `${units(policy.maxRiskInventoryRaw, 18)} WHSK`],
    ['Minimum interval', `${policy.minTradeIntervalSec} seconds`],
    ['Slippage / quote age', `${percent(policy.maxQuoteSlippageBps)} / ${policy.maxQuoteAgeSec}s`],
    ['New exposure', state.status === 'ACTIVE' && strategy.riskEnabled ? 'Allowed within limits' : 'Blocked'],
    ['Daily buy budget', `${units(budgets.utcDayGrossBuyQuoteRaw)} / ${units(policy.maxUtcDayGrossBuyQuoteRaw)} USDT`],
  ];
}

type EditorProps = {
  mode: Mode;
  onMode: (mode: Mode) => void;
  live: PolicyFields;
  fields: PolicyFields;
  onField: (name: PolicyField, value: string) => void;
  text: string;
  onText: (text: string) => void;
  disabled: boolean;
  busy: boolean;
  hasDraft: boolean;
  onPreview: (message: string) => void;
  onReviewDraft: () => void;
  onCancel: () => void;
};

/** The guided form and the text box. Both end in the same Preview action. */
export function PolicyEditor({
  mode, onMode, live, fields, onField, text, onText, disabled, busy, hasDraft, onPreview, onReviewDraft, onCancel,
}: EditorProps) {
  const uid = useId();
  const helperId = `${uid}-helper`;
  const errors = validateFields(fields);
  const changed = changedFields(live, fields);
  const message = mode === 'guided' ? buildPolicyMessage(live, fields) : text.trim() || null;
  const locked = disabled || busy;
  const preview = message !== null && !locked ? () => onPreview(message) : null;

  return (
    <form
      id="limits-editor"
      className="limits-editor"
      noValidate
      onSubmit={event => {
        event.preventDefault();
        preview?.();
      }}
    >
      <div className="tabs" role="group" aria-label="Editing mode">
        <button type="button" aria-pressed={mode === 'guided'} onClick={() => onMode('guided')}>Guided controls</button>
        <button type="button" aria-pressed={mode === 'text'} onClick={() => onMode('text')}>Text commands</button>
      </div>
      {mode === 'guided' ? (
        <div className="two-fields" role="group" aria-label="Limits to change">
          {GUIDED_FIELDS.map(({ name, label, inputMode, unit }) => {
            const error = errors[name];
            const marked = changed.includes(name) && !error;
            const errorId = `${uid}-${name}-error`;
            const noteId = `${uid}-${name}-note`;
            return (
              <div key={name} className={marked ? 'limits-field limits-changed' : 'limits-field'}>
                <label className="field">
                  {label}
                  <input
                    inputMode={inputMode}
                    autoComplete="off"
                    value={fields[name]}
                    onChange={event => onField(name, event.target.value)}
                    disabled={locked}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? errorId : marked ? noteId : undefined}
                  />
                </label>
                {error && <p id={errorId} className="limits-field-error">{error}</p>}
                {marked && <p id={noteId} className="limits-field-note">{`Changed from ${live[name]}${unit}`}</p>}
              </div>
            );
          })}
        </div>
      ) : (
        <>
          <label className="field">
            Explicit policy commands
            <textarea
              value={text}
              onChange={event => onText(event.target.value)}
              placeholder="target 20%; buy limit 1 USDT; cooldown 300 seconds; slippage 0.3%"
              disabled={locked}
              spellCheck={false}
            />
          </label>
          <details>
            <summary>Supported English / 中文 syntax</summary>
            <p className="helper">
              target 20%; buy limit 1 USDT; cooldown 300 seconds; slippage 0.3%<br />
              目标仓位 20%; 单笔买入 1 USDT; 冷却 300 秒; 滑点 0.3%<br />
              stop new risk / 停止新增风险
            </p>
            <p className="helper">Separate commands with semicolons. Any unrecognized clause blocks the entire draft. This is a deterministic parser, not AI or open-ended chat.</p>
          </details>
        </>
      )}
      <button type="submit" className="primary full limits-submit" disabled={preview === null} aria-describedby={helperId}>
        {busy ? 'Waiting for server…' : 'Preview policy changes'}
      </button>
      <p id={helperId} className="helper">Preview only. The current policy stays in force until you explicitly confirm the versioned diff.</p>
      <div className="limits-actions">
        {hasDraft && <button type="button" onClick={onReviewDraft}>Review saved draft</button>}
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** The eight trading limits, with an inline editor for the four a policy draft can change. */
export function LimitsCard({ state, hasSession, mutationDisabled, busy, hasDraft, onPreview, onReviewDraft }: {
  state: State;
  hasSession: boolean;
  mutationDisabled: boolean;
  busy: boolean;
  hasDraft: boolean;
  onPreview: (message: string) => void;
  onReviewDraft: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [mode, setMode] = useState<Mode>('guided');
  const [fields, setFields] = useState(() => fieldsFromState(state));
  const [text, setText] = useState('');
  const toggleRef = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  const live = fieldsFromState(state);

  // A confirmed policy (or a new session) restarts the form from the live values.
  // The typed text stays, so a discarded draft can be corrected.
  useEffect(() => {
    setFields(fieldsFromState(state));
    setEditing(false);
  }, [state.policyVersion, state.sessionId]);

  // Closing the editor removes the focused control. Hand focus back to the button that opened it.
  useEffect(() => {
    const focusLost = !document.activeElement || document.activeElement === document.body;
    if (wasEditing.current && !editing && focusLost) toggleRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  function cancel() {
    setEditing(false);
    setFields(live);
    setText('');
  }

  return (
    <section className="panel limits-card" aria-labelledby="limits-heading">
      <div className="panel-head limits-head">
        <h2 id="limits-heading">Trading limits</h2>
        <div className="limits-head-actions">
          <span className="badge">B0 · BOUNDED</span>
          {hasSession && (
            <button
              ref={toggleRef}
              type="button"
              aria-expanded={editing}
              aria-controls={editing ? 'limits-editor' : undefined}
              disabled={mutationDisabled}
              onClick={() => setEditing(open => !open)}
            >
              Change limits
            </button>
          )}
        </div>
      </div>
      <div className="panel-body">
        {!hasSession && (
          <div className="read-only">You’re viewing a read-only example. Open a synthetic sandbox to change its limits. Public demo state cannot be changed.</div>
        )}
        {hasSession && editing && (
          <PolicyEditor
            mode={mode}
            onMode={setMode}
            live={live}
            fields={fields}
            onField={(name, value) => setFields(current => ({ ...current, [name]: value }))}
            text={text}
            onText={setText}
            disabled={mutationDisabled}
            busy={busy}
            hasDraft={hasDraft}
            onPreview={onPreview}
            onReviewDraft={onReviewDraft}
            onCancel={cancel}
          />
        )}
        <dl className="limits-list">
          {limitRows(state).map(([label, value]) => (
            <div className="limits-item" key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <details className="limits-more">
          <summary>Validity & exit limits</summary>
          <Row label="Ordinary authorization expires" value={timestamp(state.policy.validUntil)} />
          <Row label="Exit window expires" value={timestamp(state.policy.exitValidUntil)} />
          <Row label="Exit size / interval" value={`${units(state.policy.exitMaxPerTradeRiskRaw, 18)} WHSK / ${state.policy.exitMinIntervalSec}s`} />
        </details>
      </div>
      <div className="footnote">Selling does not replenish the cumulative gross buy budget. Synthetic checks are not proof of deployed on-chain protection.</div>
    </section>
  );
}
