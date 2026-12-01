import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { getAddress, isAddress, keccak256, toBytes, type Address, type Hex } from 'viem';
import { z } from 'zod';
import { HSK } from '../../../packages/chain/src/pool.js';
import { canonicalJson } from '../../../packages/evidence/src/index.js';
import { parseRaw } from '../../../packages/shared/src/index.js';
import type { GapPolicy } from '../../../packages/strategy/src/gap.js';

/**
 * Agent configuration: one JSON file (every field optional, merged over the defaults below), then the BASIS_* env
 * overrides, then validation. `loadConfig(null)` is a complete PAPER_VIRTUAL configuration with ephemeral keys.
 *
 * Every object is strict: an unknown key is rejected, because a misspelt safety value would otherwise fall back to
 * its default without a word.
 */
export const AGENT_MODES = ['PAPER_VIRTUAL', 'PAPER_ONCHAIN', 'LIVE'] as const;
export type AgentMode = (typeof AGENT_MODES)[number];
export type KeySource =
  | { kind: 'keystore'; path: string; passwordEnv: string }
  | { kind: 'envFile'; path: string; variable: string }
  | { kind: 'ephemeral' };

/** The virtual session's limits (PAPER_VIRTUAL only); the same fields the guard holds on-chain. */
export interface PaperVirtualPolicy {
  maxBuyPerTradeQuoteRaw: string;
  maxSessionGrossBuyQuoteRaw: string;
  maxUtcDayGrossBuyQuoteRaw: string;
  maxRiskInventoryRaw: string;
  maxSellPerTradeRiskRaw: string;
  exitMaxPerTradeRiskRaw: string;
  minTradeIntervalSec: number;
  exitMinIntervalSec: number;
  maxQuoteSlippageBps: number;
  maxQuoteAgeSec: number;
  maxIntentTtlSec: number;
}

export interface AgentConfig {
  mode: AgentMode;
  chainId: 177;
  rpc: { primary: string; secondary: string };
  /** Both null in PAPER_VIRTUAL; PAPER_ONCHAIN needs guard, LIVE needs guard and anchor. */
  guard: Address | null;
  anchor: Address | null;
  /** Absolute after loadConfig. */
  dataDir: string;
  loop: { intervalMs: number; blockLag: number; maxClockSkewSec: number; maxBlockAgeSec: number };
  gap: GapPolicy;
  feed: { symbol: string; maxBookAgeMs: number; timeoutMs: number };
  sizing: { depthCapBps: number; persistenceSamples: number };
  risk: { url: string; port: number; maxExchangeDivergenceBps: number; crossCheckBandBps: number; requireCrossCheck: boolean; maxBlockDistance: number };
  stop: { drawdownBps: number; breaches: number; valuationTimeoutSec: number };
  tx: { gas: string; maxFeePerGasCapWei: string; confirmations: number; timeoutMs: number };
  intent: { ttlSec: number };
  anchoring: { everyRecords: number; onTrade: boolean };
  paperVirtual: { startQuoteRaw: string; startRiskRaw: string; sessionHours: number; policy: PaperVirtualPolicy };
  model: { enabled: boolean; endpoint: string; model: string; timeoutMs: number };
  keys: { strategy: KeySource; risk: KeySource; relayer: KeySource };
}

const ROLES = ['strategy', 'risk', 'relayer'] as const;

/** `~`, `~/x` and `~\x` point into the home directory; anything else is returned unchanged. */
export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

const parseUrl = (v: string): URL | null => {
  try {
    return new URL(v);
  } catch {
    return null;
  }
};
const isLoopback = (u: URL) => u.hostname === 'localhost' || u.hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(u.hostname);
const isRaw = (v: string) => {
  try {
    parseRaw(v);
    return true;
  } catch {
    return false;
  }
};

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const bps = (min = 0) => int(min, 10_000);
/** A decimal integer string in raw token units (or wei), within [min, max]. */
const raw = (min = 0n, max?: bigint) =>
  z.string().refine((v) => isRaw(v) && BigInt(v) >= min && (max === undefined || BigInt(v) <= max), {
    message: `expected a decimal integer string${min > 0n ? ` >= ${min}` : ''}${max === undefined ? '' : ` <= ${max}`}`,
  });
