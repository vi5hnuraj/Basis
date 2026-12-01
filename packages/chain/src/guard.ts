import canonicalize from 'canonicalize';
import { erc20Abi, getAddress, keccak256, parseAbi, toBytes, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import type { SessionPolicy } from '../../shared/src/index.js';
import type { Snapshot } from '../../strategy/src/index.js';
import { PAPER_GUARD } from './intent.js';
import { HSK } from './pool.js';

/**
 * The guard functions, events and errors this package calls or decodes. Const fragments, because viem only infers
 * types from a const ABI and a JSON import is not one; tests/chain/guard.test.ts checks every fragment against
 * contracts/abi/TradingSessionGuard.json so the two cannot drift. Every custom error is listed so any revert decodes.
 */
export const guardAbi = parseAbi([
  'struct TradeIntent { uint64 sessionId; uint32 policyVersion; bytes32 strategyPolicyHash; uint256 intentNonce; uint8 direction; uint256 amountInRaw; uint256 referenceAmountOutRaw; uint256 amountOutMinimumRaw; uint64 quoteObservedAt; uint256 quoteBlockNumber; bytes32 quoteBlockHash; uint64 deadline; bytes32 evidenceHash; }',
  'function owner() view returns (address)',
  'function status() view returns (uint8)',
  'function sessionId() view returns (uint64)',
  'function policyVersion() view returns (uint32)',
  'function intentNonce() view returns (uint256)',
  'function policy() view returns (uint8 mode, uint64 validAfter, uint64 validUntil, address strategySigner, address riskSigner, bytes32 strategyPolicyHash, uint256 maxBuyPerTradeQuoteRaw, uint256 maxSessionGrossBuyQuoteRaw, uint256 maxUtcDayGrossBuyQuoteRaw, uint256 maxRiskInventoryRaw, uint256 maxSellPerTradeRiskRaw, uint32 minTradeIntervalSec, uint16 maxQuoteSlippageBps, uint32 maxQuoteAgeSec, uint32 maxIntentTtlSec, uint256 exitMaxPerTradeRiskRaw, uint32 exitMinIntervalSec, uint64 exitValidUntil)',
  'function allocatedQuoteRaw() view returns (uint256)',
  'function allocatedRiskRaw() view returns (uint256)',
  'function sessionGrossBuyQuoteRaw() view returns (uint256)',
  'function utcDayGrossBuyQuoteRaw(uint256 utcDay) view returns (uint256 grossBuyQuoteRaw)',
  'function lastTradeAt() view returns (uint256)',
  'function lastExitAt() view returns (uint256)',
  'function hashIntent(TradeIntent i) view returns (bytes32)',
  'function execute(TradeIntent i, bytes strategySignature, bytes riskSignature) returns (uint256 actualOutRaw)',
  'function enterReduceOnly(bytes32 reasonCode, bytes32 evidenceHash)',
  'event TradeExecuted(bytes32 indexed intentHash, uint64 indexed sessionId, uint32 policyVersion, uint8 direction, uint256 amountInRaw, uint256 actualOutRaw, bytes32 evidenceHash, address strategySigner, address riskSigner)',
  'event ReducedOnly(uint64 indexed sessionId, bytes32 reasonCode, bytes32 evidenceHash)',
  'error AllocationNotCovered()',
  'error BudgetExceeded()',
  'error ECDSAInvalidSignature()',
  'error ECDSAInvalidSignatureLength(uint256 length)',
  'error ECDSAInvalidSignatureS(bytes32 s)',
  'error InvalidBalanceDelta()',
  'error InvalidConfiguration()',
  'error InvalidIntent()',
  'error InvalidShortString()',
  'error InvalidSignatures()',
  'error InvalidState()',
  'error NativeTransferFailed()',
  'error OwnableInvalidOwner(address owner)',
  'error OwnableUnauthorizedAccount(address account)',
  'error OwnershipRenunciationDisabled()',
  'error ReentrancyGuardReentrantCall()',
  'error SafeERC20FailedOperation(address token)',
  'error StringTooLong(string str)',
  'error UnsupportedOracleMode()',
]);

/** Refuses addresses that cannot hold a deployed guard: zero, and the PAPER_VIRTUAL signing placeholder. */
export function assertLiveGuard(guard: Address): Address {
  const address = getAddress(guard);
  if (address === zeroAddress) throw Error('GUARD_UNDEPLOYED');
  if (address === PAPER_GUARD) throw Error('GUARD_IS_PAPER');
  return address;
}

export interface PinnedBlock {
  number: bigint;
  hash: Hex;
  timestamp: bigint;
}

/**
 * The block every read of one decision is pinned to. A block behind the head by default: load-balanced RPC
 * backends may not all have the newest block yet, and it is less likely to be reorged away.
 */
export async function pinBlock(client: Pick<PublicClient, 'getBlock'>, lag = 1n): Promise<PinnedBlock> {
  if (lag < 0n) throw Error('PIN_LAG_INVALID');
  const head = await client.getBlock();
  if (head.number < lag) throw Error('PIN_BLOCK_UNAVAILABLE');
  const block = lag === 0n ? head : await client.getBlock({ blockNumber: head.number - lag });
  if (block.number !== head.number - lag) throw Error('PIN_BLOCK_UNAVAILABLE');
  return { number: block.number, hash: block.hash, timestamp: block.timestamp };
}

export type GuardStatus = 'PAUSED' | 'ACTIVE' | 'REDUCE_ONLY' | 'EXPIRED';

export interface OnchainPolicy {
  mode: 'BOUNDED_EXECUTION' | 'ORACLE_GUARDED';
  validAfter: bigint;
  validUntil: bigint;
  strategySigner: Address;
  riskSigner: Address;
  strategyPolicyHash: Hex;
  maxBuyPerTradeQuoteRaw: bigint;
  maxSessionGrossBuyQuoteRaw: bigint;
  maxUtcDayGrossBuyQuoteRaw: bigint;
  maxRiskInventoryRaw: bigint;
  maxSellPerTradeRiskRaw: bigint;
  minTradeIntervalSec: number;
  maxQuoteSlippageBps: number;
  maxQuoteAgeSec: number;
  maxIntentTtlSec: number;
  exitMaxPerTradeRiskRaw: bigint;
  exitMinIntervalSec: number;
  exitValidUntil: bigint;
}

export interface GuardState {
  address: Address;
  block: PinnedBlock;
  owner: Address;
  status: GuardStatus;
  sessionId: bigint;
  policyVersion: number;
  intentNonce: bigint;
  policy: OnchainPolicy;
  /** USDT balanceOf(guard): may exceed the allocation (donations, unallocated deposits). */
  quoteBalanceRaw: bigint;
  /** WHSK balanceOf(guard). */
  riskBalanceRaw: bigint;
  allocatedQuoteRaw: bigint;
  allocatedRiskRaw: bigint;
  sessionGrossBuyQuoteRaw: bigint;
  dayGrossBuyQuoteRaw: bigint;
  lastTradeAt: bigint;
  lastExitAt: bigint;
}

// Index = the Solidity enum value.
const STATUSES = ['PAUSED', 'ACTIVE', 'REDUCE_ONLY', 'EXPIRED'] as const;
const MODES = ['BOUNDED_EXECUTION', 'ORACLE_GUARDED'] as const;

/** Every read pinned to block.number. dayGrossBuyQuoteRaw = utcDayGrossBuyQuoteRaw(block.timestamp / 86400). Balances = USDT/WHSK balanceOf(guard). */
export async function readGuardAt(client: Pick<PublicClient, 'readContract'>, guard: Address, block: PinnedBlock): Promise<GuardState> {
  const address = assertLiveGuard(guard);
  const at = { address, abi: guardAbi, blockNumber: block.number } as const;
  const balanceAt = (token: Address) =>
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [address], blockNumber: block.number });
  const [
    owner,
    status,
    sessionId,
    policyVersion,
    intentNonce,
    policy,
    allocatedQuoteRaw,
    allocatedRiskRaw,
    sessionGrossBuyQuoteRaw,
    dayGrossBuyQuoteRaw,
    lastTradeAt,
    lastExitAt,
    quoteBalanceRaw,
    riskBalanceRaw,
  ] = await Promise.all([
    client.readContract({ ...at, functionName: 'owner' }),
    client.readContract({ ...at, functionName: 'status' }),
    client.readContract({ ...at, functionName: 'sessionId' }),
    client.readContract({ ...at, functionName: 'policyVersion' }),
    client.readContract({ ...at, functionName: 'intentNonce' }),
    client.readContract({ ...at, functionName: 'policy' }),
    client.readContract({ ...at, functionName: 'allocatedQuoteRaw' }),
    client.readContract({ ...at, functionName: 'allocatedRiskRaw' }),
    client.readContract({ ...at, functionName: 'sessionGrossBuyQuoteRaw' }),
    // The guard keys daily spend by block.timestamp / 1 days; the same day index at the pinned block.
    client.readContract({ ...at, functionName: 'utcDayGrossBuyQuoteRaw', args: [block.timestamp / 86_400n] }),
    client.readContract({ ...at, functionName: 'lastTradeAt' }),
    client.readContract({ ...at, functionName: 'lastExitAt' }),
    balanceAt(HSK.USDT),
    balanceAt(HSK.WHSK),
  ]);
  const guardStatus = STATUSES[status];
  if (guardStatus === undefined) throw Error('GUARD_STATUS_UNKNOWN');
  // policy() returns the struct as a tuple, in the field order of TradingSessionGuard.SessionPolicy.
  const [
    mode,
    validAfter,
    validUntil,
    strategySigner,
    riskSigner,
    strategyPolicyHash,
    maxBuyPerTradeQuoteRaw,
    maxSessionGrossBuyQuoteRaw,
    maxUtcDayGrossBuyQuoteRaw,
    maxRiskInventoryRaw,
    maxSellPerTradeRiskRaw,
    minTradeIntervalSec,
    maxQuoteSlippageBps,
    maxQuoteAgeSec,
    maxIntentTtlSec,
    exitMaxPerTradeRiskRaw,
    exitMinIntervalSec,
    exitValidUntil,
  ] = policy;
  const policyMode = MODES[mode];
  if (policyMode === undefined) throw Error('GUARD_MODE_UNKNOWN');
  return {
    address,
    block,
    owner,
    status: guardStatus,
    sessionId,
    policyVersion,
    intentNonce,
    policy: {
      mode: policyMode,
      validAfter,
      validUntil,
      strategySigner,
      riskSigner,
      strategyPolicyHash,
      maxBuyPerTradeQuoteRaw,
      maxSessionGrossBuyQuoteRaw,
      maxUtcDayGrossBuyQuoteRaw,
      maxRiskInventoryRaw,
      maxSellPerTradeRiskRaw,
      minTradeIntervalSec,
      maxQuoteSlippageBps,
      maxQuoteAgeSec,
      maxIntentTtlSec,
      exitMaxPerTradeRiskRaw,
      exitMinIntervalSec,
      exitValidUntil,
    },
    quoteBalanceRaw,
    riskBalanceRaw,
    allocatedQuoteRaw,
    allocatedRiskRaw,
    sessionGrossBuyQuoteRaw,
    dayGrossBuyQuoteRaw,
    lastTradeAt,
    lastExitAt,
  };
}

