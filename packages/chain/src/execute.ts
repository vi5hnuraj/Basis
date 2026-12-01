import {
  BaseError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseEventLogs,
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type WalletClient,
} from 'viem';
import type { TradeIntent } from '../../shared/src/trade-intent.js';
import { hskChain } from './client.js';
import { assertLiveGuard, guardAbi } from './guard.js';

const firstLine = (s: string): string => (s.split('\n')[0] ?? '').trim().slice(0, 200) || 'UNKNOWN_ERROR';

/** The guard's custom error name when the revert decodes (e.g. 'InvalidIntent'), the reason for Error(string)/Panic, else the short message. */
function revertName(err: unknown): string {
  if (!(err instanceof BaseError)) return firstLine(err instanceof Error ? err.message : String(err));
  const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (reverted instanceof ContractFunctionRevertedError) {
    const name = reverted.data?.errorName;
    if (name !== undefined && name !== 'Error' && name !== 'Panic') return name;
    if (reverted.reason) return firstLine(reverted.reason);
    if (reverted.signature) return `UNKNOWN_ERROR_${reverted.signature}`;
  }
  return firstLine(err.shortMessage);
}

export type SimResult = { ok: true; gasEstimate: bigint } | { ok: false; error: string };

/** eth_call then eth_estimateGas of execute(), from `from`, at `blockNumber` when given. Chain-side failures return ok: false. */
export async function simulateExecute(
  client: PublicClient,
  a: { guard: Address; intent: TradeIntent; strategySignature: Hex; riskSignature: Hex; from: Address; blockNumber?: bigint },
): Promise<SimResult> {
  const call = {
    address: assertLiveGuard(a.guard),
    abi: guardAbi,
    functionName: 'execute',
    args: [a.intent, a.strategySignature, a.riskSignature],
    account: a.from,
    blockNumber: a.blockNumber,
  } as const;
  try {
    await client.simulateContract(call);
    return { ok: true, gasEstimate: await client.estimateContractGas(call) };
  } catch (err) {
    return { ok: false, error: revertName(err) };
  }
}

export interface SendPlan {
  gas: bigint;
  maxFeePerGasCapWei: bigint;
  maxPriorityFeePerGasWei?: bigint;
  nonce: number;
}

type BeforeBroadcast = (txHash: Hex, rawTx: Hex) => Promise<void>;

const ONE_GWEI = 1_000_000_000n;
// A node that already holds (or already mined) this exact transaction: not a failure, waitMined decides.
// `\bknown` so that "unknown transaction ..." does not match.
const ALREADY_ACCEPTED = /already known|\bknown transaction|alreadyknown|already imported|nonce too low/i;

const isAlreadyAccepted = (e: unknown): boolean =>
  ALREADY_ACCEPTED.test(e instanceof BaseError ? `${e.details}\n${e.message}` : e instanceof Error ? e.message : String(e));

// details holds the node's own message for RPC errors; message would add the URL and request body.
const errorText = (e: unknown): string =>
  e instanceof BaseError ? firstLine(e.details || e.shortMessage) : firstLine(e instanceof Error ? e.message : String(e));

/**
 * Signs an EIP-1559 transaction locally, computes its hash, awaits beforeBroadcast(hash, raw) (write-ahead), then
 * sends the raw transaction to every client. Refuses before signing if the latest base fee (from broadcast[0]) is above
 * the cap. Throws TX_BROADCAST_FAILED only when every client failed for a reason other than already having it.
 */
