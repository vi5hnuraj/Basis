import { describe, expect, it } from 'vitest';
import { erc20Abi, getAddress, keccak256, toBytes, type Address, type Hex } from 'viem';
import { loadConfig, strategyPolicyHash, type AgentConfig } from '../../apps/agent/src/config.js';
import {
  applyVirtualFill,
  baseLimits,
  exitStrategyPolicy,
  newVirtualSession,
  readSessionView,
  withVirtualStatus,
  type SessionView,
} from '../../apps/agent/src/session-view.js';
import type { VirtualSession } from '../../apps/agent/src/state.js';
import { PAPER_GUARD } from '../../packages/chain/src/intent.js';
import { HSK } from '../../packages/chain/src/pool.js';
import { canonicalJson } from '../../packages/evidence/src/index.js';
import { validatePolicies } from '../../packages/shared/src/index.js';
import { assessRisk, buildCandidate } from '../../packages/strategy/src/index.js';

const NOW = 1_796_088_000; // a UTC day starts at a multiple of 86400: 1796083200 is 20,788 days in
const DAY0 = Math.floor(NOW / 86_400);
const cfg: AgentConfig = loadConfig(null, { BASIS_MODE: 'PAPER_VIRTUAL', BASIS_DATA_DIR: 'data/test-session-view' });
const policy = cfg.paperVirtual.policy;
const block = { number: 30_870_512n, hash: `0x${'ab'.repeat(32)}` as Hex, timestamp: BigInt(NOW - 2) };

describe('newVirtualSession', () => {
  it('starts from the configured balances with a 6 h session and a 24 h exit window', () => {
    const v = newVirtualSession(cfg, NOW);
    expect(v).toEqual({
      sessionId: '0',
      policyVersion: 1,
      status: 'ACTIVE',
      quoteRaw: '75000000',
      riskRaw: '0',
      sessionGrossBuyRaw: '0',
      dayGrossBuyRaw: '0',
      dayIndex: DAY0,
      lastTradeAt: 0,
      lastExitAt: 0,
      intentNonce: '0',
      validAfter: NOW,
      validUntil: NOW + 6 * 3600,
      exitValidUntil: NOW + 6 * 3600 + 86_400,
    });
  });
});

