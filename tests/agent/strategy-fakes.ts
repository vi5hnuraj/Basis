import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  parseTransaction,
  parseUnits,
  toHex,
  TransactionNotFoundError,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { loadConfig, strategyPolicyHash, type AgentConfig, type AgentMode } from '../../apps/agent/src/config.js';
import { Relayer } from '../../apps/agent/src/relayer.js';
import type { StrategyPersist } from '../../apps/agent/src/state.js';
import { initialPersist, strategyTick, type SignRequest, type SignResponse, type TickDeps } from '../../apps/agent/src/strategy-loop.js';
import { makeWalletClient } from '../../packages/chain/src/client.js';
import { guardAbi } from '../../packages/chain/src/guard.js';
import { PAPER_GUARD, intentDigest, intentToJson, recoverIntentSigner, signIntent } from '../../packages/chain/src/intent.js';
import { HSK } from '../../packages/chain/src/pool.js';
import { buildGapEvidence, recordHash, type EvidenceRecord, type GapEvidence, type GapEvidenceInput } from '../../packages/evidence/src/index.js';
import { EvidenceLog } from '../../packages/evidence/src/log.js';
import { ExchangeFeed } from '../../packages/exchange/src/feed.js';
import type { LiveState, Overlay } from '../../packages/shared/src/live.js';
import type { TradeIntent } from '../../packages/shared/src/trade-intent.js';
import { GUARD_EXECUTE_GAS_ESTIMATE } from '../../packages/strategy/src/edge.js';

/** Offline fakes for the strategy process: a chain, an exchange book, a risk service, files and agent.json. */

export const T0 = 1_796_088_000; // timestamp of block N0
export const N0 = 30_870_000n;
export const WHSK = 10n ** 18n;
export const wad = (s: string) => parseUnits(s, 18);
export const GUARD = getAddress(`0x${'a1'.repeat(20)}`);
export const ANCHOR = getAddress(`0x${'b2'.repeat(20)}`);
export const blockHashOf = (n: bigint): Hex => keccak256(toHex(n, { size: 32 }));

export interface FakeGuard {
  address: Address;
  status: number; // 0 PAUSED, 1 ACTIVE, 2 REDUCE_ONLY, 3 EXPIRED
  sessionId: bigint;
  policyVersion: number;
  intentNonce: bigint;
  policyHash: Hex;
  strategySigner: Address;
  riskSigner: Address;
  validAfter: bigint;
  validUntil: bigint;
  exitValidUntil: bigint;
  allocatedQuoteRaw: bigint;
  allocatedRiskRaw: bigint;
  sessionGross: bigint;
  dayGross: bigint;
  lastTradeAt: bigint;
  lastExitAt: bigint;
}

interface FakeReceipt {
  status: 'success' | 'reverted';
  blockNumber: bigint;
  blockHash: Hex;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  logs: Log[];
  transactionHash: Hex;
  l1Fee: Hex;
}

/** A chain whose block n has the fixed timestamp T0 + 2 (n - N0). The test clock follows it (nowMs). */
export class FakeChain {
  head = N0 + 100n;
  baseFeeWei = 499_000_000_000n;
  gasPriceWei = 500_000_000_000n;
  /** USDT per WHSK the pool charges on a BUY (fee and impact included). */
  buyPriceWad = wad('0.0800');
  /** USDT per WHSK the pool pays on a SELL. */
  sellPriceWad = wad('0.0795');
  sqrtPriceX96 = 22_331_454_810_311_458_012_160n;
  tick = -301_653;
  liquidity = 1_475_813_786_831_558_685n;
  guard: FakeGuard | null = null;
  quoteFails = false;
  executeRevert: string | null = null;
  gasEstimate = 253_105n;
  /** null: the TradeExecuted log reports the reference output. */
  actualOut: bigint | null = null;

  latestNonce = 0;
  pendingNonce = 0;
  nonceReads: Array<'pending' | 'latest'> = [];
  sent: Hex[] = [];
  receipts = new Map<Hex, FakeReceipt>();
  autoMine = true;
  mineStatus: 'success' | 'reverted' = 'success';
  confirmations = 2;
  sendError: Error | null = null;
  /** Called with each raw tx before anything else: tests check the write-ahead record here. */
  onSend: ((raw: Hex) => void) | null = null;
  /** When set, sendRawTransaction waits for it (a transaction in flight). */
  gate: Promise<void> | null = null;
  simulations = 0;

