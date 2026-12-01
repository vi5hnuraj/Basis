import { describe, expect, it } from 'vitest';
import canonicalize from 'canonicalize';
import { getAddress, keccak256, toBytes, type Address, type Hex, type PublicClient, type WalletClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import guardJson from '../../contracts/abi/TradingSessionGuard.json';
import { validatePolicies, type StrategyPolicy } from '../../packages/shared/src/index.js';
import { buildCandidate } from '../../packages/strategy/src/index.js';
import { hskChain, makePublicClient, makeWalletClient } from '../../packages/chain/src/client.js';
import {
  assertLiveGuard,
  guardAbi,
  pinBlock,
  readGuardAt,
  toSessionPolicy,
  toSnapshot,
  type GuardState,
  type PinnedBlock,
} from '../../packages/chain/src/guard.js';
import { PAPER_GUARD } from '../../packages/chain/src/intent.js';
import { HSK, readPool } from '../../packages/chain/src/pool.js';

interface AbiParam {
  name?: string;
  type: string;
  indexed?: boolean;
  components?: readonly AbiParam[];
}
interface AbiItem {
  type: string;
  name?: string;
  inputs?: readonly AbiParam[];
  outputs?: readonly AbiParam[];
  stateMutability?: string;
  anonymous?: boolean;
}

// Everything that changes the encoding or the decoded shape; internalType is compiler metadata and is ignored.
const paramShape = (p: AbiParam): unknown => ({
  name: p.name ?? '',
  type: p.type,
  indexed: p.indexed ?? false,
  components: p.components?.map(paramShape) ?? null,
});
const itemShape = (x: AbiItem) => ({
  type: x.type,
  name: x.name,
  inputs: (x.inputs ?? []).map(paramShape),
  outputs: x.type === 'function' ? (x.outputs ?? []).map(paramShape) : null,
  stateMutability: x.type === 'function' ? x.stateMutability : null,
  anonymous: x.type === 'event' ? (x.anonymous ?? false) : null,
});
const jsonAbi = guardJson as unknown as AbiItem[];

describe('guardAbi', () => {
  const fragments = guardAbi as unknown as AbiItem[];

  it.each(fragments.map((f) => [`${f.type} ${f.name}`, f] as const))('%s matches contracts/abi/TradingSessionGuard.json', (_, fragment) => {
    const entry = jsonAbi.find((x) => x.type === fragment.type && x.name === fragment.name);
    expect(entry, `${fragment.name} is not in the compiled ABI`).toBeDefined();
    expect(itemShape(fragment)).toEqual(itemShape(entry!));
  });

  it('lists every custom error of the compiled ABI, so any revert decodes to a name', () => {
    const have = new Set(fragments.filter((f) => f.type === 'error').map((f) => f.name));
    const missing = jsonAbi.filter((x) => x.type === 'error' && !have.has(x.name)).map((x) => x.name);
    expect(missing).toEqual([]);
  });

  it('covers the calls, events and errors this package uses', () => {
    const names = fragments.map((f) => `${f.type}:${f.name}`);
    for (const n of ['function:policy', 'function:execute', 'function:enterReduceOnly', 'function:utcDayGrossBuyQuoteRaw', 'event:TradeExecuted', 'event:ReducedOnly', 'error:InvalidIntent']) {
      expect(names).toContain(n);
    }
  });
});

describe('client', () => {
  it('defines HSK Chain 177 with the primary RPC and the explorer', () => {
    expect(hskChain.id).toBe(177);
    expect(hskChain.nativeCurrency).toEqual({ name: 'HSK', symbol: 'HSK', decimals: 18 });
    expect(hskChain.rpcUrls.default.http).toEqual([HSK.rpcPrimary]);
    expect(hskChain.blockExplorers.default.url).toBe('https://hashkey.blockscout.com');
  });

  it('builds clients without touching the network, typed as the plain viem clients the adapter takes', () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const pub: PublicClient = makePublicClient('http://127.0.0.1:8546');
    const wallet: WalletClient = makeWalletClient(account, 'http://127.0.0.1:8546');
    expect(pub.chain?.id).toBe(177);
    expect(wallet.account?.address).toBe(account.address);
    expect(wallet.account?.type).toBe('local');
  });

  it('refuses an empty or non-http RPC URL instead of falling back to the default RPC', () => {
    const account = privateKeyToAccount(generatePrivateKey());
    for (const url of ['', 'not a url', 'ftp://127.0.0.1:8546', 'ws://127.0.0.1:8546']) {
      expect(() => makePublicClient(url)).toThrow('RPC_URL_INVALID');
      expect(() => makeWalletClient(account, url)).toThrow('RPC_URL_INVALID');
    }
  });
});

