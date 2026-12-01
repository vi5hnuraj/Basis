import { describe, expect, it } from 'vitest';
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  InvalidInputRpcError,
  RpcRequestError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  createPublicClient,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  getAddress,
  hexToString,
  http,
  keccak256,
  pad,
  parseAbiParameters,
  parseTransaction,
  recoverTransactionAddress,
  stringToHex,
  toBytes,
  toHex,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { TradeIntent } from '../../packages/shared/src/trade-intent.js';
import { hskChain, makeWalletClient } from '../../packages/chain/src/client.js';
import { guardAbi } from '../../packages/chain/src/guard.js';
import { PAPER_GUARD } from '../../packages/chain/src/intent.js';
import {
  readGasPrice,
  readTradeExecuted,
  reasonCode,
  sendContractTx,
  sendEnterReduceOnly,
  sendExecute,
  simulateExecute,
  waitMined,
  type SendPlan,
} from '../../packages/chain/src/execute.js';

const GWEI = 1_000_000_000n;
const E18 = 10n ** 18n;
const bytes = (byte: string, n: number) => `0x${byte.repeat(n)}` as Hex;
const GUARD = getAddress(bytes('ab', 20));
const OTHER = getAddress(bytes('cd', 20));
const ANCHOR = getAddress(bytes('ac', 20));
const STRATEGY = getAddress(bytes('5a', 20));
const RISK = getAddress(bytes('7e', 20));
const EVIDENCE = bytes('ca', 32);
const TX = bytes('99', 32);
const HASH_A = bytes('aa', 32);
const HASH_B = bytes('bb', 32);
// Shape only: the adapter sends what it is given; the guard (and simulateExecute) judge the signatures.
const SIG_STRATEGY = bytes('11', 65);
const SIG_RISK = bytes('22', 65);

const intent: TradeIntent = {
  sessionId: 4n,
  policyVersion: 7,
  strategyPolicyHash: bytes('28', 32),
  intentNonce: 12n,
  direction: 1,
  amountInRaw: 2n * E18,
  referenceAmountOutRaw: 160_000n,
  amountOutMinimumRaw: 158_400n,
  quoteObservedAt: 1_800_000_000n,
  quoteBlockNumber: 30_000_000n,
  quoteBlockHash: bytes('cd', 32),
  deadline: 1_800_000_030n,
  evidenceHash: EVIDENCE,
};

const account = privateKeyToAccount(generatePrivateKey());
// A real wallet client; the adapter only reads its account and chain (signing is local).
const wallet = makeWalletClient(account, 'http://127.0.0.1:1');
const plan: SendPlan = { gas: 400_000n, maxFeePerGasCapWei: 2_000n * GWEI, nonce: 5 };
const noWrite = async () => {};

interface NodeOpts {
  baseFee?: bigint | null;
  /** getBlock fails, like an RPC that is down. */
  down?: boolean;
  /** What sendRawTransaction answers; default: the right hash. */
  send?: (raw: Hex) => Promise<unknown>;
  /** Whether getTransaction(hash) finds it; default: TransactionNotFoundError. */
  known?: boolean;
}
function node(name: string, log: string[], o: NodeOpts = {}): PublicClient {
  return {
    getBlock: async () => {
      log.push(`${name}:getBlock`);
      if (o.down) throw new Error('fetch failed');
      return { number: 100n, baseFeePerGas: o.baseFee === undefined ? 500n * GWEI : o.baseFee };
    },
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      log.push(`${name}:send`);
      return o.send ? o.send(serializedTransaction) : keccak256(serializedTransaction);
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      log.push(`${name}:getTransaction:${hash}`);
      if (o.known) return { hash };
      throw new TransactionNotFoundError({ hash });
    },
  } as unknown as PublicClient;
}
const failing = (message: string) => node('x', [], { send: async () => Promise.reject(new Error(message)) });
const nonceTooLow = (name: string, log: string[], known: boolean) =>
  node(name, log, {
    known,
    send: async () =>
      Promise.reject(
        new InvalidInputRpcError(
          new RpcRequestError({ body: {}, error: { code: -32000, message: 'nonce too low: next nonce 6, tx nonce 5' }, url: 'http://node.invalid' }),
        ),
      ),
  });