export async function sendContractTx(a: {
  wallet: WalletClient;
  broadcast: PublicClient[];
  to: Address;
  data: Hex;
  plan: SendPlan;
  beforeBroadcast: BeforeBroadcast;
}): Promise<Hex> {
  const { wallet, broadcast, plan } = a;
  const account = wallet.account;
  if (account?.type !== 'local') throw Error('TX_ACCOUNT_NOT_LOCAL');
  if (wallet.chain !== undefined && wallet.chain.id !== hskChain.id) throw Error('WRONG_CHAIN');
  const first = broadcast[0];
  if (first === undefined) throw Error('TX_NO_BROADCAST_CLIENT');
  const to = getAddress(a.to);
  if (to === zeroAddress) throw Error('TX_TO_ZERO');
  if (
    plan.gas <= 0n ||
    plan.maxFeePerGasCapWei <= 0n ||
    !Number.isSafeInteger(plan.nonce) ||
    plan.nonce < 0 ||
    (plan.maxPriorityFeePerGasWei !== undefined && plan.maxPriorityFeePerGasWei < 0n)
  ) {
    throw Error('TX_PLAN_INVALID');
  }
  const tip = plan.maxPriorityFeePerGasWei ?? ONE_GWEI;
  const maxPriorityFeePerGas = tip < plan.maxFeePerGasCapWei ? tip : plan.maxFeePerGasCapWei;

  const { baseFeePerGas } = await first.getBlock({ blockTag: 'latest' });
  if (baseFeePerGas === null) throw Error('TX_BASE_FEE_UNAVAILABLE');
  if (baseFeePerGas > plan.maxFeePerGasCapWei) throw Error('TX_BASE_FEE_ABOVE_CAP');

  // Chain id fixed to 177 (EIP-155): the signed transaction is not valid on any other chain.
  const rawTx = await account.signTransaction({
    type: 'eip1559',
    chainId: hskChain.id,
    nonce: plan.nonce,
    gas: plan.gas,
    maxFeePerGas: plan.maxFeePerGasCapWei,
    maxPriorityFeePerGas,
    to,
    data: a.data,
    value: 0n,
  });
  const txHash = keccak256(rawTx);
  await a.beforeBroadcast(txHash, rawTx);

  const results = await Promise.allSettled(broadcast.map(async (c) => c.sendRawTransaction({ serializedTransaction: rawTx })));
  const failures: string[] = [];
  for (const r of results) {
    if (r.status === 'fulfilled') {
      if (r.value.toLowerCase() === txHash) return txHash;
      failures.push('TX_HASH_MISMATCH');
    } else if (isAlreadyAccepted(r.reason)) {
      return txHash;
    } else {
      failures.push(errorText(r.reason));
    }
  }
  throw Error(`TX_BROADCAST_FAILED: ${failures[0]}`);
}

export async function sendExecute(a: {
  wallet: WalletClient;
  broadcast: PublicClient[];
  guard: Address;
  intent: TradeIntent;
  strategySignature: Hex;
  riskSignature: Hex;
  plan: SendPlan;
  beforeBroadcast: BeforeBroadcast;
}): Promise<Hex> {
  const to = assertLiveGuard(a.guard);
  const data = encodeFunctionData({ abi: guardAbi, functionName: 'execute', args: [a.intent, a.strategySignature, a.riskSignature] });
  return sendContractTx({ wallet: a.wallet, broadcast: a.broadcast, to, data, plan: a.plan, beforeBroadcast: a.beforeBroadcast });
}

export async function sendEnterReduceOnly(a: {
  wallet: WalletClient;
  broadcast: PublicClient[];
  guard: Address;
  reasonCode: Hex;
  evidenceHash: Hex;
  plan: SendPlan;
  beforeBroadcast: BeforeBroadcast;
}): Promise<Hex> {
  const to = assertLiveGuard(a.guard);
  const data = encodeFunctionData({ abi: guardAbi, functionName: 'enterReduceOnly', args: [a.reasonCode, a.evidenceHash] });
  return sendContractTx({ wallet: a.wallet, broadcast: a.broadcast, to, data, plan: a.plan, beforeBroadcast: a.beforeBroadcast });
}

export interface MinedResult {
  status: 'success' | 'reverted';
  txHash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  /** OP Stack L1 data fee from the receipt; null when the receipt has none. */
  l1Fee: bigint | null;
  logs: Log[];
}

type Receipt = Awaited<ReturnType<PublicClient['getTransactionReceipt']>>;

// Not found and transient RPC errors look the same here: both mean "poll again".
const receiptOrNull = (client: PublicClient, hash: Hex): Promise<Receipt | null> =>
  client.getTransactionReceipt({ hash }).catch(() => null);

