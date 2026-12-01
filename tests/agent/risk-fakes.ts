import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TransactionReceiptNotFoundError, getAddress, keccak256, numberToHex, type Address, type Hex, type PublicClient } from 'viem';
import { HSK } from '../../packages/chain/src/pool.js';
import { depthQuoteRaw, type FeedResult, type FeedSample } from '../../packages/exchange/src/feed.js';
import { EvidenceLog } from '../../packages/evidence/src/log.js';
import { parseUnitsStrict } from '../../packages/shared/src/index.js';

/** Offline fakes for the risk process tests: a public client, an exchange feed and a journal in a temp directory. */

export const E12 = 10n ** 12n;
export const E18 = 10n ** 18n;
export const E30 = 10n ** 30n;

/** An exact decimal price as an 18-decimal integer. */
export const wad = (s: string): bigint => BigInt(parseUnitsStrict(s, 18));
export const hash32 = (byte: string): Hex => `0x${byte.repeat(32)}`;
export const addr = (byte: string): Address => getAddress(`0x${byte.repeat(20)}`);

export const NOW_SEC = 1_800_000_000;
export const NOW_MS = NOW_SEC * 1000;
/** The strategy's decision block: two seconds old at NOW_SEC; the head is one block later. */
export const BLOCK_N = 30_870_512n;

export const blockHashOf = (n: bigint): Hex => keccak256(numberToHex(n, { size: 32 }));
const blockTimeOf = (n: bigint): bigint => BigInt(NOW_SEC - 2) + 2n * (n - BLOCK_N);

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/** sqrtPriceX96 of the WHSK/USDT pool (WHSK is token0) for a marginal price in USDT per WHSK (wad). */
export const sqrtPriceX96For = (priceWad: bigint): bigint => isqrt((priceWad << 192n) / E30);

export type Direction = 'BUY' | 'SELL';

export interface FakeReceipt {
  status: 'success' | 'reverted';
  transactionHash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  logs: never[];
}

export const GUARD = addr('ab');
export const ANCHOR = addr('cd');
export const OWNER = addr('0a');
export const STRATEGY_SIGNER = addr('5a');

/** Every getter readGuardAt calls, as a mutable record. The policy tuple is in TradingSessionGuard.SessionPolicy order. */
export function guardValues(o: {
  riskSigner: Address;
  policyHash: Hex;
  status?: number;
  sessionId?: bigint;
  policyVersion?: number;
  intentNonce?: bigint;
  maxIntentTtlSec?: number;
  allocatedQuoteRaw?: bigint;
  allocatedRiskRaw?: bigint;
}): Record<string, unknown> {
  return {
    owner: OWNER,
    status: o.status ?? 1,
    sessionId: o.sessionId ?? 3n,
    policyVersion: o.policyVersion ?? 2,
    intentNonce: o.intentNonce ?? 7n,
    policy: [
      0, // BOUNDED_EXECUTION
      BigInt(NOW_SEC - 3600), // validAfter
      BigInt(NOW_SEC + 7200), // validUntil
      STRATEGY_SIGNER,
      o.riskSigner,
      o.policyHash,
      25_000_000n, // maxBuyPerTradeQuoteRaw
      200_000_000n, // maxSessionGrossBuyQuoteRaw
      100_000_000n, // maxUtcDayGrossBuyQuoteRaw
      1_500n * E18, // maxRiskInventoryRaw
      1_500n * E18, // maxSellPerTradeRiskRaw
      60, // minTradeIntervalSec
      100, // maxQuoteSlippageBps
      30, // maxQuoteAgeSec
      o.maxIntentTtlSec ?? 60, // maxIntentTtlSec
      1_500n * E18, // exitMaxPerTradeRiskRaw
      10, // exitMinIntervalSec
      BigInt(NOW_SEC + 90_000), // exitValidUntil
    ],
    allocatedQuoteRaw: o.allocatedQuoteRaw ?? 60_000_000n,
    allocatedRiskRaw: o.allocatedRiskRaw ?? 0n,
    sessionGrossBuyQuoteRaw: 0n,
    utcDayGrossBuyQuoteRaw: 0n,
    lastTradeAt: 0n,
    lastExitAt: 0n,
  };
}

