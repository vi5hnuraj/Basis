import type { ReactNode } from 'react';

/** A label on the left, a tabular value on the right. */
export function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="row">
      <span className="muted">{label}</span>
      <span>{value}</span>
    </div>
  );
}

/** Small decorative glyph; hidden from assistive technology. */
export function DecorativeMark({ kind, size = 22 }: { kind: 'arrow' | 'pause'; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {kind === 'arrow' ? <path d="M6 18 18 6M6 6h12v12" /> : <path d="M8 6v12M16 6v12" />}
    </svg>
  );
}
