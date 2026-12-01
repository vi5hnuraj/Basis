import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Quality } from '../../packages/shared/src/index.js';
import type { LiveMode, LiveSource, LiveState, Overlay } from '../../packages/shared/src/live.js';
import { mergeOverlays, parseOverlay, type ActionPreview } from '../../packages/shared/src/overlay.js';
import {
  PAIR_REASON,
  SUPPORTED_PAIR,
  TOOL_DEFS,
  modeLabel,
  normalizePair,
  resultForModel,
  runTool,
  type ToolContext,
  type ToolDef,
  type ToolName,
  type ToolResult,
} from './agent-tools.js';

export type { ToolDef } from './agent-tools.js';

/**
 * The conversational interface. A local model (Ollama, OpenAI-compatible, with tools) may only read live state and
 * prepare previews; applying a preview is a separate owner route the model cannot reach. Without a model, or when it
 * times out, misbehaves or loops, a deterministic keyword router answers from the same tools, so the chat always
 * answers and nothing changes silently.
 */

export interface ToolCallMessage {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCallMessage[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ChatModel {
  name: string;
  complete(
    messages: ChatMessage[],
    tools: ToolDef[],
    signal: AbortSignal,
  ): Promise<{ content: string | null; toolCalls: { id: string; name: string; arguments: string }[] }>;
}

export interface ChatToolCall {
  name: string;
  args: unknown;
  ok: boolean;
}
export interface ChatResponse {
  reply: string;
  previews: ActionPreview[];
  toolCalls: ChatToolCall[];
  model: { name: string } | null;
  fallback: boolean;
  reason?: string;
  /** The live envelope's labels, so the console can mark every reply; null mode when the state could not be read. */
  mode: LiveMode | null;
  quality: Quality;
}

const MAX_ROUNDS = 6;
const MAX_CALLS_PER_ROUND = 8;
const MAX_ARGUMENT_CHARS = 4000;
const MAX_REPLY_CHARS = 4000;
const MAX_PREVIEWS = 200;
const MAX_CONCURRENT_TURNS = 2;
// Below the console's 60 s request timeout, so a slow model ends in a fallback answer rather than a dropped request.
const DEFAULT_TURN_TIMEOUT_MS = 45_000;
const MAX_RESPONSE_CHARS = 1_000_000;

export const SYSTEM_PROMPT = [
  'You are the chat of BASIS, an AI trading agent on HSK Chain (chain id 177). It trades the price gap between the HashKey Global HSK/USDT order book and the HSKSwap WHSK/USDT pool, inside limits that an on-chain guard contract enforces.',
  'Rules:',
  '- Take every number from a tool result. Never estimate, compute or invent one; if a tool has no data, say so.',
  '- Say which data mode the tools report. Never call PAPER, virtual, READ_ONLY or RECORDED data live.',
  '- set_position_size, set_trade_frequency, set_risk_appetite, set_target_assets and pause_trading only prepare a preview. Nothing changes until the user confirms it in the console, and you cannot confirm. Report what the preview says, including when it cannot be applied.',
  '- Changes can only make limits stricter. Anything looser than the base needs the owner to change the on-chain policy or the agent configuration.',
  '- Only WHSK/USDT can be traded.',
  'Answer in a few short plain sentences.',
].join('\n');

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---- model adapter

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function parseCompletion(json: unknown): { content: string | null; toolCalls: { id: string; name: string; arguments: string }[] } {
  const choices = isRecord(json) ? json.choices : undefined;
  const message = Array.isArray(choices) && isRecord(choices[0]) ? choices[0].message : undefined;
  if (!isRecord(message)) throw Error('MODEL_MALFORMED');
  const content = message.content ?? null;
  if (content !== null && typeof content !== 'string') throw Error('MODEL_MALFORMED');
  const calls = message.tool_calls ?? [];
  if (!Array.isArray(calls)) throw Error('MODEL_MALFORMED');
  const toolCalls = calls.map((call: unknown, i) => {
    const fn = isRecord(call) ? call.function : undefined;
    if (!isRecord(call) || !isRecord(fn) || typeof fn.name !== 'string') throw Error('MODEL_MALFORMED');
    // The OpenAI shape sends arguments as a JSON string; some servers send an object.
    const args = typeof fn.arguments === 'string' ? fn.arguments : isRecord(fn.arguments) ? JSON.stringify(fn.arguments) : fn.arguments === undefined ? '{}' : null;
    if (args === null) throw Error('MODEL_MALFORMED');
    return { id: typeof call.id === 'string' && call.id ? call.id : `gen_${i}`, name: fn.name, arguments: args };
  });
  return { content, toolCalls };
}

/** A chat model behind Ollama's OpenAI-compatible `/v1/chat/completions`. Every failure throws MODEL_UNAVAILABLE. */
export function createOllamaChatModel(opts: { endpoint: string; model: string; timeoutMs: number; fetch?: typeof fetch }): ChatModel {
  let url: URL;
  try {
    url = new URL(opts.endpoint);
  } catch {
    throw Error('MODEL_CONFIGURATION_BLOCKED');
  }
  // A chat turn carries the position: plain http only to this machine.
  const allowed = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  if (!allowed || !opts.model || !(opts.timeoutMs > 0)) throw Error('MODEL_CONFIGURATION_BLOCKED');
  const doFetch = opts.fetch ?? fetch;
  return {
    name: opts.model,
    async complete(messages, tools, signal) {
      try {
        const response = await doFetch(url, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(opts.timeoutMs)]),
          headers: { 'content-type': 'application/json' },
          // Ollama's OpenAI-compatible endpoint reads the top-level temperature; `options` is kept for its native API.
          body: JSON.stringify({ model: opts.model, messages, tools, tool_choice: 'auto', stream: false, temperature: 0, options: { temperature: 0 } }),
        });
        if (!response.ok) throw Error('MODEL_HTTP');
        const text = await response.text();
        if (text.length > MAX_RESPONSE_CHARS) throw Error('MODEL_RESPONSE_TOO_LARGE');
        return parseCompletion(JSON.parse(text));
      } catch {
        throw Error('MODEL_UNAVAILABLE');
      }
    },
  };
}