/**
 * One fake chain: blocks (a deterministic hash and a 2 s spacing per number), the pool (slot0, liquidity), the quoter
 * (a flat price per direction), gas, the guard's getters, and enough of the transaction side for the keeper.
 */
export class FakeChain {
  head = BLOCK_N + 1n;
  gasPriceWei = 500_000_000_000n;
  baseFeeWei = 500_000_000_000n;
  /** Marginal pool price (the cross-check reference). */
  poolPriceWad = wad('0.0805');
  liquidity = 1_475_813_786_831_558_685n;
  /** USDT per WHSK paid on a pool BUY and received on a pool SELL (fee and impact folded in). */
  buyPriceWad = wad('0.0799');
  sellPriceWad = wad('0.0797');
  quoteFails = false;
  /** Receipt lookups fail like a dead RPC instead of answering "not found". */
  receiptLookupFails = false;
  /** Every nonce read fails. */
  nonceFails = false;
  /** A block whose hash is not the default one (a reorg). */
  readonly blockHashes = new Map<bigint, Hex>();
  /** Runs before every block read, with the block number asked for. */
  onBlockRead: ((n: bigint) => void) | null = null;
  guard: Record<string, unknown> | null = null;
  latestNonce = 0;
  pendingNonce = 0;
  /** Every raw transaction broadcast, repeats included. */
  readonly broadcasts: Hex[] = [];
  readonly receipts = new Map<Hex, FakeReceipt>();
  onBroadcast: ((raw: Hex) => void) | null = null;
  /** functionName of every readContract / simulateContract, and 'getBlock' per block read. */
  readonly reads: string[] = [];

  quoteOut(direction: Direction, amountIn: bigint): bigint {
    if (this.quoteFails) throw Error('execution reverted');
    return direction === 'BUY' ? (amountIn * E12 * E18) / this.buyPriceWad : (amountIn * this.sellPriceWad) / E30;
  }

  blockAt(n: bigint) {
    return { number: n, hash: this.blockHashes.get(n) ?? blockHashOf(n), timestamp: blockTimeOf(n), baseFeePerGas: this.baseFeeWei };
  }

  /** Puts a broadcast transaction into the block at the head and moves the head `confirmations` blocks past it. */
  mine(raw: Hex, status: 'success' | 'reverted' = 'success', confirmations = 2): Hex {
    const txHash = keccak256(raw);
    const blockNumber = this.head;
    this.receipts.set(txHash, { status, transactionHash: txHash, blockNumber, blockHash: blockHashOf(blockNumber), gasUsed: 31_000n, effectiveGasPrice: this.gasPriceWei, logs: [] });
    this.latestNonce += 1;
    this.head += BigInt(confirmations);
    return txHash;
  }

