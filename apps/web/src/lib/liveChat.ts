import { ApiError } from '../api';
import type { EffectiveLimits, Overlay } from '../../../../packages/shared/src/live';
import { formatBps, formatPercentBps, formatSeconds, formatUsdt, formatWhsk } from './liveFormat';

/**
 * The chat panel's logic, kept out of the components so it runs without a DOM: the wire types, the three requests,
 * and the plain-sentence helpers. Nothing here claims a change was applied. Only `confirmPreview` reports
 * `applied`, and only after the confirm request has succeeded.
 */

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** `field` is a key of EffectiveLimits. `from` and `to` are the server's values: a decimal string, a number or a boolean. */
export interface ChatChange {
  field: string;
  from: unknown;
  to: unknown;
  direction: 'TIGHTER' | 'LOOSER';
}

export interface ChatPreview {
  id: string;
  tool: string;
  summary: string;
  changes: ChatChange[];
  appliesNow: boolean;
  needsOwnerSignature: boolean;
  policyVersion: string;
  expiresAtMs: number;
  /** Plain-language reasons for each change that cannot apply here, when the server sends them. */
  notes?: string[];
}

export interface ToolCallInfo {
  name: string;
  args: unknown;
  ok: boolean;
}

export interface ChatReply {
  reply: string;
  previews: ChatPreview[];
  toolCalls: ToolCallInfo[];
  model: { name: string } | null;
  fallback: boolean;
  reason?: string;
}

export const QUICK_CHIPS: readonly string[] = Object.freeze(["What's my position?", 'Why did it hold?', 'Smaller and less often', 'Conservative', 'Pause buying', 'Trade BTC']);

export const SAMPLE_CHAT_NOTE = 'Chat needs the live server. This page is showing sample data.';

const CHAT_TIMEOUT_MS = 60_000;
const ACTION_TIMEOUT_MS = 12_000;
const HISTORY_TURNS = 20;
/** What the chat route accepts for one message; it refuses the whole request when any message is longer or empty. */
export const CHAT_MESSAGE_MAX = 2000;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// ---- requests

/** An ApiError that also keeps the HTTP status, so a 404 reads as "expired" whatever code the server put on it. */
export class ChatRequestError extends ApiError {
  constructor(code: string, message: string, retryable: boolean, readonly status: number) {
    super(code, message, retryable);
    this.name = 'ChatRequestError';
  }
}

function serverError(status: number, body: unknown): ApiError {
  const fields = isObject(body) ? body : {};
  const code = typeof fields.code === 'string' && fields.code !== '' ? fields.code : status === 404 ? 'NOT_FOUND' : `HTTP_${status}`;
  const message = typeof fields.message === 'string' && fields.message !== '' ? fields.message : 'The server could not complete this request.';
  return new ChatRequestError(code, message, fields.retryable === true, status);
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    // An empty or non-JSON body: the HTTP status alone decides the outcome.
    return null;
  }
}

interface CallOptions {
  method: 'POST' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs: number;
  /** What a 404 means for this route: the server does not have it. Left out where a 404 has its own meaning (an expired preview). */
  ifMissing?: { code: string; message: string };
}

/** The shared request() in api.ts gives up after 12 s, too short for a language model, so the chat has its own. */
async function call(path: string, options: CallOptions): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  // The caller's signal (the panel closing) cancels the same request.
  const cancel = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  try {
    const response = await fetch(path, {
      method: options.method,
      // A JSON Content-Type with an empty body is rejected by the server framework, so a bodiless DELETE sends none.
      ...(options.body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.body) }),
      signal: controller.signal,
    });
    const parsed = await readJson(response);
    if (!response.ok) throw serverError(typeof response.status === 'number' ? response.status : 0, parsed);
    return parsed;
  } catch (error) {
    if (error instanceof ChatRequestError && error.status === 404 && options.ifMissing) throw new ApiError(options.ifMissing.code, options.ifMissing.message);
    if (error instanceof ApiError) throw error;
    throw new ApiError('CONNECTION_UNCONFIRMED', 'Connection interrupted or timed out. The result is not confirmed.', true);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}