  timeOf(n: bigint): bigint {
    return BigInt(T0) + 2n * (n - N0);
  }
  /** One second after the head block. */
  nowMs(): number {
    return (Number(this.timeOf(this.head)) + 1) * 1000;
  }
  advance(blocks = 5): void {
    this.head += BigInt(blocks);
  }
  blockAt(n: bigint) {
    return { number: n, hash: blockHashOf(n), timestamp: this.timeOf(n), baseFeePerGas: this.baseFeeWei };
  }
  quote(direction: 'BUY' | 'SELL', amountIn: bigint): bigint {
    if (amountIn <= 0n) throw Error('QUOTE_AMOUNT_INVALID');
    if (this.quoteFails) throw Error('quoter reverted');
    return direction === 'BUY' ? (amountIn * 10n ** 30n) / this.buyPriceWad : (amountIn * this.sellPriceWad) / 10n ** 30n;
  }

  /** Mines a raw transaction: a receipt one block past the head, then `confirmations` more blocks. */
  async mine(raw: Hex, status: 'success' | 'reverted' = this.mineStatus): Promise<Hex> {
    const hash = keccak256(raw);
    const tx = parseTransaction(raw);
    const blockNumber = this.head + 1n;
    this.head += 1n + BigInt(this.confirmations);
    const logs: Log[] = [];
    const g = this.guard;
    if (status === 'success' && g && tx.to && getAddress(tx.to) === g.address && tx.data) {
      logs.push(await this.tradeLog(g, tx.data, hash, blockNumber));
    }
    this.receipts.set(hash, {
      status,
      blockNumber,
      blockHash: blockHashOf(blockNumber),
      gasUsed: 253_105n,
      effectiveGasPrice: this.gasPriceWei,
      logs,
      transactionHash: hash,
      l1Fee: '0x2710',
    });
    this.latestNonce = Math.max(this.latestNonce, (tx.nonce ?? 0) + 1);
    this.pendingNonce = Math.max(this.pendingNonce, this.latestNonce);
    return hash;
  }

  /** The guard's TradeExecuted for an execute() call, with the signers recovered from its signatures. */
  private async tradeLog(g: FakeGuard, data: Hex, hash: Hex, blockNumber: bigint): Promise<Log> {
    const call = decodeFunctionData({ abi: guardAbi, data });
    if (call.functionName !== 'execute') throw Error('not an execute call');
    const [i, strategySignature, riskSignature] = call.args;
    const intent: TradeIntent = { ...i, direction: i.direction as 0 | 1 };
    const strategySigner = await recoverIntentSigner(g.address, intent, strategySignature);
    const riskSigner = await recoverIntentSigner(g.address, intent, riskSignature);
    const actualOut = this.actualOut ?? intent.referenceAmountOutRaw;
    const topics = encodeEventTopics({ abi: guardAbi, eventName: 'TradeExecuted', args: { intentHash: intentDigest(g.address, intent), sessionId: intent.sessionId } });
    const logData = encodeAbiParameters(
      [{ type: 'uint32' }, { type: 'uint8' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'address' }, { type: 'address' }],
      [intent.policyVersion, intent.direction, intent.amountInRaw, actualOut, intent.evidenceHash, strategySigner, riskSigner],
    );
    // The guard moves on as the contract would.
    g.intentNonce += 1n;
    g.lastTradeAt = this.timeOf(blockNumber);
    return { address: g.address, topics, data: logData, blockNumber, blockHash: blockHashOf(blockNumber), logIndex: 0, transactionHash: hash, transactionIndex: 0, removed: false } as unknown as Log;
  }