/** uint seconds as a JS number. A far-future bound (e.g. type(uint64).max) is clamped, staying far in the future. */
const seconds = (x: bigint): number => (x > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(x));

/** Shared-shape policy (decimal strings). version = policyVersion; status PAUSED with sessionId 0 (never started) maps to 'CLOSED'. */
export function toSessionPolicy(g: GuardState): SessionPolicy {
  const p = g.policy;
  return {
    version: g.policyVersion.toString(),
    mode: p.mode,
    status: g.status === 'PAUSED' && g.sessionId === 0n ? 'CLOSED' : g.status,
    maxBuyPerTradeQuoteRaw: p.maxBuyPerTradeQuoteRaw.toString(),
    maxSessionGrossBuyQuoteRaw: p.maxSessionGrossBuyQuoteRaw.toString(),
    maxUtcDayGrossBuyQuoteRaw: p.maxUtcDayGrossBuyQuoteRaw.toString(),
    maxRiskInventoryRaw: p.maxRiskInventoryRaw.toString(),
    maxSellPerTradeRiskRaw: p.maxSellPerTradeRiskRaw.toString(),
    exitMaxPerTradeRiskRaw: p.exitMaxPerTradeRiskRaw.toString(),
    minTradeIntervalSec: p.minTradeIntervalSec,
    exitMinIntervalSec: p.exitMinIntervalSec,
    maxQuoteSlippageBps: p.maxQuoteSlippageBps,
    maxQuoteAgeSec: p.maxQuoteAgeSec,
    maxIntentTtlSec: p.maxIntentTtlSec,
    validAfter: seconds(p.validAfter),
    validUntil: seconds(p.validUntil),
    exitValidUntil: seconds(p.exitValidUntil),
  };
}