const nonEmpty = z.string().min(1, 'must not be empty');
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'expected an environment variable name');
// A private key pasted into a path or name field would be repeated by every message that names that field, so such a
// value is refused, and the refusal does not repeat it either.
const KEY_RUN = /[0-9a-fA-F]{64}/;
const noKeyMaterial = (v: string) => !KEY_RUN.test(v);
const looksLikeKey = { message: 'holds 64 hex digits in a row, like a private key: refused, and not shown' };
const keyPath = nonEmpty.refine(noKeyMaterial, looksLikeKey);
const keyEnvName = envName.refine(noKeyMaterial, looksLikeKey);
/** A raw decimal string as a bigint, or null when it is not one (its own field already reports that). */
const big = (v: unknown): bigint | null => (typeof v === 'string' && isRaw(v) ? BigInt(v) : null);
const exceeds = (a: unknown, b: unknown) => {
  const x = big(a);
  const y = big(b);
  return x !== null && y !== null && x > y;
};
const httpUrl = z.string().refine((v) => ['http:', 'https:'].includes(parseUrl(v)?.protocol ?? ''), { message: 'expected an http(s) URL' });
// Reads decide trades and the raw transaction goes out the same way: plain http only to a node on this machine.
const rpcUrl = z.string().refine(
  (v) => {
    const u = parseUrl(v);
    return u !== null && (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u)));
  },
  { message: 'expected an https URL (plain http only for a node on 127.0.0.1)' },
);
// The risk service binds 127.0.0.1 only, so any other host cannot be it.
const loopbackUrl = z.string().refine(
  (v) => {
    const u = parseUrl(v);
    return u !== null && u.protocol === 'http:' && isLoopback(u);
  },
  { message: 'expected an http URL on 127.0.0.1 (the risk service listens on loopback only)' },
);
// isAddress is strict: a mixed-case address must carry a valid checksum, so a typo is caught rather than re-checksummed.
const address = z
  .string()
  .refine((v) => isAddress(v), { message: 'expected a 0x address (40 hex digits, valid checksum when mixed case)' })
  .transform((v) => getAddress(v));

const keySource = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('keystore'), path: keyPath, passwordEnv: keyEnvName }),
    z.strictObject({ kind: z.literal('envFile'), path: keyPath, variable: keyEnvName }),
    z.strictObject({ kind: z.literal('ephemeral') }),
  ],
  { error: 'expected { kind: "keystore", path, passwordEnv } | { kind: "envFile", path, variable } | { kind: "ephemeral" }' },
);
const ephemeral = () => ({ kind: 'ephemeral' as const });

const NOT_A_CONTRACT = new Set<string>([`0x${'0'.repeat(40)}`, `0x${'0'.repeat(39)}1`]);

const keyIdentity = (k: KeySource): string | null => {
  // Cross-field rules also run on values that failed their own checks (zod v4 checks do not abort), so stay defensive.
  if (k.kind === 'ephemeral' || typeof k.path !== 'string') return null;
  const p = resolve(expandHome(k.path));
  return `${process.platform === 'win32' ? p.toLowerCase() : p}${k.kind === 'envFile' ? `#${k.variable}` : ''}`;
};