  private guardRead(g: FakeGuard, fn: string): unknown {
    const policy = [
      0,
      g.validAfter,
      g.validUntil,
      g.strategySigner,
      g.riskSigner,
      g.policyHash,
      25_000_000n,
      200_000_000n,
      100_000_000n,
      1_500n * WHSK,
      1_500n * WHSK,
      60,
      100,
      30,
      60,
      1_500n * WHSK,
      10,
      g.exitValidUntil,
    ];
    const values: Record<string, unknown> = {
      owner: getAddress(`0x${'0c'.repeat(20)}`),
      status: g.status,
      sessionId: g.sessionId,
      policyVersion: g.policyVersion,
      intentNonce: g.intentNonce,
      policy,
      allocatedQuoteRaw: g.allocatedQuoteRaw,
      allocatedRiskRaw: g.allocatedRiskRaw,
      sessionGrossBuyQuoteRaw: g.sessionGross,
      utcDayGrossBuyQuoteRaw: g.dayGross,
      lastTradeAt: g.lastTradeAt,
      lastExitAt: g.lastExitAt,
    };
    if (!(fn in values)) throw Error(`unexpected guard read ${fn}`);
    return values[fn];
  }

  /** The PublicClient surface the strategy, the chain adapter and the relayer use. */
  client(): PublicClient {
    const c = {
      getBlock: async (a?: { blockNumber?: bigint; blockTag?: string }) => {
        const n = a?.blockNumber ?? this.head;
        if (n > this.head) throw Error('block not found');
        return this.blockAt(n);
      },
      getBlockNumber: async () => this.head,
      getGasPrice: async () => this.gasPriceWei,
      readContract: async (a: { address: Address; functionName: string; args?: readonly unknown[] }) => {
        const at = getAddress(a.address);
        if (at === HSK.pool) {
          if (a.functionName === 'slot0') return [this.sqrtPriceX96, this.tick, 0, 0, 0, 0, true];
          if (a.functionName === 'liquidity') return this.liquidity;
        }
        const g = this.guard;
        if (g && a.functionName === 'balanceOf') return at === HSK.USDT ? g.allocatedQuoteRaw : g.allocatedRiskRaw;
        if (g && at === g.address) return this.guardRead(g, a.functionName);
        throw Error(`unexpected readContract ${a.functionName} at ${at}`);
      },
      simulateContract: async (a: { address: Address; functionName: string; args: readonly unknown[] }) => {
        const at = getAddress(a.address);
        if (at === HSK.quoter) {
          const p = a.args[0] as { tokenIn: Address; amountIn: bigint };
          const direction = getAddress(p.tokenIn) === HSK.USDT ? 'BUY' : 'SELL';
          return { result: [this.quote(direction, p.amountIn), 0n, 0, 100_000n] };
        }
        if (this.guard && at === this.guard.address && a.functionName === 'execute') {
          this.simulations += 1;
          if (this.executeRevert) throw Error(this.executeRevert);
          return { result: (a.args[0] as { referenceAmountOutRaw: bigint }).referenceAmountOutRaw };
        }
        throw Error(`unexpected simulateContract ${a.functionName}`);
      },
      estimateContractGas: async () => this.gasEstimate,
      getTransactionCount: async (a: { blockTag?: 'pending' | 'latest' }) => {
        const tag = a.blockTag ?? 'latest';
        this.nonceReads.push(tag);
        return tag === 'pending' ? this.pendingNonce : this.latestNonce;
      },
      sendRawTransaction: async (a: { serializedTransaction: Hex }) => {
        const raw = a.serializedTransaction;
        this.onSend?.(raw);
        if (this.gate) await this.gate;
        if (this.sendError) throw this.sendError;
        this.sent.push(raw);
        const tx = parseTransaction(raw);
        this.pendingNonce = Math.max(this.pendingNonce, (tx.nonce ?? 0) + 1);
        if (this.autoMine) await this.mine(raw);
        return keccak256(raw);
      },
      getTransactionReceipt: async (a: { hash: Hex }) => {
        const r = this.receipts.get(a.hash);
        if (!r) throw Error('TransactionReceiptNotFoundError');
        return r;
      },
      // The adapter looks a hash up after "nonce too low" to tell its own transaction from another one.
      getTransaction: async (a: { hash: Hex }) => {
        if (!this.receipts.has(a.hash) && !this.sent.some((raw) => keccak256(raw) === a.hash)) throw new TransactionNotFoundError({ hash: a.hash });
        return { hash: a.hash };
      },
    };
    return c as unknown as PublicClient;
  }
}

