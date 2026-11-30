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
