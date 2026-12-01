/** What this build can and cannot do, stated once. */
export function AboutView() {
  return (
    <>
      <h3 style={{ marginTop: 22 }}>Available in this build</h3>
      <p className="small muted">Read-only judge example, isolated server-managed synthetic sessions, deterministic policy commands, bounded rule simulation, policy diffs, pause, reduce-only, accounting and event export.</p>
      <h3 style={{ marginTop: 22 }}>Not live</h3>
      <p className="small muted">No wallet connection, owner authentication, HSKSwap trading, AI execution, mainnet deployment, independent fresh oracle, or verified on-chain receipts. Chain ID 177 describes the target, not the source of synthetic data.</p>
      <h3 style={{ marginTop: 22 }}>No hidden fallback</h3>
      <p className="small muted">B1 is blocked. B0 does not guarantee fair prices or principal safety. API errors do not silently substitute local data. Synthetic sessions may be lost when the development server restarts.</p>
    </>
  );
}
