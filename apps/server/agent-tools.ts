import { randomUUID } from 'node:crypto';
import { formatUnits } from 'viem';
import { z } from 'zod';
import { parseUnitsStrict, type Quality } from '../../packages/shared/src/index.js';
import {
  RISK_PRESETS,
  TARGET_ASSETS,
  type EffectiveLimits,
  type LiveDecision,
  type LiveEdge,
  type LiveLimits,
  type LiveMode,
  type LiveState,
  type Overlay,
  type RiskPreset,
} from '../../packages/shared/src/live.js';
import {
  applyOverlay,
  compareStrictness,
  limitChanges,
  presetOverlay,
  type ActionPreview,
  type LimitKey,
  type PreviewChange,
  type PreviewTool,
} from '../../packages/shared/src/overlay.js';

/**
 * The chat's tools. Read tools return allow-listed fields of the live state (and of the evidence log for one
 * decision), each as the value the state holds; money and prices also carry an exact unit rendering (formatUnits,
 * no rounding) so a model never has to scale raw integers itself. Write tools never write: they return a preview
 * the server built from `limits.base`, `limits.effective` and the overlay, which only the owner's confirm route can
 * apply. No tool fetches, reads files of its choosing, or signs.
 */

export const READ_TOOL_NAMES = ['get_market', 'get_position', 'get_limits', 'list_target_assets', 'get_decisions', 'explain_decision', 'get_status'] as const;
export const WRITE_TOOL_NAMES = ['set_position_size', 'set_trade_frequency', 'set_risk_appetite', 'set_target_assets', 'pause_trading'] as const satisfies readonly PreviewTool[];
export type ToolName = (typeof READ_TOOL_NAMES)[number] | (typeof WRITE_TOOL_NAMES)[number];
export const TOOL_NAMES: readonly ToolName[] = Object.freeze([...READ_TOOL_NAMES, ...WRITE_TOOL_NAMES]);

/** OpenAI-style function tool. */
export interface ToolDef {
  type: 'function';
  function: {
    name: ToolName;
    description: string;
    parameters: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  };
}

export interface ToolContext {
  /** The latest live state, or null when it could not be read. */
  state: LiveState | null;
  /** The envelope's quality label for `state`. */
  quality: Quality;
  /** Newest first. */
  decisions: LiveDecision[];
  /** overlay.json as last written; newer than `state.overlay` until the agent's next tick. */
  overlay: Overlay | null;
  /** The evidence log as JSONL, or null; loaded only when a tool needs it. */
  evidenceText: () => Promise<string | null>;
  now: () => number;
}

export type ToolErrorCode = 'UNKNOWN_TOOL' | 'BAD_ARGUMENTS' | 'UNSUPPORTED_PAIR' | 'NOT_FOUND' | 'NO_LIVE_STATE' | 'LIMITS_UNAVAILABLE' | 'TOOL_FAILED';
export type ToolResult =
  | { ok: true; data: Record<string, unknown>; preview: ActionPreview | null }
  | { ok: false; error: ToolErrorCode; message: string; details?: Record<string, unknown> };

export const PREVIEW_TTL_MS = 5 * 60_000;
export const SUPPORTED_PAIR = 'WHSK/USDT';
export const PAIR_REASON = "The guard contract's tokens and pool are fixed when it is deployed, so another pair needs another guard. Only WHSK/USDT on HSKSwap can be traded.";

export const MODE_LABEL: Readonly<Record<LiveMode, string>> = Object.freeze({
  LIVE: 'LIVE: real transactions on HSK Chain',
  PAPER_ONCHAIN: 'PAPER_ONCHAIN: reads the deployed guard; intents are signed but never sent',
  PAPER_VIRTUAL: 'PAPER_VIRTUAL: real market data, virtual balances; nothing is sent on-chain',
  READ_ONLY: 'READ_ONLY: no agent is running; market prices are observed only',
  RECORDED: 'RECORDED: a replay of recorded data, not live',
});

const def = (name: ToolName, description: string, properties: Record<string, unknown> = {}, required: string[] = []): ToolDef => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false } },
});