// RFC 8785 via the canonicalize package directly: importing packages/evidence here would create a package cycle.
function canonicalJson(value: unknown): string {
  const c = canonicalize(value);
  if (typeof c !== 'string') throw Error('SNAPSHOT_NOT_CANONICAL');
  return c;
}

/**
 * Strategy Snapshot. hash = keccak256(canonicalJson(<all snapshot fields except hash>)), policyHash = policy.strategyPolicyHash.
 * The balances are the guard's allocations, not balanceOf: execute() checks budgets against allocations, and the raw
 * balance can include donations the agent may not trade.
 */
export function toSnapshot(g: GuardState, opts: { now: number; observedAt: number; indicativeRiskValueQuoteRaw: bigint }): Snapshot {
  for (const t of [opts.now, opts.observedAt]) if (!Number.isSafeInteger(t) || t < 0) throw Error('SNAPSHOT_TIME_INVALID');
  if (opts.indicativeRiskValueQuoteRaw < 0n) throw Error('SNAPSHOT_VALUE_INVALID');
  const body: Omit<Snapshot, 'hash'> = {
    policyHash: g.policy.strategyPolicyHash,
    now: opts.now,
    observedAt: opts.observedAt,
    quoteBalanceRaw: g.allocatedQuoteRaw.toString(),
    riskBalanceRaw: g.allocatedRiskRaw.toString(),
    indicativeRiskValueQuoteRaw: opts.indicativeRiskValueQuoteRaw.toString(),
    sessionGrossBuyRaw: g.sessionGrossBuyQuoteRaw.toString(),
    dayGrossBuyRaw: g.dayGrossBuyQuoteRaw.toString(),
    lastTradeAt: seconds(g.lastTradeAt),
    lastExitAt: seconds(g.lastExitAt),
  };
  return { ...body, hash: keccak256(toBytes(canonicalJson(body))) };
}