/** The last 20 non-empty turns, each as role and content only. Previews and tool calls never go back to the server. */
export function toApiMessages(history: readonly ChatMessage[]): ChatMessage[] {
  return history
    // The server rejects the whole request for one empty or over-long message, so a reply that was only previews, or a
    // long answer, must not make every later question fail.
    .filter((turn) => turn.content.trim() !== '')
    .slice(-HISTORY_TURNS)
    .map(({ role, content }) => ({ role, content: content.slice(0, CHAT_MESSAGE_MAX) }));
}

const badReply = () => new ApiError('BAD_RESPONSE', 'The server sent an answer the chat could not read. Nothing was changed.');

function parseChange(value: unknown): ChatChange | null {
  if (!isObject(value) || typeof value.field !== 'string') return null;
  if (value.direction !== 'TIGHTER' && value.direction !== 'LOOSER') return null;
  return { field: value.field, from: value.from, to: value.to, direction: value.direction };
}

function parsePreview(value: unknown): ChatPreview | null {
  if (!isObject(value)) return null;
  if (typeof value.id !== 'string' || value.id === '' || typeof value.summary !== 'string') return null;
  if (typeof value.appliesNow !== 'boolean' || typeof value.needsOwnerSignature !== 'boolean') return null;
  if (typeof value.expiresAtMs !== 'number' || !Number.isFinite(value.expiresAtMs)) return null;
  if (typeof value.policyVersion !== 'string' && typeof value.policyVersion !== 'number') return null;
  if (!Array.isArray(value.changes)) return null;
  const changes: ChatChange[] = [];
  for (const raw of value.changes) {
    const change = parseChange(raw);
    if (!change) return null;
    changes.push(change);
  }
  const notes = Array.isArray(value.notes) ? value.notes.filter((note): note is string => typeof note === 'string' && note.trim() !== '') : [];
  return {
    id: value.id,
    tool: typeof value.tool === 'string' ? value.tool : '',
    summary: value.summary,
    changes,
    appliesNow: value.appliesNow,
    needsOwnerSignature: value.needsOwnerSignature,
    policyVersion: String(value.policyVersion),
    expiresAtMs: value.expiresAtMs,
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/**
 * A reply is rendered as it arrives, so its shape is checked first: one unreadable render would take the whole page
 * down. A proposal that cannot be read is never shown half-way (a LOOSER row could be the one that is missing), so it
 * fails the whole reply instead. Tool calls are display only and are skipped one by one.
 */
export function parseChatReply(body: unknown): ChatReply {
  if (!isObject(body)) throw badReply();
  const rawPreviews = body.previews ?? [];
  if (!Array.isArray(rawPreviews)) throw badReply();
  const previews: ChatPreview[] = [];
  for (const raw of rawPreviews) {
    const preview = parsePreview(raw);
    if (!preview) throw badReply();
    previews.push(preview);
  }
  const toolCalls: ToolCallInfo[] = [];
  for (const raw of Array.isArray(body.toolCalls) ? body.toolCalls : []) {
    if (isObject(raw) && typeof raw.name === 'string') toolCalls.push({ name: raw.name, args: raw.args, ok: raw.ok === true });
  }
  const reason = typeof body.reason === 'string' && body.reason.trim() !== '' ? body.reason.trim() : undefined;
  return {
    reply: typeof body.reply === 'string' ? body.reply : '',
    previews,
    toolCalls,
    model: isObject(body.model) && typeof body.model.name === 'string' ? { name: body.model.name } : null,
    fallback: body.fallback === true,
    ...(reason ? { reason } : {}),
  };
}

/** POST /api/chat with the conversation so far. Allows 60 s for the model. */
export async function postChat(messages: readonly ChatMessage[], signal?: AbortSignal): Promise<ChatReply> {
  const body = await call('/api/chat', {
    method: 'POST',
    body: { messages: toApiMessages(messages) },
    signal,
    timeoutMs: CHAT_TIMEOUT_MS,
    // A 404 here means the server has no chat; it is not an expired preview.
    ifMissing: { code: 'CHAT_UNAVAILABLE', message: 'Chat is not available on this server.' },
  });
  return parseChatReply(body);
}

/** POST /api/live/actions/:id/confirm. A 2xx answer is the only thing that counts as applied. */
export async function confirmAction(id: string): Promise<{ overlay: Overlay | null }> {
  const body = await call(`/api/live/actions/${encodeURIComponent(id)}/confirm`, { method: 'POST', body: {}, timeoutMs: ACTION_TIMEOUT_MS });
  return { overlay: isObject(body) && isObject(body.overlay) ? (body.overlay as unknown as Overlay) : null };
}

/** DELETE /api/live/overlay: the owner's restrictions go, and the agent is back to its base limits. */
export async function clearOverlay(): Promise<void> {
  await call('/api/live/overlay', {
    method: 'DELETE',
    timeoutMs: ACTION_TIMEOUT_MS,
    ifMissing: { code: 'CLEAR_UNAVAILABLE', message: 'Clearing restrictions is not available on this server.' },
  });
}

// ---- sentences

/**
 * Plain words for a failed request. `change` is true for a request that may have altered the limits (confirm, clear):
 * when the answer never arrived, nothing can be said about whether it did.
 */
export function describeChatError(error: unknown, options: { change?: boolean } = {}): string {
  if (!(error instanceof ApiError)) return error instanceof Error && error.message !== '' ? error.message : 'The request failed.';
  // The confirm route answers an unknown or expired preview with HTTP 404; the status counts whatever the code is.
  const notFound = error.code === 'NOT_FOUND' || error.code === 'PREVIEW_NOT_FOUND' || error.code === '404' || (error instanceof ChatRequestError && error.status === 404);
  if (notFound) return 'That preview expired. Ask again.';
  switch (error.code) {
    case 'WRITES_DISABLED':
      return 'Changes are switched off on this deployment.';
    case 'POLICY_VERSION_CHANGED':
      return 'The policy changed after this preview. Ask again.';
    case 'NEEDS_OWNER_SIGNATURE':
      return "This change loosens a limit, so it needs the owner's wallet signature.";
    case 'CONNECTION_UNCONFIRMED':
      return options.change
        ? 'The server did not answer, so it is not confirmed whether the change was applied. Check the limits on this page, then ask again if needed.'
        : 'The server did not answer. Nothing was changed.';
    default:
      return error.message !== '' ? error.message : 'The request failed.';
  }
}

/** Why chat is off, or null when it is on. A sample page is never talked to as if it were the running agent. */
export function chatOffNote(sample: boolean, disabledReason?: string | null): string | null {
  const reason = disabledReason?.trim() ?? '';
  if (sample) return reason === '' ? SAMPLE_CHAT_NOTE : `${SAMPLE_CHAT_NOTE} ${reason}`;
  return reason === '' ? null : reason;
}

// Same words as the limits card, so a preview and the terminal name a limit the same way.
const FIELD_LABELS: Record<keyof EffectiveLimits, string> = {
  tradeSizeQuoteRaw: 'Trade size',
  minNetEdgeBps: 'Minimum net edge',
  cooldownSec: 'Cooldown',
  inventoryCapRaw: 'WHSK cap',
  stopLossBps: 'Stop-loss',
  buysEnabled: 'Buys',
  paused: 'Paused',
};

export function fieldLabel(field: string): string {
  return Object.hasOwn(FIELD_LABELS, field) ? FIELD_LABELS[field as keyof EffectiveLimits] : field;
}

/** A raw amount may arrive as a string or a whole number; anything else is not an amount. */
function rawOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'bigint') return String(value);
  return null;
}

function numberOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return null;
}

/** A limit as the terminal prints it. A value that is not what its field needs reads "Unavailable", never a guess. */
export function formatFieldValue(field: string, value: unknown): string {
  switch (field) {
    case 'tradeSizeQuoteRaw':
      return formatUsdt(rawOf(value));
    case 'inventoryCapRaw':
      return formatWhsk(rawOf(value), { decimals: 0 });
    case 'minNetEdgeBps':
      return formatBps(numberOf(value), { signed: false });
    case 'cooldownSec': {
      const seconds = numberOf(value);
      return seconds === null ? 'Unavailable' : formatSeconds(seconds);
    }
    case 'stopLossBps':
      return formatPercentBps(numberOf(value));
    case 'buysEnabled':
      return typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value);
    case 'paused':
      return typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value);
    default:
      return String(value);
  }
}

/** No readable expiry counts as expired: a preview is only confirmable while the server's own deadline is ahead. */
export function isPreviewExpired(nowMs: number, expiresAtMs: number): boolean {
  if (!Number.isFinite(nowMs) || !Number.isFinite(expiresAtMs)) return true;
  return expiresAtMs - nowMs <= 0;
}

/** "expires in 4:12", or "expired". Rounds up, so "expired" appears only when the deadline has really passed. */
export function previewExpiry(nowMs: number, expiresAtMs: number): string {
  if (isPreviewExpired(nowMs, expiresAtMs)) return 'expired';
  const remaining = Math.ceil((expiresAtMs - nowMs) / 1000);
  return `expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
}

/** What answered: the model by name, or the plain fallback (with the server's reason when it gave one). */
export function modelLine(reply: Pick<ChatReply, 'model' | 'fallback' | 'reason'>): string {
  if (!reply.fallback && reply.model) return `model: ${reply.model.name}`;
  const reason = reply.reason?.trim() ?? '';
  return reason === '' ? 'fallback: model offline' : `fallback: model offline (${reason})`;
}

// ---- the conversation

export type PreviewStatus = 'idle' | 'confirming' | 'applied' | 'failed';

export interface PreviewState {
  status: PreviewStatus;
  message?: string;
}

export interface UserTurn {
  role: 'user';
  content: string;
}

export interface AssistantTurn {
  role: 'assistant';
  content: string;
  previews: ChatPreview[];
  toolCalls: ToolCallInfo[];
  modelLine: string;
  /** Per preview id; a preview with no entry is idle. */
  states: Record<string, PreviewState>;
}

export type Turn = UserTurn | AssistantTurn;

export const userTurn = (content: string): UserTurn => ({ role: 'user', content });

export function assistantTurn(reply: ChatReply): AssistantTurn {
  return { role: 'assistant', content: reply.reply, previews: reply.previews, toolCalls: reply.toolCalls, modelLine: modelLine(reply), states: {} };
}

export function previewState(turn: AssistantTurn, id: string): PreviewState {
  return Object.hasOwn(turn.states, id) ? turn.states[id]! : { status: 'idle' };
}

/** A copy of the conversation with one preview's state replaced. Turns that do not hold that preview are returned as they were. */
export function withPreviewState(turns: readonly Turn[], id: string, state: PreviewState): Turn[] {
  return turns.map((turn) => {
    if (turn.role !== 'assistant' || !turn.previews.some((preview) => preview.id === id)) return turn;
    return { ...turn, states: { ...turn.states, [id]: state } };
  });
}

/**
 * Runs one confirmation and reports each state it passes through. `applied` is reported only after the request
 * resolved; a failure carries its plain-sentence reason instead.
 */
export async function confirmPreview(id: string, report: (state: PreviewState) => void, confirm: (id: string) => Promise<unknown> = confirmAction): Promise<void> {
  report({ status: 'confirming' });
  try {
    await confirm(id);
  } catch (error) {
    report({ status: 'failed', message: describeChatError(error, { change: true }) });
    return;
  }
  report({ status: 'applied' });
}