export const TOOL_DEFS: readonly ToolDef[] = Object.freeze([
  def('get_market', 'HashKey Global HSKUSDT bid and ask, the HSKSwap WHSK/USDT pool price, the raw gap and the net edge of each direction on the latest tick.'),
  def('get_position', 'Balances (USDT and WHSK), equity marked to the pool exit quote, profit and loss, and drawdown.'),
  def('get_limits', 'Limits in force (trade size, minimum net edge, cooldown, WHSK cap, stop-loss, buys, pause), the base they come from, the overlay and the session limits.'),
  def('list_target_assets', 'The pairs the agent can trade.'),
  def('get_decisions', 'Recent decisions, newest first.', { limit: { type: 'integer', minimum: 1, maximum: 20, description: 'How many (default 5).' } }),
  def('explain_decision', 'Why a decision was made: the decision and the inputs and edge numbers of its evidence record. Omit seq for the latest decision.', {
    seq: { type: 'integer', minimum: 0, description: 'The decision number (seq).' },
  }),
  def('get_status', 'Data mode, agent state, data freshness, counters and the last evidence anchor.'),
  def('set_position_size', 'Prepare a new trade size: an amount in USDT, or step "smaller" or "larger" to move one preset step. Give one. Only creates a preview the user must confirm.', {
    usdt: { type: 'string', description: 'USDT per trade as a decimal, for example "10".' },
    step: { type: 'string', enum: ['smaller', 'larger'] },
  }),
  def('set_trade_frequency', 'Prepare how often the agent may trade: cooldownSec, tradesPerHour, or step "less_often" or "more_often" to move one preset step. Give one. Only creates a preview the user must confirm.', {
    cooldownSec: { type: 'integer', minimum: 0, maximum: 86400, description: 'Seconds between trades, for example 900 for every 15 minutes.' },
    tradesPerHour: { type: 'number', description: 'At most this many trades per hour.' },
    step: { type: 'string', enum: ['less_often', 'more_often'] },
  }),
  def('set_risk_appetite', 'Prepare a risk preset that sets trade size, minimum net edge, cooldown, WHSK cap and stop-loss together. Only creates a preview the user must confirm.', {
    preset: { type: 'string', enum: ['CONSERVATIVE', 'BALANCED', 'AGGRESSIVE'] },
  }, ['preset']),
  def('set_target_assets', 'Prepare the pairs to trade. Only WHSK/USDT exists; an empty list stops new buys. Optional WHSK cap. Only creates a preview the user must confirm.', {
    pairs: { type: 'array', items: { type: 'string' }, description: 'For example ["WHSK/USDT"].' },
    maxInventoryWhsk: { type: 'string', description: 'The most WHSK to hold, as a decimal.' },
  }, ['pairs']),
  def('pause_trading', 'Prepare pausing (paused true) or resuming (false) trading; with buysOnly true, only new buys are paused or resumed. Only creates a preview the user must confirm.', {
    paused: { type: 'boolean' },
    buysOnly: { type: 'boolean' },
  }, ['paused']),
]);

// ---- argument schemas (small models send numbers as strings and null for "not given"; accept those, nothing else)

const DECIMAL = /^\d{1,30}(\.\d{1,30})?$/;
const asInt = (v: unknown) => (v === null ? undefined : typeof v === 'string' && /^\d{1,15}$/.test(v.trim()) ? Number(v.trim()) : v);
const asNumber = (v: unknown) => (v === null ? undefined : typeof v === 'string' && /^\d{1,15}(\.\d{1,15})?$/.test(v.trim()) ? Number(v.trim()) : v);
const asDecimal = (v: unknown) => (v === null ? undefined : typeof v === 'number' && Number.isFinite(v) && v >= 0 ? String(v) : typeof v === 'string' ? v.trim() : v);
const asBool = (v: unknown) => (v === 'true' ? true : v === 'false' ? false : v);

const asStep = (v: unknown) => (v === null ? undefined : typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s-]+/g, '_') : v);

const noArgs = z.union([z.object({}), z.null(), z.undefined()]);
const SCHEMAS = {
  get_decisions: z.strictObject({ limit: z.preprocess(asInt, z.number().int().min(1).max(20).optional()) }),
  explain_decision: z.strictObject({ seq: z.preprocess(asInt, z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()) }),
  set_position_size: z
    .strictObject({
      usdt: z.preprocess(asDecimal, z.string().regex(DECIMAL, 'a decimal such as "10"').optional()),
      step: z.preprocess(asStep, z.enum(['smaller', 'larger']).optional()),
    })
    .refine((a) => (a.usdt === undefined) !== (a.step === undefined), 'give exactly one of usdt or step'),
  set_trade_frequency: z
    .strictObject({
      cooldownSec: z.preprocess(asInt, z.number().int().min(0).max(86400).optional()),
      tradesPerHour: z.preprocess(asNumber, z.number().positive().max(3600).optional()),
      step: z.preprocess(asStep, z.enum(['less_often', 'more_often']).optional()),
    })
    .refine((a) => [a.cooldownSec, a.tradesPerHour, a.step].filter((v) => v !== undefined).length === 1, 'give exactly one of cooldownSec, tradesPerHour or step'),
  set_risk_appetite: z.strictObject({ preset: z.preprocess((v) => (typeof v === 'string' ? v.trim().toUpperCase() : v), z.enum(['CONSERVATIVE', 'BALANCED', 'AGGRESSIVE'])) }),
  set_target_assets: z.strictObject({
    pairs: z.array(z.string().min(1).max(40)).max(10),
    maxInventoryWhsk: z.preprocess(asDecimal, z.string().regex(DECIMAL, 'a decimal such as "500"').optional()),
  }),
  pause_trading: z.strictObject({ paused: z.preprocess(asBool, z.boolean()), buysOnly: z.preprocess((v) => (v === null ? undefined : asBool(v)), z.boolean().optional()) }),
};

// "Smaller" and "less often" move one step along the published preset values, so the server, not the model, picks the number.
const SIZE_STEPS = [...new Set(Object.values(RISK_PRESETS).map((p) => p.tradeSizeQuoteRaw))].map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const COOLDOWN_STEPS = [...new Set(Object.values(RISK_PRESETS).map((p) => p.cooldownSec))].sort((a, b) => a - b);

// ---- small helpers

const ok = (data: Record<string, unknown>, preview: ActionPreview | null = null): ToolResult => ({ ok: true, data, preview });
const fail = (error: ToolErrorCode, message: string, details?: Record<string, unknown>): ToolResult => ({ ok: false, error, message, ...(details ? { details } : {}) });
const noState = () => fail('NO_LIVE_STATE', 'The live state could not be read, so there are no figures to report.');

