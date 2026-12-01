import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeFunctionData, keccak256, parseTransaction, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { loadConfig, strategyPolicyHash, type AgentConfig } from '../../apps/agent/src/config.js';
import {
  DROP_STRIKES,
  KeeperTickError,
  emptyRiskPersist,
  keeperStateFrom,
  keeperTick,
  readRiskFile,
  stopThresholdBps,
  updateRiskFile,
  updateRiskPersist,
  type KeeperDeps,
  type KeeperState,
} from '../../apps/agent/src/keeper.js';
import { readJson, riskPersistSchema } from '../../apps/agent/src/state.js';
import { reasonCode } from '../../packages/chain/src/execute.js';
import { guardAbi } from '../../packages/chain/src/guard.js';
import { recordHash, type AgentEvent } from '../../packages/evidence/src/index.js';
import type { Overlay } from '../../packages/shared/src/live.js';
import { ANCHOR, E18, FakeChain, GUARD, NOW_MS, guardValues, tempJournal, wad, type TempDir } from './risk-fakes.js';

const paperCfg: AgentConfig = loadConfig(null, { BASIS_MODE: 'PAPER_VIRTUAL' });
const account = privateKeyToAccount(generatePrivateKey());
const TICK_MS = 15_000;

let t: TempDir;
beforeEach(async () => {
  t = await tempJournal();
});
afterEach(async () => {
  await t.cleanup();
});

/**
 * A guard with 50 USDT and 300 WHSK allocated in session 3 (policy version 2). The pool pays 0.08 USDT per WHSK, so
 * equity is 74 USDT. tx.timeoutMs 0 makes waitMined look once, so a tick never sleeps.
 */
function setup(mode: AgentConfig['mode'], o: { killed?: boolean; overlay?: Overlay | null; tx?: Partial<AgentConfig['tx']> } = {}) {
  const cfg: AgentConfig = {
    ...paperCfg,
    mode,
    guard: mode === 'PAPER_VIRTUAL' ? null : GUARD,
    anchor: mode === 'LIVE' ? ANCHOR : null,
    dataDir: t.dir,
    tx: { ...paperCfg.tx, timeoutMs: 0, ...o.tx },
  };
  const chain = new FakeChain();
  chain.guard = guardValues({ riskSigner: account.address, policyHash: strategyPolicyHash(cfg), allocatedQuoteRaw: 50_000_000n, allocatedRiskRaw: 300n * E18 });
  chain.sellPriceWad = wad('0.08');
  const clock = { ms: NOW_MS };
  const files = { killed: o.killed ?? false, overlay: o.overlay ?? null };
  const deps: KeeperDeps = {
    cfg,
    account,
    client: chain.client(),
    broadcast: [chain.client(), chain.client()],
    files: { killed: async () => files.killed, readOverlay: async () => files.overlay },
    nowMs: () => clock.ms,
    journal: t.journal,
  };
  /** Moves the clock one keeper interval (optionally with a new pool price) and runs a tick. */
  const tick = async (s: KeeperState, sellPrice?: string) => {
    if (sellPrice !== undefined) chain.sellPriceWad = wad(sellPrice);
    clock.ms += TICK_MS;
    return keeperTick(deps, s);
  };
  return { cfg, chain, clock, files, deps, tick };
}

const fresh = (): KeeperState => keeperStateFrom(emptyRiskPersist());
const events = () => (t.journal.tail(100) as AgentEvent[]).reverse();
const riskPath = () => join(t.dir, 'risk.json');
const riskFile = () => readRiskFile(riskPath());
const ov = (policyVersion: string, stopLossBps: number): Overlay => ({ policyVersion, preset: null, stopLossBps, updatedAtMs: NOW_MS, source: 'console' });
/** The enterReduceOnly arguments a raw transaction carries. */
const reduceOnlyArgs = (raw: Hex) => decodeFunctionData({ abi: guardAbi, data: parseTransaction(raw).data! }).args;

