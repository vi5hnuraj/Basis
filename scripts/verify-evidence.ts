import { readFileSync } from 'node:fs';
import { GENESIS, verifyEvidenceLog } from '../packages/evidence/src/index.js';

/**
 * Checks a BASIS evidence log (JSONL, one record per line):
 *  - every record carries the hash of the one before it, so edits and deletions show up;
 *  - every recorded edge is recomputed from the recorded exchange snapshot, pool quote, gas and parameters.
 *
 *   pnpm verify:evidence evidence/log.jsonl                 # self-consistency
 *   pnpm verify:evidence evidence/log.jsonl --from-genesis  # the log must start at the beginning
 *
 * A trade's on-chain `evidenceHash` (in the Guard's TradeExecuted event) must equal the printed hash of
 * its record; compare it with a block explorer.
 */
const file = process.argv[2];
if (!file) {
  console.error('usage: verify-evidence <log.jsonl> [--from-genesis]');
  process.exit(2);
}
const r = verifyEvidenceLog(readFileSync(file, 'utf8'), process.argv.includes('--from-genesis') ? { prev: GENESIS, seq: 0 } : undefined);
console.log(`${r.ok ? 'OK' : 'FAILED'}: ${r.records} records, head ${r.head}`);
for (const p of r.problems) console.log(`  - ${p}`);
process.exit(r.ok ? 0 : 1);