const INT = /^-?(0|[1-9][0-9]*)$/;
const TOKEN = /^[\w.:/+-]{1,100}$/;
/** Exact rendering of a raw integer in token units; null when the value is not a decimal integer string. */
function units(raw: unknown, decimals: number, unit: string): string | null {
  if (typeof raw !== 'string' || raw.length > 80 || !INT.test(raw)) return null;
  return `${formatUnits(BigInt(raw), decimals)} ${unit}`;
}
export const usdt = (raw: unknown) => units(raw, 6, 'USDT');
export const whsk = (raw: unknown) => units(raw, 18, 'WHSK');
const wadPrice = (raw: unknown, unit: string) => units(raw, 18, unit);
const iso = (ms: unknown) => (typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) < 8.64e15 ? new Date(ms).toISOString() : null);
const token = (v: unknown) => (typeof v === 'string' && TOKEN.test(v) ? v : null);
const LEADING_CODE = /^([A-Z][A-Z0-9_]{2,63})(?=$|[\s:(,-])/;
/** Reasons and errors may carry RPC or exchange text: pass a code only (the whole token, or its leading code). */
const code = (v: unknown) => token(v) ?? (typeof v === 'string' ? (LEADING_CODE.exec(v)?.[1] ?? null) : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const bool = (v: unknown) => (typeof v === 'boolean' ? v : null);
const qty = (v: unknown, unit: string) => (typeof v === 'string' && DECIMAL.test(v) ? `${v} ${unit}` : null);
const direction = (v: unknown) => (v === 'BUY' || v === 'SELL' ? v : null);
const amountIn = (dir: unknown, raw: unknown) => (dir === 'BUY' ? usdt(raw) : dir === 'SELL' ? whsk(raw) : token(raw));
const amountOut = (dir: unknown, raw: unknown) => (dir === 'BUY' ? whsk(raw) : dir === 'SELL' ? usdt(raw) : token(raw));
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The fixed label of a known mode; anything else is reported as unknown, never echoed. */
export function modeLabel(mode: unknown): string | null {
  return typeof mode === 'string' && Object.hasOwn(MODE_LABEL, mode) ? MODE_LABEL[mode as LiveMode] : null;
}

function label(ctx: ToolContext, s: LiveState) {
  const known = modeLabel(s.mode);
  return { mode: known ? s.mode : null, dataLabel: known ?? 'unknown mode', quality: ctx.quality, updatedAt: iso(s.updatedAtMs) };
}

const FIELD_NAME: Readonly<Record<LimitKey, string>> = {
  tradeSizeQuoteRaw: 'trade size',
  minNetEdgeBps: 'minimum net edge',
  cooldownSec: 'cooldown',
  inventoryCapRaw: 'WHSK cap',
  stopLossBps: 'stop-loss',
  buysEnabled: 'buying',
  paused: 'trading',
};

/** One limit value in words, from the value itself. */
export function limitText(field: LimitKey, value: string | number | boolean): string {
  switch (field) {
    case 'tradeSizeQuoteRaw':
      return usdt(value) ?? String(value);
    case 'inventoryCapRaw':
      return whsk(value) ?? String(value);
    case 'minNetEdgeBps':
    case 'stopLossBps':
      return `${value} bps`;
    case 'cooldownSec':
      return `${value} s`;
    case 'buysEnabled':
      return value ? 'on' : 'off';
    case 'paused':
      return value ? 'paused' : 'running';
  }
}

function limitsView(l: Partial<EffectiveLimits>) {
  return {
    ...(l.tradeSizeQuoteRaw !== undefined ? { tradeSize: usdt(l.tradeSizeQuoteRaw) } : {}),
    ...(l.minNetEdgeBps !== undefined ? { minNetEdgeBps: num(l.minNetEdgeBps) } : {}),
    ...(l.cooldownSec !== undefined ? { cooldownSec: num(l.cooldownSec) } : {}),
    ...(l.inventoryCapRaw !== undefined ? { inventoryCap: whsk(l.inventoryCapRaw) } : {}),
    ...(l.stopLossBps !== undefined ? { stopLossBps: num(l.stopLossBps) } : {}),
    ...(l.buysEnabled !== undefined ? { buysEnabled: bool(l.buysEnabled) } : {}),
    ...(l.paused !== undefined ? { paused: bool(l.paused) } : {}),
  };
}

function overlayView(o: Overlay | null, policyVersion: string | null) {
  if (!o) return null;
  return {
    forPolicyVersion: token(o.policyVersion),
    appliesToThisPolicy: o.policyVersion === policyVersion,
    preset: token(o.preset),
    fields: limitsView(o),
    updatedAt: iso(o.updatedAtMs),
    source: token(o.source),
  };
}

export function decisionView(d: LiveDecision) {
  const dir = direction(d.direction);
  return {
    seq: num(d.seq),
    kind: token(d.kind),
    reason: code(d.reason),
    at: iso(d.atMs),
    ...(dir ? { direction: dir } : {}),
    ...(d.amountInRaw !== undefined ? { amountIn: amountIn(dir, d.amountInRaw) } : {}),
    ...(d.amountOutRaw !== undefined ? { amountOut: amountOut(dir, d.amountOutRaw) } : {}),
    ...(d.minOutRaw !== undefined ? { minOut: amountOut(dir, d.minOutRaw) } : {}),
    ...(d.netBps !== undefined ? { netBps: num(d.netBps) } : {}),
    ...(d.txHash ? { txHash: token(d.txHash) } : {}),
    ...(d.blockNumber ? { blockNumber: token(d.blockNumber) } : {}),
    paper: d.paper === true,
    evidenceHash: token(d.hash),
  };
}

function edgeView(e: LiveEdge) {
  const dir = direction(e.direction);
  return {
    direction: dir,
    amountIn: amountIn(dir, e.amountInRaw),
    poolOut: amountOut(dir, e.poolOutRaw),
    grossBps: num(e.grossBps),
    gasBps: num(e.gasBps),
    netBps: num(e.netBps),
    thresholdBps: num(e.thresholdBps),
    action: token(e.action),
    reason: code(e.reason),
  };
}

// ---- evidence (only named fields; the exchange's raw response body and any free text stay out)

function findRecord(text: string, seq: number): Record<string, unknown> | null {
  const needle = new RegExp(`"seq"\\s*:\\s*${seq}(?![0-9])`);
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!needle.test(line)) continue;
    try {
      const record: unknown = JSON.parse(line);
      if (isRecord(record) && record.seq === seq) return record;
    } catch {
      // A torn or foreign line is not evidence for this seq.
    }
  }
  return null;
}