  client(): PublicClient {
    const c = {
      getBlock: async (a?: { blockNumber?: bigint; blockTag?: string }) => {
        this.reads.push('getBlock');
        const n = a?.blockNumber ?? this.head;
        this.onBlockRead?.(n);
        if (n < 0n || n > this.head) throw Error(`Block at number "${n}" could not be found.`);
        return this.blockAt(n);
      },
      getBlockNumber: async () => this.head,
      getGasPrice: async () => this.gasPriceWei,
      readContract: async (a: { address: Address; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
        this.reads.push(a.functionName);
        if (a.address === HSK.pool) {
          if (a.functionName === 'slot0') return [sqrtPriceX96For(this.poolPriceWad), -301_625, 0, 1, 1, 0, true];
          if (a.functionName === 'liquidity') return this.liquidity;
        }
        const guard = this.guard;
        if (guard === null) throw Error(`no guard for ${a.functionName}`);
        if (a.functionName === 'balanceOf') return a.address === HSK.USDT ? guard.allocatedQuoteRaw : guard.allocatedRiskRaw;
        if (!(a.functionName in guard)) throw Error(`unexpected read ${a.functionName}`);
        return guard[a.functionName];
      },
      simulateContract: async (a: { address: Address; functionName: string; args: readonly [{ tokenIn: Address; amountIn: bigint }] }) => {
        this.reads.push(a.functionName);
        if (a.address !== HSK.quoter) throw Error('unexpected simulateContract');
        const { tokenIn, amountIn } = a.args[0];
        return { result: [this.quoteOut(tokenIn === HSK.USDT ? 'BUY' : 'SELL', amountIn), 0n, 1, 80_000n] };
      },
      getTransactionCount: async (a: { blockTag?: string }) => {
        if (this.nonceFails) throw Error('HTTP request failed.');
        return a.blockTag === 'pending' ? this.pendingNonce : this.latestNonce;
      },
      sendRawTransaction: async (a: { serializedTransaction: Hex }) => {
        this.broadcasts.push(a.serializedTransaction);
        this.onBroadcast?.(a.serializedTransaction);
        return keccak256(a.serializedTransaction);
      },
      getTransactionReceipt: async (a: { hash: Hex }) => {
        if (this.receiptLookupFails) throw Error('HTTP request failed.');
        const r = this.receipts.get(a.hash);
        if (r === undefined) throw new TransactionReceiptNotFoundError({ hash: a.hash });
        return r;
      },
    };
    return c as unknown as PublicClient;
  }
}

/** A feed sample as ExchangeFeed builds it: depths from quantity x price, book age from the exchange's own time. */
export function feedSample(o: { bid: string; ask: string; bidQty?: string; askQty?: string; fetchedAtMs?: number; bookAgeMs?: number; raw?: unknown }): FeedSample {
  const fetchedAtMs = o.fetchedAtMs ?? NOW_MS - 400;
  const bookAgeMs = o.bookAgeMs ?? 3_000;
  const bidWad = wad(o.bid);
  const askWad = wad(o.ask);
  const bidQty = o.bidQty ?? '1000';
  const askQty = o.askQty ?? '1000';
  return {
    venue: 'HASHKEY_GLOBAL',
    symbol: 'HSKUSDT',
    bidWad,
    askWad,
    bidQty,
    askQty,
    bookChangedAtMs: fetchedAtMs - bookAgeMs,
    fetchedAtMs,
    roundTripMs: 120,
    source: 'https://api-glb.hashkey.com/quote/v1/ticker/bookTicker?symbol=HSKUSDT',
    raw: o.raw ?? [{ s: 'HSKUSDT', b: o.bid, bq: bidQty, a: o.ask, aq: askQty, t: fetchedAtMs - bookAgeMs }],
    bidDepthQuoteRaw: depthQuoteRaw(bidQty, bidWad),
    askDepthQuoteRaw: depthQuoteRaw(askQty, askWad),
    bookAgeMs,
  };
}

export const feedOk = (sample: FeedSample): FeedResult => ({ ok: true, sample, previous: null });

export class FakeFeed {
  calls = 0;
  constructor(public result: FeedResult) {}
  next = async (): Promise<FeedResult> => {
    this.calls += 1;
    return this.result;
  };
}

export interface TempDir {
  dir: string;
  journal: EvidenceLog;
  cleanup(): Promise<void>;
}

/** A fresh directory with an open risk journal in it. */
export async function tempJournal(): Promise<TempDir> {
  const dir = mkdtempSync(join(tmpdir(), 'basis-risk-'));
  const journal = await EvidenceLog.open(join(dir, 'risk-journal.jsonl'));
  return {
    dir,
    journal,
    cleanup: async () => {
      await journal.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