const hash = (byte: string) => `0x${byte.repeat(32)}` as Hex;
const addr = (byte: string) => getAddress(`0x${byte.repeat(20)}`);

describe('pinBlock', () => {
  const blocks = new Map<bigint, { number: bigint; hash: Hex; timestamp: bigint }>(
    [100n, 99n, 98n].map((n) => [n, { number: n, hash: hash(n.toString(16)), timestamp: 1_800_000_000n + n * 2n }]),
  );
  const fake = (calls: unknown[], answer = (n: bigint) => blocks.get(n)!) => ({
    getBlock: async (args?: { blockNumber?: bigint }) => {
      calls.push(args ?? 'latest');
      return answer(args?.blockNumber ?? 100n);
    },
  });

  it('pins the block one behind the head by default', async () => {
    const calls: unknown[] = [];
    expect(await pinBlock(fake(calls) as never)).toEqual({ number: 99n, hash: hash('63'), timestamp: 1_800_000_198n });
    expect(calls).toEqual(['latest', { blockNumber: 99n }]);
  });

  it('takes the head itself with lag 0 and deeper blocks with a larger lag', async () => {
    const calls: unknown[] = [];
    expect((await pinBlock(fake(calls) as never, 0n)).number).toBe(100n);
    expect(calls).toEqual(['latest']);
    expect((await pinBlock(fake([]) as never, 2n)).hash).toBe(hash('62'));
  });

  it('refuses a negative lag, a chain shorter than the lag and a node answering with another block', async () => {
    await expect(pinBlock(fake([]) as never, -1n)).rejects.toThrow('PIN_LAG_INVALID');
    await expect(pinBlock(fake([]) as never, 101n)).rejects.toThrow('PIN_BLOCK_UNAVAILABLE');
    await expect(pinBlock(fake([], () => blocks.get(100n)!) as never)).rejects.toThrow('PIN_BLOCK_UNAVAILABLE');
  });
});

const GUARD = addr('ab');
const OWNER = addr('0a');
const STRATEGY = addr('5a');
const RISK = addr('7e');
const POLICY_HASH = hash('28');
const E18 = 10n ** 18n;
const BLOCK: PinnedBlock = { number: 30_000_000n, hash: hash('cd'), timestamp: 1_800_000_123n };
const DAY = 20_833n; // 1_800_000_123 / 86_400, floored

// Distinct values per field, so a positional mix-up in the tuple mapping cannot go unnoticed.
const POLICY_TUPLE = [
  0, // mode
  1_799_990_000n, // validAfter
  1_800_100_000n, // validUntil
  STRATEGY,
  RISK,
  POLICY_HASH,
  25_000_000n, // maxBuyPerTradeQuoteRaw
  200_000_000n, // maxSessionGrossBuyQuoteRaw
  100_000_000n, // maxUtcDayGrossBuyQuoteRaw
  1_500n * E18, // maxRiskInventoryRaw
  1_400n * E18, // maxSellPerTradeRiskRaw
  60, // minTradeIntervalSec
  100, // maxQuoteSlippageBps
  30, // maxQuoteAgeSec
  45, // maxIntentTtlSec
  1_300n * E18, // exitMaxPerTradeRiskRaw
  10, // exitMinIntervalSec
  1_800_200_000n, // exitValidUntil
] as const;

