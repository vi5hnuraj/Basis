import type { ApiEnvelope, DataMode } from './index.js';

/**
 * The live state contract. The strategy process writes one `LiveState` to `<dataDir>/state.json` on every tick;
 * the server serves it at `GET /api/live` inside an `ApiEnvelope`; the console, the chat tools and the MCP server
 * read only this shape. Every bigint is a decimal string (raw token units, or 18-decimal "wad" prices).
 *
 * Labelling rule: a number on screen is never shown as live unless `mode` is `LIVE`. Stale or missing data is
 * labelled as such and never replaced by demo values.
 */
export type Hex = `0x${string}`;

/**
 * - LIVE: the agent signs and sends real transactions to the guard on HSK Chain (177).
 * - PAPER_ONCHAIN: the agent reads a deployed guard and signs intents whose deadline makes them unminable; nothing is sent.
 * - PAPER_VIRTUAL: no guard yet. Real exchange and pool data, a virtual session and virtual balances.
 * - READ_ONLY: no agent is running; the server observes live prices only.
 * - RECORDED: a replay of a recorded file.
 */
export type LiveMode = 'LIVE' | 'PAPER_ONCHAIN' | 'PAPER_VIRTUAL' | 'READ_ONLY' | 'RECORDED';
export type AgentRunState = 'STARTING' | 'RUNNING' | 'PAUSED' | 'REDUCE_ONLY' | 'STOPPED' | 'OFFLINE';
export type SessionStatus = 'ACTIVE' | 'REDUCE_ONLY' | 'PAUSED' | 'EXPIRED' | 'CLOSED' | 'NONE';

export interface LiveExchange {
  venue: 'HASHKEY_GLOBAL';
  symbol: string;
  bidWad: string;
  askWad: string;
  /** Top-of-book quantities in HSK, exactly as served. */
  bidQty: string;
  askQty: string;
  /** Top-of-book value in USDT raw (6 decimals): quantity times price. */
  bidDepthQuoteRaw: string;
  askDepthQuoteRaw: string;
  spreadBps: number;
  /** The exchange's own time of the last book change. */
  bookChangedAtMs: number;
  /** Local time the response was read. */
  fetchedAtMs: number;
}

export interface LivePool {
  address: string;
  fee: number;
  /** Marginal USDT per WHSK, 18 decimals (no fee, no impact). */
  priceWad: string;
  sqrtPriceX96: string;
  tick: number;
  liquidity: string;
  blockNumber: string;
  blockHash: Hex;
  blockTimestamp: number;
}

/** Raw gaps before any cost, in bps of the pool price. Positive means that direction looks favourable. */
export interface LiveGap {
  /** (exchange bid - pool price) / pool price: buy on the pool, value at the exchange bid. */
  buyVsBidBps: number;
  /** (pool price - exchange ask) / exchange ask: sell on the pool, value at the exchange ask. */
  sellVsAskBps: number;
}

export interface LiveMarket {
  exchange: LiveExchange | null;
  pool: LivePool | null;
  gap: LiveGap | null;
  gasPriceWei: string | null;
}

/** One evaluated direction from the latest tick, with the same numbers the evidence record holds. */
export interface LiveEdge {
  direction: 'BUY' | 'SELL';
  amountInRaw: string;
  poolOutRaw: string;
  impliedOutRaw: string;
  grossBps: number;
  gasBps: number;
  netBps: number;
  /** The minimum net edge in force for this tick. `netBps` already excludes gas and the safety buffer. */
  thresholdBps: number;
  action: 'TRADE' | 'HOLD';
  reason: string;
}

export type DecisionKind =
  | 'START'
  | 'HOLD'
  | 'TRADE'
  | 'REFUSED'
  | 'EXIT'
  | 'TX_FAILED'
  | 'REDUCE_ONLY'
  | 'STOP'
  | 'KILL'
  | 'ANCHOR'
  | 'SHUTDOWN';

