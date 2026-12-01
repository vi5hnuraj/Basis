import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { LiveAnchor, LiveEvidence } from '../../../../../packages/shared/src/live';
import type { LiveView } from '../../hooks/useLive';
import { dataAgeSeconds, explorerUrl, formatAge, shortHash } from '../../lib/liveFormat';
import {
  buildExampleLog,
  fetchEvidence,
  runVerification,
  tamperOneByte,
  type Advertised,
  type CheckStatus,
  type EvidenceFetch,
  type VerifyCheck,
  type VerifyReport,
} from '../../lib/liveVerify';

const NO_ADVERTISED: Advertised = {};
// A broken file can have a problem on every line; the list shows the first few and the count of the rest.
const MAX_PROBLEMS_SHOWN = 20;

const STATUS_WORD: Record<CheckStatus, string> = { pass: 'pass', fail: 'fail', skip: 'not checked' };
const STATUS_TONE: Record<CheckStatus, string> = { pass: 'good', fail: 'bad', skip: 'dim' };
// The marks only repeat the word beside them; they are hidden from screen readers.
const STATUS_MARK: Record<CheckStatus, string> = { pass: '✓', fail: '✗', skip: '–' };

const CHECK_NAMES: Record<string, string> = {
  parse: 'format',
  chain: 'chain',
  edges: 'edges',
  head: 'head',
  count: 'count',
  anchor: 'anchor',
  onchain: 'on-chain log',
};
const nameOf = (c: VerifyCheck) => CHECK_NAMES[c.id] ?? c.id;