describe('applyVirtualFill', () => {
  const fresh = () => newVirtualSession(cfg, NOW);
  const buy = (amountInRaw: bigint, amountOutRaw: bigint, atSec: number) => ({ direction: 'BUY' as const, amountInRaw, amountOutRaw, atSec, exit: false });
  const sell = (amountInRaw: bigint, amountOutRaw: bigint, atSec: number, exit = false) => ({ direction: 'SELL' as const, amountInRaw, amountOutRaw, atSec, exit });
  const WHSK = 10n ** 18n;

  it('a BUY moves balances, grows both gross counters, stamps lastTradeAt and advances the nonce', () => {
    const v = applyVirtualFill(fresh(), buy(25_000_000n, 300n * WHSK, NOW + 10), policy);
    expect(v).toMatchObject({ quoteRaw: '50000000', riskRaw: (300n * WHSK).toString(), sessionGrossBuyRaw: '25000000', dayGrossBuyRaw: '25000000', lastTradeAt: NOW + 10, lastExitAt: 0, intentNonce: '1', status: 'ACTIVE' });
  });
  it('does not mutate its input', () => {
    const v = fresh();
    const copy = JSON.stringify(v);
    applyVirtualFill(v, buy(1_000_000n, WHSK, NOW), policy);
    expect(JSON.stringify(v)).toBe(copy);
  });
  it('a SELL returns quote and spends WHSK without touching the buy budgets', () => {
    const a = applyVirtualFill(fresh(), buy(25_000_000n, 300n * WHSK, NOW), policy);
    const b = applyVirtualFill(a, sell(100n * WHSK, 8_000_000n, NOW + 100), policy);
    expect(b).toMatchObject({ quoteRaw: '58000000', riskRaw: (200n * WHSK).toString(), sessionGrossBuyRaw: '25000000', lastTradeAt: NOW + 100, intentNonce: '2' });
  });

  it('refuses a non-positive amount', () => {
    expect(() => applyVirtualFill(fresh(), buy(0n, 1n, NOW), policy)).toThrow('VIRTUAL_AMOUNT_INVALID');
    expect(() => applyVirtualFill(fresh(), buy(1n, 0n, NOW), policy)).toThrow('VIRTUAL_AMOUNT_INVALID');
  });
  it('refuses a BUY above the per-trade cap', () => {
    expect(() => applyVirtualFill(fresh(), buy(25_000_001n, WHSK, NOW), policy)).toThrow('VIRTUAL_TRADE_CAP');
  });
  it('refuses a BUY above the session budget', () => {
    let v = fresh();
    v = { ...v, quoteRaw: '900000000', sessionGrossBuyRaw: '180000000', dayGrossBuyRaw: '0' };
    expect(() => applyVirtualFill(v, buy(25_000_000n, WHSK, NOW), policy)).toThrow('VIRTUAL_SESSION_CAP');
    expect(applyVirtualFill(v, buy(20_000_000n, WHSK, NOW), policy).sessionGrossBuyRaw).toBe('200000000');
  });
  it('refuses a BUY above the UTC-day budget', () => {
    const v = { ...fresh(), quoteRaw: '900000000', dayGrossBuyRaw: '90000000' };
    expect(() => applyVirtualFill(v, buy(11_000_000n, WHSK, NOW), policy)).toThrow('VIRTUAL_DAY_CAP');
    expect(applyVirtualFill(v, buy(10_000_000n, WHSK, NOW), policy).dayGrossBuyRaw).toBe('100000000');
  });
  it('rolls the day budget at UTC midnight', () => {
    const v = { ...fresh(), quoteRaw: '900000000', dayGrossBuyRaw: '100000000', validUntil: NOW + 3 * 86_400, exitValidUntil: NOW + 4 * 86_400 };
    expect(() => applyVirtualFill(v, buy(1n, 1n, NOW), policy)).toThrow('VIRTUAL_DAY_CAP');
    const next = applyVirtualFill(v, buy(10_000_000n, WHSK, (DAY0 + 1) * 86_400), policy);
    expect(next.dayIndex).toBe(DAY0 + 1);
    expect(next.dayGrossBuyRaw).toBe('10000000');
    expect(next.sessionGrossBuyRaw).toBe('10000000');
    expect(() => applyVirtualFill(next, buy(1n, 1n, NOW), policy)).toThrow('VIRTUAL_TIME_BACKWARDS');
  });
  it('refuses a BUY the balance cannot cover', () => {
    const v = { ...fresh(), quoteRaw: '1000000' };
    expect(() => applyVirtualFill(v, buy(2_000_000n, WHSK, NOW), policy)).toThrow('VIRTUAL_INSUFFICIENT_BALANCE');
  });
  it('refuses a BUY that would push inventory over its cap', () => {
    const v = { ...fresh(), riskRaw: (1_400n * WHSK).toString() };
    expect(() => applyVirtualFill(v, buy(10_000_000n, 101n * WHSK, NOW), policy)).toThrow('VIRTUAL_INVENTORY_CAP');
    expect(applyVirtualFill(v, buy(10_000_000n, 100n * WHSK, NOW), policy).riskRaw).toBe((1_500n * WHSK).toString());
  });
  it('refuses a SELL above the balance or the per-trade cap', () => {
    const v = { ...fresh(), riskRaw: (2_000n * WHSK).toString() };
    expect(() => applyVirtualFill(v, sell(1_501n * WHSK, 1n, NOW), policy)).toThrow('VIRTUAL_SELL_CAP');
    expect(() => applyVirtualFill(fresh(), sell(1n, 1n, NOW), policy)).toThrow('VIRTUAL_INSUFFICIENT_BALANCE');
  });
  it('refuses trading while paused, before the session opens, and after it ends', () => {
    expect(() => applyVirtualFill(withVirtualStatus(fresh(), 'PAUSED'), buy(1n, 1n, NOW), policy)).toThrow('VIRTUAL_NOT_ACTIVE');
    expect(() => applyVirtualFill(fresh(), buy(1n, 1n, NOW - 1), policy)).toThrow('VIRTUAL_NOT_ACTIVE');
    expect(() => applyVirtualFill(fresh(), buy(1n, 1n, NOW + 6 * 3600 + 1), policy)).toThrow('VIRTUAL_NOT_ACTIVE');
  });

  it('enforces the cooldown for BUY and SELL, from the first trade on', () => {
    const a = applyVirtualFill(fresh(), buy(1_000_000n, WHSK, NOW), policy);
    expect(() => applyVirtualFill(a, buy(1_000_000n, WHSK, NOW + 59), policy)).toThrow('VIRTUAL_COOLDOWN');
    expect(() => applyVirtualFill(a, sell(WHSK / 2n, 1n, NOW + 30), policy)).toThrow('VIRTUAL_COOLDOWN');
    expect(applyVirtualFill(a, buy(1_000_000n, WHSK, NOW + 60), policy).intentNonce).toBe('2');
    // lastTradeAt 0 means no trade yet: no cooldown
    expect(applyVirtualFill(fresh(), buy(1_000_000n, WHSK, NOW), policy).lastTradeAt).toBe(NOW);
  });
  it('an exit does not hit the trade cooldown', () => {
    const v = { ...withVirtualStatus(fresh(), 'REDUCE_ONLY'), riskRaw: WHSK.toString(), lastTradeAt: NOW };
    expect(applyVirtualFill(v, sell(WHSK, 1n, NOW + 1, true), policy).riskRaw).toBe('0');
  });

  describe('exits', () => {
    const held = () => ({ ...withVirtualStatus(fresh(), 'REDUCE_ONLY'), riskRaw: (2_000n * WHSK).toString() });
    it('are allowed in REDUCE_ONLY under the exit cap, stamp lastExitAt, and ignore the normal sell cap', () => {
      const v = applyVirtualFill(held(), sell(1_500n * WHSK, 100_000_000n, NOW + 5, true), policy);
      expect(v).toMatchObject({ riskRaw: (500n * WHSK).toString(), quoteRaw: '175000000', lastExitAt: NOW + 5, lastTradeAt: 0 });
    });
    it('are allowed after validUntil in an ACTIVE session and in EXPIRED until the exit window closes', () => {
      const late = { ...fresh(), riskRaw: WHSK.toString() };
      expect(applyVirtualFill(late, sell(WHSK, 1n, NOW + 6 * 3600 + 1, true), policy).riskRaw).toBe('0');
      const expired = { ...withVirtualStatus(late, 'EXPIRED') };
      expect(applyVirtualFill(expired, sell(WHSK, 1n, NOW + 7 * 3600, true), policy).riskRaw).toBe('0');
      expect(() => applyVirtualFill(expired, sell(WHSK, 1n, expired.exitValidUntil + 1, true), policy)).toThrow('VIRTUAL_EXIT_WINDOW');
    });
    it('refuse above the exit cap, inside the interval, and above the balance', () => {
      expect(() => applyVirtualFill(held(), sell(1_501n * WHSK, 1n, NOW, true), policy)).toThrow('VIRTUAL_EXIT_CAP');
      const once = applyVirtualFill(held(), sell(WHSK, 1n, NOW + 100, true), policy);
      expect(() => applyVirtualFill(once, sell(WHSK, 1n, NOW + 105, true), policy)).toThrow('VIRTUAL_EXIT_INTERVAL');
      expect(applyVirtualFill(once, sell(WHSK, 1n, NOW + 110, true), policy).intentNonce).toBe('2');
      expect(() => applyVirtualFill(withVirtualStatus(fresh(), 'REDUCE_ONLY'), sell(WHSK, 1n, NOW, true), policy)).toThrow('VIRTUAL_INSUFFICIENT_BALANCE');
    });
    it('are refused while the session is ACTIVE, and a BUY is refused in REDUCE_ONLY', () => {
      expect(() => applyVirtualFill({ ...fresh(), riskRaw: WHSK.toString() }, sell(WHSK, 1n, NOW, true), policy)).toThrow('VIRTUAL_EXIT_NOT_ALLOWED');
      expect(() => applyVirtualFill(held(), { direction: 'BUY', amountInRaw: 1n, amountOutRaw: 1n, atSec: NOW, exit: true }, policy)).toThrow('VIRTUAL_EXIT_NOT_ALLOWED');
      expect(() => applyVirtualFill(held(), buy(1n, 1n, NOW), policy)).toThrow('VIRTUAL_NOT_ACTIVE');
    });
  });
});