const blockView = (b: unknown) => (isRecord(b) ? { number: token(b.number), hash: token(b.hash), timestamp: num(b.timestamp) } : null);

function gapEvidenceView(r: Record<string, unknown>) {
  const ex = isRecord(r.exchange) ? r.exchange : {};
  const pool = isRecord(r.pool) ? r.pool : {};
  const quote = isRecord(r.quote) ? r.quote : {};
  const params = isRecord(r.params) ? r.params : {};
  const res = isRecord(r.result) ? r.result : null;
  const decision = isRecord(r.decision) ? r.decision : {};
  const dir = quote.direction === 'BUY' || quote.direction === 'SELL' ? quote.direction : null;
  return {
    schema: 'basis-gap-evidence/1',
    seq: r.seq,
    decidedAt: iso(r.decidedAtMs),
    block: blockView(r.block),
    exchange: {
      venue: token(ex.venue),
      symbol: token(ex.symbol),
      bid: wadPrice(ex.bidWad, 'USDT per HSK'),
      ask: wadPrice(ex.askWad, 'USDT per HSK'),
      bidQty: qty(ex.bidQty, 'HSK'),
      askQty: qty(ex.askQty, 'HSK'),
      bookChangedAt: iso(ex.bookChangedAtMs),
      fetchedAt: iso(ex.fetchedAtMs),
    },
    pool: { fee: num(pool.fee), tick: num(pool.tick), sqrtPriceX96: token(pool.sqrtPriceX96), liquidity: token(pool.liquidity) },
    gasPriceWei: token(r.gasPriceWei),
    quote: { direction: dir, amountIn: amountIn(dir, quote.amountInRaw), poolOut: amountOut(dir, quote.poolOutRaw) },
    params: { minNetEdgeBps: num(params.minNetEdgeBps), safetyBufferBps: num(params.safetyBufferBps), maxQuoteSlippageBps: num(params.maxQuoteSlippageBps), gasUnits: token(params.gasUnits) },
    result: res
      ? {
          impliedOut: amountOut(dir, res.impliedOutRaw),
          grossBps: token(res.grossBps),
          gasBps: token(res.gasBps),
          netBps: token(res.netBps),
          minOut: res.minOutRaw === null ? null : amountOut(dir, res.minOutRaw),
          action: token(res.action),
          reason: token(res.reason),
        }
      : null,
    decision: { action: token(decision.action), reasonCode: token(decision.reasonCode) },
  };
}

function eventView(r: Record<string, unknown>) {
  // Event data is free-form: keep scalar fields whose value is a number, a boolean or a code-like token.
  const data: Record<string, string | number | boolean | null> = {};
  if (isRecord(r.data)) {
    for (const [k, v] of Object.entries(r.data).slice(0, 30)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k)) continue;
      if (typeof v === 'number' || typeof v === 'boolean' || v === null) data[k] = v;
      else if (token(v) !== null) data[k] = v as string;
    }
  }
  return { schema: 'basis-event/1', seq: r.seq, kind: token(r.kind), at: iso(r.atMs), block: blockView(r.block), data };
}

function evidenceView(r: Record<string, unknown>) {
  if (r.schema === 'basis-gap-evidence/1') return gapEvidenceView(r);
  if (r.schema === 'basis-event/1') return eventView(r);
  return { schema: token(r.schema), seq: r.seq, note: 'A record of a kind this chat does not read.' };
}

// ---- read tools