const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);
const count = (n: number) => n.toLocaleString('en-US');
const sentence = (text: string) => {
  const capital = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
};
/** "2026-12-01 01:22:30 UTC": whole seconds, always UTC, so the same instant reads the same for everyone. */
const utcTime = (ms: number) => (Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC` : 'Unavailable');

interface Fetched {
  result: EvidenceFetch;
  /** What the server said about its log just before the request, so the log that came back can only be the same or newer. */
  advertised: Advertised;
  atMs: number;
}

function advertisedOf(evidence: LiveEvidence | null): Advertised {
  if (!evidence) return NO_ADVERTISED;
  return { head: evidence.head, records: evidence.records, anchor: evidence.lastAnchor, logMayBeNewer: true };
}

/** One plain sentence under the result banner: what ran, what failed and what was not checked. */
function resultSummary(report: VerifyReport): string {
  const failed = report.checks.filter((c) => c.status === 'fail');
  const passed = report.checks.filter((c) => c.status === 'pass').length;
  const skipped = report.checks.filter((c) => c.status === 'skip').length;
  if (failed.length > 0) {
    return `${failed.length} ${plural(failed.length, 'check')} failed: ${failed.map(nameOf).join(', ')}. ${passed} passed, ${skipped} not checked.`;
  }
  if (report.records === 0) return 'There are no records to check.';
  return `${passed} ${plural(passed, 'check')} ran and passed. ${skipped} not checked on this page: see the list.`;
}

function ExampleOffer({ onUse }: { onUse: () => void }) {
  return (
    <div className="gt-verify-offer">
      <button type="button" className="gt-btn gt-btn--primary" onClick={onUse}>
        Use an example log
      </button>
      <p className="gt-note">
        The example log is built in this page. It lets you try the checks, and the "Tamper one byte before verifying" switch, without a server.
      </p>
    </div>
  );
}

function CheckItem({ item }: { item: VerifyCheck }) {
  return (
    <li className={`gt-verify-check gt-verify-check--${item.status}`}>
      <span className={`gt-chip gt-chip--${STATUS_TONE[item.status]} gt-verify-status`}>
        <span aria-hidden="true">{STATUS_MARK[item.status]}</span>
        {STATUS_WORD[item.status]}
      </span>
      <div className="gt-verify-check-body">
        <p className="gt-verify-check-label">{item.label}</p>
        <p className="gt-verify-check-detail">{sentence(item.detail)}</p>
      </div>
    </li>
  );
}

export interface LogResultProps {
  report: VerifyReport;
  /** Set while the switch is on: where the byte was changed, and whether anything could be changed at all. */
  tampered: { where: string; changed: boolean } | null;
  onTamperChange: (on: boolean) => void;
  /** The buttons that belong to this log: Re-verify for a downloaded one, Close for the example. */
  actions?: ReactNode;
}

/** The outcome for one log: the banner, the summary, every check in words, the problems and the tamper switch. */
export function LogResult({ report, tampered, onTamperChange, actions }: LogResultProps) {
  const hintId = useId();
  const failed = report.checks.filter((c) => c.status === 'fail');
  const other = report.records - report.gapRecords - report.eventRecords;
  const breakdown = [
    `${count(report.gapRecords)} gap ${plural(report.gapRecords, 'record')}`,
    `${count(report.eventRecords)} ${plural(report.eventRecords, 'event')}`,
    ...(other > 0 ? [`${count(other)} other`] : []),
  ].join(', ');
  const headSkipped = report.checks.find((c) => c.id === 'head')?.status === 'skip';

  return (
    <div className="gt-verify-log">
      <div className={`gt-verify-result gt-verify-result--${report.ok ? 'good' : 'bad'}`}>
        <p className="gt-verify-result-title">{report.ok ? 'ALL CHECKS PASS' : 'VERIFICATION FAILED'}</p>
        <p className="gt-verify-result-sub">{resultSummary(report)}</p>
      </div>

      <dl className="gt-verify-summary">
        <div className="gt-verify-fact">
          <dt>Records</dt>
          <dd>
            <span className="gt-num gt-verify-count">{count(report.records)}</span>
            <span className="gt-dim"> ({breakdown})</span>
          </dd>
        </div>
        <div className="gt-verify-fact">
          <dt>Head hash</dt>
          <dd>
            <code className="gt-verify-hash">{report.head}</code>
            <p className="gt-note">The head is the hash of the last record. It covers every record before it, because each record carries the hash of the one before.</p>
          </dd>
        </div>
      </dl>

      <div>
        <h3 className="gt-verify-sub">Checks</h3>
        <ol className="gt-verify-checks" role="list">
          {report.checks.map((item) => (
            <CheckItem key={item.id} item={item} />
          ))}
        </ol>
      </div>

      {report.problems.length > 0 && (
        <div>
          <h3 className="gt-verify-sub">Problems found</h3>
          <ul className="gt-verify-problems" role="list">
            {report.problems.slice(0, MAX_PROBLEMS_SHOWN).map((problem, index) => (
              <li key={`${index}-${problem}`}>
                <code>{problem}</code>
              </li>
            ))}
            {report.problems.length > MAX_PROBLEMS_SHOWN && (
              <li className="gt-verify-problems-more">{`and ${count(report.problems.length - MAX_PROBLEMS_SHOWN)} more`}</li>
            )}
          </ul>
        </div>
      )}

      <div className="gt-verify-controls">
        <div className="gt-verify-switch-block">
          <label className="gt-verify-switch-row">
            <input
              className="gt-verify-switch"
              type="checkbox"
              role="switch"
              checked={tampered !== null}
              onChange={(event) => onTamperChange(event.target.checked)}
              aria-describedby={hintId}
            />
            <span className="gt-verify-switch-label">Tamper one byte before verifying</span>
            <span className="gt-verify-switch-state" aria-hidden="true">
              {tampered ? 'on' : 'off'}
            </span>
          </label>
          <p id={hintId} className="gt-note">
            Changes one character of the first record in your browser, then runs the checks again. Nothing is saved or sent.
          </p>
        </div>
        {actions && <div className="gt-verify-actions">{actions}</div>}
      </div>

      {tampered && (
        <p className={`gt-verify-tamper${tampered.changed && failed.length === 0 ? ' gt-verify-tamper--missed' : ''}`}>
          {!tampered.changed && 'There was no record to change, so nothing was tampered with.'}
          {tampered.changed && (
            <>
              {'One character was changed before verifying ('}
              <span className="gt-num">{tampered.where}</span>
              {'). '}
              {failed.length > 0 && (
                <>
                  {`Failing ${plural(failed.length, 'check')}: `}
                  <strong>{failed.map(nameOf).join(', ')}</strong>.
                </>
              )}
              {failed.length === 0 && headSkipped && report.records === 1 && 'No check failed: with one record and no head to compare it with, nothing can show that it changed.'}
              {failed.length === 0 && !(headSkipped && report.records === 1) && 'No check failed: these checks did not detect the change.'}
            </>
          )}
        </p>
      )}
    </div>
  );
}

function AnchorTransaction({ anchor, explorer }: { anchor: LiveAnchor; explorer: string }) {
  if (anchor.paper) return <span className="gt-tag">PAPER · recorded, not sent</span>;
  const href = explorerUrl(explorer, 'tx', anchor.txHash);
  if (href) {
    return (
      <a className="gt-link gt-num" href={href} target="_blank" rel="noreferrer noopener">
        {shortHash(anchor.txHash, 8, 6)}
        <span className="gt-sr-only"> (opens in a new tab)</span>
      </a>
    );
  }
  if (anchor.txHash) return <code className="gt-verify-code">{shortHash(anchor.txHash, 8, 6)}</code>;
  return <span className="gt-dim">No transaction hash recorded</span>;
}

function LastAnchorSection({ live, headingId }: { live: LiveView; headingId: string }) {
  const { state, sample, loading, nowMs } = live;
  const anchor = state?.evidence.lastAnchor ?? null;
  return (
    <section className="gt-card gt-verify-card" aria-labelledby={headingId}>
      <div className="gt-card-head">
        <h2 id={headingId} className="gt-title">
          Last anchor
        </h2>
        {sample && <span className="gt-tag">SAMPLE DATA</span>}
      </div>
      {anchor && state ? (
        <>
          <dl className="gt-verify-facts">
            <div className="gt-verify-fact">
              <dt>Sequence</dt>
              <dd className="gt-num">{anchor.seq}</dd>
            </div>
            <div className="gt-verify-fact">
              <dt>Anchored head</dt>
              <dd>
                <code className="gt-verify-code" title={anchor.head}>
                  {shortHash(anchor.head, 8, 6)}
                </code>
              </dd>
            </div>
            <div className="gt-verify-fact">
              <dt>Transaction</dt>
              <dd>
                <AnchorTransaction anchor={anchor} explorer={state.explorer} />
              </dd>
            </div>
            <div className="gt-verify-fact">
              <dt>Recorded</dt>
              <dd>
                <span className="gt-num">{utcTime(anchor.atMs)}</span>
                <span className="gt-dim"> ({formatAge(dataAgeSeconds(nowMs, anchor.atMs))})</span>
              </dd>
            </div>
          </dl>
          <p className="gt-note">
            {anchor.paper
              ? 'Nothing was sent to HSK Chain, so nothing on-chain pins this head.'
              : 'The server reports this anchor. This page does not look it up on HSK Chain.'}
          </p>
        </>
      ) : (
        <p className="gt-verify-empty">{state ? 'No anchor yet' : loading ? 'Loading…' : 'Not available: the server state could not be read.'}</p>
      )}
    </section>
  );
}

/**
 * The Verify page. It downloads the evidence log from the server (never during server rendering) and runs the checks
 * in the browser; the pure logic lives in lib/liveVerify.ts. Sample data has no log, so the sample view offers the
 * built-in example instead of fetching anything.
 */
export function VerifyPage({
  live,
  initialExample = false,
  initialTamper = false,
}: {
  live: LiveView;
  /** Start with the built-in example open and the tamper switch on or off. For tests and previews: a click does this in use. */
  initialExample?: boolean;
  initialTamper?: boolean;
}) {
  const ids = useId();
  const evidence = live.state?.evidence ?? null;
  const [example, setExample] = useState(initialExample);
  const [tamper, setTamper] = useState(initialTamper);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(!live.sample);
  const [error, setError] = useState<string | null>(null);
  const [fetched, setFetched] = useState<Fetched | null>(null);

  // The fetch effect reads the newest server state without re-running every time the poll brings a new one.
  const latestEvidence = useRef<LiveEvidence | null>(evidence);
  useEffect(() => {
    latestEvidence.current = evidence;
  });

  useEffect(() => {
    if (live.sample || live.loading) return;
    const controller = new AbortController();
    const advertised = advertisedOf(latestEvidence.current);
    setBusy(true);
    setError(null);
    fetchEvidence(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setFetched({ result, advertised, atMs: Date.now() });
        setBusy(false);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : 'The evidence log could not be loaded.');
        setBusy(false);
      });
    return () => controller.abort();
  }, [reload, live.sample, live.loading]);

  const exampleText = useMemo(() => (example ? buildExampleLog() : null), [example]);
  // A log file with no lines is the same as no log yet: there is nothing to verify.
  const serverText = fetched?.result.kind === 'text' && fetched.result.text.trim() !== '' ? fetched.result.text : null;
  const text = exampleText ?? (live.sample ? null : serverText);
  const advertised = exampleText !== null ? NO_ADVERTISED : (fetched?.advertised ?? NO_ADVERTISED);

  const tampered = useMemo(() => (text !== null && tamper ? tamperOneByte(text) : null), [text, tamper]);
  const report = useMemo(
    () => (text === null ? null : runVerification(tampered ? tampered.text : text, advertised)),
    [text, tampered, advertised],
  );
  const tamperInfo = tampered && text !== null ? { where: tampered.where, changed: tampered.text !== text } : null;

  const closeExample = () => {
    setExample(false);
    setTamper(false);
  };
  const recheck = () => {
    if (!busy) setReload((n) => n + 1);
  };

  const sampleNotice = (
    <div className="gt-banner gt-banner--sample" role="note">
      <span className="gt-tag">SAMPLE DATA</span>
      <span>This page is showing sample data, which has no evidence log.</span>
    </div>
  );

  // One polite live region carries every status change, so the visible banners are not live regions as well.
  let announcement: string;
  let tag: ReactNode = null;
  let body: ReactNode;
  if (report && text !== null) {
    const showingExample = exampleText !== null;
    const outcome = `${report.ok ? 'All checks pass.' : 'Verification failed.'} ${resultSummary(report)}`;
    if (!showingExample && busy) announcement = 'Downloading the evidence log again.';
    else if (!showingExample && error) announcement = `The log could not be downloaded again. The result shown is from the earlier download. ${outcome}`;
    else announcement = outcome;
    if (showingExample) tag = <span className="gt-tag gt-tag--info">EXAMPLE LOG · built in this page, not the agent's data</span>;
    body = (
      <>
        {live.sample && sampleNotice}
        {!showingExample && error && (
          <div className="gt-banner gt-banner--down">
            <span>{`The log could not be downloaded again: ${error} The result below is from the earlier download.`}</span>
          </div>
        )}
        {showingExample && <p className="gt-verify-source">Built in this page for practice. These results say nothing about the agent's log.</p>}
        {!showingExample && fetched && (
          <p className="gt-verify-source">{`Downloaded from this server ${formatAge(dataAgeSeconds(live.nowMs, fetched.atMs))}. Checked in this browser.`}</p>
        )}
        <LogResult
          report={report}
          tampered={tamperInfo}
          onTamperChange={setTamper}
          actions={
            showingExample ? (
              <button type="button" className="gt-btn" onClick={closeExample}>
                Close the example
              </button>
            ) : (
              <>
                {busy && <span className="gt-note">Downloading again…</span>}
                <button type="button" className="gt-btn" aria-disabled={busy} onClick={recheck}>
                  Re-verify
                </button>
              </>
            )
          }
        />
      </>
    );
  } else if (live.sample) {
    announcement = 'This page is showing sample data, which has no evidence log.';
    body = (
      <>
        {sampleNotice}
        <ExampleOffer onUse={() => setExample(true)} />
      </>
    );
  } else if (busy && !fetched) {
    announcement = 'Loading the evidence log.';
    body = <p className="gt-note">Loading the evidence log…</p>;
  } else if (error && !fetched) {
    announcement = 'The evidence log could not be loaded.';
    body = (
      <>
        <div className="gt-banner gt-banner--down">
          <span>{`The evidence log could not be loaded. ${error}`}</span>
          <button type="button" className="gt-btn" aria-disabled={busy} onClick={recheck}>
            Retry
          </button>
        </div>
        <ExampleOffer onUse={() => setExample(true)} />
      </>
    );
  } else {
    announcement = busy ? 'Checking for an evidence log.' : error ? 'The log could not be checked again.' : 'No evidence log yet.';
    body = (
      <>
        {error && (
          <div className="gt-banner gt-banner--down">
            <span>{`The log could not be checked again: ${error}`}</span>
          </div>
        )}
        <div className="gt-banner gt-verify-none">
          <strong className="gt-verify-none-title">No evidence log yet</strong>
          <span>The agent has not written one, or no server is answering here. There is nothing to verify until it has.</span>
          {busy && <span className="gt-note">Checking…</span>}
          <button type="button" className="gt-btn" aria-disabled={busy} onClick={recheck}>
            Check again
          </button>
        </div>
        <ExampleOffer onUse={() => setExample(true)} />
      </>
    );
  }

  return (
    <div className="gt-root">
      <main className="gt-verify">
        <p className="gt-sr-only" role="status" aria-live="polite">
          {announcement}
        </p>

        <header className="gt-verify-head">
          <a className="gt-link gt-verify-back" href="#/">
            ← Terminal
          </a>
          <h1 className="gt-verify-h1">Verify the evidence log</h1>
          <p className="gt-verify-lede">
            Every decision, including every HOLD, is a hash-chained record. This page downloads the agent's log and re-checks it in your browser: it
            recomputes every hash and every edge. Nothing you do here is sent anywhere.
          </p>
        </header>

        <section className="gt-card gt-verify-card" aria-labelledby={`${ids}-log`} aria-busy={busy}>
          <div className="gt-card-head">
            <h2 id={`${ids}-log`} className="gt-title">
              Evidence log
            </h2>
            {tag}
          </div>
          {body}
        </section>

        <LastAnchorSection live={live} headingId={`${ids}-anchor`} />

        <section className="gt-card gt-verify-limits" aria-labelledby={`${ids}-limits`}>
          <h2 id={`${ids}-limits`} className="gt-title">
            What this does not prove
          </h2>
          <p>
            The exchange snapshot inside each record (bid, ask, sizes) is attested by the operator. This page can show that a record was not edited
            after the fact; it cannot show that the exchange quoted those numbers. The on-chain check of trades is not done on this page yet.
          </p>
        </section>
      </main>
    </div>
  );
}