describe('readSessionView, PAPER_VIRTUAL', () => {
  const read = (v: VirtualSession | null, nowSec = NOW) =>
    readSessionView({ cfg, client: { readContract: async () => { throw Error('no chain in PAPER_VIRTUAL'); } } as never, block, nowSec, virtual: v, indicativeRiskValueQuoteRaw: 7n });

  it('builds the guard-shaped view from the virtual session', async () => {
    const v = applyVirtualFill(newVirtualSession(cfg, NOW), { direction: 'BUY', amountInRaw: 25_000_000n, amountOutRaw: 300n * 10n ** 18n, atSec: NOW + 1, exit: false }, policy);
    const view = await read(v);
    expect(view).toMatchObject({ mode: 'PAPER_VIRTUAL', guard: PAPER_GUARD, sessionId: 0n, policyVersion: 1, intentNonce: 1n, strategySigner: null, riskSigner: null, strategyPolicyHash: strategyPolicyHash(cfg), block });
    expect(view.policy).toMatchObject({ version: '1', mode: 'BOUNDED_EXECUTION', status: 'ACTIVE', maxBuyPerTradeQuoteRaw: '25000000', validAfter: NOW, validUntil: v.validUntil, exitValidUntil: v.exitValidUntil });
    expect(view.snapshot).toMatchObject({
      policyHash: strategyPolicyHash(cfg),
      now: NOW,
      observedAt: NOW - 2,
      quoteBalanceRaw: '50000000',
      riskBalanceRaw: (300n * 10n ** 18n).toString(),
      indicativeRiskValueQuoteRaw: '7',
      sessionGrossBuyRaw: '25000000',
      dayGrossBuyRaw: '25000000',
      lastTradeAt: NOW + 1,
      lastExitAt: 0,
    });
    expect(view.limits).toMatchObject({ source: 'VIRTUAL', policyVersion: '1', status: 'ACTIVE', sessionGrossBuyQuoteRaw: '25000000', dayGrossBuyQuoteRaw: '25000000', validUntil: v.validUntil, maxQuoteSlippageBps: 100 });
    expect(view.limits).not.toHaveProperty('base');
  });
  it('the snapshot hash is the canonical-JSON keccak of the other fields', async () => {
    const { snapshot } = await read(newVirtualSession(cfg, NOW));
    const { hash, ...body } = snapshot;
    expect(hash).toBe(keccak256(toBytes(canonicalJson(body))));
  });
  it('a stale day index reads as a zero day budget', async () => {
    const v = { ...newVirtualSession(cfg, NOW), dayGrossBuyRaw: '90000000', sessionGrossBuyRaw: '90000000' };
    const view = await read(v, (DAY0 + 1) * 86_400 + 5);
    expect(view.snapshot.dayGrossBuyRaw).toBe('0');
    expect(view.snapshot.sessionGrossBuyRaw).toBe('90000000');
    expect(view.limits.dayGrossBuyQuoteRaw).toBe('0');
  });
  it('a REDUCE_ONLY session maps to the policy status', async () => {
    const view = await read(withVirtualStatus(newVirtualSession(cfg, NOW), 'REDUCE_ONLY'));
    expect(view.policy.status).toBe('REDUCE_ONLY');
    expect(view.limits.status).toBe('REDUCE_ONLY');
  });
  it('reads an ACTIVE session past validUntil as EXPIRED, like the guard status()', async () => {
    const v = newVirtualSession(cfg, NOW);
    const at = await read(v, v.validUntil);
    expect(at.policy.status).toBe('ACTIVE');
    const past = await read(v, v.validUntil + 1);
    expect(past.policy.status).toBe('EXPIRED');
    expect(past.limits.status).toBe('EXPIRED');
    expect((await read(withVirtualStatus(v, 'PAUSED'), v.validUntil + 1)).policy.status).toBe('PAUSED');
  });
  it('needs a session', async () => {
    await expect(read(null)).rejects.toThrow('VIRTUAL_SESSION_MISSING');
  });
});

