import { useEffect, useRef, type ReactNode } from 'react';

/**
 * Modal dialog shell: focus starts on Close, Tab is trapped inside, Escape closes,
 * and focus returns to the control that opened it.
 */
export function Dialog({ title, error, busy, onRefresh, onClose, children }: {
  title: string;
  error: string | null;
  busy: boolean;
  onRefresh: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const handle = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
      if (e.key === 'Tab') {
        const nodes = Array.from(document.querySelectorAll<HTMLElement>('.drawer button:not(:disabled), .drawer a, .drawer input, .drawer summary'));
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener('keydown', handle);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', handle);
      document.body.style.overflow = previous;
      trigger?.focus();
    };
  }, []);

  return (
    <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <section className="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
        <div className="drawer-header">
          <h2 id="drawer-title">{title}</h2>
          <button ref={closeRef} onClick={onClose} aria-label="Close dialog">Close</button>
        </div>
        <span className="badge sim">SIMULATION · NOT MAINNET</span>
        {error && <div className="error" role="alert" style={{ marginTop: 16 }}>{error}<button disabled={busy} onClick={onRefresh}>Refresh state</button></div>}
        {children}
      </section>
    </div>
  );
}