// ---- one turn with the model

interface TurnOutcome {
  reply: string;
  toolCalls: ChatToolCall[];
  previews: ActionPreview[];
}
type ModelOutcome = ({ ok: true } & TurnOutcome) | { ok: false; reason: string };

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(Error('MODEL_TIMEOUT'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(Error('MODEL_TIMEOUT'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

function parseArguments(text: string): Record<string, unknown> | null {
  if (text.length > MAX_ARGUMENT_CHARS) return null;
  if (text.trim() === '') return {};
  try {
    const v: unknown = JSON.parse(text);
    return isRecord(v) ? v : v === null ? {} : null;
  } catch {
    return null;
  }
}

function validCompletion(res: unknown): res is Awaited<ReturnType<ChatModel['complete']>> {
  if (!isRecord(res) || !(res.content === null || typeof res.content === 'string') || !Array.isArray(res.toolCalls)) return false;
  return res.toolCalls.every((c: unknown) => isRecord(c) && typeof c.id === 'string' && typeof c.name === 'string' && typeof c.arguments === 'string');
}

// Whole numeric tokens only: the digits inside hex hashes and identifiers are not numbers anyone can quote, and a
// timestamp is dropped whole on both sides, so its parts never vouch for a small invented figure.
const NUMBER = /(?<![\w.])\d+(?:[.,]\d+)*(?!\w)/g;
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const GROUPED = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
/** Numeric tokens of a text, with thousands separators removed ("1,500" and "1500" are the same figure). */
export function numbersIn(text: string): Set<string> {
  return new Set((text.replace(ISO_TIME, ' ').match(NUMBER) ?? []).map((n) => (GROUPED.test(n) ? n.replace(/,/g, '') : n)));
}

async function modelTurn(model: ChatModel, history: { role: 'user' | 'assistant'; content: string }[], ctx: ToolContext, signal: AbortSignal): Promise<ModelOutcome> {
  const messages: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }, ...history];
  const toolCalls: ChatToolCall[] = [];
  const previews: ActionPreview[] = [];
  // Every figure in the answer must appear in the prompt, the user's own words or a tool result of this turn.
  const known = numbersIn(`${SYSTEM_PROMPT} ${history.filter((m) => m.role === 'user').map((m) => m.content).join(' ')}`);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let res: unknown;
    try {
      res = await raceAbort(model.complete([...messages], [...TOOL_DEFS], signal), signal);
    } catch {
      return { ok: false, reason: signal.aborted ? 'MODEL_TIMEOUT' : 'MODEL_UNAVAILABLE' };
    }
    if (!validCompletion(res)) return { ok: false, reason: 'MODEL_MALFORMED' };
    if (res.toolCalls.length === 0) {
      const reply = (res.content ?? '').trim();
      if (!reply || reply.includes('<tool_call>')) return { ok: false, reason: 'MODEL_MALFORMED' };
      if ([...numbersIn(reply)].some((n) => !known.has(n))) return { ok: false, reason: 'MODEL_UNGROUNDED' };
      return { ok: true, reply: reply.slice(0, MAX_REPLY_CHARS), toolCalls, previews };
    }
    if (res.toolCalls.length > MAX_CALLS_PER_ROUND) return { ok: false, reason: 'MODEL_MALFORMED' };
    const calls = res.toolCalls.map((c) => ({ ...c, args: parseArguments(c.arguments) }));
    if (calls.some((c) => c.args === null)) return { ok: false, reason: 'MODEL_MALFORMED' };
    messages.push({
      role: 'assistant',
      content: res.content ?? '',
      tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })),
    });
    for (const c of calls) {
      const result = await runTool(c.name, c.args, ctx);
      toolCalls.push({ name: c.name.slice(0, 64), args: c.args, ok: result.ok });
      if (result.ok && result.preview) previews.push(result.preview);
      const content = resultForModel(result);
      for (const n of numbersIn(content)) known.add(n);
      messages.push({ role: 'tool', tool_call_id: c.id, content });
    }
  }
  return { ok: false, reason: 'MODEL_ROUND_LIMIT' };
}