/** A row of the decision tape. `seq` and `hash` point at the evidence record behind it. */
export interface LiveDecision {
  seq: number;
  hash: Hex;
  atMs: number;
  kind: DecisionKind;
  reason: string;
  direction?: 'BUY' | 'SELL';
  amountInRaw?: string;
  amountOutRaw?: string;
  minOutRaw?: string;
  netBps?: number;
  txHash?: Hex;
  blockNumber?: string;
  /** true when nothing was sent on-chain (PAPER modes). */
  paper: boolean;
}

/**
 * Position and P&L. Equity is USDT plus what the pool would pay for the whole WHSK position at the decision block:
 * the pool is the only place the guard can sell, and anyone can recompute it. The exchange bid value is shown next
 * to it, never used for the stop. The position is never hedged.
 */
export interface LivePosition {
  quoteBalanceRaw: string;
  riskBalanceRaw: string;
  startEquityQuoteRaw: string;
  equityQuoteRaw: string;
  /** Signed decimal string, USDT raw. */
  pnlQuoteRaw: string;
  pnlBps: number;
  peakEquityQuoteRaw: string;
  drawdownBps: number;
  markedTo: 'POOL_EXIT_QUOTE';
  /** WHSK position valued at the exchange bid, USDT raw; null when the book is unavailable. */
  exchangeBidValueQuoteRaw: string | null;
  unhedged: true;
  /** true in PAPER_VIRTUAL: balances are virtual. */
  virtual: boolean;
}

/** The four knobs the user can turn, plus pause. An overlay may only make each of them stricter. */
export interface EffectiveLimits {
  /** Trade size in USDT raw. Smaller is stricter. */
  tradeSizeQuoteRaw: string;
  /** Minimum net edge in bps. Larger is stricter. */
  minNetEdgeBps: number;
  /** Seconds between trades. Larger is stricter. */
  cooldownSec: number;
  /** WHSK inventory cap, raw (18 decimals). Smaller is stricter. */
  inventoryCapRaw: string;
  /** Drawdown that stops the session, bps of start equity. Smaller is stricter. */
  stopLossBps: number;
  /** false is stricter. */
  buysEnabled: boolean;
  /** true is stricter. */
  paused: boolean;
}

export interface LiveLimits {
  /** ONCHAIN: read from the guard at the decision block. VIRTUAL: the paper session's own limits. */
  source: 'ONCHAIN' | 'VIRTUAL';
  policyVersion: string;
  status: SessionStatus;
  maxBuyPerTradeQuoteRaw: string;
  maxSessionGrossBuyQuoteRaw: string;
  maxUtcDayGrossBuyQuoteRaw: string;
  maxRiskInventoryRaw: string;
  maxSellPerTradeRiskRaw: string;
  minTradeIntervalSec: number;
  maxQuoteSlippageBps: number;
  validUntil: number;
  sessionGrossBuyQuoteRaw: string;
  dayGrossBuyQuoteRaw: string;
  /** What the agent's configuration and the session allow. */
  base: EffectiveLimits;
  /** `base` with the overlay applied: what the agent actually uses. */
  effective: EffectiveLimits;
}

export type RiskPreset = 'CONSERVATIVE' | 'BALANCED' | 'AGGRESSIVE';

/** A stricter-only restriction the owner (through the console or the chat) puts on the running agent. */
export interface Overlay {
  /** The policy version it was made for; a new policy version discards it. */
  policyVersion: string;
  preset: RiskPreset | null;
  tradeSizeQuoteRaw?: string;
  minNetEdgeBps?: number;
  cooldownSec?: number;
  inventoryCapRaw?: string;
  stopLossBps?: number;
  buysEnabled?: boolean;
  paused?: boolean;
  updatedAtMs: number;
  source: 'chat' | 'console' | 'file';
}