export function makeGuard(chain: FakeChain, cfg: AgentConfig, signers: { strategy: Address; risk: Address }, over: Partial<FakeGuard> = {}): FakeGuard {
  const now = chain.timeOf(chain.head);
  return {
    address: GUARD,
    status: 1,
    sessionId: 5n,
    policyVersion: 2,
    intentNonce: 9n,
    policyHash: strategyPolicyHash(cfg),
    strategySigner: signers.strategy,
    riskSigner: signers.risk,
    validAfter: now - 100n,
    validUntil: now + 7_200n,
    exitValidUntil: now + 90_000n,
    allocatedQuoteRaw: 75_000_000n,
    allocatedRiskRaw: 0n,
    sessionGross: 0n,
    dayGross: 0n,
    lastTradeAt: 0n,
    lastExitAt: 0n,
    ...over,
  };
}

// ---- the exchange ----

export interface Book {
  bid: string;
  ask: string;
  bidQty: string;
  askQty: string;
  /** An HTTP status other than 200 makes the exchange answer with an error. */
  status?: number;
  bookAgeMs?: number;
}

/** A real ExchangeFeed over a scripted fetch: no network, the book is whatever `book` says at each call. */
export function scriptedFeed(now: () => number, book: Book): { feed: ExchangeFeed; calls: () => number } {
  let calls = 0;
  const fetchBook = (async () => {
    calls += 1;
    if (book.status !== undefined && book.status !== 200) return new Response('{}', { status: book.status });
    const body = [{ s: 'HSKUSDT', b: book.bid, bq: book.bidQty, a: book.ask, aq: book.askQty, t: now() - (book.bookAgeMs ?? 500) }];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  return { feed: new ExchangeFeed({ maxBookAgeMs: 60_000, fetch: fetchBook, now, backoffBaseMs: 1, backoffMaxMs: 1 }), calls: () => calls };
}

// ---- the risk service ----

export const CORRUPTIONS = [
  'evidenceHash',
  'intent.evidenceHash',
  'intent',
  'evidence',
  'evidence.decision',
  'evidence.slot',
  'evidence.result',
  'evidence.block',
  'evidence.direction',
  'evidence.amountIn',
  'evidence.poolOut',
  'intent.sessionId',
  'intent.policyVersion',
  'intent.strategyPolicyHash',
  'intent.intentNonce',
  'intent.direction',
  'intent.amountInRaw',
  'intent.referenceAmountOutRaw',
  'intent.amountOutMinimumRaw',
  'intent.quoteBlockNumber',
  'intent.quoteBlockHash',
  'intent.quoteObservedAt',
  'intent.deadline',
  'riskSigner',
  'riskSignature',
] as const;
export type Corruption = (typeof CORRUPTIONS)[number];

export interface RiskSession {
  guard: Address;
  sessionId: bigint;
  policyVersion: number;
  policyHash: Hex;
  intentNonce: bigint;
  maxIntentTtlSec: number;
  maxQuoteSlippageBps: number;
}

const OTHER_HASH: Hex = `0x${'5e'.repeat(32)}`;

/**
 * Answers like the risk process: a genuine gap evidence record at the requested slot (buildGapEvidence) and a genuine
 * EIP-712 signature (signIntent) from its own key. `corrupt` breaks exactly one field so each check is exercised on
 * otherwise valid data; `refuse` answers with a refusal.
 */
export class FakeRisk {
  readonly account: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
  private readonly other: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
  corrupt: Corruption | null = null;
  refuse: { reason: string; record: 'VALID' | 'BAD_SLOT' | 'NONE' } | null = null;
  healthy = true;
  throwOnSign: Error | null = null;
  requests: SignRequest[] = [];
  lastEvidenceHash: Hex | null = null;

  constructor(private readonly o: { chain: FakeChain; cfg: () => AgentConfig; session: () => RiskSession; nowMs: () => number }) {}

  async health(): Promise<{ ok: boolean; riskSigner: Address | null }> {
    return { ok: this.healthy, riskSigner: this.healthy ? this.account.address : null };
  }

  private input(req: SignRequest, action: 'SIGN' | 'REFUSE', reasonCode: string): GapEvidenceInput {
    const { chain } = this.o;
    const cfg = this.o.cfg();
    const n = BigInt(req.block.number);
    const blk = chain.blockAt(n);
    const amountIn = BigInt(req.amountInRaw);
    return {
      decidedAtMs: this.o.nowMs(),
      chainId: 177,
      block: { number: n.toString(), hash: blk.hash, timestamp: Number(blk.timestamp) },
      pool: { address: HSK.pool, fee: HSK.poolFee, sqrtPriceX96: chain.sqrtPriceX96.toString(), tick: chain.tick, liquidity: chain.liquidity.toString() },
      gasPriceWei: chain.gasPriceWei,
      exchange: {
        venue: 'HASHKEY_GLOBAL',
        symbol: 'HSKUSDT',
        source: 'https://api-glb.hashkey.com/quote/v1/ticker/bookTicker?symbol=HSKUSDT',
        fetchedAtMs: req.exchange.fetchedAtMs,
        bookChangedAtMs: req.exchange.fetchedAtMs - 500,
        bidWad: BigInt(req.exchange.bidWad),
        askWad: BigInt(req.exchange.askWad),
        bidQty: '1000',
        askQty: '1000',
        raw: [{ s: 'HSKUSDT' }],
      },
      quote: { direction: req.direction, amountInRaw: amountIn, poolOutRaw: chain.quote(req.direction, amountIn), quoter: HSK.quoter },
      params: { minNetEdgeBps: cfg.gap.minNetEdgeBps, safetyBufferBps: cfg.gap.safetyBufferBps, maxQuoteSlippageBps: this.o.session().maxQuoteSlippageBps, gasUnits: GUARD_EXECUTE_GAS_ESTIMATE },
      decision: { action, reasonCode },
    };
  }

  async sign(req: SignRequest): Promise<SignResponse> {
    this.requests.push(structuredClone(req));
    if (this.throwOnSign) throw this.throwOnSign;
    const { chain } = this.o;
    const cfg = this.o.cfg();
    const s = this.o.session();

    if (this.refuse) {
      const { reason, record } = this.refuse;
      if (record === 'NONE') return { ok: false, reason, evidence: null, evidenceHash: null };
      const seq = record === 'BAD_SLOT' ? req.slot.seq + 1 : req.slot.seq;
      const { evidence, hash } = buildGapEvidence(this.input(req, 'REFUSE', reason), req.slot.prev, seq);
      return { ok: false, reason, evidence, evidenceHash: hash };
    }

    const c = this.corrupt;
    const inp = this.input(req, c === 'evidence.decision' ? 'REFUSE' : 'SIGN', req.kind === 'DEMO' ? 'DEMO_TRADE' : req.kind === 'EXIT' ? 'EXIT' : 'OK');
    if (c === 'evidence.direction') inp.quote.direction = req.direction === 'BUY' ? 'SELL' : 'BUY';
    if (c === 'evidence.amountIn') inp.quote.amountInRaw += 1n;
    if (c === 'evidence.poolOut') inp.quote.poolOutRaw += 1n;
    if (c === 'evidence.block') inp.block = { ...inp.block, hash: OTHER_HASH };
    const seq = c === 'evidence.slot' ? req.slot.seq + 1 : req.slot.seq;
    let { evidence, hash } = buildGapEvidence(inp, req.slot.prev, seq);
    if (c === 'evidence.result' && evidence.result) {
      evidence = { ...evidence, result: { ...evidence.result, netBps: String(Number(evidence.result.netBps) + 1) } };
      hash = recordHash(evidence);
    }
    this.lastEvidenceHash = hash;

    const n = BigInt(req.block.number);
    const blk = chain.blockAt(n);
    const reference = BigInt(req.referenceAmountOutRaw);
    const guardFloor = (reference * BigInt(10_000 - s.maxQuoteSlippageBps)) / 10_000n;
    const requested = BigInt(req.requestedMinOutRaw);
    const floor = requested > guardFloor ? requested : guardFloor;
    const obs = blk.timestamp;
    const intent: TradeIntent = {
      sessionId: s.sessionId,
      policyVersion: s.policyVersion,
      strategyPolicyHash: s.policyHash,
      intentNonce: s.intentNonce,
      direction: req.direction === 'BUY' ? 0 : 1,
      amountInRaw: BigInt(req.amountInRaw),
      referenceAmountOutRaw: reference,
      amountOutMinimumRaw: floor,
      quoteObservedAt: obs,
      quoteBlockNumber: n,
      quoteBlockHash: blk.hash,
      deadline: req.mode === 'LIVE' ? obs + BigInt(Math.min(cfg.intent.ttlSec, s.maxIntentTtlSec)) : obs,
      evidenceHash: hash,
    };
    let evidenceHash = hash;
    switch (c) {
      case 'evidenceHash':
        evidenceHash = OTHER_HASH;
        intent.evidenceHash = OTHER_HASH;
        break;
      case 'intent.evidenceHash':
        intent.evidenceHash = OTHER_HASH;
        break;
      case 'intent.sessionId':
        intent.sessionId += 1n;
        break;
      case 'intent.policyVersion':
        intent.policyVersion += 1;
        break;
      case 'intent.strategyPolicyHash':
        intent.strategyPolicyHash = OTHER_HASH;
        break;
      case 'intent.intentNonce':
        intent.intentNonce += 1n;
        break;
      case 'intent.direction':
        intent.direction = intent.direction === 0 ? 1 : 0;
        break;
      case 'intent.amountInRaw':
        intent.amountInRaw += 1n;
        break;
      case 'intent.referenceAmountOutRaw':
        intent.referenceAmountOutRaw += 1n;
        break;
      case 'intent.amountOutMinimumRaw':
        intent.amountOutMinimumRaw = requested - 1n;
        break;
      case 'intent.quoteBlockNumber':
        intent.quoteBlockNumber -= 1n;
        break;
      case 'intent.quoteBlockHash':
        intent.quoteBlockHash = OTHER_HASH;
        break;
      case 'intent.quoteObservedAt':
        intent.quoteObservedAt -= 1n;
        break;
      case 'intent.deadline':
        intent.deadline += 1n;
        break;
      default:
        break;
    }
    const riskSignature = await signIntent(c === 'riskSignature' ? this.other : this.account, s.guard, intent);
    return {
      ok: true,
      intent: c === 'intent' ? ({ ...intentToJson(intent), sessionId: 5 } as never) : intentToJson(intent),
      riskSignature,
      riskSigner: c === 'riskSigner' ? this.other.address : this.account.address,
      evidence: c === 'evidence' ? ({ ...evidence, schema: 'basis-gap-evidence/0' } as never) : evidence,
      evidenceHash,
    };
  }
}

// ---- files and agent.json ----

export function memoryPersist(initial: StrategyPersist) {
  let cur = structuredClone(initial);
  const saves: StrategyPersist[] = [];
  return {
    get: () => cur,
    save: async (p: StrategyPersist) => {
      cur = structuredClone(p);
      saves.push(cur);
    },
    saves,
  };
}

export function fakeFiles() {
  const s = { kill: false, killThrows: false, demo: false, consumed: 0, overlay: null as Overlay | null, overlayThrows: false };
  return {
    s,
    files: {
      killed: async () => {
        if (s.killThrows) throw Error('disk gone');
        return s.kill;
      },
      demoRequested: async () => s.demo,
      consumeDemo: async () => {
        s.demo = false;
        s.consumed += 1;
      },
      readOverlay: async () => {
        if (s.overlayThrows) throw Error('OVERLAY_INVALID');
        return s.overlay;
      },
    },
  };
}

export function overlay(fields: Partial<Overlay>, policyVersion = '1'): Overlay {
  return { policyVersion, preset: null, updatedAtMs: 1, source: 'console', ...fields };
}

// ---- the harness ----

export interface HarnessOptions {
  mode?: AgentMode;
  tweak?: (cfg: AgentConfig) => AgentConfig;
  model?: TickDeps['model'];
  persist?: (p: StrategyPersist, cfg: AgentConfig, nowSec: number) => StrategyPersist;
}

export async function harness(o: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'basis-strategy-'));
  let cfg = loadConfig(null, { BASIS_MODE: 'PAPER_VIRTUAL', BASIS_DATA_DIR: dir });
  const mode = o.mode ?? 'PAPER_VIRTUAL';
  if (mode !== 'PAPER_VIRTUAL') {
    const key = (name: string) => ({ kind: 'keystore' as const, path: `~/.keys/${name}`, passwordEnv: 'UNUSED' });
    // A short receipt wait: a path that never mines fails the test quickly instead of waiting two minutes.
    cfg = { ...cfg, mode, guard: GUARD, anchor: ANCHOR, keys: { strategy: key('s'), risk: key('r'), relayer: key('x') }, tx: { ...cfg.tx, timeoutMs: 2_000 } };
  }
  if (o.tweak) cfg = o.tweak(cfg);

  const chain = new FakeChain();
  const clock = { ms: chain.nowMs() };
  const nowMs = () => clock.ms;
  const strategy = privateKeyToAccount(generatePrivateKey());
  const relayerAccount = privateKeyToAccount(generatePrivateKey());
  const book: Book = { bid: '0.0810', ask: '0.0812', bidQty: '1000', askQty: '1000' };
  const { feed, calls: feedCalls } = scriptedFeed(nowMs, book);
  const log = await EvidenceLog.open(join(dir, 'evidence.jsonl'));
  const start = initialPersist(cfg, clock.ms);
  const persist = memoryPersist(o.persist ? o.persist(start, cfg, Math.floor(clock.ms / 1000)) : start);
  const { s: fileState, files } = fakeFiles();

  // eslint-style forward reference: the risk fake reads the session the strategy is trading in.
  let risk: FakeRisk;
  const session = (): RiskSession => {
    const g = chain.guard;
    if (cfg.mode !== 'PAPER_VIRTUAL' && g) {
      return { guard: g.address, sessionId: g.sessionId, policyVersion: g.policyVersion, policyHash: g.policyHash, intentNonce: g.intentNonce, maxIntentTtlSec: 60, maxQuoteSlippageBps: 100 };
    }
    const p = cfg.paperVirtual.policy;
    return {
      guard: PAPER_GUARD,
      sessionId: 0n,
      policyVersion: 1,
      policyHash: strategyPolicyHash(cfg),
      intentNonce: BigInt(persist.get().virtual?.intentNonce ?? '0'),
      maxIntentTtlSec: p.maxIntentTtlSec,
      maxQuoteSlippageBps: p.maxQuoteSlippageBps,
    };
  };
  risk = new FakeRisk({ chain, cfg: () => cfg, session, nowMs });
  if (mode !== 'PAPER_VIRTUAL') chain.guard = makeGuard(chain, cfg, { strategy: strategy.address, risk: risk.account.address });

  const relayer =
    mode === 'LIVE' || (mode === 'PAPER_ONCHAIN' && cfg.anchor !== null)
      ? new Relayer({
          cfg,
          wallet: makeWalletClient(relayerAccount, 'http://127.0.0.1:9'),
          clients: [chain.client()],
          persist,
          log,
          nowMs,
          timing: { pollMs: 5, dropRecheckMs: 30 },
        })
      : null;
  const states: LiveState[] = [];
  const deps: TickDeps = {
    cfg,
    strategy,
    primary: chain.client(),
    feed,
    log,
    persist,
    risk,
    relayer,
    files,
    model: o.model ?? null,
    nowMs,
    writeState: async (st) => {
      states.push(structuredClone(st));
    },
  };

  /** One tick, `blocks` blocks (2 s each) after the previous one, with the clock one second past the head. */
  const tick = async (blocks = 5) => {
    chain.advance(blocks);
    clock.ms = chain.nowMs();
    return strategyTick(deps);
  };
  /** Every record, oldest first. */
  const records = (): EvidenceRecord[] => log.tail(log.records).reverse();
  const events = (kind: string) => records().filter((r) => r.schema === 'basis-event/1' && r.kind === kind) as Array<Extract<EvidenceRecord, { schema: 'basis-event/1' }>>;
  const gaps = (action?: 'HOLD' | 'SIGN' | 'REFUSE') => records().filter((r): r is GapEvidence => r.schema === 'basis-gap-evidence/1' && (action === undefined || r.decision.action === action));
  const cleanup = async () => {
    await log.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, cfg, chain, clock, strategy, relayerAccount, book, feed, feedCalls, log, persist, risk, files: fileState, relayer, states, deps, tick, records, events, gaps, cleanup };
}

export type Harness = Awaited<ReturnType<typeof harness>>;