describe('keeperTick: valuation and triggers', () => {
  it('does nothing in PAPER_VIRTUAL: the strategy owns the virtual stop', async () => {
    const { chain, deps } = setup('PAPER_VIRTUAL', { killed: true });
    const s = fresh();
    expect(await keeperTick(deps, s)).toBe(s);
    expect(chain.reads).toEqual([]);
    expect(events()).toEqual([]);
  });

  it('fixes the start equity at the first valuation of a session, persists it, and starts again for a new session', async () => {
    const { chain, tick, deps } = setup('PAPER_ONCHAIN');
    let s = await keeperTick(deps, fresh());
    expect(s).toMatchObject({ sessionId: '3', startEquityQuoteRaw: 74_000_000n, breaches: 0, lastValuationAtMs: NOW_MS, reduceOnlySentAtMs: null, pending: null });
    expect(await riskFile()).toMatchObject({ sessionId: '3', startEquityQuoteRaw: '74000000', breaches: 0, lastValuationAtMs: NOW_MS });

    s = await tick(s, '0.0790'); // 73.7 USDT: 40 bps down
    expect(s.startEquityQuoteRaw).toBe(74_000_000n);
    expect(s.lastValuationAtMs).toBe(NOW_MS + TICK_MS);

    chain.guard!.sessionId = 4n;
    s = await tick(s);
    expect(s).toMatchObject({ sessionId: '4', startEquityQuoteRaw: 73_700_000n, breaches: 0 });
    expect(await riskFile()).toMatchObject({ sessionId: '4', startEquityQuoteRaw: '73700000' });
    expect(events()).toEqual([]);
  });

  it('needs cfg.stop.breaches consecutive breaches: one does not trigger, a recovery resets the count, two do', async () => {
    const { tick, deps } = setup('PAPER_ONCHAIN');
    expect(paperCfg.stop).toMatchObject({ drawdownBps: 150, breaches: 2 });
    let s = await keeperTick(deps, fresh()); // start: 74 USDT
    s = await tick(s, '0.0750'); // 72.5 USDT: 202 bps down
    expect(s.breaches).toBe(1);
    expect(events()).toEqual([]);
    s = await tick(s, '0.0800');
    expect(s.breaches).toBe(0);
    s = await tick(s, '0.0750');
    s = await tick(s, '0.0750');
    expect(s.breaches).toBe(2);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      kind: 'STOP',
      data: { reason: 'STOP_LOSS', lossBps: 202, thresholdBps: 150, breaches: 2, startEquityQuoteRaw: '74000000', equityQuoteRaw: '72500000', sessionId: '3', paper: true },
    });
  });

  it("an overlay stop-loss for the guard's policy version tightens the threshold; another version's, or a looser one, does not", async () => {
    // 73.1 USDT against 74 is 121 bps down: under the base 150.
    const cases: Array<[Overlay | null, number]> = [
      [null, 0],
      [ov('2', 100), 1],
      [ov('9', 100), 0],
      [ov('2', 400), 0],
    ];
    for (const [overlay, breaches] of cases) {
      const { tick, deps } = setup('PAPER_ONCHAIN', { overlay });
      const s = await tick(await keeperTick(deps, fresh()), '0.0770');
      expect(s.breaches, JSON.stringify(overlay)).toBe(breaches);
    }
    expect(stopThresholdBps(paperCfg, ov('2', 100), 2)).toBe(100);
    expect(stopThresholdBps(paperCfg, ov('2', 400), 2)).toBe(150);
    expect(stopThresholdBps(paperCfg, ov('1', 100), 2)).toBe(150);
    expect(stopThresholdBps(paperCfg, null, 2)).toBe(150);
  });

  it('with an overlay stop-loss of 0 only a real loss is a breach: flat or barely up is not, barely down is', async () => {
    // 300 WHSK at 0.08000001 is 3 raw units above the start, at 0.07999999 three below (0 bps either way, truncated).
    const cases: Array<[string, number]> = [
      ['0.08', 0],
      ['0.08000001', 0],
      ['0.07999999', 1],
    ];
    for (const [price, breaches] of cases) {
      const { tick, deps } = setup('PAPER_ONCHAIN', { overlay: ov('2', 0) });
      const s = await tick(await keeperTick(deps, fresh()), price);
      expect(s.breaches, price).toBe(breaches);
    }
  });

  it('a KILL file triggers at once, with no breaches needed', async () => {
    const { files, tick, deps } = setup('PAPER_ONCHAIN');
    let s = await keeperTick(deps, fresh());
    files.killed = true;
    s = await tick(s);
    expect(events().map((e) => [e.kind, e.data.reason])).toEqual([['KILL', 'KILL_SWITCH']]);
    expect(s.breaches).toBe(0);
  });

  it('VALUATION_TIMEOUT when the pool cannot value the held WHSK for valuationTimeoutSec', async () => {
    const { chain, clock, cfg, deps } = setup('PAPER_ONCHAIN');
    let s = await keeperTick(deps, fresh()); // valued at NOW_MS
    chain.quoteFails = true;
    clock.ms = NOW_MS + (cfg.stop.valuationTimeoutSec - 1) * 1000;
    s = await keeperTick(deps, s);
    expect(events()).toEqual([]);
    expect(s.lastValuationAtMs).toBe(NOW_MS);
    clock.ms = NOW_MS + cfg.stop.valuationTimeoutSec * 1000;
    s = await keeperTick(deps, s);
    expect(events().map((e) => e.data.reason)).toEqual(['VALUATION_TIMEOUT']);
    expect(events()[0]).toMatchObject({ kind: 'STOP', data: { guardReadable: true, lastValuationAtMs: NOW_MS, valuationTimeoutSec: cfg.stop.valuationTimeoutSec } });
  });

  it('a session holding no WHSK needs no quote, so a broken quoter is never a timeout', async () => {
    const { chain, clock, cfg, deps } = setup('PAPER_ONCHAIN');
    chain.guard!.allocatedRiskRaw = 0n;
    chain.quoteFails = true;
    let s = await keeperTick(deps, fresh());
    clock.ms += cfg.stop.valuationTimeoutSec * 2_000;
    s = await keeperTick(deps, s);
    expect(s.startEquityQuoteRaw).toBe(50_000_000n);
    expect(events()).toEqual([]);
  });

  it('counts guard-read failures toward VALUATION_TIMEOUT when the last read showed WHSK held', async () => {
    const { chain, clock, cfg, deps } = setup('PAPER_ONCHAIN');
    let s = await keeperTick(deps, fresh()); // ACTIVE, 300 WHSK, valued at NOW_MS
    expect(s.lastAllocatedRiskRaw).toBe(300n * E18);
    chain.guard = null; // the guard can no longer be read on this RPC
    clock.ms = NOW_MS + (cfg.stop.valuationTimeoutSec - 1) * 1000;
    await expect(keeperTick(deps, s)).rejects.toBeInstanceOf(KeeperTickError);
    clock.ms = NOW_MS + cfg.stop.valuationTimeoutSec * 1000;
    s = await keeperTick(deps, s);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      kind: 'STOP',
      block: null,
      data: { reason: 'VALUATION_TIMEOUT', guardReadable: false, lastAllocatedRiskRaw: (300n * E18).toString(), lastValuationAtMs: NOW_MS, sessionId: '3', paper: true },
    });
    expect(s.reduceOnlySentAtMs).toBe(clock.ms);
  });

  it('never counts guard-read failures when the last read showed no WHSK (nothing at stake)', async () => {
    const { chain, clock, cfg, deps } = setup('PAPER_ONCHAIN');
    chain.guard!.allocatedRiskRaw = 0n;
    const s = await keeperTick(deps, fresh());
    expect(s.lastAllocatedRiskRaw).toBe(0n);
    chain.guard = null;
    clock.ms += cfg.stop.valuationTimeoutSec * 2_000;
    await expect(keeperTick(deps, s)).rejects.toBeInstanceOf(KeeperTickError);
    expect(events()).toEqual([]);
  });

  it('does nothing unless the guard is ACTIVE', async () => {
    for (const status of [0, 2, 3]) {
      const { chain, deps } = setup('LIVE', { killed: true });
      chain.guard!.status = status;
      const s = await keeperTick(deps, fresh());
      expect(s.lastAllocatedRiskRaw).toBeNull();
      expect(chain.broadcasts).toEqual([]);
    }
    expect(events()).toEqual([]);
  });

  it('a failed guard read throws KeeperTickError carrying the state reached so far', async () => {
    const { chain, deps } = setup('PAPER_ONCHAIN');
    const s = await keeperTick(deps, fresh());
    chain.guard = null;
    const err = await keeperTick(deps, s).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeeperTickError);
    expect((err as KeeperTickError).message).toMatch(/^KEEPER_TICK_FAILED: /);
    expect((err as KeeperTickError).state).toEqual(s);
  });
});