/** The schema with every documented default; loadConfig adds env overrides and resolves dataDir. */
export const agentConfigSchema = z
  .strictObject({
    mode: z.enum(AGENT_MODES).default('PAPER_VIRTUAL'),
    chainId: z.literal(177).default(177),
    rpc: z.strictObject({ primary: rpcUrl.default(HSK.rpcPrimary), secondary: rpcUrl.default(HSK.rpcSecondary) }).prefault({}),
    guard: address.nullable().default(null),
    anchor: address.nullable().default(null),
    dataDir: keyPath.default('data/live'),
    loop: z
      .strictObject({
        // The exchange answers too-fast polling with 429 and then an IP block (418).
        intervalMs: int(1_000, 3_600_000).default(10_000),
        blockLag: int(0, 64).default(1),
        maxClockSkewSec: int(0, 300).default(5),
        maxBlockAgeSec: int(1, 3_600).default(30),
      })
      .prefault({}),
    gap: z
      .strictObject({
        minNetEdgeBps: bps().default(10),
        safetyBufferBps: bps().default(5),
        targetTradeQuoteRaw: raw(1n).default('25000000'),
        minTradeQuoteRaw: raw(1n).default('5000000'),
        maxExchangeAgeSec: int(1, 600).default(15),
        maxExchangeSpreadBps: bps().default(40),
        riskEnabled: z.boolean().default(true),
      })
      .prefault({}),
    feed: z
      .strictObject({
        symbol: z.string().regex(/^[A-Z0-9]{2,20}$/, 'expected an exchange symbol such as HSKUSDT').default('HSKUSDT'),
        // 60 s: on recorded HSKUSDT books the 99th percentile age was 19 s and the worst 27.5 s.
        maxBookAgeMs: int(1_000, 3_600_000).default(60_000),
        timeoutMs: int(100, 60_000).default(3_000),
      })
      .prefault({}),
    sizing: z
      .strictObject({
        depthCapBps: bps(1).default(10_000),
        persistenceSamples: int(1, 100).default(2),
      })
      .prefault({}),
    risk: z
      .strictObject({
        url: loopbackUrl.default('http://127.0.0.1:8787'),
        port: int(1, 65_535).default(8787),
        maxExchangeDivergenceBps: bps().default(30),
        crossCheckBandBps: bps().default(150),
        requireCrossCheck: z.boolean().default(true),
        maxBlockDistance: int(0, 100).default(3),
      })
      .prefault({}),
    stop: z
      .strictObject({
        drawdownBps: bps(1).default(150),
        breaches: int(1, 100).default(2),
        valuationTimeoutSec: int(1, 86_400).default(300),
      })
      .prefault({}),
    tx: z
      .strictObject({
        // Hard ceilings that refuse one stray digit on the defaults: execute uses about 253k gas, so 2M (the 400k
        // default x10 is 4M) is a typo; the base fee is about 500 gwei, so the cap stops at 10,000 gwei (about 20x;
        // the 2,000 gwei default x10 is 20,000). Zero confirmations is for the local fork only (LIVE needs at least 1).
        gas: raw(21_000n, 2_000_000n).default('400000'),
        maxFeePerGasCapWei: raw(1n, 10n ** 13n).default('2000000000000'),
        confirmations: int(0, 64).default(2),
        timeoutMs: int(1_000, 3_600_000).default(120_000),
      })
      .prefault({}),
    intent: z.strictObject({ ttlSec: int(1, 120).default(30) }).prefault({}),
    anchoring: z
      .strictObject({
        everyRecords: int(1, 1_000_000).default(60),
        onTrade: z.boolean().default(true),
      })
      .prefault({}),
    paperVirtual: z
      .strictObject({
        startQuoteRaw: raw().default('75000000'),
        startRiskRaw: raw().default('0'),
        sessionHours: z.number().positive().max(720).default(6),
        // Bounds mirror the guard's _validatePolicy and shared validatePolicies, so a paper session is one the guard would accept.
        policy: z
          .strictObject({
            maxBuyPerTradeQuoteRaw: raw(1n).default('25000000'),
            maxSessionGrossBuyQuoteRaw: raw(1n).default('200000000'),
            maxUtcDayGrossBuyQuoteRaw: raw(1n).default('100000000'),
            maxRiskInventoryRaw: raw(1n).default('1500000000000000000000'),
            maxSellPerTradeRiskRaw: raw(1n).default('1500000000000000000000'),
            exitMaxPerTradeRiskRaw: raw(1n).default('1500000000000000000000'),
            minTradeIntervalSec: int(0, 86_400).default(60),
            exitMinIntervalSec: int(0, 86_400).default(10),
            maxQuoteSlippageBps: int(0, 500).default(100),
            maxQuoteAgeSec: int(1, 120).default(30),
            maxIntentTtlSec: int(1, 120).default(60),
          })
          .prefault({}),
      })
      .prefault({}),
    model: z
      .strictObject({
        enabled: z.boolean().default(false),
        endpoint: httpUrl.default('http://127.0.0.1:11434/v1/chat/completions'),
        model: z.string().min(1).max(200).default('llama3.2'),
        timeoutMs: int(100, 120_000).default(4_000),
      })
      .prefault({}),
    keys: z
      .strictObject({ strategy: keySource.default(ephemeral), risk: keySource.default(ephemeral), relayer: keySource.default(ephemeral) })
      .prefault({}),
  })
  // zod v4 field checks do not abort, so these rules also see values that failed their own checks: each one skips a
  // value its field has already reported instead of converting it (BigInt('5e6') would throw past CONFIG_INVALID).
  .superRefine((c, ctx) => {
    const issue = (path: string[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const onchain = c.mode !== 'PAPER_VIRTUAL';

    if (onchain && c.guard === null) issue(['guard'], `required in ${c.mode} mode (or set BASIS_GUARD)`);
    if (c.mode === 'LIVE' && c.anchor === null) issue(['anchor'], 'required in LIVE mode (or set BASIS_ANCHOR)');
    for (const k of ['guard', 'anchor'] as const) {
      const a = c[k];
      if (a !== null && NOT_A_CONTRACT.has(a)) issue([k], 'must be a deployed contract, not the zero address or the paper placeholder');
    }
    if (c.guard !== null && c.guard === c.anchor && isAddress(c.guard)) issue(['anchor'], 'must differ from guard');
    if (c.mode === 'LIVE' && c.tx.confirmations < 1) issue(['tx', 'confirmations'], 'must be at least 1 in LIVE mode');

    for (const role of ROLES) {
      if (onchain && c.keys[role].kind === 'ephemeral') issue(['keys', role], `ephemeral keys are allowed only in PAPER_VIRTUAL, not ${c.mode}`);
    }
    const strategyKey = keyIdentity(c.keys.strategy);
    if (strategyKey !== null && strategyKey === keyIdentity(c.keys.risk)) {
      issue(['keys', 'risk'], 'must be a different key from keys.strategy (the guard requires two different signers)');
    }

    const p = c.paperVirtual.policy;
    if (c.intent.ttlSec > p.maxIntentTtlSec) issue(['intent', 'ttlSec'], `must be <= paperVirtual.policy.maxIntentTtlSec (${p.maxIntentTtlSec})`);
    if (exceeds(c.gap.minTradeQuoteRaw, c.gap.targetTradeQuoteRaw)) issue(['gap', 'minTradeQuoteRaw'], 'must be <= gap.targetTradeQuoteRaw');
    if (exceeds(p.maxBuyPerTradeQuoteRaw, p.maxSessionGrossBuyQuoteRaw)) {
      issue(['paperVirtual', 'policy', 'maxBuyPerTradeQuoteRaw'], 'must be <= maxSessionGrossBuyQuoteRaw (the guard rejects such a policy)');
    }
    if (exceeds(c.paperVirtual.startRiskRaw, p.maxRiskInventoryRaw)) {
      issue(['paperVirtual', 'startRiskRaw'], 'must be <= policy.maxRiskInventoryRaw (the guard rejects such an allocation)');
    }

    const u = parseUrl(c.risk.url);
    if (u !== null && Number(u.port || 80) !== c.risk.port) issue(['risk', 'url'], `port ${u.port || 80} does not match risk.port ${c.risk.port}`);
  });

// Compile-time guard: the schema's output is exactly the pinned AgentConfig shape.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type AgentConfigSchemaMatches = Assert<Same<z.output<typeof agentConfigSchema>, AgentConfig>>;

const ENV_OVERRIDES = [
  ['BASIS_MODE', ['mode']],
  ['BASIS_GUARD', ['guard']],
  ['BASIS_ANCHOR', ['anchor']],
  ['BASIS_DATA_DIR', ['dataDir']],
  ['BASIS_RPC_PRIMARY', ['rpc', 'primary']],
  ['BASIS_RPC_SECONDARY', ['rpc', 'secondary']],
] as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
// PowerShell 5 writes UTF-8 with a byte order mark, which JSON.parse refuses.
const BOM_PREFIX = new RegExp(`^${String.fromCharCode(0xfeff)}`);

function readConfigFile(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw Error(`CONFIG_INVALID: cannot read ${path} (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text.replace(BOM_PREFIX, ''));
  } catch (err) {
    // V8's message can quote the file, which may hold a secret typed into the wrong place: keep only its line number.
    const line = /\(line (\d+) column \d+\)/.exec(err instanceof Error ? err.message : '')?.[1];
    throw Error(`CONFIG_INVALID: ${path} is not valid JSON${line === undefined ? '' : ` (line ${line})`}`);
  }
  if (!isPlainObject(json)) throw Error(`CONFIG_INVALID: ${path} must hold a JSON object`);
  return json;
}

/** Env wins over the file. Empty values are ignored, so `BASIS_GUARD=` in an env file does not clear anything. */
function applyEnv(input: Record<string, unknown>, env: Record<string, string | undefined>): Record<string, unknown> {
  const out = structuredClone(input);
  for (const [name, path] of ENV_OVERRIDES) {
    const value = env[name]?.trim();
    if (!value) continue;
    if (path.length === 1) {
      out[path[0]] = value;
      continue;
    }
    const parent = out[path[0]] ?? {};
    // A non-object here is left for the schema to report rather than silently replaced.
    if (isPlainObject(parent)) out[path[0]] = { ...parent, [path[1]]: value };
  }
  return out;
}

const formatIssues = (issues: readonly z.core.$ZodIssue[]) =>
  issues.map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : 'config'}: ${i.message}`).join('; ');

/**
 * Reads a JSON file (all fields optional; defaults above), applies env overrides BASIS_MODE, BASIS_GUARD, BASIS_ANCHOR,
 * BASIS_DATA_DIR, BASIS_RPC_PRIMARY, BASIS_RPC_SECONDARY, validates, and resolves dataDir (a leading ~ is the home
 * directory; a relative path is taken from the working directory, so run the processes from the repository root).
 * Throws CONFIG_INVALID: <message>.
 */
export function loadConfig(path: string | null, env: Record<string, string | undefined> = process.env): AgentConfig {
  const input = applyEnv(path === null ? {} : readConfigFile(path), env);
  const parsed = agentConfigSchema.safeParse(input);
  if (!parsed.success) throw Error(`CONFIG_INVALID: ${formatIssues(parsed.error.issues)}`);
  return { ...parsed.data, dataDir: resolve(expandHome(parsed.data.dataDir)) };
}

/**
 * The canonical JSON the policy hash covers: the decision parameters only. Fields are listed one by one so a value
 * that is not part of the policy can never slip into the hash, and the typed objects fail to compile if the policy
 * types gain a field that is not listed here.
 */
export function strategyPolicyJson(cfg: AgentConfig): string {
  const { gap: g, sizing: s, risk: r, stop: t } = cfg;
  const gap: GapPolicy = {
    minNetEdgeBps: g.minNetEdgeBps,
    safetyBufferBps: g.safetyBufferBps,
    targetTradeQuoteRaw: g.targetTradeQuoteRaw,
    minTradeQuoteRaw: g.minTradeQuoteRaw,
    maxExchangeAgeSec: g.maxExchangeAgeSec,
    maxExchangeSpreadBps: g.maxExchangeSpreadBps,
    riskEnabled: g.riskEnabled,
  };
  const sizing: AgentConfig['sizing'] = { depthCapBps: s.depthCapBps, persistenceSamples: s.persistenceSamples };
  const risk = {
    maxExchangeDivergenceBps: r.maxExchangeDivergenceBps,
    crossCheckBandBps: r.crossCheckBandBps,
    requireCrossCheck: r.requireCrossCheck,
    maxBlockDistance: r.maxBlockDistance,
  };
  const stop: AgentConfig['stop'] = { drawdownBps: t.drawdownBps, breaches: t.breaches, valuationTimeoutSec: t.valuationTimeoutSec };
  return canonicalJson({ schema: 'basis-strategy-policy/1', gap, sizing, risk, stop });
}

/** keccak256(canonicalJson({ schema: 'basis-strategy-policy/1', gap, sizing, risk: {...}, stop })). Goes on-chain as STRATEGY_POLICY_HASH. */
export function strategyPolicyHash(cfg: AgentConfig): Hex {
  return keccak256(toBytes(strategyPolicyJson(cfg)));
}