interface ReadCall {
  address: Address;
  functionName: string;
  args?: readonly unknown[];
  blockNumber?: bigint;
}

function fakeGuardReads(over: { status?: number; mode?: number } = {}) {
  const calls: ReadCall[] = [];
  const events: string[] = [];
  const values: Record<string, unknown> = {
    owner: OWNER,
    status: over.status ?? 1,
    sessionId: 4n,
    policyVersion: 7,
    intentNonce: 12n,
    policy: [over.mode ?? POLICY_TUPLE[0], ...POLICY_TUPLE.slice(1)],
    allocatedQuoteRaw: 75_000_000n,
    allocatedRiskRaw: 2n * E18,
    sessionGrossBuyQuoteRaw: 50_000_000n,
    utcDayGrossBuyQuoteRaw: 20_000_000n,
    lastTradeAt: 1_800_000_000n,
    lastExitAt: 1_799_999_000n,
  };
  const client = {
    readContract: (args: ReadCall) => {
      calls.push(args);
      events.push('start');
      const value =
        args.functionName === 'balanceOf'
          ? args.address === HSK.USDT
            ? 80_000_000n // more than allocated: a donation
            : 3n * E18
          : values[args.functionName];
      return new Promise((resolve) =>
        setTimeout(() => {
          events.push('end');
          resolve(value);
        }, 0),
      );
    },
  };
  return { client, calls, events };
}

describe('readGuardAt', () => {
  it('maps every read, all pinned to the block and started in parallel', async () => {
    const { client, calls, events } = fakeGuardReads();
    const g = await readGuardAt(client as never, GUARD, BLOCK);
    expect(g).toEqual({
      address: GUARD,
      block: BLOCK,
      owner: OWNER,
      status: 'ACTIVE',
      sessionId: 4n,
      policyVersion: 7,
      intentNonce: 12n,
      policy: {
        mode: 'BOUNDED_EXECUTION',
        validAfter: 1_799_990_000n,
        validUntil: 1_800_100_000n,
        strategySigner: STRATEGY,
        riskSigner: RISK,
        strategyPolicyHash: POLICY_HASH,
        maxBuyPerTradeQuoteRaw: 25_000_000n,
        maxSessionGrossBuyQuoteRaw: 200_000_000n,
        maxUtcDayGrossBuyQuoteRaw: 100_000_000n,
        maxRiskInventoryRaw: 1_500n * E18,
        maxSellPerTradeRiskRaw: 1_400n * E18,
        minTradeIntervalSec: 60,
        maxQuoteSlippageBps: 100,
        maxQuoteAgeSec: 30,
        maxIntentTtlSec: 45,
        exitMaxPerTradeRiskRaw: 1_300n * E18,
        exitMinIntervalSec: 10,
        exitValidUntil: 1_800_200_000n,
      },
      quoteBalanceRaw: 80_000_000n,
      riskBalanceRaw: 3n * E18,
      allocatedQuoteRaw: 75_000_000n,
      allocatedRiskRaw: 2n * E18,
      sessionGrossBuyQuoteRaw: 50_000_000n,
      dayGrossBuyQuoteRaw: 20_000_000n,
      lastTradeAt: 1_800_000_000n,
      lastExitAt: 1_799_999_000n,
    });
    expect(calls).toHaveLength(14);
    expect(calls.every((c) => c.blockNumber === BLOCK.number)).toBe(true);
    expect(events.slice(0, 14).every((e) => e === 'start')).toBe(true);
    expect(calls.find((c) => c.functionName === 'utcDayGrossBuyQuoteRaw')?.args).toEqual([DAY]);
    const balanceCalls = calls.filter((c) => c.functionName === 'balanceOf');
    expect(balanceCalls.map((c) => c.address).sort()).toEqual([HSK.USDT, HSK.WHSK].sort());
    expect(balanceCalls.every((c) => c.args?.[0] === GUARD)).toBe(true);
    expect(calls.filter((c) => c.functionName !== 'balanceOf').every((c) => c.address === GUARD)).toBe(true);
  });

  it.each([
    [0, 'PAUSED'],
    [1, 'ACTIVE'],
    [2, 'REDUCE_ONLY'],
    [3, 'EXPIRED'],
  ] as const)('maps status %i to %s', async (status, name) => {
    expect((await readGuardAt(fakeGuardReads({ status }).client as never, GUARD, BLOCK)).status).toBe(name);
  });

  it('refuses enum values the contract does not define', async () => {
    await expect(readGuardAt(fakeGuardReads({ status: 4 }).client as never, GUARD, BLOCK)).rejects.toThrow('GUARD_STATUS_UNKNOWN');
    await expect(readGuardAt(fakeGuardReads({ mode: 2 }).client as never, GUARD, BLOCK)).rejects.toThrow('GUARD_MODE_UNKNOWN');
    expect((await readGuardAt(fakeGuardReads({ mode: 1 }).client as never, GUARD, BLOCK)).policy.mode).toBe('ORACLE_GUARDED');
  });

  it('refuses the zero address and the paper placeholder without reading anything', async () => {
    const { client, calls } = fakeGuardReads();
    await expect(readGuardAt(client as never, '0x0000000000000000000000000000000000000000', BLOCK)).rejects.toThrow('GUARD_UNDEPLOYED');
    await expect(readGuardAt(client as never, PAPER_GUARD, BLOCK)).rejects.toThrow('GUARD_IS_PAPER');
    expect(calls).toHaveLength(0);
    expect(assertLiveGuard(GUARD.toLowerCase() as Address)).toBe(GUARD);
  });
});