// ---- deterministic fallback

export interface FallbackIntent {
  tool: ToolName;
  args: Record<string, unknown>;
}

const COINS: Readonly<Record<string, string>> = {
  btc: 'BTC', bitcoin: 'BTC', eth: 'ETH', ether: 'ETH', ethereum: 'ETH', sol: 'SOL', solana: 'SOL', bnb: 'BNB', xrp: 'XRP', ripple: 'XRP',
  doge: 'DOGE', dogecoin: 'DOGE', usdc: 'USDC', ada: 'ADA', cardano: 'ADA', trx: 'TRX', tron: 'TRX', avax: 'AVAX', matic: 'MATIC',
  ltc: 'LTC', litecoin: 'LTC', shib: 'SHIB', pepe: 'PEPE', sui: 'SUI',
};
const COIN_RE = new RegExp(`\\b(${Object.keys(COINS).join('|')})\\b`, 'g');
const PAIR_RE = /\b([a-z0-9]{2,10})\s*\/\s*(usdt|usdc|usd|btc|eth|hsk|whsk)\b/g;
const UNIT_SEC: Readonly<Record<string, number>> = {
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1, m: 60, min: 60, mins: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
};
const UNIT = '(seconds?|secs?|minutes?|mins?|hours?|hrs?|s|m|h)';

function frequencyOf(text: string): Record<string, unknown> | null {
  let m = text.match(new RegExp(`\\bevery\\s+(\\d+(?:\\.\\d+)?\\s*)?${UNIT}\\b`));
  if (m) return { cooldownSec: Math.ceil(Number(m[1] ?? 1) * UNIT_SEC[m[2]!]!) };
  m = text.match(new RegExp(`\\bcooldown\\b\\D{0,12}?(\\d+(?:\\.\\d+)?)\\s*${UNIT}?\\b`));
  if (m) return { cooldownSec: Math.ceil(Number(m[1]) * (m[2] ? UNIT_SEC[m[2]]! : 1)) };
  m = text.match(/(\d+(?:\.\d+)?)\s*(?:trades?\s*)?(?:per|an|a|\/)\s*(?:hour|hr|h)\b/);
  if (m) return { tradesPerHour: Number(m[1]) };
  m = text.match(/\b(once|twice)\s+(?:an|a|per)\s+hour\b/);
  if (m) return { tradesPerHour: m[1] === 'once' ? 1 : 2 };
  return null;
}

const QUESTION_START = /^\s*(?:why|what|what's|whats|was|wasn't|is|isn't|are|aren't|were|how|when|where|which|who|did|does|do|has|have|had|any|should)\b/;
// A polite request is still a request: "can you pause trading?"
const REQUEST_START = /^\s*(?:please|pls|kindly|can you|could you|would you|will you)\b/;

/** A question asks about state and is answered from read tools; only an imperative prepares a change. */
export function isQuestion(message: string): boolean {
  const text = message.toLowerCase();
  if (REQUEST_START.test(text)) return false;
  return QUESTION_START.test(text) || /\?\s*$/.test(text);
}

/**
 * Keyword routing for the fallback. Another coin is refused in either form (the refusal prepares nothing). An
 * imperative prepares the changes it names; a question, or an imperative that names none, is answered from at most
 * three read tools.
 */