type RpcReply = { result: unknown } | { error: { code: number; message: string; data?: Hex } };
/** A real viem client over a stubbed fetch: exercises viem's own error wrapping without any network. */
function stubClient(handler: (method: string, params: unknown[]) => RpcReply): PublicClient {
  const fetchFn = async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    const reply = { jsonrpc: '2.0', id: body.id, ...handler(body.method, body.params) };
    return new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } });
  };
  return createPublicClient({ chain: hskChain, transport: http('http://stub.invalid', { fetchFn, retryCount: 0 }) });
}

const signedTx = (raw: Hex) => parseTransaction(raw);

describe('sendExecute / sendContractTx', () => {
  it('reads the base fee, signs, writes ahead, then broadcasts to every client', async () => {
    const log: string[] = [];
    const written: { hash: Hex; raw: Hex }[] = [];
    const hash = await sendExecute({
      wallet,
      broadcast: [node('a', log), node('b', log)],
      guard: GUARD,
      intent,
      strategySignature: SIG_STRATEGY,
      riskSignature: SIG_RISK,
      plan,
      beforeBroadcast: async (h, raw) => {
        log.push('before');
        written.push({ hash: h, raw });
      },
    });
    expect(log).toEqual(['a:getBlock', 'before', 'a:send', 'b:send']);
    expect(written).toHaveLength(1);
    const { hash: writtenHash, raw } = written[0]!;
    expect(hash).toBe(writtenHash);
    expect(hash).toBe(keccak256(raw));

    const tx = signedTx(raw);
    expect(tx.type).toBe('eip1559');
    expect(tx.chainId).toBe(177);
    expect(tx.nonce).toBe(5);
    expect(tx.gas).toBe(400_000n);
    expect(tx.maxFeePerGas).toBe(2_000n * GWEI);
    expect(tx.maxPriorityFeePerGas).toBe(GWEI);
    expect(tx.value ?? 0n).toBe(0n);
    expect(tx.to?.toLowerCase()).toBe(GUARD.toLowerCase());
    const call = decodeFunctionData({ abi: guardAbi, data: tx.data! });
    expect(call.functionName).toBe('execute');
    expect(call.args).toEqual([intent, SIG_STRATEGY, SIG_RISK]);
    expect(await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` })).toBe(account.address);
  });

  it('keeps the priority fee at or below the max fee', async () => {
    const rawOf = async (p: SendPlan, baseFee = 500n * GWEI) => {
      const raws: Hex[] = [];
      await sendContractTx({ wallet, broadcast: [node('a', [], { baseFee })], to: GUARD, data: '0x', plan: p, beforeBroadcast: async (_, r) => void raws.push(r) });
      return signedTx(raws[0]!);
    };
    expect((await rawOf({ ...plan, maxPriorityFeePerGasWei: 2n * GWEI })).maxPriorityFeePerGas).toBe(2n * GWEI);
    expect((await rawOf({ ...plan, maxPriorityFeePerGasWei: 3_000n * GWEI })).maxPriorityFeePerGas).toBe(2_000n * GWEI);
    const tiny = await rawOf({ ...plan, maxFeePerGasCapWei: GWEI / 2n }, GWEI / 10n);
    expect(tiny.maxFeePerGas).toBe(GWEI / 2n);
    expect(tiny.maxPriorityFeePerGas).toBe(GWEI / 2n);
  });

  it('refuses before signing when the latest base fee is above the cap, and accepts it at the cap', async () => {
    const log: string[] = [];
    let wrote = false;
    const args = { wallet, guard: GUARD, intent, strategySignature: SIG_STRATEGY, riskSignature: SIG_RISK, plan };
    await expect(
      sendExecute({ ...args, broadcast: [node('a', log, { baseFee: 2_000n * GWEI + 1n }), node('b', log)], beforeBroadcast: async () => void (wrote = true) }),
    ).rejects.toThrow('TX_BASE_FEE_ABOVE_CAP');
    expect(log).toEqual(['a:getBlock']);
    expect(wrote).toBe(false);
    await expect(sendExecute({ ...args, broadcast: [node('a', [], { baseFee: 2_000n * GWEI })], beforeBroadcast: noWrite })).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    await expect(sendExecute({ ...args, broadcast: [node('a', [], { baseFee: null })], beforeBroadcast: noWrite })).rejects.toThrow('TX_BASE_FEE_UNAVAILABLE');
  });

  it('reads the base fee from the next client when the primary RPC is down, refusing only when none answers', async () => {
    const log: string[] = [];
    const down = node('down', log, { down: true, send: async () => Promise.reject(new Error('fetch failed')) });
    const reduce = { wallet, guard: GUARD, reasonCode: reasonCode('STOP_DRAWDOWN'), evidenceHash: EVIDENCE, plan };
    const hash = await sendEnterReduceOnly({ ...reduce, broadcast: [down, node('ok', log)], beforeBroadcast: async () => void log.push('before') });
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(log).toEqual(['down:getBlock', 'ok:getBlock', 'before', 'down:send', 'ok:send']);

    // A node answering without a base fee is skipped too.
    await expect(sendEnterReduceOnly({ ...reduce, broadcast: [node('legacy', [], { baseFee: null }), node('ok', [])], beforeBroadcast: noWrite })).resolves.toMatch(/^0x/);
    // An answer above the cap is a refusal, not a reason to ask the next client.
    const asked: string[] = [];
    await expect(
      sendEnterReduceOnly({ ...reduce, broadcast: [node('high', asked, { baseFee: 2_000n * GWEI + 1n }), node('ok', asked)], beforeBroadcast: noWrite }),
    ).rejects.toThrow('TX_BASE_FEE_ABOVE_CAP');
    expect(asked).toEqual(['high:getBlock']);

    const quiet: string[] = [];
    let wrote = false;
    await expect(
      sendEnterReduceOnly({ ...reduce, broadcast: [node('a', quiet, { down: true }), node('b', quiet, { down: true })], beforeBroadcast: async () => void (wrote = true) }),
    ).rejects.toThrow(/^TX_BASE_FEE_UNAVAILABLE$/);
    expect(quiet).toEqual(['a:getBlock', 'b:getBlock']);
    expect(wrote).toBe(false);
  });

  it('treats "already known" as accepted without asking anything else (waitMined decides)', async () => {
    const log: string[] = [];
    const known = node('a', log, { send: async () => Promise.reject(new Error('already known')) });
    const written: Hex[] = [];
    const hash = await sendContractTx({ wallet, broadcast: [known], to: GUARD, data: '0x', plan, beforeBroadcast: async (h) => void written.push(h) });
    expect(hash).toBe(written[0]);
    expect(log).toEqual(['a:getBlock', 'a:send']);
    expect(await sendContractTx({ wallet, broadcast: [failing('transaction already imported')], to: GUARD, data: '0x', plan, beforeBroadcast: noWrite })).toMatch(/^0x/);
  });

  it('on "nonce too low" asks that node for the hash: known is accepted, unknown is TX_NONCE_USED', async () => {
    const log: string[] = [];
    const hash = await sendContractTx({ wallet, broadcast: [nonceTooLow('low', log, true)], to: GUARD, data: '0x', plan, beforeBroadcast: noWrite });
    expect(log).toEqual(['low:getBlock', 'low:send', `low:getTransaction:${hash}`]);

    const base = { wallet, to: GUARD, data: '0x' as Hex, plan, beforeBroadcast: noWrite };
    await expect(sendContractTx({ ...base, broadcast: [nonceTooLow('low', [], false)] })).rejects.toThrow(/^TX_NONCE_USED$/);
    await expect(sendContractTx({ ...base, broadcast: [nonceTooLow('a', [], false), nonceTooLow('b', [], false)] })).rejects.toThrow(/^TX_NONCE_USED$/);
    // Not every client says so: still unknown, so the generic failure (first client's reason).
    await expect(sendContractTx({ ...base, broadcast: [nonceTooLow('a', [], false), failing('boom')] })).rejects.toThrow(/^TX_BROADCAST_FAILED: TX_NONCE_USED$/);
    // One node that knows the hash is enough.
    await expect(sendContractTx({ ...base, broadcast: [nonceTooLow('a', [], false), nonceTooLow('b', [], true)] })).resolves.toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('does not read a failed hash lookup as proof the nonce went to another transaction', async () => {
    const lookupDown = {
      ...nonceTooLow('a', [], false),
      getTransaction: async () => Promise.reject(new Error('fetch failed')),
    } as unknown as PublicClient;
    await expect(sendContractTx({ wallet, broadcast: [lookupDown], to: GUARD, data: '0x', plan, beforeBroadcast: noWrite })).rejects.toThrow(
      /^TX_BROADCAST_FAILED: nonce too low: next nonce 6, tx nonce 5$/,
    );
  });

  it('reads "nonce too low" plus an unknown hash as TX_NONCE_USED through viem\'s http transport', async () => {
    const methods: string[] = [];
    const client = stubClient((method) => {
      methods.push(method);
      if (method === 'eth_getBlockByNumber') return { result: { number: '0x64', hash: HASH_A, timestamp: '0x6b49d200', baseFeePerGas: toHex(500n * GWEI), transactions: [] } };
      if (method === 'eth_sendRawTransaction') return { error: { code: -32000, message: 'nonce too low' } };
      if (method === 'eth_getTransactionByHash') return { result: null };
      return { error: { code: -32601, message: 'method not found' } };
    });
    await expect(sendContractTx({ wallet, broadcast: [client], to: GUARD, data: '0x', plan, beforeBroadcast: noWrite })).rejects.toThrow(/^TX_NONCE_USED$/);
    expect(methods).toEqual(['eth_getBlockByNumber', 'eth_sendRawTransaction', 'eth_getTransactionByHash']);
  });

  it('keeps looking at the other clients when one answers null instead of a hash', async () => {
    const log: string[] = [];
    const nullNode = node('null', log, { send: async () => null });
    const hash = await sendContractTx({ wallet, broadcast: [nullNode, node('ok', log)], to: GUARD, data: '0x', plan, beforeBroadcast: noWrite });
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(log).toEqual(['null:getBlock', 'null:send', 'ok:send']);
    await expect(sendContractTx({ wallet, broadcast: [node('null', [], { send: async () => null })], to: GUARD, data: '0x', plan, beforeBroadcast: noWrite })).rejects.toThrow(
      /^TX_BROADCAST_FAILED: TX_BAD_REPLY$/,
    );
    await expect(sendContractTx({ wallet, broadcast: [node('n', [], { send: async () => 42 })], to: GUARD, data: '0x', plan, beforeBroadcast: noWrite })).rejects.toThrow(
      /^TX_BROADCAST_FAILED: TX_BAD_REPLY$/,
    );
  });

  it('recognises a node\'s "already known" JSON-RPC error through viem\'s http transport', async () => {
    const methods: string[] = [];
    const client = stubClient((method) => {
      methods.push(method);
      if (method === 'eth_getBlockByNumber') return { result: { number: '0x64', hash: HASH_A, timestamp: '0x6b49d200', baseFeePerGas: toHex(500n * GWEI), transactions: [] } };
      if (method === 'eth_sendRawTransaction') return { error: { code: -32000, message: 'already known' } };
      return { error: { code: -32601, message: 'method not found' } };
    });
    const hash = await sendContractTx({ wallet, broadcast: [client], to: GUARD, data: '0x', plan, beforeBroadcast: noWrite });
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(methods).toEqual(['eth_getBlockByNumber', 'eth_sendRawTransaction']);
  });

  it('throws TX_BROADCAST_FAILED with the first message only when every client failed otherwise', async () => {
    const base = { wallet, to: GUARD, data: '0x' as Hex, plan, beforeBroadcast: noWrite };
    await expect(
      sendContractTx({ ...base, broadcast: [failing('insufficient funds for gas * price + value'), failing('replacement transaction underpriced')] }),
    ).rejects.toThrow(/^TX_BROADCAST_FAILED: insufficient funds for gas \* price \+ value$/);
    await expect(sendContractTx({ ...base, broadcast: [failing('boom'), node('ok', [])] })).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    // "unknown transaction" must not read as "known transaction".
    await expect(sendContractTx({ ...base, broadcast: [failing('unknown transaction type')] })).rejects.toThrow('TX_BROADCAST_FAILED: unknown transaction type');
    const liar = node('liar', [], { send: async () => bytes('00', 32) });
    await expect(sendContractTx({ ...base, broadcast: [liar] })).rejects.toThrow('TX_BROADCAST_FAILED: TX_HASH_MISMATCH');
  });

  it('never broadcasts when the write-ahead hook fails', async () => {
    const log: string[] = [];
    await expect(
      sendContractTx({
        wallet,
        broadcast: [node('a', log), node('b', log)],
        to: GUARD,
        data: '0x',
        plan,
        beforeBroadcast: async () => Promise.reject(new Error('DISK_FULL')),
      }),
    ).rejects.toThrow('DISK_FULL');
    expect(log).toEqual(['a:getBlock']);
  });

  it('refuses unusable inputs before reading or signing anything', async () => {
    const log: string[] = [];
    const base = { wallet, broadcast: [node('a', log)], to: GUARD, data: '0x' as Hex, plan, beforeBroadcast: noWrite };
    await expect(sendContractTx({ ...base, broadcast: [] })).rejects.toThrow('TX_NO_BROADCAST_CLIENT');
    const remote = { account: { type: 'json-rpc', address: account.address }, chain: hskChain } as unknown as WalletClient;
    await expect(sendContractTx({ ...base, wallet: remote })).rejects.toThrow('TX_ACCOUNT_NOT_LOCAL');
    const otherChain = { account, chain: { ...hskChain, id: 1 } } as unknown as WalletClient;
    await expect(sendContractTx({ ...base, wallet: otherChain })).rejects.toThrow('WRONG_CHAIN');
    await expect(sendContractTx({ ...base, to: '0x0000000000000000000000000000000000000000' })).rejects.toThrow('TX_TO_ZERO');
    for (const bad of [{ gas: 0n }, { maxFeePerGasCapWei: 0n }, { nonce: -1 }, { nonce: 1.5 }, { maxPriorityFeePerGasWei: -1n }]) {
      await expect(sendContractTx({ ...base, plan: { ...plan, ...bad } })).rejects.toThrow('TX_PLAN_INVALID');
    }
    const exec = { wallet, broadcast: [node('a', log)], intent, strategySignature: SIG_STRATEGY, riskSignature: SIG_RISK, plan, beforeBroadcast: noWrite };
    await expect(sendExecute({ ...exec, guard: '0x0000000000000000000000000000000000000000' })).rejects.toThrow('GUARD_UNDEPLOYED');
    await expect(sendExecute({ ...exec, guard: PAPER_GUARD })).rejects.toThrow('GUARD_IS_PAPER');
    expect(log).toEqual([]);
  });

  it('sends enterReduceOnly(reasonCode, evidenceHash) to the guard', async () => {
    const raws: Hex[] = [];
    const code = reasonCode('STOP_DRAWDOWN');
    await sendEnterReduceOnly({ wallet, broadcast: [node('a', [])], guard: GUARD, reasonCode: code, evidenceHash: EVIDENCE, plan, beforeBroadcast: async (_, r) => void raws.push(r) });
    const tx = signedTx(raws[0]!);
    expect(tx.to?.toLowerCase()).toBe(GUARD.toLowerCase());
    expect(decodeFunctionData({ abi: guardAbi, data: tx.data! })).toMatchObject({ functionName: 'enterReduceOnly', args: [code, EVIDENCE] });
  });

  it('sends arbitrary calldata to any contract (the anchor client uses this)', async () => {
    const raws: Hex[] = [];
    await sendContractTx({ wallet, broadcast: [node('a', [])], to: ANCHOR, data: '0xdeadbeef', plan, beforeBroadcast: async (_, r) => void raws.push(r) });
    const tx = signedTx(raws[0]!);
    expect(tx.to?.toLowerCase()).toBe(ANCHOR.toLowerCase());
    expect(tx.data).toBe('0xdeadbeef');
  });
});

describe('simulateExecute', () => {
  const revertWith = (data: Hex) =>
    stubClient((method) => (method === 'eth_call' ? { error: { code: 3, message: 'execution reverted', data } } : { result: '0x3dcd1' }));
  const sim = (client: PublicClient, blockNumber?: bigint) =>
    simulateExecute(client, { guard: GUARD, intent, strategySignature: SIG_STRATEGY, riskSignature: SIG_RISK, from: STRATEGY, blockNumber });

  it('simulates from `from` at the given block, then estimates gas', async () => {
    const calls: Record<string, unknown>[] = [];
    const client = {
      simulateContract: async (args: Record<string, unknown>) => void calls.push({ kind: 'simulate', ...args }),
      estimateContractGas: async (args: Record<string, unknown>) => {
        calls.push({ kind: 'estimate', ...args });
        return 253_105n;
      },
    } as unknown as PublicClient;
    expect(await sim(client, 30_000_001n)).toEqual({ ok: true, gasEstimate: 253_105n });
    expect(calls.map((c) => c.kind)).toEqual(['simulate', 'estimate']);
    for (const c of calls) {
      expect(c).toMatchObject({ address: GUARD, functionName: 'execute', account: STRATEGY, blockNumber: 30_000_001n });
      expect(c.args).toEqual([intent, SIG_STRATEGY, SIG_RISK]);
    }
  });

  it('decodes a guard custom error to its name through viem', async () => {
    expect(await sim(revertWith(encodeErrorResult({ abi: guardAbi, errorName: 'InvalidIntent' })))).toEqual({ ok: false, error: 'InvalidIntent' });
    const length = encodeErrorResult({ abi: guardAbi, errorName: 'ECDSAInvalidSignatureLength', args: [64n] });
    expect(await sim(revertWith(length))).toEqual({ ok: false, error: 'ECDSAInvalidSignatureLength' });
  });

  it('returns the reason of an Error(string) revert and the selector of an unknown one', async () => {
    const tooLittle = `0x08c379a0${encodeAbiParameters(parseAbiParameters('string'), ['Too little received']).slice(2)}` as Hex;
    expect(await sim(revertWith(tooLittle))).toEqual({ ok: false, error: 'Too little received' });
    expect(await sim(revertWith('0xdeadbeef'))).toEqual({ ok: false, error: 'UNKNOWN_ERROR_0xdeadbeef' });
  });

  it('decodes a revert from the gas estimate too, and reports a transport failure as one line', async () => {
    const budget = new ContractFunctionExecutionError(
      new ContractFunctionRevertedError({ abi: guardAbi, data: encodeErrorResult({ abi: guardAbi, errorName: 'BudgetExceeded' }), functionName: 'execute' }),
      { abi: guardAbi, functionName: 'execute', args: [intent, SIG_STRATEGY, SIG_RISK] },
    );
    const client = { simulateContract: async () => ({}), estimateContractGas: async () => Promise.reject(budget) } as unknown as PublicClient;
    expect(await sim(client)).toEqual({ ok: false, error: 'BudgetExceeded' });

    const down = createPublicClient({
      chain: hskChain,
      transport: http('http://stub.invalid', { retryCount: 0, fetchFn: async () => Promise.reject(new TypeError('fetch failed')) }),
    });
    const result = await sim(down);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/^[^\n]+$/);
  });

  it('throws for a guard address that cannot be live', async () => {
    const client = {} as PublicClient;
    await expect(simulateExecute(client, { guard: PAPER_GUARD, intent, strategySignature: SIG_STRATEGY, riskSignature: SIG_RISK, from: STRATEGY })).rejects.toThrow('GUARD_IS_PAPER');
  });
});

type FakeReceipt = {
  status: 'success' | 'reverted';
  blockNumber: bigint;
  blockHash: Hex;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  logs: Log[];
  transactionHash: Hex;
  l1Fee?: unknown;
};
const receipt = (blockNumber: bigint, blockHash: Hex, extra: Partial<FakeReceipt> = {}): FakeReceipt => ({
  status: 'success',
  blockNumber,
  blockHash,
  gasUsed: 253_105n,
  effectiveGasPrice: 500n * GWEI,
  logs: [],
  transactionHash: TX,
  l1Fee: '0x2a',
  ...extra,
});
const notFound = () => Promise.reject(new TransactionReceiptNotFoundError({ hash: TX }));

describe('waitMined', () => {
  it('returns once the receipt is `confirmations` blocks deep and still in the same block', async () => {
    let head = 99n;
    let polls = 0;
    const heads: unknown[] = [];
    const client = {
      getBlockNumber: async (args: unknown) => {
        heads.push(args);
        return (head += 1n);
      },
      getTransactionReceipt: async () => (++polls < 3 ? notFound() : receipt(100n, HASH_A)),
    };
    expect(await waitMined(client as never, TX, { pollMs: 1 })).toEqual({
      status: 'success',
      txHash: TX,
      blockNumber: 100n,
      blockHash: HASH_A,
      gasUsed: 253_105n,
      effectiveGasPrice: 500n * GWEI,
      l1Fee: 42n,
      logs: [],
    });
    expect(head).toBe(102n); // returned at head = block + 2 confirmations, not before
    expect(heads.every((a) => (a as { cacheTime?: number }).cacheTime === 0)).toBe(true);
  });

  it('passes a revert through and reads l1Fee as hex, bigint or absent', async () => {
    const once = (r: FakeReceipt) => ({ getBlockNumber: async () => 500n, getTransactionReceipt: async () => r });
    const reverted = await waitMined(once(receipt(100n, HASH_A, { status: 'reverted', l1Fee: undefined })) as never, TX, { confirmations: 0, pollMs: 1 });
    expect(reverted).toMatchObject({ status: 'reverted', l1Fee: null });
    expect(await waitMined(once(receipt(100n, HASH_A, { l1Fee: 7n })) as never, TX, { pollMs: 1 })).toMatchObject({ l1Fee: 7n });
  });

  it('times out when no receipt appears, without a lastSeenBlock', async () => {
    const client = { getTransactionReceipt: notFound, getBlockNumber: async () => 100n };
    const started = Date.now();
    expect(await waitMined(client as never, TX, { timeoutMs: 40, pollMs: 5 })).toStrictEqual({ status: 'timeout', txHash: TX });
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
  });

  it('times out with lastSeenBlock when the receipt never got deep enough', async () => {
    const client = { getTransactionReceipt: async () => receipt(100n, HASH_A), getBlockNumber: async () => 101n };
    expect(await waitMined(client as never, TX, { confirmations: 2, timeoutMs: 40, pollMs: 5 })).toStrictEqual({
      status: 'timeout',
      txHash: TX,
      lastSeenBlock: 100n,
    });
  });

  it('keeps waiting through a reorg and reports the block the transaction ended up in', async () => {
    let head = 99n;
    let reorged = false;
    const client = {
      getBlockNumber: async () => (head += 1n),
      getTransactionReceipt: async () => {
        if (head >= 102n) reorged = true; // at the confirmation re-check the receipt has moved to block 101
        return reorged ? receipt(101n, HASH_B) : receipt(100n, HASH_A);
      },
    };
    const result = await waitMined(client as never, TX, { confirmations: 2, pollMs: 1 });
    expect(result).toMatchObject({ status: 'success', blockNumber: 101n, blockHash: HASH_B });
    expect(head).toBe(103n); // 101 + 2: the new block got its own confirmations
  });

  it('never reports a receipt that vanished after the confirmations', async () => {
    let polls = 0;
    const client = { getBlockNumber: async () => 200n, getTransactionReceipt: async () => (++polls === 1 ? receipt(100n, HASH_A) : notFound()) };
    expect(await waitMined(client as never, TX, { timeoutMs: 40, pollMs: 5 })).toStrictEqual({ status: 'timeout', txHash: TX, lastSeenBlock: 100n });
    expect(polls).toBeGreaterThan(2);
  });

  it('refuses unusable options', async () => {
    const client = { getTransactionReceipt: notFound, getBlockNumber: async () => 1n };
    for (const opts of [{ confirmations: -1 }, { confirmations: 1.5 }, { pollMs: 0 }, { timeoutMs: Number.NaN }]) {
      await expect(waitMined(client as never, TX, opts)).rejects.toThrow('WAIT_OPTIONS_INVALID');
    }
  });
});

// Encoded by hand from the event signature, independently of guardAbi.
const TRADE_TOPIC = keccak256(toBytes('TradeExecuted(bytes32,uint64,uint32,uint8,uint256,uint256,bytes32,address,address)'));
const REDUCED_TOPIC = keccak256(toBytes('ReducedOnly(uint64,bytes32,bytes32)'));
const sessionTopic = pad(toHex(4n), { size: 32 });
function tradeLog(address: Address, intentHash: Hex, over: Partial<Log> = {}): Log {
  return {
    address,
    topics: [TRADE_TOPIC, intentHash, sessionTopic],
    data: encodeAbiParameters(parseAbiParameters('uint32, uint8, uint256, uint256, bytes32, address, address'), [7, 1, 2n * E18, 160_000n, EVIDENCE, STRATEGY, RISK]),
    blockNumber: 100n,
    blockHash: HASH_A,
    logIndex: 3,
    transactionHash: TX,
    transactionIndex: 0,
    removed: false,
    ...over,
  } as Log;
}

describe('readTradeExecuted', () => {
  const mine = bytes('44', 32);
  const reduced = {
    ...tradeLog(GUARD, mine),
    topics: [REDUCED_TOPIC, sessionTopic],
    data: encodeAbiParameters(parseAbiParameters('bytes32, bytes32'), [reasonCode('STOP'), EVIDENCE]),
  } as Log;

  it('decodes the guard event and ignores the same event from another address', () => {
    const decoded = readTradeExecuted([reduced, tradeLog(OTHER, bytes('45', 32)), tradeLog(GUARD, mine)], GUARD);
    expect(decoded).toEqual({
      intentHash: mine,
      sessionId: 4n,
      policyVersion: 7,
      direction: 1,
      amountInRaw: 2n * E18,
      actualOutRaw: 160_000n,
      evidenceHash: EVIDENCE,
      strategySigner: STRATEGY,
      riskSigner: RISK,
    });
    expect(readTradeExecuted([tradeLog(GUARD, mine)], GUARD.toLowerCase() as Address)?.intentHash).toBe(mine);
  });

  it('returns null when the guard emitted no TradeExecuted', () => {
    expect(readTradeExecuted([], GUARD)).toBeNull();
    expect(readTradeExecuted([tradeLog(OTHER, mine), reduced], GUARD)).toBeNull();
    expect(readTradeExecuted([tradeLog(GUARD, mine, { removed: true })], GUARD)).toBeNull();
  });
});

describe('reasonCode', () => {
  it('right-pads ASCII text to bytes32', () => {
    const code = reasonCode('STOP_DRAWDOWN');
    expect(code).toBe(stringToHex('STOP_DRAWDOWN', { size: 32 }));
    expect(code).toMatch(/^0x53544f505f/);
    expect(code).toHaveLength(66);
    expect(hexToString(code, { size: 32 })).toBe('STOP_DRAWDOWN');
    expect(reasonCode('x'.repeat(31))).toHaveLength(66);
  });

  it('refuses empty, over-long and non-ASCII text', () => {
    for (const bad of ['', 'x'.repeat(32), 'stop é', 'line\nbreak', '\u0000']) {
      expect(() => reasonCode(bad)).toThrow('REASON_CODE_INVALID');
    }
  });
});

describe('readGasPrice', () => {
  it('returns the latest base fee and the node gas price', async () => {
    const client = { getBlock: async () => ({ baseFeePerGas: 500n * GWEI }), getGasPrice: async () => 501n * GWEI };
    expect(await readGasPrice(client as never)).toEqual({ baseFeeWei: 500n * GWEI, gasPriceWei: 501n * GWEI });
    const legacy = { getBlock: async () => ({ baseFeePerGas: null }), getGasPrice: async () => 1n };
    await expect(readGasPrice(legacy as never)).rejects.toThrow('TX_BASE_FEE_UNAVAILABLE');
  });
});