function l1FeeOf(receipt: Receipt): bigint | null {
  // Without OP Stack formatters viem passes the field through as hex.
  const fee = (receipt as { l1Fee?: unknown }).l1Fee;
  if (typeof fee === 'bigint') return fee;
  if (typeof fee === 'string' && /^0x[0-9a-fA-F]+$/.test(fee)) return BigInt(fee);
  return null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Trusts only the receipt's block; waits `confirmations` blocks past it and re-checks the receipt is still there. */
export async function waitMined(
  client: PublicClient,
  txHash: Hex,
  opts: { confirmations?: number; timeoutMs?: number; pollMs?: number } = {},
): Promise<MinedResult | { status: 'timeout'; txHash: Hex }> {
  const confirmations = opts.confirmations ?? 2;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const pollMs = opts.pollMs ?? 1_000;
  if (!Number.isSafeInteger(confirmations) || confirmations < 0 || !(timeoutMs >= 0) || !(pollMs > 0)) {
    throw Error('WAIT_OPTIONS_INVALID');
  }
  const deadline = Date.now() + timeoutMs;
  let seen: Receipt | null = null;
  for (;;) {
    if (seen === null) seen = await receiptOrNull(client, txHash);
    if (seen !== null) {
      const head = await client.getBlockNumber({ cacheTime: 0 }).catch(() => null);
      if (head !== null && head >= seen.blockNumber + BigInt(confirmations)) {
        const again = await receiptOrNull(client, txHash);
        // Same block hash after the confirmations: the block holding the transaction is still canonical.
        if (again !== null && again.blockHash === seen.blockHash) {
          return {
            status: again.status,
            txHash,
            blockNumber: again.blockNumber,
            blockHash: again.blockHash,
            gasUsed: again.gasUsed,
            effectiveGasPrice: again.effectiveGasPrice,
            l1Fee: l1FeeOf(again),
            logs: again.logs,
          };
        }
        // Reorged into another block (wait again from there) or dropped (look for it again).
        seen = again;
      }
    }
    const left = deadline - Date.now();
    if (left <= 0) return { status: 'timeout', txHash };
    await sleep(Math.min(pollMs, left));
  }
}

export interface TradeExecutedEvent {
  intentHash: Hex;
  sessionId: bigint;
  policyVersion: number;
  direction: 0 | 1;
  amountInRaw: bigint;
  actualOutRaw: bigint;
  evidenceHash: Hex;
  strategySigner: Address;
  riskSigner: Address;
}

/** The first TradeExecuted emitted by `guard` in `logs`; logs from any other address are ignored. */
export function readTradeExecuted(logs: Log[], guard: Address): TradeExecutedEvent | null {
  const address = getAddress(guard).toLowerCase();
  const own = logs.filter((l) => !l.removed && l.address.toLowerCase() === address);
  const [hit] = parseEventLogs({ abi: guardAbi, eventName: 'TradeExecuted', logs: own });
  if (hit === undefined) return null;
  const e = hit.args;
  if (e.direction !== 0 && e.direction !== 1) throw Error('EVENT_DIRECTION_INVALID');
  return {
    intentHash: e.intentHash,
    sessionId: e.sessionId,
    policyVersion: e.policyVersion,
    direction: e.direction,
    amountInRaw: e.amountInRaw,
    actualOutRaw: e.actualOutRaw,
    evidenceHash: e.evidenceHash,
    strategySigner: e.strategySigner,
    riskSigner: e.riskSigner,
  };
}

/** stringToHex(text, { size: 32 }); printable ASCII (one byte per character), at most 31 characters. */
export function reasonCode(text: string): Hex {
  if (typeof text !== 'string' || !/^[\x20-\x7e]{1,31}$/.test(text)) throw Error('REASON_CODE_INVALID');
  return stringToHex(text, { size: 32 });
}

export async function readGasPrice(client: Pick<PublicClient, 'getBlock' | 'getGasPrice'>): Promise<{ baseFeeWei: bigint; gasPriceWei: bigint }> {
  const [block, gasPriceWei] = await Promise.all([client.getBlock({ blockTag: 'latest' }), client.getGasPrice()]);
  if (block.baseFeePerGas === null) throw Error('TX_BASE_FEE_UNAVAILABLE');
  return { baseFeeWei: block.baseFeePerGas, gasPriceWei };
}
