import { loadConfig, strategyPolicyHash, strategyPolicyJson, type AgentConfig, type KeySource } from './config.js';

/**
 * Prints the strategy policy hash of a configuration and the env lines contracts/script/StartSession.s.sol needs.
 *
 *   node --import tsx apps/agent/src/policy-hash.ts [config.json]
 *
 * It reads no key and needs no password: the hash covers only the decision parameters (gap, sizing, the risk
 * cross-checks, stop). Lines starting with # are notes; the others are KEY=value lines for the script's env.
 */
const USAGE = 'usage: node --import tsx apps/agent/src/policy-hash.ts [config.json]';

const signerNote = (name: string, k: KeySource): string => {
  switch (k.kind) {
    case 'keystore':
      return `# ${name}=<address of ${k.path}>   cast wallet address --keystore ${k.path}`;
    case 'envFile':
      return `# ${name}=<address of the key ${k.variable} in ${k.path}>`;
    case 'ephemeral':
      return `# ${name}: ephemeral key (PAPER_VIRTUAL only); it has no on-chain signer`;
  }
};

function policyHashReport(cfg: AgentConfig, source: string): string[] {
  return [
    `# BASIS strategy policy (basis-strategy-policy/1) from ${source}, mode ${cfg.mode}`,
    `# hashed canonical JSON: ${strategyPolicyJson(cfg)}`,
    ...(cfg.mode === 'PAPER_VIRTUAL' ? ['# PAPER_VIRTUAL runs without a guard: this is the hash a later on-chain session would commit to.'] : []),
    `STRATEGY_POLICY_HASH=${strategyPolicyHash(cfg)}`,
    cfg.guard === null ? '# GUARD_ADDRESS=<not set: put guard in the config or BASIS_GUARD>' : `GUARD_ADDRESS=${cfg.guard}`,
    signerNote('STRATEGY_SIGNER', cfg.keys.strategy),
    signerNote('RISK_SIGNER', cfg.keys.risk),
    `# The agent signs intents that live ${cfg.intent.ttlSec} s, so MAX_INTENT_TTL_SEC must be at least ${cfg.intent.ttlSec}.`,
  ];
}

const arg = process.argv[2];
if (arg === '--help' || arg === '-h') {
  console.log(USAGE);
  process.exit(0);
}
try {
  const cfg = loadConfig(arg ?? null, process.env);
  console.log(policyHashReport(cfg, arg ?? 'the built-in defaults').join('\n'));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
