import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  CHAT_MESSAGE_MAX,
  QUICK_CHIPS,
  assistantTurn,
  chatOffNote,
  clearOverlay,
  confirmPreview,
  describeChatError,
  postChat,
  previewState,
  userTurn,
  withPreviewState,
  type AssistantTurn,
  type Turn,
} from '../../lib/liveChat';
import { ActionPreview } from './ActionPreview';

const HELP_TEXT = 'Ask what the agent holds or why it held, or tighten a limit: trade size, how often it trades, a risk preset, or pause buying.';

function AgentTurn({ turn, nowMs, onConfirm }: { turn: AssistantTurn; nowMs: number; onConfirm: (id: string) => void }) {
  const hasText = turn.content.trim() !== '';
  return (
    <>
      {hasText && <p className="gt-msg-text">{turn.content}</p>}
      {!hasText && turn.previews.length === 0 && <p className="gt-msg-text gt-dim">The agent sent no text.</p>}
      {turn.previews.map((preview) => {
        const state = previewState(turn, preview.id);
        return <ActionPreview key={preview.id} preview={preview} nowMs={nowMs} status={state.status} message={state.message} onConfirm={onConfirm} />;
      })}
      <div className="gt-msg-foot">
        {turn.toolCalls.length > 0 && (
          <ul className="gt-msg-tools" aria-label="Tools the agent used">
            {turn.toolCalls.map((tool, index) => (
              // The mark is text, not just colour; the label spells it out for a screen reader.
              <li key={index} className={`gt-msg-tool${tool.ok ? '' : ' gt-msg-tool--failed'}`} aria-label={`${tool.name} ${tool.ok ? 'succeeded' : 'failed'}`}>
                {`${tool.name} ${tool.ok ? '✓' : '✗'}`}
              </li>
            ))}
          </ul>
        )}
        <p className="gt-note gt-msg-model">{turn.modelLine}</p>
      </div>
    </>
  );
}

/** The turns of a conversation. Exported so they can be rendered from a fixed list, without a server. */
export function ChatTurns({ turns, nowMs, onConfirm }: { turns: readonly Turn[]; nowMs: number; onConfirm: (id: string) => void }) {
  return (
    <ol className="gt-chat-turns">
      {turns.map((turn, index) => (
        // Turns are only ever appended, so the index is a stable key.
        <li key={index} className={`gt-msg gt-msg--${turn.role}`}>
          <p className="gt-msg-who">{turn.role === 'user' ? 'You' : 'Agent'}</p>
          <div className="gt-msg-body">
            {turn.role === 'user' ? <p className="gt-msg-text">{turn.content}</p> : <AgentTurn turn={turn} nowMs={nowMs} onConfirm={onConfirm} />}
          </div>
        </li>
      ))}
    </ol>
  );
}

/**
 * Talk to the agent about the running session. Answers come from the server's live state; a change the agent proposes
 * arrives as a preview and is applied only by its Confirm button, after the server has accepted the request. With
 * `sample` set, or a `disabledReason`, nothing is sent and nothing can be confirmed.
 */