export function fallbackIntents(message: string): FallbackIntent[] {
  const text = message.toLowerCase();
  const refusals: FallbackIntent[] = [];
  const pairs = new Set<string>();
  for (const m of text.matchAll(PAIR_RE)) pairs.add(`${m[1]!.toUpperCase()}/${m[2]!.toUpperCase()}`);
  // Coins named on their own; those inside a pair are already counted.
  for (const m of text.replace(PAIR_RE, ' ').matchAll(COIN_RE)) pairs.add(`${COINS[m[1]!]}/USDT`);
  const unsupported = [...pairs].filter((p) => normalizePair(p) !== SUPPORTED_PAIR);
  if (unsupported.length) refusals.push({ tool: 'set_target_assets', args: { pairs: unsupported } });
  if (!isQuestion(message)) {
    const changes = changeIntents(text);
    if (refusals.length || changes.length) return [...refusals, ...changes];
  }
  return [...refusals, ...readIntents(text)].slice(0, 3);
}

function changeIntents(text: string): FallbackIntent[] {
  const writes: FallbackIntent[] = [];
  if (/\b(?:pause|stop|halt|freeze|disable|no)\s+(?:new\s+)?buy(?:s|ing)?\b|\bstop new risk\b/.test(text)) writes.push({ tool: 'pause_trading', args: { paused: true, buysOnly: true } });
  else if (/\b(?:resume|restart|start|enable|allow)\s+(?:new\s+)?buy(?:s|ing)?\b/.test(text)) writes.push({ tool: 'pause_trading', args: { paused: false, buysOnly: true } });
  else if (/\b(pause|halt|freeze)\b|\bstop (?:all )?trading\b/.test(text)) writes.push({ tool: 'pause_trading', args: { paused: true } });
  else if (/\b(resume|unpause|un-pause)\b|\b(?:start|restart|continue) trading\b/.test(text)) writes.push({ tool: 'pause_trading', args: { paused: false } });
  const preset = text.match(/\b(conservative|balanced|aggressive)\b/);
  if (preset) writes.push({ tool: 'set_risk_appetite', args: { preset: preset[1]!.toUpperCase() } });
  const size = text.match(/\b(?:size|amount)\b\D{0,24}?(\d+(?:\.\d+)?)/) ?? text.match(/(\d+(?:\.\d+)?)\s*(?:usdt|usd)\b/) ?? text.match(/\$\s*(\d+(?:\.\d+)?)/);
  if (size) writes.push({ tool: 'set_position_size', args: { usdt: size[1]! } });
  else if (/\b(smaller|shrink)\b/.test(text)) writes.push({ tool: 'set_position_size', args: { step: 'smaller' } });
  else if (/\b(bigger|larger)\b/.test(text)) writes.push({ tool: 'set_position_size', args: { step: 'larger' } });
  const frequency = frequencyOf(text);
  if (frequency) writes.push({ tool: 'set_trade_frequency', args: frequency });
  else if (/\bless (?:often|frequent(?:ly)?)\b|\bfewer trades\b|\bslower\b/.test(text)) writes.push({ tool: 'set_trade_frequency', args: { step: 'less_often' } });
  else if (/\bmore (?:often|frequent(?:ly)?)\b|\bfaster\b/.test(text)) writes.push({ tool: 'set_trade_frequency', args: { step: 'more_often' } });
  return writes;
}