function getMarket(ctx: ToolContext): ToolResult {
  const s = ctx.state;
  if (!s) return noState();
  const ex = s.market?.exchange ?? null;
  const pool = s.market?.pool ?? null;
  const gap = s.market?.gap ?? null;
  return ok({
    ...label(ctx, s),
    exchange: ex
      ? {
          venue: token(ex.venue),
          symbol: token(ex.symbol),
          bid: wadPrice(ex.bidWad, 'USDT per HSK'),
          ask: wadPrice(ex.askWad, 'USDT per HSK'),
          bidQty: qty(ex.bidQty, 'HSK'),
          askQty: qty(ex.askQty, 'HSK'),
          bidDepth: usdt(ex.bidDepthQuoteRaw),
          askDepth: usdt(ex.askDepthQuoteRaw),
          spreadBps: num(ex.spreadBps),
          bookChangedAt: iso(ex.bookChangedAtMs),
          fetchedAt: iso(ex.fetchedAtMs),
        }
      : null,
    pool: pool
      ? { venue: 'HSKSwap', pair: SUPPORTED_PAIR, fee: num(pool.fee), price: wadPrice(pool.priceWad, 'USDT per WHSK'), blockNumber: token(pool.blockNumber), blockTimestamp: num(pool.blockTimestamp) }
      : null,
    gap: gap ? { buyVsBidBps: num(gap.buyVsBidBps), sellVsAskBps: num(gap.sellVsAskBps), note: 'Raw gap before costs, in bps of the pool price.' } : null,
    edges: Array.isArray(s.edges) ? s.edges.map(edgeView) : [],
    gasPriceWei: token(s.market?.gasPriceWei),
  });
}

function getPosition(ctx: ToolContext): ToolResult {
  const s = ctx.state;
  if (!s) return noState();
  const p = s.position;
  if (!p) return ok({ ...label(ctx, s), position: null, note: 'No position is reported: no agent session is running.' });
  return ok({
    ...label(ctx, s),
    position: {
      usdt: usdt(p.quoteBalanceRaw),
      whsk: whsk(p.riskBalanceRaw),
      equity: usdt(p.equityQuoteRaw),
      startEquity: usdt(p.startEquityQuoteRaw),
      pnl: usdt(p.pnlQuoteRaw),
      pnlBps: num(p.pnlBps),
      peakEquity: usdt(p.peakEquityQuoteRaw),
      drawdownBps: num(p.drawdownBps),
      markedTo: 'POOL_EXIT_QUOTE: what the pool would pay for the whole WHSK position at the decision block',
      whskAtExchangeBid: p.exchangeBidValueQuoteRaw === null ? null : usdt(p.exchangeBidValueQuoteRaw),
      unhedged: true,
      virtual: p.virtual === true,
      raw: { quoteBalanceRaw: token(p.quoteBalanceRaw), riskBalanceRaw: token(p.riskBalanceRaw), equityQuoteRaw: token(p.equityQuoteRaw), pnlQuoteRaw: token(p.pnlQuoteRaw) },
    },
    trades: num(s.counters?.trades),
  });
}

function getLimits(ctx: ToolContext): ToolResult {
  const s = ctx.state;
  if (!s) return noState();
  const l = s.limits;
  if (!l) return ok({ ...label(ctx, s), limits: null, note: 'No limits are reported: no agent session is running.' });
  const written = ctx.overlay && (!s.overlay || ctx.overlay.updatedAtMs !== s.overlay.updatedAtMs) ? ctx.overlay : null;
  return ok({
    ...label(ctx, s),
    limits: {
      source: token(l.source),
      policyVersion: token(l.policyVersion),
      sessionStatus: token(l.status),
      effective: limitsView(l.effective),
      base: limitsView(l.base),
      overlay: overlayView(s.overlay, l.policyVersion),
      ...(written ? { overlayWritten: { ...overlayView(written, l.policyVersion), note: 'Written; the agent applies it on its next tick.' } } : {}),
      session: {
        maxBuyPerTrade: usdt(l.maxBuyPerTradeQuoteRaw),
        maxSessionGrossBuy: usdt(l.maxSessionGrossBuyQuoteRaw),
        maxUtcDayGrossBuy: usdt(l.maxUtcDayGrossBuyQuoteRaw),
        maxRiskInventory: whsk(l.maxRiskInventoryRaw),
        maxSellPerTrade: whsk(l.maxSellPerTradeRiskRaw),
        minTradeIntervalSec: num(l.minTradeIntervalSec),
        maxQuoteSlippageBps: num(l.maxQuoteSlippageBps),
        validUntil: typeof l.validUntil === 'number' ? iso(l.validUntil * 1000) : null,
        sessionGrossBuy: usdt(l.sessionGrossBuyQuoteRaw),
        dayGrossBuy: usdt(l.dayGrossBuyQuoteRaw),
      },
    },
  });
}

function listTargetAssets(ctx: ToolContext): ToolResult {
  const effective = ctx.state?.limits?.effective ?? null;
  return ok({
    assets: TARGET_ASSETS.map((a) => ({ ...a })),
    tradable: [SUPPORTED_PAIR],
    why: PAIR_REASON,
    buysEnabled: effective ? bool(effective.buysEnabled) : null,
    inventoryCap: effective ? whsk(effective.inventoryCapRaw) : null,
  });
}

const decisionRows = (ctx: ToolContext, s: LiveState) => (ctx.decisions.length ? ctx.decisions : (s.recentDecisions ?? []));

function getDecisions(ctx: ToolContext, limit: number): ToolResult {
  const s = ctx.state;
  if (!s) return noState();
  const rows = decisionRows(ctx, s).slice(0, limit).map(decisionView);
  return ok({ ...label(ctx, s), decisions: rows, ...(rows.length ? {} : { note: 'No decisions recorded yet.' }) });
}