describe('keeperTick: acting on a trigger', () => {
  it('PAPER_ONCHAIN records the stop with paper: true, sends nothing, and records it once per session', async () => {
    const { chain, tick, deps } = setup('PAPER_ONCHAIN', { killed: true });
    let s = await keeperTick(deps, fresh());
    expect(s).toMatchObject({ reduceOnlySentAtMs: NOW_MS, pending: null, trigger: null });
    s = await tick(s);
    s = await tick(s);
    expect(chain.broadcasts).toEqual([]);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ kind: 'KILL', data: { reason: 'KILL_SWITCH', paper: true } });
    expect(await riskFile()).toMatchObject({ reduceOnlySentAtMs: NOW_MS, pending: null });
  });

  it('LIVE sends enterReduceOnly once, writes the pending tx to risk.json before any broadcast, and never resends while it is pending', async () => {
    const { chain, tick, deps } = setup('LIVE', { killed: true });
    chain.pendingNonce = 4;
    chain.latestNonce = 4;
    const writeAhead: boolean[] = [];
    chain.onBroadcast = (raw) => {
      const onDisk = JSON.parse(readFileSync(riskPath(), 'utf8')) as { pending: { txHash: Hex; rawTx: Hex } | null };
      writeAhead.push(onDisk.pending?.txHash === keccak256(raw) && onDisk.pending.rawTx === raw);
    };

    let s = await keeperTick(deps, fresh());
    const kill = events()[0]!;
    expect(kill).toMatchObject({ kind: 'KILL', data: { reason: 'KILL_SWITCH', paper: false } });
    expect(s.pending).toMatchObject({ kind: 'REDUCE_ONLY', nonce: 4, evidenceSeq: kill.seq, intentNonce: null, createdAtMs: NOW_MS });
    expect(s.trigger).toMatchObject({ code: 'KILL_SWITCH', seq: kill.seq, hash: recordHash(kill) });
    expect(s.reduceOnlySentAtMs).toBe(NOW_MS);
    // To both RPCs, the same bytes: enterReduceOnly(reasonCode, the KILL event's hash) to the guard, nonce 4, chain 177.
    expect(chain.broadcasts).toHaveLength(2);
    const raw = chain.broadcasts[0]!;
    expect(new Set(chain.broadcasts)).toEqual(new Set([raw]));
    expect(s.pending?.txHash).toBe(keccak256(raw));
    const tx = parseTransaction(raw);
    expect({ to: tx.to?.toLowerCase(), nonce: tx.nonce, chainId: tx.chainId }).toEqual({ to: GUARD.toLowerCase(), nonce: 4, chainId: 177 });
    expect(decodeFunctionData({ abi: guardAbi, data: tx.data! })).toEqual({ functionName: 'enterReduceOnly', args: [reasonCode('KILL_SWITCH'), recordHash(kill)] });

    // Still pending on the next tick: nothing new is signed or journaled; only the same bytes go out again.
    s = await tick(s);
    expect(s.pending?.txHash).toBe(keccak256(raw));
    expect(new Set(chain.broadcasts)).toEqual(new Set([raw]));
    expect(events()).toHaveLength(1);

    // Mined: a REDUCE_ONLY event with the transaction, nothing pending or held; the guard is reduce-only from then on.
    chain.mine(raw);
    chain.guard!.status = 2;
    s = await tick(s);
    expect(s).toMatchObject({ pending: null, trigger: null });
    expect(events().map((e) => e.kind)).toEqual(['KILL', 'REDUCE_ONLY']);
    expect(events()[1]).toMatchObject({ data: { txHash: keccak256(raw), status: 'success', reason: 'KILL_SWITCH', triggerSeq: kill.seq, sessionId: '3', paper: false } });
    s = await tick(s);
    expect(new Set(chain.broadcasts)).toEqual(new Set([raw]));
    expect(events()).toHaveLength(2);

    expect(writeAhead.length).toBeGreaterThanOrEqual(4);
    expect(writeAhead.every(Boolean)).toBe(true);
    expect(await riskFile()).toMatchObject({ pending: null, reduceOnlySentAtMs: NOW_MS, extra: { trigger: null } });
  });

  it('LIVE: a transaction mined within the wait settles in the same tick', async () => {
    const { chain, deps } = setup('LIVE', { killed: true, tx: { timeoutMs: 10_000 } });
    chain.onBroadcast = (raw) => {
      if (!chain.receipts.has(keccak256(raw))) chain.mine(raw);
    };
    const s = await keeperTick(deps, fresh());
    expect(s).toMatchObject({ pending: null, trigger: null });
    expect(events().map((e) => e.kind)).toEqual(['KILL', 'REDUCE_ONLY']);
  });

  it('LIVE: a reverted reduce-only is journaled as ERROR and not retried in the session', async () => {
    const { chain, tick, deps } = setup('LIVE', { killed: true, tx: { timeoutMs: 10_000 } });
    chain.onBroadcast = (raw) => {
      if (!chain.receipts.has(keccak256(raw))) chain.mine(raw, 'reverted');
    };
    let s = await keeperTick(deps, fresh());
    expect(s).toMatchObject({ pending: null, trigger: null, reduceOnlySentAtMs: NOW_MS });
    expect(events().map((e) => [e.kind, e.data.detail ?? null])).toEqual([
      ['KILL', null],
      ['ERROR', 'REDUCE_ONLY_TX_REVERTED'],
    ]);
    s = await tick(s);
    expect(new Set(chain.broadcasts).size).toBe(1);
    expect(events()).toHaveLength(2);
  });

  it(`LIVE: a pending transaction is dropped only after ${DROP_STRIKES} passes in a row see its nonce taken and no receipt; the same trigger then goes out again`, async () => {
    const { chain, tick, deps } = setup('LIVE', { killed: true });
    let s = await keeperTick(deps, fresh());
    const first = chain.broadcasts[0]!;
    const kill = events()[0]!;
    chain.latestNonce = 1; // nonce 0 went to something else
    chain.pendingNonce = 1;
    // Strike 1 (a lagging node could say this): still pending, nothing journaled, nothing rebroadcast.
    s = await tick(s);
    expect(s).toMatchObject({ dropStrikes: 1 });
    expect(s.pending?.txHash).toBe(keccak256(first));
    expect(events()).toHaveLength(1);
    expect(chain.broadcasts).toHaveLength(2);
    // Strike 2: dropped, and in the same pass the held trigger is sent again: nonce 1, the same KILL event, no new event.
    s = await tick(s);
    expect(events().map((e) => [e.kind, e.data.reason])).toEqual([
      ['KILL', 'KILL_SWITCH'],
      ['ERROR', 'REDUCE_ONLY_TX_DROPPED'],
    ]);
    expect(events()[1]).toMatchObject({ data: { txHash: keccak256(first), nonce: 0, triggerSeq: kill.seq } });
    expect(s).toMatchObject({ dropStrikes: 0, trigger: { seq: kill.seq } });
    expect(s.pending?.nonce).toBe(1);
    const second = chain.broadcasts.at(-1)!;
    expect(second).not.toBe(first);
    expect(reduceOnlyArgs(second)).toEqual([reasonCode('KILL_SWITCH'), recordHash(kill)]);
    // And the fresh one is never doubled while it is pending.
    s = await tick(s);
    expect(new Set(chain.broadcasts).size).toBe(2);
    expect(events()).toHaveLength(2);
  });

  it('LIVE: one pass that sees the nonce taken, then one that does not (a lagging node), is no drop', async () => {
    const { chain, tick, deps } = setup('LIVE', { killed: true });
    let s = await keeperTick(deps, fresh());
    chain.latestNonce = 1;
    s = await tick(s);
    expect(s.dropStrikes).toBe(1);
    chain.latestNonce = 0; // the next node has not mined anything for this account
    s = await tick(s);
    expect(s.dropStrikes).toBe(0);
    s = await tick(s);
    expect(s.pending).not.toBeNull();
    expect(events().map((e) => e.kind)).toEqual(['KILL']);
  });

  it('LIVE: a receipt lookup that fails (rather than answering "not found") is no proof of a drop: the tx stays pending', async () => {
    const { chain, tick, deps } = setup('LIVE', { killed: true });
    let s = await keeperTick(deps, fresh());
    const pending = s.pending;
    chain.latestNonce = 1;
    chain.receiptLookupFails = true;
    for (let i = 0; i < DROP_STRIKES + 1; i++) s = await tick(s);
    expect(s.pending).toEqual(pending);
    expect(s.dropStrikes).toBe(0);
    expect(events().map((e) => e.kind)).toEqual(['KILL']);
    expect(new Set(chain.broadcasts).size).toBe(1);
  });

  it('LIVE: a send refused before the write-ahead (base fee above the cap) keeps the trigger: no new STOP, no climbing breaches, one ERROR, then the same event is sent', async () => {
    const { chain, tick, deps } = setup('LIVE');
    chain.baseFeeWei = 3_000_000_000_000n; // 3000 gwei, above the 2000 gwei cap
    let s = await keeperTick(deps, fresh()); // start: 74 USDT
    s = await tick(s, '0.0750');
    s = await tick(s, '0.0750'); // the second breach: STOP_LOSS, and the send is refused
    const stop = events().find((e) => e.kind === 'STOP')!;
    expect(s.trigger).toMatchObject({ code: 'STOP_LOSS', seq: stop.seq, hash: recordHash(stop), lastError: 'TX_BASE_FEE_ABOVE_CAP' });
    expect(s).toMatchObject({ pending: null, reduceOnlySentAtMs: null, breaches: 2 });
    expect(chain.broadcasts).toEqual([]);
    expect((await riskFile())?.extra.trigger).toMatchObject({ code: 'STOP_LOSS', seq: stop.seq, hash: recordHash(stop) });

    s = await tick(s, '0.0750');
    s = await tick(s, '0.0700'); // a deeper loss changes nothing while the trigger is held
    expect(events().map((e) => [e.kind, e.data.reason])).toEqual([
      ['STOP', 'STOP_LOSS'],
      ['ERROR', 'REDUCE_ONLY_SEND_FAILED'],
    ]);
    expect(s.breaches).toBe(2);

    chain.baseFeeWei = 500_000_000_000n;
    s = await tick(s);
    expect(chain.broadcasts).toHaveLength(2);
    expect(reduceOnlyArgs(chain.broadcasts[0]!)).toEqual([reasonCode('STOP_LOSS'), recordHash(stop)]);
    expect(s.pending?.evidenceSeq).toBe(stop.seq);
    expect(events()).toHaveLength(2);
  });

  it('LIVE: a nonce no RPC can give is a failure before the write-ahead too, and the held trigger survives a restart', async () => {
    const { chain, tick, deps } = setup('LIVE', { killed: true });
    chain.nonceFails = true;
    let s = await keeperTick(deps, fresh());
    expect(events().map((e) => [e.kind, e.data.reason, e.data.detail ?? null])).toEqual([
      ['KILL', 'KILL_SWITCH', null],
      ['ERROR', 'REDUCE_ONLY_SEND_FAILED', 'TX_NONCE_UNAVAILABLE'],
    ]);
    s = await tick(s);
    expect(events()).toHaveLength(2);
    // A restart: the state comes back from risk.json, trigger included.
    const restored = keeperStateFrom((await riskFile())!);
    expect(restored.trigger).toEqual(s.trigger);
    chain.nonceFails = false;
    s = await tick(restored);
    expect(chain.broadcasts).toHaveLength(2);
    expect(reduceOnlyArgs(chain.broadcasts[0]!)).toEqual([reasonCode('KILL_SWITCH'), restored.trigger!.hash]);
    expect(events().filter((e) => e.kind === 'KILL')).toHaveLength(1);
  });

  it('LIVE: a held trigger is still sent while this RPC can neither read the guard nor give a nonce (the broadcast RPCs give it)', async () => {
    const { chain, tick, deps } = setup('LIVE', { killed: true });
    chain.baseFeeWei = 3_000_000_000_000n;
    let s = await keeperTick(deps, fresh());
    expect(s.trigger).not.toBeNull();
    chain.baseFeeWei = 500_000_000_000n;
    // This process's own RPC goes blind (no guard, no nonce); the broadcast RPCs still answer.
    const blind = new FakeChain();
    blind.nonceFails = true;
    deps.client = blind.client();
    chain.pendingNonce = 6;
    s = await tick(s);
    expect(s.pending?.nonce).toBe(6);
    expect(chain.broadcasts).toHaveLength(2);
    expect(reduceOnlyArgs(chain.broadcasts[0]!)).toEqual([reasonCode('KILL_SWITCH'), s.trigger!.hash]);
  });

  it('after a restart the pending transaction is settled from risk.json, not sent again', async () => {
    const { chain, tick, deps } = setup('LIVE', { killed: true });
    await keeperTick(deps, fresh());
    const raw = chain.broadcasts[0]!;
    const restored = keeperStateFrom((await riskFile())!);
    expect(restored.pending?.txHash).toBe(keccak256(raw));
    chain.mine(raw);
    chain.guard!.status = 2;
    const s = await tick(restored);
    expect(s).toMatchObject({ pending: null, trigger: null });
    expect(new Set(chain.broadcasts)).toEqual(new Set([raw]));
    expect(events().map((e) => e.kind)).toEqual(['KILL', 'REDUCE_ONLY']);
  });
});