function readIntents(text: string): FallbackIntent[] {
  const reads: FallbackIntent[] = [];
  const explain = /\b(why|explain|reason)\b/.test(text);
  if (explain) {
    const m = text.match(/#\s*(\d+)|\b(?:seq|decision|record)\s*#?\s*(\d+)/);
    reads.push({ tool: 'explain_decision', args: m ? { seq: Number(m[1] ?? m[2]) } : {} });
  }
  if (/\b(positions?|p\s*&\s*l|pnl|p\/l|profits?|loss(?:es)?|balances?|equity|holdings?|drawdown)\b/.test(text)) reads.push({ tool: 'get_position', args: {} });
  if (/\b(market|prices?|gap|spread|bid|pool|order ?book|edge|arb|arbitrage|opportunit(?:y|ies)|signals?)\b/.test(text)) reads.push({ tool: 'get_market', args: {} });
  if (/\b(limits?|settings?|risk|caps?|stop[- ]?loss|cooldown|threshold|size|amount|frequency|buys|buying|paused)\b/.test(text)) reads.push({ tool: 'get_limits', args: {} });
  if (!explain && /\b(decisions?|trades|history|recent|activity|tape)\b/.test(text)) reads.push({ tool: 'get_decisions', args: { limit: 5 } });
  if (/\b(status|running|alive|health|mode|online|offline|fresh|stale|state)\b/.test(text)) reads.push({ tool: 'get_status', args: {} });
  if (/\b(assets?|pairs?|coins?|tokens?|targets?)\b/.test(text)) reads.push({ tool: 'list_target_assets', args: {} });
  return reads;
}

const HELP =
  "I can show your position and P&L, the market, the limits in force, the agent's status, recent decisions and why one was made. " +
  "I can also prepare changes for you to confirm: trade size ('size 10' or 'smaller'), trade frequency ('every 15 minutes' or 'less often'), risk appetite ('conservative', 'balanced' or 'aggressive'), pause and resume (all trading, or buying only). Only WHSK/USDT can be traded.";

/** Reads a dotted path out of a tool result; templates only print what the tool returned. */
function reader(data: Record<string, unknown>) {
  const get = (path: string): unknown => path.split('.').reduce<unknown>((o, k) => (isRecord(o) ? o[k] : undefined), data);
  const text = (path: string) => {
    const v = get(path);
    return v === null || v === undefined ? 'unknown' : String(v);
  };
  return { get, text };
}

function renderEdges(edges: unknown): string {
  if (!Array.isArray(edges) || edges.length === 0) return '';
  const parts = edges.filter(isRecord).map((e) => {
    const r = reader(e);
    const why = r.get('reason') ? ` (${r.text('reason')})` : '';
    return `${r.text('direction')} ${r.text('amountIn')} nets ${r.text('netBps')} bps against ${r.text('thresholdBps')} bps needed: ${r.text('action')}${why}`;
  });
  return ` Latest tick: ${parts.join('; ')}.`;
}

function renderDecision(d: unknown): string {
  if (!isRecord(d)) return '';
  const r = reader(d);
  const why = r.get('reason') ? ` (${r.text('reason')})` : '';
  const trade = r.get('direction') ? ` ${r.text('direction')} ${r.text('amountIn')}` : '';
  const net = typeof r.get('netBps') === 'number' ? `, net ${r.text('netBps')} bps` : '';
  return `#${r.text('seq')} ${r.text('kind')}${why}${trade}${net}${r.get('paper') ? ', paper' : ''}, at ${r.text('at')}`;
}

function render(tool: ToolName, result: ToolResult): string {
  if (!result.ok) return result.message;
  const r = reader(result.data);
  switch (tool) {
    case 'get_position': {
      if (!r.get('position')) return `${r.text('dataLabel')}. ${r.text('note')}`;
      const bid = r.get('position.whskAtExchangeBid') ? ` At the exchange bid the WHSK is worth ${r.text('position.whskAtExchangeBid')}.` : '';
      return (
        `Position (${r.text('dataLabel')}): ${r.text('position.usdt')} and ${r.text('position.whsk')}. ` +
        `Equity ${r.text('position.equity')}, marked to the pool exit quote; start ${r.text('position.startEquity')}. ` +
        `P&L ${r.text('position.pnl')} (${r.text('position.pnlBps')} bps); drawdown ${r.text('position.drawdownBps')} bps from a peak of ${r.text('position.peakEquity')}.` +
        `${bid} The position is unhedged.${r.get('position.virtual') ? ' The balances are virtual.' : ''}`
      );
    }
    case 'get_market': {
      const ex = r.get('exchange')
        ? `HashKey Global ${r.text('exchange.symbol')} bid ${r.text('exchange.bid')}, ask ${r.text('exchange.ask')} (spread ${r.text('exchange.spreadBps')} bps).`
        : 'The exchange book is unavailable.';
      const pool = r.get('pool') ? ` HSKSwap pool ${r.text('pool.price')} at block ${r.text('pool.blockNumber')}.` : ' The pool is unavailable.';
      const gap = r.get('gap') ? ` Raw gap: buy vs bid ${r.text('gap.buyVsBidBps')} bps, sell vs ask ${r.text('gap.sellVsAskBps')} bps.` : '';
      return `Market (${r.text('dataLabel')}): ${ex}${pool}${gap}${renderEdges(r.get('edges'))}`;
    }
    case 'get_limits': {
      if (!r.get('limits')) return `${r.text('dataLabel')}. ${r.text('note')}`;
      const e = (k: string) => r.text(`limits.effective.${k}`);
      const overlay = r.get('limits.overlay')
        ? ` Overlay: ${r.get('limits.overlay.preset') ? r.text('limits.overlay.preset') : 'custom'}, set ${r.text('limits.overlay.updatedAt')}.`
        : ' No overlay: the base applies.';
      const pending = r.get('limits.overlayWritten') ? ' A newer overlay is written and applies on the next tick.' : '';
      return (
        `Limits in force (policy version ${r.text('limits.policyVersion')}, ${r.text('limits.source')} session ${r.text('limits.sessionStatus')}): ` +
        `trade size ${e('tradeSize')}, minimum net edge ${e('minNetEdgeBps')} bps, cooldown ${e('cooldownSec')} s, WHSK cap ${e('inventoryCap')}, stop-loss ${e('stopLossBps')} bps, ` +
        `buys ${r.get('limits.effective.buysEnabled') ? 'on' : 'off'}, ${r.get('limits.effective.paused') ? 'paused' : 'not paused'}.${overlay}${pending}`
      );
    }
    case 'list_target_assets':
      return `Tradable: ${SUPPORTED_PAIR} on ${r.text('assets.0.venue')} (fee ${r.text('assets.0.fee')}), priced against ${r.text('assets.0.reference')}. ${PAIR_REASON}`;
    case 'get_decisions': {
      const rows = r.get('decisions');
      if (!Array.isArray(rows) || rows.length === 0) return 'No decisions recorded yet.';
      return `Recent decisions, newest first (${r.text('dataLabel')}):\n${rows.map(renderDecision).join('\n')}`;
    }
    case 'explain_decision': {
      const head = r.get('decision') ? `Decision ${renderDecision(r.get('decision'))}.` : `Decision #${r.text('evidence.seq')}.`;
      if (r.get('evidence.schema') === 'basis-gap-evidence/1') {
        return (
          `${head} Evidence at block ${r.text('evidence.block.number')}: exchange bid ${r.text('evidence.exchange.bid')}, ask ${r.text('evidence.exchange.ask')}; ` +
          `the pool quoted ${r.text('evidence.quote.poolOut')} for ${r.text('evidence.quote.amountIn')}; gross ${r.text('evidence.result.grossBps')} bps, ` +
          `gas ${r.text('evidence.result.gasBps')} bps, net ${r.text('evidence.result.netBps')} bps; the minimum was ${r.text('evidence.params.minNetEdgeBps')} bps ` +
          `plus a ${r.text('evidence.params.safetyBufferBps')} bps safety buffer. Result: ${r.text('evidence.result.action')} (${r.text('evidence.result.reason')}).`
        );
      }
      if (r.get('evidence.schema') === 'basis-event/1') return `${head} Evidence: a ${r.text('evidence.kind')} event at ${r.text('evidence.at')}.`;
      return `${head} The evidence log here has no record for it.`;
    }
    case 'get_status': {
      const anchor = r.get('evidence.lastAnchor')
        ? `; last anchor at record ${r.text('evidence.lastAnchor.seq')}${r.get('evidence.lastAnchor.paper') ? ' (paper, not sent)' : ` in ${r.text('evidence.lastAnchor.txHash')}`}`
        : '';
      const error = r.get('agent.lastError') ? ` Last error: ${r.text('agent.lastError')}.` : '';
      return (
        `Mode ${r.text('dataLabel')}. Agent ${r.text('agent.state')}; data ${r.text('quality')}, updated ${r.text('ageSec')} s ago. ` +
        `${r.text('counters.ticks')} ticks, ${r.text('counters.trades')} trades, ${r.text('counters.holds')} holds, ${r.text('counters.refusals')} refusals. ` +
        `Evidence: ${r.text('evidence.records')} records${anchor}.${error}`
      );
    }
    case 'set_position_size':
    case 'set_trade_frequency':
    case 'set_risk_appetite':
    case 'set_target_assets':
    case 'pause_trading': {
      if (!r.get('changed')) return r.text('note');
      const notes = Array.isArray(r.get('notes')) ? (r.get('notes') as unknown[]).map(String) : [];
      return `Preview: ${r.text('summary')}${notes.length ? ` ${notes.join(' ')}` : ''} Nothing has changed yet${r.get('appliesNow') ? ': press Confirm to apply it.' : '.'}`;
    }
  }
}

const isoOf = (ms: unknown) => (typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) < 8.64e15 ? new Date(ms).toISOString() : 'unknown');