async function explainDecision(ctx: ToolContext, seq: number | undefined): Promise<ToolResult> {
  const s = ctx.state;
  if (!s) return noState();
  const rows = decisionRows(ctx, s);
  const target = seq ?? s.lastDecision?.seq ?? rows[0]?.seq;
  if (target === undefined) return fail('NOT_FOUND', 'No decision has been recorded yet.');
  const row = rows.find((d) => d.seq === target) ?? (s.lastDecision?.seq === target ? s.lastDecision : null);
  const text = await ctx.evidenceText();
  const record = text ? findRecord(text, target) : null;
  if (!row && !record) return fail('NOT_FOUND', `There is no decision ${target} in the recent decisions or the evidence log.`);
  return ok({
    ...label(ctx, s),
    decision: row ? decisionView(row) : null,
    evidence: record ? evidenceView(record) : null,
    ...(record ? {} : { note: 'The evidence log here has no record with this seq, so only the decision row is known.' }),
  });
}

function getStatus(ctx: ToolContext): ToolResult {
  const s = ctx.state;
  if (!s) return noState();
  const a = s.agent;
  const anchor = s.evidence?.lastAnchor ?? null;
  return ok({
    ...label(ctx, s),
    ageSec: typeof s.updatedAtMs === 'number' && Number.isFinite(s.updatedAtMs) ? Math.max(0, Math.floor((ctx.now() - s.updatedAtMs) / 1000)) : null,
    chainId: num(s.chainId),
    agent: a
      ? {
          state: token(a.state),
          heartbeatAt: iso(a.heartbeatAtMs),
          loopIntervalMs: num(a.loopIntervalMs),
          startedAt: iso(a.startedAtMs),
          lastError: code(a.lastError),
          riskService: token(a.riskService),
          keys: token(a.keys),
        }
      : null,
    session: s.limits ? { status: token(s.limits.status), policyVersion: token(s.limits.policyVersion), limitsSource: token(s.limits.source) } : null,
    counters: s.counters
      ? {
          ticks: num(s.counters.ticks),
          holds: num(s.counters.holds),
          trades: num(s.counters.trades),
          refusals: num(s.counters.refusals),
          reverts: num(s.counters.reverts),
          anchors: num(s.counters.anchors),
        }
      : null,
    evidence: s.evidence
      ? {
          records: num(s.evidence.records),
          head: token(s.evidence.head),
          lastAnchor: anchor
            ? { seq: num(anchor.seq), txHash: token(anchor.txHash), blockNumber: token(anchor.blockNumber), paper: anchor.paper === true, at: iso(anchor.atMs) }
            : null,
        }
      : null,
    guard: token(s.guard),
    anchor: token(s.anchor),
    pool: token(s.pool),
    explorer: token(s.explorer),
  });
}

// ---- write tools: previews only

function changeText(c: PreviewChange): string {
  return `${FIELD_NAME[c.field]} from ${limitText(c.field, c.from)} to ${limitText(c.field, c.to)} (${c.direction === 'TIGHTER' ? 'tighter' : 'looser'})`;
}

function looserNote(c: PreviewChange, l: LiveLimits): string {
  const base = limitText(c.field, l.base[c.field]);
  const owner = ownerText(l);
  if (c.field === 'paused') {
    return c.pastBase
      ? `The base itself is paused; only the owner can resume it, by changing ${owner} or the agent configuration.`
      : 'Trading is paused by the overlay. The chat only tightens, so resuming means resetting the overlay, which returns every limit to the base.';
  }
  if (c.field === 'buysEnabled') {
    return c.pastBase
      ? `Buying is off in the base; only the owner can turn it on, by changing ${owner} or the agent configuration.`
      : 'Buying is off because of the overlay. The chat only tightens: reset the overlay to turn buying back on.';
  }
  const name = FIELD_NAME[c.field];
  if (c.pastBase) {
    return `The ${name} ${limitText(c.field, c.to)} is past the base of ${base}. Going past the base needs the owner to change ${owner} or the agent configuration; the chat cannot loosen limits.`;
  }
  return `The ${name} is ${limitText(c.field, c.from)} because of the overlay; the base allows ${base}. The chat only tightens: reset the overlay to return to the base, then ask again.`;
}

function ownerText(l: LiveLimits): string {
  return l.source === 'ONCHAIN' ? "the on-chain policy (a transaction from the owner's wallet)" : "the paper session's limits";
}

/** Why a preset leaves some fields as they are: the values in force are already as strict, or stricter. */
function keptNote(kept: PreviewChange[], preset: RiskPreset, l: LiveLimits): string {
  const list = kept.map((c) => `${FIELD_NAME[c.field]} ${limitText(c.field, c.from)} (${preset}: ${limitText(c.field, c.to)})`).join(', ');
  const heldByOverlay = kept.some((c) => compareStrictness(c.field, c.from, l.base[c.field]) > 0);
  return [
    `Kept as they are, already stricter than ${preset}: ${list}.`,
    ...(kept.some((c) => c.pastBase) ? [`Going past the base needs the owner to change ${ownerText(l)} or the agent configuration.`] : []),
    ...(heldByOverlay ? ['A value your overlay holds stricter stays until you reset the overlay.'] : []),
  ].join(' ');
}

/** A request is either fixed values or a function of the values in force (a step); a string is a refusal reason. */
type Request = Partial<EffectiveLimits> | ((current: EffectiveLimits) => Partial<EffectiveLimits> | string);

