import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeFunctionData, getAddress, keccak256, parseTransaction, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { loadConfig, strategyPolicyHash, type AgentConfig } from '../../apps/agent/src/config.js';
import { Relayer } from '../../apps/agent/src/relayer.js';
import type { PendingTx } from '../../apps/agent/src/state.js';
import { initialPersist } from '../../apps/agent/src/strategy-loop.js';
import { anchorAbi, encodeCommit } from '../../packages/chain/src/anchor.js';
import { makeWalletClient } from '../../packages/chain/src/client.js';
import { guardAbi } from '../../packages/chain/src/guard.js';
import { signIntent } from '../../packages/chain/src/intent.js';
import type { AgentEvent } from '../../packages/evidence/src/index.js';
import { EvidenceLog } from '../../packages/evidence/src/log.js';
import type { TradeIntent } from '../../packages/shared/src/trade-intent.js';
import { ANCHOR, FakeChain, GUARD, blockHashOf, makeGuard, memoryPersist } from './strategy-fakes.js';

const dirs: string[] = [];
const logs: EvidenceLog[] = [];
afterEach(async () => {
  for (const l of logs.splice(0)) await l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const EVIDENCE: Hex = `0x${'e7'.repeat(32)}`;
const REF = 312_500_000_000_000_000_000n;

async function setup(o: { timeoutMs?: number; relayerNonce?: number | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'basis-relayer-'));
  dirs.push(dir);
  const base = loadConfig(null, { BASIS_DATA_DIR: dir });
  const cfg: AgentConfig = { ...base, mode: 'LIVE', guard: GUARD, anchor: ANCHOR, tx: { ...base.tx, confirmations: 2, timeoutMs: o.timeoutMs ?? 2_000 } };
  const chain = new FakeChain();
  const strategy = privateKeyToAccount(generatePrivateKey());
  const risk = privateKeyToAccount(generatePrivateKey());
  chain.guard = makeGuard(chain, cfg, { strategy: strategy.address, risk: risk.address });
  const log = await EvidenceLog.open(join(dir, 'evidence.jsonl'));
  logs.push(log);
  const persist = memoryPersist({ ...initialPersist(cfg, 1_000), relayerNonce: o.relayerNonce ?? null });
  const account = privateKeyToAccount(generatePrivateKey());
  const relayer = new Relayer({
    cfg,
    wallet: makeWalletClient(account, 'http://127.0.0.1:9'),
    clients: [chain.client()],
    persist,
    log,
    nowMs: () => 1_000,
    timing: { pollMs: 5, dropRecheckMs: 30 },
  });

  /** A doubly signed intent for the guard (the fake decodes it into the TradeExecuted log). */
  const trade = async (intentNonce = 9n) => {
    const n = chain.head - 1n;
    const intent: TradeIntent = {
      sessionId: 5n,
      policyVersion: 2,
      strategyPolicyHash: strategyPolicyHash(cfg),
      intentNonce,
      direction: 0,
      amountInRaw: 25_000_000n,
      referenceAmountOutRaw: REF,
      amountOutMinimumRaw: (REF * 99n) / 100n,
      quoteObservedAt: chain.timeOf(n),
      quoteBlockNumber: n,
      quoteBlockHash: blockHashOf(n),
      deadline: chain.timeOf(n) + 30n,
      evidenceHash: EVIDENCE,
    };
    return { intent, strategySignature: await signIntent(strategy, GUARD, intent), riskSignature: await signIntent(risk, GUARD, intent) };
  };
  type Trade = Awaited<ReturnType<typeof trade>>;
  const executeArgs = (t: Trade, kind: 'GAP' | 'EXIT' | 'DEMO' = 'GAP') => ({ guard: GUARD, ...t, evidenceSeq: 0, evidenceHash: EVIDENCE, kind });
  /** A raw execute() transaction from the relayer key, as a previous run would have signed it. */
  const rawExecute = async (nonce: number, t: Trade) =>
    account.signTransaction({
      type: 'eip1559',
      chainId: 177,
      nonce,
      gas: 400_000n,
      maxFeePerGas: 2_000_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      to: GUARD,
      data: encodeFunctionData({ abi: guardAbi, functionName: 'execute', args: [t.intent, t.strategySignature, t.riskSignature] }),
      value: 0n,
    });
  const rawCommit = async (nonce: number, head: Hex, seq: bigint) =>
    account.signTransaction({ type: 'eip1559', chainId: 177, nonce, gas: 100_000n, maxFeePerGas: 2_000_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, to: ANCHOR, data: encodeCommit(head, seq), value: 0n });
  const pendingOf = (raw: Hex, kind: PendingTx['kind'], nonce: number): PendingTx => ({ kind, txHash: keccak256(raw), rawTx: raw, nonce, evidenceSeq: kind === 'EXECUTE' ? 0 : null, intentNonce: kind === 'EXECUTE' ? '9' : null, createdAtMs: 1 });
  const events = () => (log.tail(log.records).reverse() as AgentEvent[]).filter((r) => r.schema === 'basis-event/1');
  const kinds = () => events().map((e) => e.kind);
  const last = (kind: string) => events().filter((e) => e.kind === kind).pop()!;
  return { cfg, chain, log, persist, relayer, account, strategy, risk, trade, executeArgs, rawExecute, rawCommit, pendingOf, events, kinds, last };
}

describe('Relayer.execute', () => {
  it('reads the nonce from the chain once, then tracks it; saves the pending record before broadcast; logs TX_SENT then TX_MINED', async () => {
    const s = await setup();
    s.chain.latestNonce = 3;
    s.chain.pendingNonce = 3;
    const atSend: Array<PendingTx | null> = [];
    s.chain.onSend = () => atSend.push(structuredClone(s.persist.get().pending));

    const t = await s.trade();
    const r = await s.relayer.execute(s.executeArgs(t));
    expect(r.status).toBe('success');
    const raw = s.chain.sent[0]!;
    expect(atSend[0]).toMatchObject({ kind: 'EXECUTE', nonce: 3, txHash: keccak256(raw), rawTx: raw, evidenceSeq: 0, intentNonce: '9' });
    expect(parseTransaction(raw).nonce).toBe(3);
    expect(s.kinds()).toEqual(['TX_SENT', 'TX_MINED']);
    expect(s.last('TX_SENT').data).toMatchObject({ kind: 'GAP', txHash: keccak256(raw), nonce: 3, rawTx: raw, evidenceHash: EVIDENCE });
    expect(s.last('TX_MINED').data).toMatchObject({
      kind: 'GAP',
      evidenceSeq: 0,
      evidenceHash: EVIDENCE,
      direction: 'BUY',
      amountInRaw: '25000000',
      amountOutRaw: REF.toString(),
      minOutRaw: ((REF * 99n) / 100n).toString(),
      strategySigner: s.strategy.address,
      riskSigner: s.risk.address,
      tradeEvent: 'OK',
      txHash: keccak256(raw),
      nonce: 3,
    });
    expect(s.persist.get()).toMatchObject({ pending: null, relayerNonce: 4 });
    expect(s.relayer.busy).toBe(false);

    await s.relayer.execute(s.executeArgs(await s.trade(10n)));
    expect(parseTransaction(s.chain.sent[1]!).nonce).toBe(4);
    expect(s.chain.nonceReads.filter((x) => x === 'pending')).toHaveLength(1);
  });

  it('one transaction in flight: a second send, a commit or a reconcile during it is refused', async () => {
    const s = await setup();
    let release!: () => void;
    s.chain.gate = new Promise<void>((r) => {
      release = r;
    });
    const t = await s.trade();
    const first = s.relayer.execute(s.executeArgs(t));
    expect(s.relayer.busy).toBe(true);
    await expect(s.relayer.execute(s.executeArgs(t))).rejects.toThrow('RELAYER_BUSY');
    await expect(s.relayer.commit({ anchor: ANCHOR, head: EVIDENCE, seq: 0 })).rejects.toThrow('RELAYER_BUSY');
    await expect(s.relayer.reconcile()).rejects.toThrow('RELAYER_BUSY');
    release();
    expect((await first).status).toBe('success');
    expect(s.relayer.busy).toBe(false);
    expect(s.chain.sent).toHaveLength(1);
  });

  it('a broadcast failure keeps the pending record (not proof of anything); reconcile later rebroadcasts the same bytes', async () => {
    const s = await setup({ timeoutMs: 50 });
    s.chain.sendError = Error('connection reset');
    const r = await s.relayer.execute(s.executeArgs(await s.trade()));
    expect(r.status).toBe('timeout');
    const p = s.persist.get().pending!;
    expect(p).toMatchObject({ kind: 'EXECUTE', nonce: 0 });
    expect(s.relayer.busy).toBe(true);
    expect(s.last('ERROR').data).toMatchObject({ reason: 'TX_BROADCAST_FAILED', detail: 'connection reset', txHash: p.txHash });
    expect(s.kinds()).not.toContain('TX_DROPPED');
    await expect(s.relayer.execute(s.executeArgs(await s.trade()))).rejects.toThrow('RELAYER_BUSY');

    s.chain.sendError = null;
    await s.relayer.reconcile();
    expect(s.chain.sent).toEqual([p.rawTx]);
    expect(s.last('TX_MINED').data).toMatchObject({ txHash: p.txHash, tradeEvent: 'OK' });
    expect(s.persist.get()).toMatchObject({ pending: null, relayerNonce: 1 });
    expect(s.relayer.busy).toBe(false);
  });

  it('TX_NONCE_USED: dropped once the account nonce is past it, and the next send reads a fresh nonce', async () => {
    // A stale tracked nonce: another transaction from this key already holds nonce 0.
    const s = await setup({ relayerNonce: 0 });
    s.chain.pendingNonce = 1;
    s.chain.latestNonce = 1;
    s.chain.sendError = Error('nonce too low');
    const nonces: number[] = [];
    s.chain.onSend = (raw) => nonces.push(parseTransaction(raw).nonce!);

    const r = await s.relayer.execute(s.executeArgs(await s.trade()));
    expect(r.status).toBe('timeout');
    expect(s.last('ERROR').data.reason).toBe('TX_NONCE_USED');
    expect(s.last('TX_DROPPED').data).toMatchObject({ reason: 'NONCE_USED', nonce: 0, kind: 'GAP' });
    expect(s.persist.get()).toMatchObject({ pending: null, relayerNonce: null });

    s.chain.sendError = null;
    expect((await s.relayer.execute(s.executeArgs(await s.trade()))).status).toBe('success');
    // Nonce 0 was never signed again.
    expect(nonces).toEqual([0, 1]);
  });

  it('a send refused before signing (base fee above the cap) leaves nothing pending and logs nothing', async () => {
    const s = await setup();
    s.chain.baseFeeWei = 3_000_000_000_000n;
    await expect(s.relayer.execute(s.executeArgs(await s.trade()))).rejects.toThrow('TX_BASE_FEE_ABOVE_CAP');
    expect(s.persist.get().pending).toBeNull();
    expect(s.log.records).toBe(0);
    expect(s.relayer.busy).toBe(false);
  });

  it('a reverted receipt is TX_REVERTED', async () => {
    const s = await setup();
    s.chain.mineStatus = 'reverted';
    const r = await s.relayer.execute(s.executeArgs(await s.trade()));
    expect(r.status).toBe('reverted');
    expect(s.last('TX_REVERTED').data).toMatchObject({ simulated: false, reason: 'REVERTED_ONCHAIN', direction: 'BUY', amountInRaw: '25000000' });
    expect(s.persist.get().pending).toBeNull();
  });
});

describe('Relayer.reconcile', () => {
  it('a pending tx that mined while the process was down: TX_MINED with the trade kind from its TX_SENT, nothing resent', async () => {
    const s = await setup();
    const raw = await s.rawExecute(5, await s.trade());
    await s.chain.mine(raw);
    await s.log.appendEvent({ atMs: 1, chainId: 177, kind: 'TX_SENT', block: null, data: { kind: 'EXIT', txHash: keccak256(raw), nonce: 5 } });
    await s.persist.save({ ...s.persist.get(), pending: s.pendingOf(raw, 'EXECUTE', 5) });

    await s.relayer.reconcile();
    expect(s.last('TX_MINED').data).toMatchObject({ kind: 'EXIT', txHash: keccak256(raw), nonce: 5, amountOutRaw: REF.toString(), tradeEvent: 'OK' });
    expect(s.chain.sent).toHaveLength(0);
    expect(s.persist.get()).toMatchObject({ pending: null, relayerNonce: 6 });
  });

  it('a pending tx whose nonce another tx used: TX_DROPPED, and the nonce is read from the chain again', async () => {
    const s = await setup();
    const raw = await s.rawExecute(2, await s.trade());
    await s.persist.save({ ...s.persist.get(), pending: s.pendingOf(raw, 'EXECUTE', 2), relayerNonce: 3 });
    s.chain.latestNonce = 3;
    s.chain.pendingNonce = 4;

    await s.relayer.reconcile();
    expect(s.last('TX_DROPPED').data).toMatchObject({ reason: 'NONCE_USED', nonce: 2, txHash: keccak256(raw), kind: 'GAP', direction: 'BUY' });
    expect(s.chain.sent).toHaveLength(0);
    expect(s.persist.get()).toMatchObject({ pending: null, relayerNonce: 4 });
  });

  it('an unseen pending tx with its nonce still free is rebroadcast as the same bytes and waited for', async () => {
    const s = await setup();
    const raw = await s.rawExecute(0, await s.trade());
    await s.persist.save({ ...s.persist.get(), pending: s.pendingOf(raw, 'EXECUTE', 0) });

    await s.relayer.reconcile();
    expect(s.chain.sent).toEqual([raw]);
    expect(s.last('TX_MINED').data).toMatchObject({ txHash: keccak256(raw) });
    expect(s.persist.get().pending).toBeNull();
  });

  it('still unknown after the wait: the record stays and the relayer stays busy', async () => {
    const s = await setup({ timeoutMs: 50 });
    s.chain.autoMine = false;
    const raw = await s.rawExecute(0, await s.trade());
    await s.persist.save({ ...s.persist.get(), pending: s.pendingOf(raw, 'EXECUTE', 0) });

    await s.relayer.reconcile();
    expect(s.chain.sent).toEqual([raw]);
    expect(s.persist.get().pending?.txHash).toBe(keccak256(raw));
    expect(s.relayer.busy).toBe(true);
    expect(s.log.records).toBe(0);
  });

  it('recovers a write-ahead record that agent.json lost (a power loss rolled the file back) from the TX_SENT in the log', async () => {
    const s = await setup();
    const raw = await s.rawExecute(0, await s.trade());
    await s.log.appendEvent({ atMs: 1, chainId: 177, kind: 'TX_SENT', block: null, data: { kind: 'DEMO', txHash: keccak256(raw), nonce: 0, rawTx: raw, evidenceSeq: 0 } });
    expect(s.persist.get().pending).toBeNull();

    await s.relayer.reconcile();
    expect(s.chain.sent).toEqual([raw]);
    expect(s.last('TX_MINED').data).toMatchObject({ kind: 'DEMO', txHash: keccak256(raw) });
    expect(s.persist.get().pending).toBeNull();

    // Settled now: a second reconcile finds nothing to do.
    await s.relayer.reconcile();
    expect(s.chain.sent).toHaveLength(1);
    expect(s.events().filter((e) => e.kind === 'TX_MINED')).toHaveLength(1);
  });

  it('an outcome already in the log is not logged twice (a crash between the event and clearing the record)', async () => {
    const s = await setup();
    const raw = await s.rawExecute(0, await s.trade());
    await s.chain.mine(raw);
    await s.log.appendEvent({ atMs: 1, chainId: 177, kind: 'TX_MINED', block: null, data: { kind: 'GAP', txHash: keccak256(raw) } });
    await s.persist.save({ ...s.persist.get(), pending: s.pendingOf(raw, 'EXECUTE', 0) });

    await s.relayer.reconcile();
    expect(s.log.records).toBe(1);
    expect(s.persist.get().pending).toBeNull();
  });

  it('a pending anchor commit that mined is recorded as ANCHOR, with seq and head decoded from its calldata', async () => {
    const s = await setup();
    const head: Hex = `0x${'4a'.repeat(32)}`;
    const raw = await s.rawCommit(0, head, 7n);
    await s.chain.mine(raw);
    await s.persist.save({ ...s.persist.get(), pending: s.pendingOf(raw, 'ANCHOR', 0) });

    await s.relayer.reconcile();
    expect(s.last('ANCHOR').data).toMatchObject({ reason: 'SCHEDULED', seq: 7, head, paper: false, txHash: keccak256(raw) });
    expect(s.kinds()).not.toContain('TX_MINED');
  });

  it('with nothing pending it only reads the nonce from the chain', async () => {
    const s = await setup({ relayerNonce: 2 });
    s.chain.pendingNonce = 11;
    await s.relayer.reconcile();
    expect(s.persist.get().relayerNonce).toBe(11);
    expect(s.log.records).toBe(0);
  });
});

describe('Relayer.commit', () => {
  it('sends commit(head, seq) to the anchor and records ANCHOR once mined', async () => {
    const s = await setup();
    await s.log.appendEvent({ atMs: 1, chainId: 177, kind: 'START', block: null, data: {} });
    const head = s.log.head;
    const r = await s.relayer.commit({ anchor: ANCHOR, head, seq: 0, reason: 'SHUTDOWN' });
    expect(r.status).toBe('success');
    const tx = parseTransaction(s.chain.sent[0]!);
    expect(getAddress(tx.to!)).toBe(ANCHOR);
    const call = decodeFunctionData({ abi: anchorAbi, data: tx.data! });
    expect(call.functionName).toBe('commit');
    expect(call.args).toEqual([head, 0n]);
    expect(s.kinds()).toEqual(['START', 'TX_SENT', 'ANCHOR']);
    expect(s.last('TX_SENT').data).toMatchObject({ kind: 'ANCHOR', seq: 0, head, reason: 'SHUTDOWN' });
    expect(s.last('ANCHOR').data).toMatchObject({ reason: 'SHUTDOWN', seq: 0, head, paper: false, txHash: keccak256(s.chain.sent[0]!) });
  });
});