/**
 * The server's own label for a reply, in one line: staleness when the data is not fresh and, with `withMode`, the
 * mode when it is not LIVE. Model replies get both; fallback templates already name the mode.
 */
function dataNote(ctx: ToolContext, withMode: boolean): string | null {
  if (!ctx.state) return withMode ? 'Note: the live state could not be read.' : null;
  const parts: string[] = [];
  if (ctx.quality !== 'fresh') parts.push(`Note: the data is ${ctx.quality} (last update ${isoOf(ctx.state.updatedAtMs)}).`);
  if (withMode && ctx.state.mode !== 'LIVE') parts.push(`${modeLabel(ctx.state.mode) ?? 'Unknown data mode'}.`);
  return parts.length ? parts.join(' ') : null;
}

async function fallbackTurn(message: string, ctx: ToolContext): Promise<TurnOutcome> {
  const intents = fallbackIntents(message);
  const parts: string[] = [];
  const toolCalls: ChatToolCall[] = [];
  const previews: ActionPreview[] = [];
  const call = async (intent: FallbackIntent) => {
    const result = await runTool(intent.tool, intent.args, ctx);
    toolCalls.push({ name: intent.tool, args: intent.args, ok: result.ok });
    if (result.ok && result.preview) previews.push(result.preview);
    parts.push(render(intent.tool, result));
  };
  const note = dataNote(ctx, false);
  if (note) parts.push(note);
  if (intents.length === 0) {
    parts.push(HELP);
    await call({ tool: 'get_status', args: {} });
  }
  for (const intent of intents) await call(intent);
  return { reply: parts.join('\n'), toolCalls, previews };
}