describe('risk.json', () => {
  it('serialises read-modify-write so the signer counters, the demo ledger and the keeper fields never overwrite each other', async () => {
    const path = riskPath();
    await Promise.all([
      ...Array.from({ length: 20 }, () => updateRiskPersist(path, (p) => ({ ...p, signed: p.signed + 1 }))),
      ...Array.from({ length: 5 }, () => updateRiskPersist(path, (p) => ({ ...p, refused: p.refused + 1 }))),
      updateRiskPersist(path, (p) => ({ ...p, sessionId: '3', startEquityQuoteRaw: '74000000' })),
      updateRiskFile(path, (f) => ({ ...f, extra: { ...f.extra, demoSignedMtimeMs: 1_234.5, dropStrikes: 1 } })),
    ]);
    expect(await riskFile()).toMatchObject({
      version: 1,
      signed: 20,
      refused: 5,
      sessionId: '3',
      startEquityQuoteRaw: '74000000',
      pending: null,
      extra: { demoSignedMtimeMs: 1_234.5, dropStrikes: 1, trigger: null },
    });
    // The pinned schema still reads the file (it drops `extra`).
    expect(await readJson(path, riskPersistSchema)).toMatchObject({ signed: 20, refused: 5 });
  });

  it('refuses an `extra` it cannot trust instead of resetting it', async () => {
    const path = riskPath();
    await updateRiskFile(path, (f) => ({ ...f, extra: { ...f.extra, dropStrikes: -1 } }));
    await expect(readRiskFile(path)).rejects.toThrow(/^STATE_INVALID: /);
    await expect(updateRiskPersist(path, (p) => p)).rejects.toThrow(/^STATE_INVALID: /);
  });
});