const STRATEGY_POLICY: StrategyPolicy = {
  targetRiskWeightBps: 5000,
  rebalanceBandBps: 500,
  stopDrawdownBps: 150,
  minimumTradeQuoteRaw: '5000000',
  maxExecutionCostQuoteRaw: '1000000',
  riskEnabled: true,
};

async function state(over: Partial<GuardState> = {}): Promise<GuardState> {
  return { ...(await readGuardAt(fakeGuardReads().client as never, GUARD, BLOCK)), ...over };
}

describe('toSessionPolicy', () => {
  it('maps the on-chain policy to the shared shape with decimal strings', async () => {
    const p = toSessionPolicy(await state());
    expect(p).toEqual({
      version: '7',
      mode: 'BOUNDED_EXECUTION',
      status: 'ACTIVE',
      maxBuyPerTradeQuoteRaw: '25000000',
      maxSessionGrossBuyQuoteRaw: '200000000',
      maxUtcDayGrossBuyQuoteRaw: '100000000',
      maxRiskInventoryRaw: '1500000000000000000000',
      maxSellPerTradeRiskRaw: '1400000000000000000000',
      exitMaxPerTradeRiskRaw: '1300000000000000000000',
      minTradeIntervalSec: 60,
      exitMinIntervalSec: 10,
      maxQuoteSlippageBps: 100,
      maxQuoteAgeSec: 30,
      maxIntentTtlSec: 45,
      validAfter: 1_799_990_000,
      validUntil: 1_800_100_000,
      exitValidUntil: 1_800_200_000,
    });
    expect(() => validatePolicies(p, STRATEGY_POLICY)).not.toThrow();
  });

  it('maps a never-started guard (PAUSED, session 0) to CLOSED and keeps a paused session PAUSED', async () => {
    expect(toSessionPolicy(await state({ status: 'PAUSED', sessionId: 0n })).status).toBe('CLOSED');
    expect(toSessionPolicy(await state({ status: 'PAUSED', sessionId: 4n })).status).toBe('PAUSED');
    expect(toSessionPolicy(await state({ status: 'REDUCE_ONLY' })).status).toBe('REDUCE_ONLY');
  });

  it('clamps a far-future uint64 bound to the largest safe integer instead of losing precision', async () => {
    const g = await state();
    const p = toSessionPolicy({ ...g, policy: { ...g.policy, exitValidUntil: (1n << 64n) - 1n } });
    expect(p.exitValidUntil).toBe(Number.MAX_SAFE_INTEGER);
    expect(Number.isSafeInteger(p.exitValidUntil)).toBe(true);
  });
});