// ---- routes

async function loadContext(source: LiveSource, now: () => number): Promise<ToolContext> {
  let state: LiveState | null = null;
  let quality: Quality = 'unavailable';
  try {
    const envelope = await source.current();
    state = envelope.data ?? null;
    quality = envelope.quality;
  } catch {
    // Tools then report NO_LIVE_STATE; nothing is made up.
  }
  let decisions = state?.recentDecisions ?? [];
  try {
    const rows = await source.decisions(50);
    if (Array.isArray(rows)) decisions = rows;
  } catch {
    // Keep the state's own recent decisions.
  }
  let overlay: Overlay | null = null;
  try {
    const o = await source.overlay();
    overlay = o ? parseOverlay(o) : null;
  } catch {
    // A malformed overlay file is not used for previews; confirming refuses until it is reset.
  }
  return { state, quality, decisions, overlay, evidenceText: () => source.evidenceText().catch(() => null), now };
}

const fail = (reply: FastifyReply, status: number, code: string, message: string) => reply.code(status).send({ code, message, retryable: false });

const chatBody = z.strictObject({
  messages: z
    .array(z.strictObject({ role: z.enum(['user', 'assistant']), content: z.string().min(1).max(2000) }))
    .min(1)
    .max(20),
});

/**
 * POST /api/chat, POST /api/live/actions/:id/confirm and DELETE /api/live/overlay. `turnTimeoutMs` (default 45 s)
 * bounds a whole model turn, all rounds included.
 */