describe('readSessionView, on-chain modes', () => {
  const GUARD = '0x00000000000000000000000000000000000000aa' as Address;
  const STRAT = '0x1111111111111111111111111111111111111111' as Address;
  const RISK = '0x2222222222222222222222222222222222222222' as Address;
  const onchain: AgentConfig = { ...cfg, mode: 'PAPER_ONCHAIN', guard: GUARD };

  /** A fake guard: answers every readContract readGuardAt makes. */
  function fakeClient(policyHash: Hex, over: Record<string, unknown> = {}) {
    const values: Record<string, unknown> = {
      owner: '0x3333333333333333333333333333333333333333',
      status: 1,
      sessionId: 5n,
      policyVersion: 2,
      intentNonce: 9n,
      allocatedQuoteRaw: 60_000_000n,
      allocatedRiskRaw: 123n * 10n ** 18n,
      sessionGrossBuyQuoteRaw: 40_000_000n,
      utcDayGrossBuyQuoteRaw: 15_000_000n,
      lastTradeAt: BigInt(NOW - 300),
      lastExitAt: 0n,
      policy: [0, BigInt(NOW - 100), BigInt(NOW + 7200), STRAT, RISK, policyHash, 25_000_000n, 200_000_000n, 100_000_000n, 1_500n * 10n ** 18n, 1_500n * 10n ** 18n, 60, 100, 30, 60, 1_500n * 10n ** 18n, 10, BigInt(NOW + 90_000)],
      ...over,
    };
    const calls: Array<{ fn: string; blockNumber?: bigint; args?: readonly unknown[] }> = [];
    return {
      calls,
      readContract: async (a: { functionName: string; abi: unknown; blockNumber?: bigint; args?: readonly unknown[] }) => {
        calls.push({ fn: a.functionName, blockNumber: a.blockNumber, args: a.args });
        if (a.abi === erc20Abi) return 1n;
        if (!(a.functionName in values)) throw Error(`unexpected read ${a.functionName}`);
        return values[a.functionName];
      },
    };
  }
  const args = (client: ReturnType<typeof fakeClient>) => ({ cfg: onchain, client: client as never, block, nowSec: NOW, virtual: null, indicativeRiskValueQuoteRaw: 5n });

  it('reads the guard at the pinned block and returns the guard-shaped view', async () => {
    const client = fakeClient(strategyPolicyHash(cfg));
    const view: SessionView = await readSessionView(args(client));
    expect(client.calls.every((c) => c.blockNumber === block.number)).toBe(true);
    expect(view).toMatchObject({ mode: 'PAPER_ONCHAIN', guard: getAddress(GUARD), sessionId: 5n, policyVersion: 2, intentNonce: 9n, strategySigner: STRAT, riskSigner: RISK, strategyPolicyHash: strategyPolicyHash(cfg) });
    expect(view.policy).toMatchObject({ version: '2', status: 'ACTIVE', mode: 'BOUNDED_EXECUTION', maxBuyPerTradeQuoteRaw: '25000000', validUntil: NOW + 7200 });
    // the snapshot's balances are the guard's allocations, not balanceOf
    expect(view.snapshot).toMatchObject({ quoteBalanceRaw: '60000000', riskBalanceRaw: (123n * 10n ** 18n).toString(), sessionGrossBuyRaw: '40000000', dayGrossBuyRaw: '15000000', now: NOW, observedAt: NOW - 2, indicativeRiskValueQuoteRaw: '5', lastTradeAt: NOW - 300 });
    expect(view.snapshot.policyHash).toBe(strategyPolicyHash(cfg));
    expect(view.limits).toMatchObject({ source: 'ONCHAIN', policyVersion: '2', status: 'ACTIVE', sessionGrossBuyQuoteRaw: '40000000', dayGrossBuyQuoteRaw: '15000000' });
  });
  it('refuses a policy-hash mismatch', async () => {
    const client = fakeClient(`0x${'cd'.repeat(32)}`);
    await expect(readSessionView(args(client))).rejects.toThrow('GUARD_POLICY_HASH_MISMATCH');
  });
  it('maps a paused guard with no session to CLOSED', async () => {
    const client = fakeClient(strategyPolicyHash(cfg), { status: 0, sessionId: 0n });
    const view = await readSessionView(args(client));
    expect(view.policy.status).toBe('CLOSED');
  });
  it('needs a guard address', async () => {
    const client = fakeClient(strategyPolicyHash(cfg));
    await expect(readSessionView({ ...args(client), cfg: { ...onchain, guard: null } })).rejects.toThrow('GUARD_ADDRESS_MISSING');
  });
  it('the guard address in the view is the configured one, not PAPER_GUARD', async () => {
    const view = await readSessionView(args(fakeClient(strategyPolicyHash(cfg))));
    expect(view.guard).not.toBe(PAPER_GUARD);
    expect(HSK.pool).not.toBe(view.guard);
  });
});