export function ChatPanel({ sample, disabledReason, nowMs }: { sample: boolean; disabledReason?: string | null; nowMs: number }) {
  const offNote = chatOffNote(sample, disabledReason);
  const off = offNote !== null;
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [clearResult, setClearResult] = useState<{ ok: boolean; text: string } | null>(null);
  const inflight = useRef<AbortController | null>(null);
  const confirming = useRef(new Set<string>());
  const logRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const titleId = useId();
  const inputId = useId();
  const hintId = useId();
  const turnCount = turns.length;

  // The newest turn into view: the end of the log while waiting, a reply that fits shown whole, and one taller than the
  // log read from its first line. Keyed on the count, so confirming an older preview does not jump the log.
  useEffect(() => {
    const log = logRef.current;
    if (!log) return;
    const newest = log.querySelector<HTMLElement>('.gt-chat-turns > li:last-child');
    // The log is the offset parent of its turns (see gt-chat.css), so offsetTop is a position inside the scrolled content.
    log.scrollTop = newest && !pending && newest.offsetHeight > log.clientHeight ? Math.max(0, newest.offsetTop - 8) : log.scrollHeight;
  }, [turnCount, pending]);

  // Closing the panel cancels a question that is still waiting for its answer.
  useEffect(() => () => inflight.current?.abort(), []);

  async function send(text: string) {
    const content = text.trim();
    // `inflight` is checked as well as `pending`: it changes at once, state only on the next render.
    if (off || inflight.current || content === '') return;
    const history = [...turns, userTurn(content)];
    setTurns(history);
    setError(null);
    setPending(true);
    const controller = new AbortController();
    inflight.current = controller;
    try {
      const reply = await postChat(history, controller.signal);
      if (controller.signal.aborted) return;
      setTurns((current) => [...current, assistantTurn(reply)]);
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError(describeChatError(caught));
    } finally {
      if (inflight.current === controller) inflight.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function submit() {
    if (draft.trim() === '') {
      inputRef.current?.focus();
      return;
    }
    // The draft is only cleared when a send can start, so a message typed during an answer is not lost.
    if (off || inflight.current) return;
    const text = draft;
    setDraft('');
    void send(text);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends and Shift+Enter adds a line. A key pressed while an input method is composing is not a send.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  }

  function sendChip(text: string) {
    if (off || inflight.current) return;
    void send(text);
    // The chip turns disabled while the answer is pending, which would drop keyboard focus: hand it to the message
    // box. On a touch screen that would raise the keyboard, so leave focus where it is.
    if (!window.matchMedia('(pointer: coarse)').matches) inputRef.current?.focus({ preventScroll: true });
  }

  async function confirm(id: string) {
    if (off || confirming.current.has(id)) return;
    confirming.current.add(id);
    try {
      await confirmPreview(id, (state) => setTurns((current) => withPreviewState(current, id, state)));
    } finally {
      confirming.current.delete(id);
    }
  }

  async function clear() {
    if (off || clearing) return;
    setClearing(true);
    setClearResult(null);
    try {
      await clearOverlay();
      // The server has written the reset; the agent reads it on its next tick, so that is what the text promises.
      setClearResult({ ok: true, text: 'Restrictions cleared. The agent goes back to its base limits on its next tick.' });
    } catch (caught) {
      setClearResult({ ok: false, text: describeChatError(caught, { change: true }) });
    } finally {
      setClearing(false);
    }
  }

  return (
    <section className="gt-card gt-chat" aria-labelledby={titleId}>
      <div className="gt-card-head">
        <h2 id={titleId} className="gt-title">Chat with the agent</h2>
      </div>
      {offNote && <p className="gt-chat-off">{offNote}</p>}
      <div ref={logRef} className="gt-chat-log" role="log" aria-live="polite" aria-label="Conversation with the agent" tabIndex={0}>
        {turns.length > 0 ? <ChatTurns turns={turns} nowMs={nowMs} onConfirm={(id) => void confirm(id)} /> : off ? null : <p className="gt-chat-empty">{HELP_TEXT}</p>}
        {/* Inside the log, where the answer will appear, so it is announced there and takes no space when idle. */}
        {pending && <p className="gt-chat-thinking">Thinking…</p>}
      </div>
      {error && (
        <p className="gt-chat-error" role="alert">
          <span className="gt-chat-error-label">Error:</span> {error}
        </p>
      )}
      <div className="gt-chat-chips" role="group" aria-label="Quick prompts">
        {QUICK_CHIPS.map((chip) => (
          <button key={chip} type="button" className="gt-chat-chip" disabled={off || pending} onClick={() => sendChip(chip)}>
            {chip}
          </button>
        ))}
      </div>
      <form
        className="gt-chat-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <label className="gt-sr-only" htmlFor={inputId}>Message to the agent</label>
        <textarea
          ref={inputRef}
          id={inputId}
          className="gt-chat-input"
          rows={2}
          maxLength={CHAT_MESSAGE_MAX}
          placeholder="Ask about the position, or tighten a limit"
          value={draft}
          disabled={off}
          enterKeyHint="send"
          aria-describedby={off ? undefined : hintId}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="gt-btn gt-btn--primary gt-chat-send" disabled={off || pending}>Send</button>
      </form>
      {!off && <p id={hintId} className="gt-chat-hint gt-note">Enter sends. Shift+Enter adds a line.</p>}
      {!off && (
        <div className="gt-chat-tools">
          <button type="button" className="gt-btn gt-chat-clear" disabled={clearing} onClick={() => void clear()}>
            {clearing ? 'Clearing…' : 'Clear my restrictions'}
          </button>
          <p className={`gt-chat-clear-result${clearResult ? (clearResult.ok ? ' gt-chat-clear-result--ok' : ' gt-chat-clear-result--bad') : ''}`} role="status">{clearResult?.text ?? ''}</p>
        </div>
      )}
    </section>
  );
}