export async function registerChatRoutes(
  app: FastifyInstance,
  deps: { source: LiveSource; model: ChatModel | null; allowWrites: boolean; now?: () => number; turnTimeoutMs?: number },
): Promise<void> {
  const now = deps.now ?? Date.now;
  const turnTimeoutMs = deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const previews = new Map<string, ActionPreview>();
  let turnsInFlight = 0;

  const prune = () => {
    const t = now();
    for (const [id, p] of previews) if (p.expiresAtMs <= t) previews.delete(id);
  };
  const keep = (p: ActionPreview) => {
    prune();
    previews.set(p.id, p);
    while (previews.size > MAX_PREVIEWS) previews.delete(previews.keys().next().value!);
  };
  const liveLimits = async () => {
    const envelope = await deps.source.current();
    return envelope.data?.limits ?? null;
  };
  // Confirm and reset each read the overlay and then replace it; one at a time, so neither loses the other's write.
  let queue: Promise<unknown> = Promise.resolve();
  const serially = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  };

  // 20 messages of 2000 characters do not fit the app-wide body limit.
  app.post('/api/chat', { bodyLimit: 256 * 1024 }, async (req, reply) => {
    const parsed = chatBody.safeParse(req.body);
    if (!parsed.success) {
      return fail(reply, 400, 'INVALID_INPUT', 'Send { messages: [{ role: "user" | "assistant", content }] } with 1 to 20 messages of 1 to 2000 characters.');
    }
    const history = parsed.data.messages;
    const last = history[history.length - 1]!;
    if (last.role !== 'user') return fail(reply, 400, 'INVALID_INPUT', 'The last message must be from the user.');
    const ctx = await loadContext(deps.source, now);

    let outcome: TurnOutcome | null = null;
    let reason: string | undefined;
    if (!deps.model) reason = 'MODEL_NOT_CONFIGURED';
    else if (turnsInFlight >= MAX_CONCURRENT_TURNS) reason = 'MODEL_BUSY';
    else {
      turnsInFlight++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), turnTimeoutMs);
      try {
        const result = await modelTurn(deps.model, history, ctx, controller.signal);
        if (result.ok) outcome = result;
        else reason = result.reason;
      } finally {
        clearTimeout(timer);
        controller.abort();
        turnsInFlight--;
      }
    }
    // Fail closed: previews from a failed model turn are dropped; the fallback builds its own.
    const fromModel = outcome !== null;
    if (!outcome) outcome = await fallbackTurn(last.content, ctx);
    for (const p of outcome.previews) keep(p);
    // A model reply carries no label of its own: the server adds staleness and mode.
    const note = fromModel ? dataNote(ctx, true) : null;
    const body: ChatResponse = {
      reply: note ? `${note}\n${outcome.reply}` : outcome.reply,
      previews: outcome.previews,
      toolCalls: outcome.toolCalls,
      model: fromModel && deps.model ? { name: deps.model.name } : null,
      fallback: !fromModel,
      ...(reason !== undefined ? { reason } : {}),
      mode: ctx.state && modeLabel(ctx.state.mode) ? ctx.state.mode : null,
      quality: ctx.quality,
    };
    return body;
  });

  app.post<{ Params: { id: string } }>('/api/live/actions/:id/confirm', async (req, reply) => {
    if (!deps.allowWrites) return fail(reply, 403, 'WRITES_DISABLED', 'This server is read-only: changes are not accepted here.');
    const b: unknown = req.body;
    if (b !== undefined && b !== null && !(isRecord(b) && Object.keys(b).length === 0)) return fail(reply, 400, 'INVALID_INPUT', 'Send an empty JSON object.');
    return serially(async () => {
      prune();
      const p = previews.get(req.params.id);
      if (!p || p.expiresAtMs <= now()) return fail(reply, 404, 'PREVIEW_NOT_FOUND', 'Unknown or expired preview: ask again.');
      let limits;
      try {
        limits = await liveLimits();
      } catch {
        return fail(reply, 503, 'LIVE_STATE_UNAVAILABLE', 'The live state could not be read; nothing was changed.');
      }
      if (!limits || limits.policyVersion !== p.policyVersion) {
        previews.delete(p.id);
        return fail(reply, 409, 'POLICY_VERSION_CHANGED', 'The policy changed since this preview was made; ask again.');
      }
      if (p.needsOwnerSignature) {
        return fail(reply, 409, 'NEEDS_OWNER_SIGNATURE', 'This preview loosens a limit. The chat only tightens; the owner must reset the overlay or change the policy.');
      }
      // An unreadable overlay in force is never replaced by a guess: refuse until the owner resets it.
      let current: Overlay | null;
      try {
        current = await deps.source.overlay();
      } catch {
        return fail(reply, 409, 'OVERLAY_INVALID', 'The overlay in force is unreadable; reset it before confirming.');
      }
      let merged: Overlay;
      try {
        merged = mergeOverlays(current, { ...p.overlay, updatedAtMs: now(), source: 'chat' }, limits.base);
      } catch {
        return fail(reply, 409, 'OVERLAY_INVALID', 'The overlay in force is unreadable; reset it before confirming.');
      }
      try {
        await deps.source.writeOverlay(merged);
      } catch {
        return fail(reply, 503, 'OVERLAY_WRITE_FAILED', 'The overlay could not be written; nothing was changed.');
      }
      previews.delete(p.id);
      return { overlay: merged };
    });
  });

  app.delete('/api/live/overlay', async (_req, reply) => {
    if (!deps.allowWrites) return fail(reply, 403, 'WRITES_DISABLED', 'This server is read-only: changes are not accepted here.');
    return serially(async () => {
      let limits;
      try {
        limits = await liveLimits();
      } catch {
        return fail(reply, 503, 'LIVE_STATE_UNAVAILABLE', 'The live state could not be read; nothing was changed.');
      }
      if (!limits) return fail(reply, 409, 'POLICY_VERSION_UNKNOWN', 'No live limits are reported, so the current policy version is unknown.');
      // No fields: back to the base, never past it.
      const overlay: Overlay = { policyVersion: limits.policyVersion, preset: null, updatedAtMs: now(), source: 'console' };
      try {
        await deps.source.writeOverlay(overlay);
      } catch {
        return fail(reply, 503, 'OVERLAY_WRITE_FAILED', 'The overlay could not be written; nothing was changed.');
      }
      return { overlay };
    });
  });
}