describe('toSnapshot', () => {
  const opts = { now: 1_800_000_200, observedAt: 1_800_000_190, indicativeRiskValueQuoteRaw: 160_000n };

  it('uses the allocations as balances, not balanceOf, and binds the strategy policy hash', async () => {
    const s = toSnapshot(await state(), opts);
    const { hash: h, ...rest } = s;
    expect(rest).toEqual({
      policyHash: POLICY_HASH,
      now: 1_800_000_200,
      observedAt: 1_800_000_190,
      quoteBalanceRaw: '75000000',
      riskBalanceRaw: '2000000000000000000',
      indicativeRiskValueQuoteRaw: '160000',
      sessionGrossBuyRaw: '50000000',
      dayGrossBuyRaw: '20000000',
      lastTradeAt: 1_800_000_000,
      lastExitAt: 1_799_999_000,
    });
    expect(h).toBe(keccak256(toBytes(canonicalize(rest)!)));
  });

  it('hashes deterministically: same inputs give the same hash, any field change a different one', async () => {
    const g = await state();
    expect(toSnapshot(g, opts).hash).toBe(toSnapshot(await state(), { ...opts }).hash);
    const base = toSnapshot(g, opts).hash;
    expect(toSnapshot(g, { ...opts, now: opts.now + 1 }).hash).not.toBe(base);
    expect(toSnapshot({ ...g, allocatedQuoteRaw: g.allocatedQuoteRaw - 1n }, opts).hash).not.toBe(base);
    expect(toSnapshot({ ...g, policy: { ...g.policy, strategyPolicyHash: hash('29') } }, opts).hash).not.toBe(base);
    // balanceOf is not part of the snapshot: a donation does not change it.
    expect(toSnapshot({ ...g, quoteBalanceRaw: g.quoteBalanceRaw + 1n }, opts).hash).toBe(base);
  });

  it('refuses unusable times and a negative value', async () => {
    const g = await state();
    for (const now of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => toSnapshot(g, { ...opts, now })).toThrow('SNAPSHOT_TIME_INVALID');
    }
    expect(() => toSnapshot(g, { ...opts, observedAt: -5 })).toThrow('SNAPSHOT_TIME_INVALID');
    expect(() => toSnapshot(g, { ...opts, indicativeRiskValueQuoteRaw: -1n })).toThrow('SNAPSHOT_VALUE_INVALID');
  });

  it('feeds the strategy exit path: a REDUCE_ONLY guard yields a SELL of the allocated WHSK', async () => {
    const g = await state({ status: 'REDUCE_ONLY' });
    const quote = async (direction: 'BUY' | 'SELL', amount: bigint) => (direction === 'SELL' ? (amount * 80n) / 10n ** 15n : 0n);
    const c = await buildCandidate(toSnapshot(g, opts), toSessionPolicy(g), STRATEGY_POLICY, quote, true);
    expect(c?.direction).toBe('SELL');
    expect(c?.amountInRaw).toBe((2n * E18).toString());
    expect(c?.kind).toBe('DETERMINISTIC_EXIT');
  });
});

describe.skipIf(!process.env.BASIS_ANVIL_URL)('on the local fork (BASIS_ANVIL_URL)', () => {
  it('pins a block and reads the pool through makePublicClient', async () => {
    const client = makePublicClient(process.env.BASIS_ANVIL_URL!);
    expect(await client.getChainId()).toBe(177);
    const block = await pinBlock(client);
    const again = await client.getBlock({ blockNumber: block.number });
    expect(again.hash).toBe(block.hash);
    const pool = await readPool(client, block.number);
    expect(pool.liquidity > 0n).toBe(true);
    expect(pool.priceWad > 0n).toBe(true);
  });
});