function preview(ctx: ToolContext, tool: PreviewTool, request: Request, preset: RiskPreset | null, title: string): ToolResult {
  const s = ctx.state;
  if (!s) return noState();
  const l = s.limits;
  if (!l) return fail('LIMITS_UNAVAILABLE', 'No limits are reported (no agent session), so no change can be prepared.');
  const now = ctx.now();
  let current: EffectiveLimits;
  try {
    // What will be in force: the agent's effective limits plus an overlay written since its last tick.
    current = applyOverlay(l.effective, ctx.overlay, l.policyVersion);
  } catch {
    current = applyOverlay(l.effective, null, l.policyVersion);
  }
  const requested = typeof request === 'function' ? request(current) : request;
  if (typeof requested === 'string') return fail('BAD_ARGUMENTS', requested);
  const all = limitChanges(current, l.base, requested);
  // A preset is clipped to the values in force: it applies the fields where it is stricter and keeps the rest, the
  // way applyOverlay would. Single-field requests stay all or nothing.
  const changes = preset ? all.filter((c) => c.direction === 'TIGHTER') : all;
  const kept = preset ? all.filter((c) => c.direction === 'LOOSER') : [];
  if (changes.length === 0) {
    if (preset) {
      const note = kept.length ? `No change: the limits in force are already stricter than ${preset} or equal to it. ${keptNote(kept, preset, l)}` : `No change: the limits in force already match ${preset}.`;
      return ok({ changed: false, note });
    }
    const already = (Object.keys(requested) as LimitKey[]).map((k) => `${FIELD_NAME[k]} is already ${limitText(k, current[k])}`);
    return ok({ changed: false, note: `No change: ${already.join('; ')}.` });
  }
  const appliesNow = changes.every((c) => c.direction === 'TIGHTER');
  // A preset keeps all five of its values; merging and applyOverlay never let the looser ones loosen anything.
  const overlay: Overlay = preset
    ? presetOverlay(preset, l.policyVersion, now, 'chat')
    : { policyVersion: l.policyVersion, preset: null, ...requested, updatedAtMs: now, source: 'chat' };
  const notes = [...changes.filter((c) => c.direction === 'LOOSER').map((c) => looserNote(c, l)), ...(preset && kept.length ? [keptNote(kept, preset, l)] : [])];
  const summary = `${title}: ${changes.map(changeText).join('; ')}. ${
    appliesNow ? 'Every change is tighter, so it applies as soon as the owner confirms it.' : 'Part of it is looser than the limits in force, so the chat cannot apply it.'
  }`;
  const p: ActionPreview = { id: randomUUID(), tool, summary, changes, appliesNow, needsOwnerSignature: !appliesNow, overlay, policyVersion: l.policyVersion, expiresAtMs: now + PREVIEW_TTL_MS, notes };
  return ok(
    {
      changed: true,
      summary,
      appliesNow,
      needsOwnerSignature: !appliesNow,
      changes: changes.map((c) => ({ field: FIELD_NAME[c.field], from: limitText(c.field, c.from), to: limitText(c.field, c.to), direction: c.direction, pastBase: c.pastBase })),
      notes,
      next: appliesNow ? 'Nothing has changed yet: the user confirms it in the console. You cannot confirm it.' : 'Nothing has changed, and this preview cannot be confirmed from the chat.',
    },
    p,
  );
}

function sizeStep(current: EffectiveLimits, step: 'smaller' | 'larger'): Partial<EffectiveLimits> | string {
  const now = BigInt(current.tradeSizeQuoteRaw);
  const next = step === 'smaller' ? [...SIZE_STEPS].reverse().find((v) => v < now) : SIZE_STEPS.find((v) => v > now);
  if (next === undefined) {
    return `The trade size is ${usdt(current.tradeSizeQuoteRaw)}, already ${step === 'smaller' ? 'at or below the smallest' : 'at or above the largest'} preset step; give an amount in USDT instead.`;
  }
  return { tradeSizeQuoteRaw: next.toString() };
}

function cooldownStep(current: EffectiveLimits, step: 'less_often' | 'more_often'): Partial<EffectiveLimits> | string {
  const next = step === 'less_often' ? COOLDOWN_STEPS.find((v) => v > current.cooldownSec) : [...COOLDOWN_STEPS].reverse().find((v) => v < current.cooldownSec);
  if (next === undefined) {
    return `The cooldown is ${current.cooldownSec} s, already ${step === 'less_often' ? 'at or above the longest' : 'at or below the shortest'} preset step; give a cooldown in seconds instead.`;
  }
  return { cooldownSec: next };
}

const PAIR_ALIASES = new Set(['WHSK/USDT', 'HSK/USDT', 'WHSKUSDT', 'HSKUSDT', 'WHSK', 'HSK', 'USDT/WHSK', 'USDT/HSK']);
export function normalizePair(p: string): string {
  const t = p.trim().toUpperCase().replace(/\s+/g, '').replace(/[-_]/g, '/');
  return PAIR_ALIASES.has(t) ? SUPPORTED_PAIR : t.replace(/[^A-Z0-9/]/g, '').slice(0, 20) || '?';
}