describe('baseLimits', () => {
  it('follows the documented mapping and caps the trade size at the policy', async () => {
    const view = await readSessionView({ cfg, client: {} as never, block, nowSec: NOW, virtual: newVirtualSession(cfg, NOW), indicativeRiskValueQuoteRaw: 0n });
    expect(baseLimits(cfg, view)).toEqual({
      tradeSizeQuoteRaw: '25000000',
      minNetEdgeBps: cfg.gap.minNetEdgeBps,
      cooldownSec: 60,
      inventoryCapRaw: '1500000000000000000000',
      stopLossBps: cfg.stop.drawdownBps,
      buysEnabled: true,
      paused: false,
    });
    const big: AgentConfig = { ...cfg, gap: { ...cfg.gap, targetTradeQuoteRaw: '90000000', riskEnabled: false } };
    expect(baseLimits(big, view)).toMatchObject({ tradeSizeQuoteRaw: '25000000', buysEnabled: false });
    const small: AgentConfig = { ...cfg, gap: { ...cfg.gap, targetTradeQuoteRaw: '5000000' } };
    expect(baseLimits(small, view).tradeSizeQuoteRaw).toBe('5000000');
  });
});

describe('exitStrategyPolicy', () => {
  it('passes validatePolicies against the virtual session policy', async () => {
    const view = await readSessionView({ cfg, client: {} as never, block, nowSec: NOW, virtual: newVirtualSession(cfg, NOW), indicativeRiskValueQuoteRaw: 0n });
    expect(() => validatePolicies(view.policy, exitStrategyPolicy())).not.toThrow();
  });
  it('drives buildCandidate(exit) and assessRisk for a REDUCE_ONLY exit', async () => {
    const WHSK = 10n ** 18n;
    const v = { ...withVirtualStatus(newVirtualSession(cfg, NOW), 'REDUCE_ONLY'), riskRaw: (2_000n * WHSK).toString() };
    const view = await readSessionView({ cfg, client: {} as never, block, nowSec: NOW, virtual: v, indicativeRiskValueQuoteRaw: 0n });
    const quote = async (_d: 'BUY' | 'SELL', amount: bigint) => amount / 10_000_000_000_000n; // a flat price: 1 WHSK = 0.1 USDT
    const c = await buildCandidate(view.snapshot, view.policy, exitStrategyPolicy(), quote, true);
    expect(c).toMatchObject({ direction: 'SELL', kind: 'DETERMINISTIC_EXIT', amountInRaw: (1_500n * WHSK).toString() });
    const risk = await assessRisk(c!, view.snapshot, view.policy, exitStrategyPolicy(), quote);
    expect(risk.allowed).toBe(true);
  });
});
