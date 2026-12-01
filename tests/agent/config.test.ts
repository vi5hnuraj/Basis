import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { expandHome, loadConfig, strategyPolicyHash, type AgentConfig, type KeySource } from '../../apps/agent/src/config.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const PAPER_VIRTUAL_JSON = join(REPO, 'config', 'agent.paper-virtual.json');
const LIVE_EXAMPLE_JSON = join(REPO, 'config', 'agent.live.example.json');
const BOM = String.fromCharCode(0xfeff);

/** The default config's policy hash. If this changes, every session started with the old hash stops matching. */
const DEFAULT_POLICY_HASH = '0xc4d1491d49d5cf7532a32af15f8212eacc2d81c76bdf6c81645d8a8e25e8df47';

const GUARD = getAddress('0x4ff515761864e7838b0adb8b5b2b8b7a068905dc');
const ANCHOR = getAddress('0x2c16f75b95cf1390c328ab70e2cee7f4b80bd8f3');
const keystore = (name: string): KeySource => ({ kind: 'keystore', path: `~/.foundry/keystores/${name}`, passwordEnv: `${name.toUpperCase()}_PW` });
const onchainKeys = { strategy: keystore('s'), risk: keystore('r'), relayer: keystore('x') };

const tmp = mkdtempSync(join(tmpdir(), 'basis-config-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

let files = 0;
const configFile = (json: unknown): string => {
  const p = join(tmp, `config-${++files}.json`);
  writeFileSync(p, typeof json === 'string' ? json : JSON.stringify(json));
  return p;
};
const load = (json: unknown, env: Record<string, string | undefined> = {}) => loadConfig(configFile(json), env);
const invalid = (json: unknown, env: Record<string, string | undefined> = {}): string => {
  try {
    load(json, env);
  } catch (err) {
    const message = (err as Error).message;
    expect(message).toMatch(/^CONFIG_INVALID: /);
    return message;
  }
  throw Error('expected CONFIG_INVALID');
};

const DEFAULTS: Omit<AgentConfig, 'dataDir'> = {
  mode: 'PAPER_VIRTUAL',
  chainId: 177,
  rpc: { primary: 'https://mainnet.hsk.xyz', secondary: 'https://hashkey.drpc.org' },
  guard: null,
  anchor: null,
  loop: { intervalMs: 10_000, blockLag: 1, maxClockSkewSec: 5, maxBlockAgeSec: 30 },
  gap: {
    minNetEdgeBps: 10,
    safetyBufferBps: 5,
    targetTradeQuoteRaw: '25000000',
    minTradeQuoteRaw: '5000000',
    maxExchangeAgeSec: 15,
    maxExchangeSpreadBps: 40,
    riskEnabled: true,
  },
  feed: { symbol: 'HSKUSDT', maxBookAgeMs: 60_000, timeoutMs: 3_000 },
  sizing: { depthCapBps: 10_000, persistenceSamples: 2 },
  risk: { url: 'http://127.0.0.1:8787', port: 8787, maxExchangeDivergenceBps: 30, crossCheckBandBps: 400, requireCrossCheck: true, maxBlockDistance: 3 },
  stop: { drawdownBps: 150, breaches: 2, valuationTimeoutSec: 300 },
  tx: { gas: '400000', maxFeePerGasCapWei: '2000000000000', confirmations: 2, timeoutMs: 120_000 },
  intent: { ttlSec: 30 },
  anchoring: { everyRecords: 60, onTrade: true },
  paperVirtual: {
    startQuoteRaw: '75000000',
    startRiskRaw: '0',
    sessionHours: 6,
    policy: {
      maxBuyPerTradeQuoteRaw: '25000000',
      maxSessionGrossBuyQuoteRaw: '200000000',
      maxUtcDayGrossBuyQuoteRaw: '100000000',
      maxRiskInventoryRaw: '1500000000000000000000',
      maxSellPerTradeRiskRaw: '1500000000000000000000',
      exitMaxPerTradeRiskRaw: '1500000000000000000000',
      minTradeIntervalSec: 60,
      exitMinIntervalSec: 10,
      maxQuoteSlippageBps: 100,
      maxQuoteAgeSec: 30,
      maxIntentTtlSec: 60,
    },
  },
  model: { enabled: false, endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'llama3.2', timeoutMs: 4_000 },
  keys: { strategy: { kind: 'ephemeral' }, risk: { kind: 'ephemeral' }, relayer: { kind: 'ephemeral' } },
};

describe('defaults', () => {
  it('loadConfig(null) is a complete PAPER_VIRTUAL config with ephemeral keys and an absolute data/live', () => {
    expect(loadConfig(null, {})).toEqual({ ...DEFAULTS, dataDir: resolve('data/live') });
  });

  it('reads process.env when no env is passed', () => {
    for (const name of ['BASIS_MODE', 'BASIS_GUARD', 'BASIS_ANCHOR', 'BASIS_RPC_PRIMARY', 'BASIS_RPC_SECONDARY']) vi.stubEnv(name, '');
    vi.stubEnv('BASIS_DATA_DIR', 'tmp/from-process-env');
    expect(loadConfig(null).dataDir).toBe(resolve('tmp/from-process-env'));
  });

  it('returns a fresh object each time', () => {
    const a = loadConfig(null, {});
    (a.keys.strategy as { kind: string }).kind = 'mutated';
    a.gap.minNetEdgeBps = 999;
    expect(loadConfig(null, {}).keys.strategy).toEqual({ kind: 'ephemeral' });
    expect(loadConfig(null, {}).gap.minNetEdgeBps).toBe(10);
  });
});

describe('config file', () => {
  it('deep-merges a partial file over the defaults', () => {
    const cfg = load({ gap: { minNetEdgeBps: 25 }, paperVirtual: { policy: { minTradeIntervalSec: 120 } }, feed: { symbol: 'HSKUSDT' } });
    expect(cfg.gap).toEqual({ ...DEFAULTS.gap, minNetEdgeBps: 25 });
    expect(cfg.paperVirtual.policy).toEqual({ ...DEFAULTS.paperVirtual.policy, minTradeIntervalSec: 120 });
    expect(cfg.paperVirtual.startQuoteRaw).toBe('75000000');
    expect(cfg.loop).toEqual(DEFAULTS.loop);
  });

  it('replaces a key source as a whole and validates it', () => {
    expect(load({ keys: { relayer: { kind: 'envFile', path: '/keys/relayer.env', variable: 'RELAYER_KEY' } } }).keys).toEqual({
      ...DEFAULTS.keys,
      relayer: { kind: 'envFile', path: '/keys/relayer.env', variable: 'RELAYER_KEY' },
    });
    expect(invalid({ keys: { strategy: { kind: 'keystore', path: '/k' } } })).toContain('keys.strategy.passwordEnv');
    expect(invalid({ keys: { strategy: { kind: 'hsm' } } })).toContain('keys.strategy');
    expect(invalid({ keys: { strategy: { kind: 'envFile', path: '/k', variable: 'BAD-NAME' } } })).toContain('keys.strategy.variable');
  });

  it('rejects unknown keys, so a misspelt safety value cannot silently fall back to its default', () => {
    expect(invalid({ gap: { minNetEdgeBp: 50 } })).toMatch(/gap: .*minNetEdgeBp/);
    expect(invalid({ stopLoss: 100 })).toContain('stopLoss');
  });

  it('rejects out-of-range and malformed values', () => {
    expect(invalid({ gap: { minNetEdgeBps: 10_001 } })).toContain('gap.minNetEdgeBps');
    expect(invalid({ gap: { minNetEdgeBps: 10.5 } })).toContain('gap.minNetEdgeBps');
    expect(invalid({ loop: { intervalMs: 500 } })).toContain('loop.intervalMs');
    expect(invalid({ tx: { gas: '4e5' } })).toContain('tx.gas');
    expect(invalid({ tx: { maxFeePerGasCapWei: '20000000000000000' } })).toContain('tx.maxFeePerGasCapWei');
    expect(invalid({ gap: { targetTradeQuoteRaw: 25_000_000 } })).toContain('gap.targetTradeQuoteRaw');
    expect(invalid({ sizing: { depthCapBps: 0 } })).toContain('sizing.depthCapBps');
    expect(invalid({ paperVirtual: { policy: { maxQuoteSlippageBps: 600 } } })).toContain('paperVirtual.policy.maxQuoteSlippageBps');
    expect(invalid({ paperVirtual: { policy: { maxBuyPerTradeQuoteRaw: '0' } } })).toContain('paperVirtual.policy.maxBuyPerTradeQuoteRaw');
    expect(invalid({ chainId: 1 })).toContain('chainId');
    expect(invalid({ mode: 'MAINNET' })).toContain('mode');
    expect(invalid({ dataDir: '' })).toContain('dataDir');
  });

  it('checksums addresses and refuses a mixed-case address whose checksum is wrong', () => {
    const cfg = load({ mode: 'PAPER_ONCHAIN', guard: GUARD.toLowerCase(), keys: onchainKeys });
    expect(cfg.guard).toBe(GUARD);
    // Every letter in the wrong case: still mixed case, so the checksum is checked, and it fails.
    const badChecksum = `0x${GUARD.slice(2).replace(/[a-fA-F]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))}`;
    expect(badChecksum.toLowerCase()).toBe(GUARD.toLowerCase());
    expect(badChecksum).not.toBe(GUARD);
    expect(invalid({ mode: 'PAPER_ONCHAIN', guard: badChecksum, keys: onchainKeys })).toContain('guard');
    expect(invalid({ guard: '0x1234' })).toContain('guard');
  });

  it('reports unreadable, unparseable and non-object files', () => {
    expect(() => loadConfig(join(tmp, 'missing.json'), {})).toThrow(/^CONFIG_INVALID: cannot read .*ENOENT/);
    expect(invalid('{ "gap": { "minNetEdgeBps": 10, } }')).toContain('not valid JSON');
    expect(invalid('[1, 2]')).toContain('must hold a JSON object');
  });

  it('accepts a UTF-8 byte order mark (PowerShell writes one)', () => {
    expect(load(`${BOM}${JSON.stringify({ gap: { minNetEdgeBps: 30 } })}`).gap.minNetEdgeBps).toBe(30);
  });

  it('reports a JSON syntax error by line number only, never quoting the file', () => {
    const secret = generatePrivateKey().slice(2);
    // V8 quotes the input around an unexpected token; none of it may reach the error.
    const quoted = invalid(`{ "keys": x${secret} }`);
    expect(quoted).toMatch(/^CONFIG_INVALID: .* is not valid JSON$/);
    expect(quoted).not.toContain(secret.slice(0, 12));
    const positioned = invalid(`{\n  "dataDir": "${secret}"\n  "mode": "LIVE"\n}`);
    expect(positioned).toMatch(/^CONFIG_INVALID: .* is not valid JSON \(line 3\)$/);
    expect(positioned).not.toContain(secret.slice(0, 12));
  });
});

const nest = (path: readonly string[], value: unknown): Record<string, unknown> =>
  path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>;
const objectPaths = (o: object, at: string[] = []): { leaves: string[][]; objects: string[][] } =>
  Object.entries(o).reduce<{ leaves: string[][]; objects: string[][] }>(
    (acc, [k, v]) => {
      if (v === null || typeof v !== 'object') return { ...acc, leaves: [...acc.leaves, [...at, k]] };
      const inner = objectPaths(v, [...at, k]);
      return { leaves: [...acc.leaves, ...inner.leaves], objects: [...acc.objects, [...at, k], ...inner.objects] };
    },
    { leaves: [], objects: [] },
  );

describe('malformed values', () => {
  // The fields that cross-field rules compare as bigints. zod v4 runs those rules even after a field check failed.
  const RAW_COMPARED = [
    ['gap', 'minTradeQuoteRaw'],
    ['gap', 'targetTradeQuoteRaw'],
    ['paperVirtual', 'startRiskRaw'],
    ['paperVirtual', 'policy', 'maxBuyPerTradeQuoteRaw'],
    ['paperVirtual', 'policy', 'maxSessionGrossBuyQuoteRaw'],
    ['paperVirtual', 'policy', 'maxRiskInventoryRaw'],
  ] as const;

  it.each(['5e6', '1.5', '25,000,000', '25_000_000'])('a raw amount spelt %s is CONFIG_INVALID at its own path', (spelling) => {
    for (const path of RAW_COMPARED) {
      expect(invalid(nest(path, spelling))).toContain(`${path.join('.')}: expected a decimal integer string`);
    }
  });

  it('no malformed value anywhere, in any mode, throws anything but CONFIG_INVALID', () => {
    const bad: unknown[] = ['5e6', '1.5', '25,000,000', '25_000_000', '', '-1', 'x', '0x', -1, 1.5, 1e21, true, null, [], {}, '9'.repeat(100)];
    const live = { mode: 'LIVE', guard: GUARD, anchor: ANCHOR, keys: onchainKeys };
    const { leaves, objects } = objectPaths(DEFAULTS);
    let checked = 0;
    for (const base of [{}, live]) {
      for (const path of [...leaves, ...objects]) {
        for (const value of bad) {
          const json = { ...base, ...nest(path, value) };
          try {
            load(json);
          } catch (err) {
            expect((err as Error).message, `${path.join('.')} = ${JSON.stringify(value)}`).toMatch(/^CONFIG_INVALID: /);
          }
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(2_000);
  });
});

describe('values that look like a private key', () => {
  const key = generatePrivateKey();
  const bare = key.slice(2);

  it.each([
    ['keys.strategy.path', { keys: { strategy: { kind: 'keystore', path: `/home/me/${bare}.json`, passwordEnv: 'PW' } } }],
    ['keys.strategy.passwordEnv', { keys: { strategy: { kind: 'keystore', path: '/keys/s.json', passwordEnv: `k${bare}` } } }],
    ['keys.risk.path', { keys: { risk: { kind: 'envFile', path: key, variable: 'RISK_KEY' } } }],
    ['keys.risk.variable', { keys: { risk: { kind: 'envFile', path: '/keys/r.env', variable: `v${bare}` } } }],
    ['dataDir', { dataDir: `data/${bare}` }],
  ])('in %s, are refused without being repeated', (field, json) => {
    const message = invalid(json);
    expect(message).toContain(`${field}: holds 64 hex digits in a row`);
    expect(message.toLowerCase()).not.toContain(bare.slice(0, 12).toLowerCase());
  });
});

describe('env overrides', () => {
  it('applies every BASIS_* override, over the file', () => {
    const cfg = load(
      { mode: 'PAPER_VIRTUAL', guard: null, dataDir: 'from-file', rpc: { primary: 'https://file.example' }, keys: onchainKeys },
      {
        BASIS_MODE: 'LIVE',
        BASIS_GUARD: GUARD.toLowerCase(),
        BASIS_ANCHOR: ANCHOR,
        BASIS_DATA_DIR: 'from-env',
        BASIS_RPC_PRIMARY: 'https://primary.example',
        BASIS_RPC_SECONDARY: 'http://127.0.0.1:8546',
      },
    );
    expect(cfg.mode).toBe('LIVE');
    expect(cfg.guard).toBe(GUARD);
    expect(cfg.anchor).toBe(ANCHOR);
    expect(cfg.dataDir).toBe(resolve('from-env'));
    expect(cfg.rpc).toEqual({ primary: 'https://primary.example', secondary: 'http://127.0.0.1:8546' });
  });

  it('creates the rpc object when only env sets it, and keeps the other default', () => {
    expect(loadConfig(null, { BASIS_RPC_SECONDARY: 'https://secondary.example' }).rpc).toEqual({
      primary: 'https://mainnet.hsk.xyz',
      secondary: 'https://secondary.example',
    });
  });

  it('trims values and ignores empty ones', () => {
    const cfg = load({ dataDir: 'from-file' }, { BASIS_DATA_DIR: '   ', BASIS_MODE: ' PAPER_VIRTUAL\r', BASIS_GUARD: '' });
    expect(cfg.dataDir).toBe(resolve('from-file'));
    expect(cfg.mode).toBe('PAPER_VIRTUAL');
    expect(cfg.guard).toBeNull();
  });

  it('validates env values like file values', () => {
    expect(() => loadConfig(null, { BASIS_MODE: 'YOLO' })).toThrow(/^CONFIG_INVALID: mode: /);
    expect(() => loadConfig(null, { BASIS_GUARD: 'not-an-address' })).toThrow(/^CONFIG_INVALID: guard: /);
    expect(() => loadConfig(null, { BASIS_RPC_PRIMARY: 'ftp://node.example' })).toThrow(/^CONFIG_INVALID: rpc\.primary: /);
  });

  it('resolves a dataDir starting with ~ into the home directory', () => {
    expect(loadConfig(null, { BASIS_DATA_DIR: '~/basis-data' }).dataDir).toBe(join(homedir(), 'basis-data'));
  });
});

describe('cross-field rules', () => {
  it('PAPER_ONCHAIN needs a guard but no anchor', () => {
    expect(invalid({ mode: 'PAPER_ONCHAIN', keys: onchainKeys })).toContain('guard: required in PAPER_ONCHAIN mode');
    const cfg = load({ mode: 'PAPER_ONCHAIN', guard: GUARD, keys: onchainKeys });
    expect(cfg.guard).toBe(GUARD);
    expect(cfg.anchor).toBeNull();
  });

  it('LIVE needs a guard and an anchor', () => {
    const both = invalid({ mode: 'LIVE', keys: onchainKeys });
    expect(both).toContain('guard: required in LIVE mode');
    expect(both).toContain('anchor: required in LIVE mode');
    expect(invalid({ mode: 'LIVE', guard: GUARD, keys: onchainKeys })).toContain('anchor: required in LIVE mode');
    expect(load({ mode: 'LIVE', guard: GUARD, anchor: ANCHOR, keys: onchainKeys }).mode).toBe('LIVE');
  });

  it('allows ephemeral keys only in PAPER_VIRTUAL', () => {
    for (const mode of ['PAPER_ONCHAIN', 'LIVE']) {
      const message = invalid({ mode, guard: GUARD, anchor: ANCHOR });
      for (const role of ['strategy', 'risk', 'relayer']) expect(message).toContain(`keys.${role}: ephemeral keys are allowed only in PAPER_VIRTUAL`);
      expect(invalid({ mode, guard: GUARD, anchor: ANCHOR, keys: { ...onchainKeys, relayer: { kind: 'ephemeral' } } })).toContain('keys.relayer');
    }
    expect(load({ mode: 'PAPER_VIRTUAL' }).keys.strategy.kind).toBe('ephemeral');
  });

  it('intent.ttlSec must not exceed paperVirtual.policy.maxIntentTtlSec', () => {
    expect(invalid({ intent: { ttlSec: 61 } })).toContain('intent.ttlSec: must be <= paperVirtual.policy.maxIntentTtlSec (60)');
    expect(invalid({ intent: { ttlSec: 30 }, paperVirtual: { policy: { maxIntentTtlSec: 20 } } })).toContain('intent.ttlSec');
    expect(load({ intent: { ttlSec: 60 } }).intent.ttlSec).toBe(60);
  });

  it('resolves dataDir to an absolute path', () => {
    const abs = join(tmp, 'abs-data');
    expect(load({ dataDir: abs }).dataDir).toBe(abs);
    expect(load({ dataDir: 'rel/data' }).dataDir).toBe(resolve('rel/data'));
  });

  it('guard and anchor must be distinct deployed contracts', () => {
    expect(invalid({ mode: 'LIVE', guard: GUARD, anchor: GUARD, keys: onchainKeys })).toContain('anchor: must differ from guard');
    expect(invalid({ mode: 'PAPER_ONCHAIN', guard: `0x${'0'.repeat(40)}`, keys: onchainKeys })).toContain('guard: must be a deployed contract');
    expect(invalid({ mode: 'PAPER_ONCHAIN', guard: `0x${'0'.repeat(39)}1`, keys: onchainKeys })).toContain('guard: must be a deployed contract');
  });

  it('strategy and risk must be different keys', () => {
    const same = { kind: 'keystore', path: '~/.foundry/keystores/basis', passwordEnv: 'PW' };
    expect(invalid({ mode: 'LIVE', guard: GUARD, anchor: ANCHOR, keys: { ...onchainKeys, strategy: same, risk: same } })).toContain('keys.risk: must be a different key');
    const envA = { kind: 'envFile', path: '/keys/basis.env', variable: 'STRATEGY_KEY' };
    expect(invalid({ keys: { strategy: envA, risk: { ...envA } } })).toContain('keys.risk');
    expect(load({ keys: { strategy: envA, risk: { ...envA, variable: 'RISK_KEY' } } }).keys.risk).toEqual({ ...envA, variable: 'RISK_KEY' });
  });

  it('the minimum trade must not exceed the target trade', () => {
    expect(invalid({ gap: { minTradeQuoteRaw: '30000000' } })).toContain('gap.minTradeQuoteRaw: must be <= gap.targetTradeQuoteRaw');
    expect(load({ gap: { minTradeQuoteRaw: '25000000' } }).gap.minTradeQuoteRaw).toBe('25000000');
  });

  it('the paper policy must be one the guard would accept', () => {
    expect(invalid({ paperVirtual: { policy: { maxBuyPerTradeQuoteRaw: '300000000' } } })).toContain('paperVirtual.policy.maxBuyPerTradeQuoteRaw');
    expect(invalid({ paperVirtual: { startRiskRaw: '1500000000000000000001' } })).toContain('paperVirtual.startRiskRaw');
  });

  it('the risk service is local and its URL matches its port', () => {
    expect(invalid({ risk: { port: 9000 } })).toContain('risk.url: port 8787 does not match risk.port 9000');
    expect(load({ risk: { port: 9000, url: 'http://127.0.0.1:9000' } }).risk.port).toBe(9000);
    expect(invalid({ risk: { url: 'http://10.0.0.5:8787' } })).toContain('risk.url');
    expect(invalid({ risk: { url: 'https://127.0.0.1:8787' } })).toContain('risk.url');
  });

  it('tx ceilings: gas at most 2,000,000 and a fee cap at most 10,000 gwei, so one stray digit on a default is refused', () => {
    expect(load({ tx: { gas: '2000000', maxFeePerGasCapWei: '10000000000000' } }).tx).toMatchObject({ gas: '2000000', maxFeePerGasCapWei: '10000000000000' });
    expect(invalid({ tx: { gas: '4000000' } })).toContain('tx.gas'); // the 400,000 default with one digit too many
    expect(invalid({ tx: { gas: '2000001' } })).toContain('tx.gas');
    expect(invalid({ tx: { maxFeePerGasCapWei: '20000000000000' } })).toContain('tx.maxFeePerGasCapWei'); // the 2,000 gwei default x10
    expect(invalid({ tx: { maxFeePerGasCapWei: '10000000000001' } })).toContain('tx.maxFeePerGasCapWei');
  });

  it('LIVE needs at least one confirmation; the paper modes may use 0 (the local fork mines on demand)', () => {
    const liveBase = { mode: 'LIVE', guard: GUARD, anchor: ANCHOR, keys: onchainKeys };
    expect(invalid({ ...liveBase, tx: { confirmations: 0 } })).toContain('tx.confirmations: must be at least 1 in LIVE mode');
    expect(load({ ...liveBase, tx: { confirmations: 1 } }).tx.confirmations).toBe(1);
    expect(load({ mode: 'PAPER_ONCHAIN', guard: GUARD, keys: onchainKeys, tx: { confirmations: 0 } }).tx.confirmations).toBe(0);
  });

  it('RPC endpoints are https, or plain http only on this machine', () => {
    expect(invalid({ rpc: { primary: 'http://node.example:8545' } })).toContain('rpc.primary');
    expect(load({ rpc: { primary: 'http://127.0.0.1:8546', secondary: 'http://localhost:8545' } }).rpc.primary).toBe('http://127.0.0.1:8546');
  });
});

describe('strategyPolicyHash', () => {
  const base = loadConfig(null, {});

  it('is pinned for the default config', () => {
    expect(strategyPolicyHash(base)).toBe(DEFAULT_POLICY_HASH);
  });

  it('is the same for the shipped paper-virtual config and the live example (which spells out the defaults)', () => {
    expect(strategyPolicyHash(loadConfig(PAPER_VIRTUAL_JSON, {}))).toBe(DEFAULT_POLICY_HASH);
    expect(strategyPolicyHash(loadConfig(LIVE_EXAMPLE_JSON, { BASIS_GUARD: GUARD, BASIS_ANCHOR: ANCHOR }))).toBe(DEFAULT_POLICY_HASH);
  });

  it('changes when any policy field changes', () => {
    const variants: AgentConfig[] = [
      { ...base, gap: { ...base.gap, minNetEdgeBps: 11 } },
      { ...base, gap: { ...base.gap, safetyBufferBps: 6 } },
      { ...base, gap: { ...base.gap, targetTradeQuoteRaw: '25000001' } },
      { ...base, gap: { ...base.gap, minTradeQuoteRaw: '5000001' } },
      { ...base, gap: { ...base.gap, maxExchangeAgeSec: 16 } },
      { ...base, gap: { ...base.gap, maxExchangeSpreadBps: 41 } },
      { ...base, gap: { ...base.gap, riskEnabled: false } },
      { ...base, sizing: { ...base.sizing, depthCapBps: 9_999 } },
      { ...base, sizing: { ...base.sizing, persistenceSamples: 3 } },
      { ...base, risk: { ...base.risk, maxExchangeDivergenceBps: 31 } },
      { ...base, risk: { ...base.risk, crossCheckBandBps: 401 } },
      { ...base, risk: { ...base.risk, requireCrossCheck: false } },
      { ...base, risk: { ...base.risk, maxBlockDistance: 4 } },
      { ...base, stop: { ...base.stop, drawdownBps: 151 } },
      { ...base, stop: { ...base.stop, breaches: 3 } },
      { ...base, stop: { ...base.stop, valuationTimeoutSec: 301 } },
    ];
    const hashes = new Set(variants.map(strategyPolicyHash));
    expect(hashes.size).toBe(variants.length);
    expect(hashes.has(DEFAULT_POLICY_HASH)).toBe(false);
  });

  it('ignores everything that is not policy', () => {
    const other: AgentConfig = {
      ...base,
      mode: 'LIVE',
      guard: GUARD,
      anchor: ANCHOR,
      dataDir: '/elsewhere',
      rpc: { primary: 'https://a.example', secondary: 'https://b.example' },
      loop: { ...base.loop, intervalMs: 20_000 },
      feed: { ...base.feed, maxBookAgeMs: 30_000 },
      risk: { ...base.risk, url: 'http://127.0.0.1:9999', port: 9999 },
      tx: { ...base.tx, gas: '500000' },
      intent: { ttlSec: 10 },
      anchoring: { everyRecords: 5, onTrade: false },
      paperVirtual: { ...base.paperVirtual, startQuoteRaw: '1' },
      model: { ...base.model, enabled: true, model: 'qwen2.5' },
      keys: onchainKeys,
    };
    expect(strategyPolicyHash(other)).toBe(DEFAULT_POLICY_HASH);
    // A field that is not part of the policy cannot slip into the hash through a hand-built object.
    const extra = { ...base, gap: { ...base.gap, note: 'x' }, stop: { ...base.stop, extra: 1 } } as AgentConfig;
    expect(strategyPolicyHash(extra)).toBe(DEFAULT_POLICY_HASH);
  });
});

describe('shipped config files', () => {
  it('agent.paper-virtual.json: PAPER_VIRTUAL, ephemeral keys, its own data directory', () => {
    const cfg = loadConfig(PAPER_VIRTUAL_JSON, {});
    expect(cfg.mode).toBe('PAPER_VIRTUAL');
    expect(cfg.keys).toEqual(DEFAULTS.keys);
    expect(cfg.dataDir).toBe(resolve('data/live/paper-virtual'));
    expect(cfg.guard).toBeNull();
  });

  it('agent.live.example.json is refused until the guard and anchor placeholders are replaced', () => {
    let message = '';
    try {
      loadConfig(LIVE_EXAMPLE_JSON, {});
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^CONFIG_INVALID: /);
    expect(message).toContain('guard: expected a 0x address');
    expect(message).toContain('anchor: expected a 0x address');
  });

  it('agent.live.example.json loads once guard and anchor are set, with keystores outside the repo', () => {
    const cfg = loadConfig(LIVE_EXAMPLE_JSON, { BASIS_GUARD: GUARD, BASIS_ANCHOR: ANCHOR });
    expect(cfg.mode).toBe('LIVE');
    expect(cfg.guard).toBe(GUARD);
    expect(cfg.anchor).toBe(ANCHOR);
    expect(cfg.model.model).toBe('llama3.2');
    expect(cfg.tx.confirmations).toBeGreaterThanOrEqual(1);
    const sources = [cfg.keys.strategy, cfg.keys.risk, cfg.keys.relayer];
    for (const k of sources) {
      expect(k.kind).toBe('keystore');
      if (k.kind !== 'keystore') continue;
      expect(k.path.startsWith('~/.foundry/keystores/')).toBe(true);
      expect(k.passwordEnv).toMatch(/^BASIS_[A-Z]+_PASSWORD$/);
    }
    expect(new Set(sources.map((k) => (k.kind === 'keystore' ? k.path : ''))).size).toBe(3);
  });

  it('agent.live.example.json writes out every safety value', () => {
    const file = JSON.parse(readFileSync(LIVE_EXAMPLE_JSON, 'utf8')) as Record<string, Record<string, unknown>>;
    const sections = ['rpc', 'loop', 'gap', 'feed', 'sizing', 'risk', 'stop', 'tx', 'intent', 'anchoring', 'model'] as const;
    for (const section of sections) {
      expect(Object.keys(file[section] ?? {}).sort(), section).toEqual(Object.keys(DEFAULTS[section]).sort());
    }
    expect(file.chainId).toBe(177);
  });
});

describe('policy-hash CLI', () => {
  const cleanEnv = () => {
    const env: Record<string, string | undefined> = { ...process.env };
    for (const name of Object.keys(env)) if (name.startsWith('BASIS_')) delete env[name];
    return env;
  };
  const run = (args: string[], env: Record<string, string | undefined> = {}) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'apps/agent/src/policy-hash.ts', ...args], {
      cwd: REPO,
      env: { ...cleanEnv(), ...env },
      encoding: 'utf8',
      timeout: 60_000,
    });

  it('prints the default hash as an env line', () => {
    const r = run([]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`STRATEGY_POLICY_HASH=${DEFAULT_POLICY_HASH}`);
  });

  it('prints the env lines for StartSession.s.sol from a LIVE config without any key or password', () => {
    const r = run(['config/agent.live.example.json'], { BASIS_GUARD: GUARD, BASIS_ANCHOR: ANCHOR });
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split(/\r?\n/).filter((l) => l !== '' && !l.startsWith('#'));
    expect(lines).toEqual([`STRATEGY_POLICY_HASH=${DEFAULT_POLICY_HASH}`, `GUARD_ADDRESS=${GUARD}`]);
    expect(r.stdout).toContain('cast wallet address --keystore ~/.foundry/keystores/basis-strategy');
    expect(r.stdout).toContain('MAX_INTENT_TTL_SEC must be at least 30');
  });

  it('exits 1 with CONFIG_INVALID on a config that does not validate', () => {
    const r = run(['config/agent.live.example.json']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('CONFIG_INVALID: ');
    expect(r.stdout).toBe('');
  });

  it('never prints a private key pasted into a key path (it would otherwise appear in the signer notes)', () => {
    const bare = generatePrivateKey().slice(2);
    const file = configFile({ keys: { strategy: { kind: 'keystore', path: `~/.foundry/keystores/${bare}`, passwordEnv: 'PW' } } });
    const r = run([file]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('keys.strategy.path: holds 64 hex digits in a row');
    expect(`${r.stdout}${r.stderr}`).not.toContain(bare.slice(0, 12));
  });
});

describe('expandHome', () => {
  it('expands a leading ~ only', () => {
    expect(expandHome('~')).toBe(homedir());
    expect(expandHome('~/a/b')).toBe(join(homedir(), 'a/b'));
    expect(expandHome('~\\a')).toBe(join(homedir(), 'a'));
    expect(expandHome('a/~/b')).toBe('a/~/b');
    expect(expandHome('~user/x')).toBe('~user/x');
  });
});