/** Preset values before clipping. `applyOverlay` never lets a preset loosen the base. */
export const RISK_PRESETS: Readonly<Record<RiskPreset, Readonly<Omit<EffectiveLimits, 'buysEnabled' | 'paused'>>>> = Object.freeze({
  CONSERVATIVE: { tradeSizeQuoteRaw: '10000000', minNetEdgeBps: 50, cooldownSec: 900, inventoryCapRaw: '500000000000000000000', stopLossBps: 100 },
  BALANCED: { tradeSizeQuoteRaw: '25000000', minNetEdgeBps: 25, cooldownSec: 300, inventoryCapRaw: '1500000000000000000000', stopLossBps: 150 },
  AGGRESSIVE: { tradeSizeQuoteRaw: '50000000', minNetEdgeBps: 10, cooldownSec: 60, inventoryCapRaw: '5000000000000000000000', stopLossBps: 150 },
});

/** The only pair the guard can trade: its tokens and pool are fixed at deployment. */
export const TARGET_ASSETS = Object.freeze([{ pair: 'WHSK/USDT', venue: 'HSKSwap', fee: 3000, reference: 'HashKey Global HSKUSDT' }]);

export interface LiveAnchor {
  seq: number;
  head: Hex;
  txHash: Hex | null;
  blockNumber: string | null;
  atMs: number;
  /** true when the commit was only recorded, not sent (PAPER modes). */
  paper: boolean;
}

export interface LiveEvidence {
  records: number;
  head: Hex;
  lastAnchor: LiveAnchor | null;
}

export interface LiveAgent {
  state: AgentRunState;
  heartbeatAtMs: number;
  loopIntervalMs: number;
  startedAtMs: number;
  lastError: string | null;
  strategySigner: string | null;
  riskSigner: string | null;
  relayer: string | null;
  riskService: 'UP' | 'DOWN' | 'UNKNOWN';
  /** EPHEMERAL keys exist only in PAPER_VIRTUAL. */
  keys: 'EPHEMERAL' | 'CONFIGURED' | 'NONE';
}

export interface LiveCounters {
  ticks: number;
  holds: number;
  trades: number;
  refusals: number;
  reverts: number;
  anchors: number;
}

export interface LiveState {
  schema: 'basis-live-state/1';
  mode: LiveMode;
  chainId: 177;
  explorer: string;
  guard: string | null;
  anchor: string | null;
  pool: string;
  agent: LiveAgent;
  market: LiveMarket;
  /** BUY and SELL as evaluated on the latest tick; empty when nothing was computed. */
  edges: LiveEdge[];
  lastDecision: LiveDecision | null;
  /** Newest first, at most 50. */
  recentDecisions: LiveDecision[];
  position: LivePosition | null;
  limits: LiveLimits | null;
  overlay: Overlay | null;
  evidence: LiveEvidence;
  counters: LiveCounters;
  updatedAtMs: number;
}

export type LiveEnvelope = ApiEnvelope<LiveState>;

/** What the server reads live data through. One implementation reads the agent's files; tests use fakes. */
export interface LiveSource {
  /** The latest state, labelled with its mode and quality; never demo data. */
  current(): Promise<LiveEnvelope>;
  /** Newest first. */
  decisions(limit: number): Promise<LiveDecision[]>;
  /** The raw JSONL text of the evidence log, or null when there is none. */
  evidenceText(): Promise<string | null>;
  overlay(): Promise<Overlay | null>;
  /** Writes an overlay for the agent to pick up on its next tick. The caller checks it is stricter-only. */
  writeOverlay(next: Overlay): Promise<void>;
}

export const LIVE_EXPLORER = 'https://hashkey.blockscout.com';

/** How a live mode maps onto the envelope's data mode. */
export function liveDataMode(mode: LiveMode): DataMode {
  switch (mode) {
    case 'LIVE':
      return 'LIVE_MAINNET';
    case 'PAPER_ONCHAIN':
    case 'PAPER_VIRTUAL':
    case 'READ_ONLY':
      return 'MAINNET_READONLY';
    case 'RECORDED':
      return 'SIMULATION';
  }
}