function setTargetAssets(ctx: ToolContext, pairs: string[], maxInventoryWhsk: string | undefined): ToolResult {
  const normalized = pairs.map(normalizePair);
  const refused = [...new Set(normalized.filter((p) => p !== SUPPORTED_PAIR))];
  if (refused.length) return fail('UNSUPPORTED_PAIR', `${refused.join(', ')} cannot be traded. ${PAIR_REASON}`, { refused, supported: [SUPPORTED_PAIR] });
  const requested: Partial<EffectiveLimits> = { buysEnabled: normalized.length > 0 };
  if (maxInventoryWhsk !== undefined) {
    try {
      requested.inventoryCapRaw = parseUnitsStrict(maxInventoryWhsk, 18);
    } catch {
      return fail('BAD_ARGUMENTS', 'maxInventoryWhsk must be a decimal with at most 18 decimals.');
    }
  }
  return preview(ctx, 'set_target_assets', requested, null, normalized.length ? 'Target assets WHSK/USDT' : 'No new buys');
}

// ---- dispatch

function badArguments(error: z.ZodError): ToolResult {
  const detail = error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ');
  return fail('BAD_ARGUMENTS', detail.slice(0, 300));
}

function withArgs<S extends z.ZodType>(schema: S, args: unknown, run: (a: z.output<S>) => ToolResult | Promise<ToolResult>): ToolResult | Promise<ToolResult> {
  const parsed = schema.safeParse(args);
  return parsed.success ? run(parsed.data) : badArguments(parsed.error);
}

const isToolName = (name: string): name is ToolName => (TOOL_NAMES as readonly string[]).includes(name);

/** Runs one tool. Never throws: unknown tools, bad arguments and unreadable state come back as typed errors. */
export async function runTool(name: string, args: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    if (typeof name !== 'string' || !isToolName(name)) {
      const shown = String(name).replace(/[^\w.-]/g, '').slice(0, 64);
      return fail('UNKNOWN_TOOL', `There is no tool named "${shown}". Tools: ${TOOL_NAMES.join(', ')}.`);
    }
    switch (name) {
      case 'get_market':
        return await withArgs(noArgs, args, () => getMarket(ctx));
      case 'get_position':
        return await withArgs(noArgs, args, () => getPosition(ctx));
      case 'get_limits':
        return await withArgs(noArgs, args, () => getLimits(ctx));
      case 'list_target_assets':
        return await withArgs(noArgs, args, () => listTargetAssets(ctx));
      case 'get_status':
        return await withArgs(noArgs, args, () => getStatus(ctx));
      case 'get_decisions':
        return await withArgs(SCHEMAS.get_decisions, args ?? {}, (a) => getDecisions(ctx, a.limit ?? 5));
      case 'explain_decision':
        return await withArgs(SCHEMAS.explain_decision, args ?? {}, (a) => explainDecision(ctx, a.seq));
      case 'set_position_size':
        return await withArgs(SCHEMAS.set_position_size, args, (a) => {
          if (a.step) return preview(ctx, 'set_position_size', (current) => sizeStep(current, a.step!), null, 'Trade size');
          let raw: string;
          try {
            raw = parseUnitsStrict(a.usdt!, 6);
          } catch {
            return fail('BAD_ARGUMENTS', 'usdt must be a decimal with at most 6 decimals, for example "10".');
          }
          if (BigInt(raw) === 0n) return fail('BAD_ARGUMENTS', 'A trade size of 0 is not a size; use pause_trading to stop trading.');
          return preview(ctx, 'set_position_size', { tradeSizeQuoteRaw: raw }, null, 'Trade size');
        });
      case 'set_trade_frequency':
        return await withArgs(SCHEMAS.set_trade_frequency, args, (a) => {
          if (a.step) return preview(ctx, 'set_trade_frequency', (current) => cooldownStep(current, a.step!), null, 'Trade frequency');
          const cooldownSec = a.cooldownSec ?? Math.ceil(3600 / a.tradesPerHour!);
          if (cooldownSec > 86400) return fail('BAD_ARGUMENTS', 'tradesPerHour must allow at least one trade a day (1/24 or more).');
          return preview(ctx, 'set_trade_frequency', { cooldownSec }, null, 'Trade frequency');
        });
      case 'set_risk_appetite':
        return await withArgs(SCHEMAS.set_risk_appetite, args, (a) => preview(ctx, 'set_risk_appetite', { ...RISK_PRESETS[a.preset] }, a.preset, `Risk appetite ${a.preset}`));
      case 'set_target_assets':
        return await withArgs(SCHEMAS.set_target_assets, args, (a) => setTargetAssets(ctx, a.pairs, a.maxInventoryWhsk));
      case 'pause_trading':
        return await withArgs(SCHEMAS.pause_trading, args, (a) =>
          a.buysOnly
            ? preview(ctx, 'pause_trading', { buysEnabled: !a.paused }, null, a.paused ? 'Pause buying' : 'Resume buying')
            : preview(ctx, 'pause_trading', { paused: a.paused }, null, a.paused ? 'Pause trading' : 'Resume trading'),
        );
    }
  } catch {
    return fail('TOOL_FAILED', 'The tool could not read the live state.');
  }
}

/** What the model sees of a result: the data (with the preview's model view) or the typed error. */
export function resultForModel(r: ToolResult): string {
  return JSON.stringify(r.ok ? { ok: true, ...r.data } : { ok: false, error: r.error, message: r.message, ...(r.details ?? {}) });
}
