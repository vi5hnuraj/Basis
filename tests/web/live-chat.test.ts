import React from 'react';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerChatRoutes } from '../../apps/server/chat.js';
import type { LiveEnvelope, LiveSource, LiveState, Overlay } from '../../packages/shared/src/live.js';
import sampleState from '../fixtures/live-state.sample.json';
import { ApiError } from '../../apps/web/src/api';
import {
  CHAT_MESSAGE_MAX,
  ChatRequestError,
  QUICK_CHIPS,
  assistantTurn,
  chatOffNote,
  clearOverlay,
  confirmAction,
  confirmPreview,
  describeChatError,
  fieldLabel,
  formatFieldValue,
  isPreviewExpired,
  modelLine,
  parseChatReply,
  postChat,
  previewExpiry,
  previewState,
  toApiMessages,
  userTurn,
  withPreviewState,
  type ChatMessage,
  type ChatPreview,
  type ChatReply,
  type PreviewState,
  type Turn,
} from '../../apps/web/src/lib/liveChat';
import { ActionPreview } from '../../apps/web/src/components/live/ActionPreview';
import { ChatPanel, ChatTurns } from '../../apps/web/src/components/live/ChatPanel';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// React writes an apostrophe as &#x27; and an ampersand as &amp;, so expected text is escaped the same way.
const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NOW = 1_796_088_160_000;

const tightening: ChatPreview = {
  id: 'act-1',
  tool: 'set_risk_appetite',
  summary: 'Conservative: trade size, minimum net edge and cooldown, all tighter.',
  changes: [
    { field: 'tradeSizeQuoteRaw', from: '25000000', to: '10000000', direction: 'TIGHTER' },
    { field: 'minNetEdgeBps', from: 10, to: 50, direction: 'TIGHTER' },
    { field: 'cooldownSec', from: 60, to: 900, direction: 'TIGHTER' },
  ],
  appliesNow: true,
  needsOwnerSignature: false,
  policyVersion: '1',
  expiresAtMs: NOW + 252_000,
};

const loosening: ChatPreview = {
  id: 'act-2',
  tool: 'set_position_size',
  summary: 'Trade size 25.00 USDT to 50.00 USDT, looser.',
  changes: [{ field: 'tradeSizeQuoteRaw', from: '25000000', to: '50000000', direction: 'LOOSER' }],
  appliesNow: false,
  needsOwnerSignature: true,
  policyVersion: '1',
  expiresAtMs: NOW + 252_000,
  notes: ['The Trade size 50.00 USDT is past the base of 25.00 USDT.'],
};

const reply = (overrides: Partial<ChatReply> = {}): ChatReply => ({
  reply: 'You hold 313.72 WHSK and 50.00 USDT.',
  previews: [],
  toolCalls: [],
  model: { name: 'qwen2.5' },
  fallback: false,
  ...overrides,
});

const render = (element: React.ReactElement) => renderToStaticMarkup(element);

const previewHtml = (preview: ChatPreview, status: 'idle' | 'confirming' | 'applied' | 'failed' = 'idle', message?: string, nowMs = NOW) =>
  render(React.createElement(ActionPreview, { preview, nowMs, status, message, onConfirm: () => {} }));

/** The honesty rules for every rendered piece: nothing called LIVE in capitals, and no dollar sign. */
function expectPlainWords(html: string) {
  expect(html).not.toContain('LIVE');
  expect(html).not.toContain('$');
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stubFetch(respond: () => Response | Promise<Response>) {
  const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => respond());
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

function stubNetworkDown() {
  const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => {
    throw new TypeError('network lost');
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    return error as ApiError;
  }
  throw new Error('expected the request to fail');
}

const bodyOf = (fetcher: ReturnType<typeof stubFetch>, call = 0): unknown => JSON.parse(String(fetcher.mock.calls[call]![1]!.body));

describe('describeChatError', () => {
  it('turns each server code into a plain sentence', () => {
    expect(describeChatError(new ApiError('WRITES_DISABLED', 'raw'))).toBe('Changes are switched off on this deployment.');
    expect(describeChatError(new ApiError('POLICY_VERSION_CHANGED', 'raw'))).toBe('The policy changed after this preview. Ask again.');
    expect(describeChatError(new ApiError('NEEDS_OWNER_SIGNATURE', 'raw'))).toBe("This change loosens a limit, so it needs the owner's wallet signature.");
    expect(describeChatError(new ApiError('NOT_FOUND', 'raw'))).toBe('That preview expired. Ask again.');
    expect(describeChatError(new ApiError('CONNECTION_UNCONFIRMED', 'raw'))).toBe('The server did not answer. Nothing was changed.');
  });

  it('reads a 404 as an expired preview whatever code the server gave it', () => {
    expect(describeChatError(new ApiError('404', 'raw'))).toBe('That preview expired. Ask again.');
    expect(describeChatError(new ApiError('PREVIEW_NOT_FOUND', 'raw'))).toBe('That preview expired. Ask again.');
    expect(describeChatError(new ChatRequestError('PREVIEW_GONE', 'raw', false, 404))).toBe('That preview expired. Ask again.');
    expect(describeChatError(new ChatRequestError('PREVIEW_GONE', 'raw', false, 409))).toBe('raw');
  });

  it('gives the server message for any other code, and a plain line for a thrown non-error', () => {
    expect(describeChatError(new ApiError('INVALID_LIMIT', 'The trade size is not a number.'))).toBe('The trade size is not a number.');
    expect(describeChatError(new Error('boom'))).toBe('boom');
    expect(describeChatError('nope')).toBe('The request failed.');
    expect(describeChatError(new ApiError('SOMETHING', ''))).toBe('The request failed.');
  });

  it('does not claim that nothing changed when a confirm or a clear got no answer', () => {
    const lost = new ApiError('CONNECTION_UNCONFIRMED', 'raw', true);
    const sentence = describeChatError(lost, { change: true });
    expect(sentence).not.toContain('Nothing was changed');
    expect(sentence).toContain('not confirmed');
    // The other codes read the same whether or not the request could have changed something.
    expect(describeChatError(new ApiError('WRITES_DISABLED', 'raw'), { change: true })).toBe('Changes are switched off on this deployment.');
  });
});

describe('fieldLabel and formatFieldValue', () => {
  it('names every limit the way the limits card does', () => {
    expect(fieldLabel('tradeSizeQuoteRaw')).toBe('Trade size');
    expect(fieldLabel('minNetEdgeBps')).toBe('Minimum net edge');
    expect(fieldLabel('cooldownSec')).toBe('Cooldown');
    expect(fieldLabel('inventoryCapRaw')).toBe('WHSK cap');
    expect(fieldLabel('stopLossBps')).toBe('Stop-loss');
    expect(fieldLabel('buysEnabled')).toBe('Buys');
    expect(fieldLabel('paused')).toBe('Paused');
  });

  it('leaves an unknown field name as it is, including names an object inherits', () => {
    expect(fieldLabel('mystery')).toBe('mystery');
    expect(fieldLabel('constructor')).toBe('constructor');
    expect(fieldLabel('toString')).toBe('toString');
  });

  it('prints each value as the terminal does', () => {
    expect(formatFieldValue('tradeSizeQuoteRaw', '10000000')).toBe('10.00 USDT');
    expect(formatFieldValue('tradeSizeQuoteRaw', '25000000')).toBe('25.00 USDT');
    expect(formatFieldValue('inventoryCapRaw', '500000000000000000000')).toBe('500 WHSK');
    expect(formatFieldValue('inventoryCapRaw', '1500000000000000000000')).toBe('1,500 WHSK');
    expect(formatFieldValue('minNetEdgeBps', 50)).toBe('50 bps');
    expect(formatFieldValue('minNetEdgeBps', 10)).toBe('10 bps');
    expect(formatFieldValue('cooldownSec', 900)).toBe('15 min');
    expect(formatFieldValue('cooldownSec', 60)).toBe('1 min');
    expect(formatFieldValue('cooldownSec', 90)).toBe('90 s');
    expect(formatFieldValue('stopLossBps', 100)).toBe('1.00%');
    expect(formatFieldValue('stopLossBps', 150)).toBe('1.50%');
    expect(formatFieldValue('buysEnabled', true)).toBe('on');
    expect(formatFieldValue('buysEnabled', false)).toBe('off');
    expect(formatFieldValue('paused', true)).toBe('yes');
    expect(formatFieldValue('paused', false)).toBe('no');
  });

  it('accepts a number or a numeric string where the server may send either, and never guesses at anything else', () => {
    expect(formatFieldValue('minNetEdgeBps', '50')).toBe('50 bps');
    expect(formatFieldValue('tradeSizeQuoteRaw', 10_000_000)).toBe('10.00 USDT');
    expect(formatFieldValue('tradeSizeQuoteRaw', 'ten')).toBe('Unavailable');
    expect(formatFieldValue('tradeSizeQuoteRaw', null)).toBe('Unavailable');
    expect(formatFieldValue('minNetEdgeBps', 'x')).toBe('Unavailable');
    expect(formatFieldValue('cooldownSec', undefined)).toBe('Unavailable');
    expect(formatFieldValue('buysEnabled', 'maybe')).toBe('maybe');
  });

  it('prints an unknown field with String(value)', () => {
    expect(formatFieldValue('mystery', 42)).toBe('42');
    expect(formatFieldValue('mystery', 'abc')).toBe('abc');
    expect(formatFieldValue('mystery', true)).toBe('true');
  });
});

describe('previewExpiry', () => {
  it('counts down as minutes and two-digit seconds', () => {
    expect(previewExpiry(0, 252_000)).toBe('expires in 4:12');
    expect(previewExpiry(1_000, 252_000)).toBe('expires in 4:11');
    expect(previewExpiry(0, 59_000)).toBe('expires in 0:59');
    expect(previewExpiry(0, 60_000)).toBe('expires in 1:00');
    expect(previewExpiry(0, 305_000)).toBe('expires in 5:05');
  });

  it('rounds up, so it says expired only after the deadline has passed', () => {
    expect(previewExpiry(0, 251_001)).toBe('expires in 4:12');
    expect(previewExpiry(0, 1)).toBe('expires in 0:01');
    expect(previewExpiry(5_000, 5_000)).toBe('expired');
    expect(previewExpiry(6_000, 5_000)).toBe('expired');
  });

  it('treats a missing or unreadable deadline as expired, so nothing can be confirmed on a guess', () => {
    expect(previewExpiry(0, Number.NaN)).toBe('expired');
    expect(previewExpiry(Number.NaN, 1_000)).toBe('expired');
    expect(isPreviewExpired(0, Number.POSITIVE_INFINITY)).toBe(true);
    expect(isPreviewExpired(0, 1)).toBe(false);
  });
});

describe('toApiMessages', () => {
  it('keeps the last 20 turns, in order', () => {
    const history: ChatMessage[] = Array.from({ length: 25 }, (_, index) => ({ role: index % 2 === 0 ? 'user' : 'assistant', content: `m${index}` }));
    const sent = toApiMessages(history);
    expect(sent).toHaveLength(20);
    expect(sent[0]).toEqual({ role: 'assistant', content: 'm5' });
    expect(sent[19]).toEqual({ role: 'user', content: 'm24' });
  });

  it('sends role and content only, never previews, tool calls or model lines', () => {
    const turns: Turn[] = [userTurn('hello'), assistantTurn(reply({ previews: [tightening], toolCalls: [{ name: 'get_position', args: {}, ok: true }] }))];
    expect(toApiMessages(turns)).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'You hold 313.72 WHSK and 50.00 USDT.' },
    ]);
  });

  it('leaves out a turn with no text, so one empty reply cannot fail every later request', () => {
    const turns: Turn[] = [userTurn('smaller'), assistantTurn(reply({ reply: '', previews: [tightening] })), userTurn('thanks')];
    expect(toApiMessages(turns)).toEqual([
      { role: 'user', content: 'smaller' },
      { role: 'user', content: 'thanks' },
    ]);
    expect(toApiMessages([userTurn('   '), userTurn('hello')])).toEqual([{ role: 'user', content: 'hello' }]);
  });

  it('cuts a long turn to the 2000 characters the server accepts, so one long answer cannot fail every later request', () => {
    expect(CHAT_MESSAGE_MAX).toBe(2000);
    const sent = toApiMessages([userTurn('q'), assistantTurn(reply({ reply: 'a'.repeat(5000) })), userTurn('b'.repeat(2000))]);
    expect(sent.map((turn) => turn.content.length)).toEqual([1, 2000, 2000]);
    expect(sent[1]!.content).toBe('a'.repeat(2000));
  });

  it('does not change the history it was given', () => {
    const history: ChatMessage[] = [{ role: 'user', content: 'a' }];
    toApiMessages(history);
    expect(history).toEqual([{ role: 'user', content: 'a' }]);
  });
});

describe('QUICK_CHIPS and modelLine', () => {
  it('holds the six prompts, in order', () => {
    expect([...QUICK_CHIPS]).toEqual(["What's my position?", 'Why did it hold?', 'Smaller and less often', 'Conservative', 'Pause buying', 'Trade BTC']);
  });

  it('names the model that answered', () => {
    expect(modelLine({ model: { name: 'qwen2.5' }, fallback: false })).toBe('model: qwen2.5');
  });

  it('says plainly when the fallback answered, with the reason when there is one', () => {
    expect(modelLine({ model: null, fallback: true })).toBe('fallback: model offline');
    expect(modelLine({ model: null, fallback: true, reason: 'the model timed out' })).toBe('fallback: model offline (the model timed out)');
    expect(modelLine({ model: null, fallback: true, reason: '   ' })).toBe('fallback: model offline');
    // A model name does not make a fallback answer a model answer.
    expect(modelLine({ model: { name: 'qwen2.5' }, fallback: true, reason: 'invalid output' })).toBe('fallback: model offline (invalid output)');
    expect(modelLine({ model: null, fallback: false })).toBe('fallback: model offline');
  });
});

describe('chatOffNote', () => {
  it('is null when chat is on', () => {
    expect(chatOffNote(false)).toBeNull();
    expect(chatOffNote(false, null)).toBeNull();
    expect(chatOffNote(false, '   ')).toBeNull();
  });

  it('says why chat is off', () => {
    expect(chatOffNote(true)).toBe('Chat needs the live server. This page is showing sample data.');
    expect(chatOffNote(false, 'The agent is offline.')).toBe('The agent is offline.');
    expect(chatOffNote(true, 'The agent is offline.')).toBe('Chat needs the live server. This page is showing sample data. The agent is offline.');
  });
});

describe('postChat', () => {
  it('posts the conversation as JSON and returns the reply', async () => {
    const fetcher = stubFetch(() => json(200, { reply: 'Hello.', previews: [], toolCalls: [{ name: 'get_position', args: {}, ok: true }], model: { name: 'qwen2.5' }, fallback: false }));
    const result = await postChat([{ role: 'user', content: 'hi' }]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe('/api/chat');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(String(init?.body))).toEqual({ messages: [{ role: 'user', content: 'hi' }] });
    expect(result).toEqual({ reply: 'Hello.', previews: [], toolCalls: [{ name: 'get_position', args: {}, ok: true }], model: { name: 'qwen2.5' }, fallback: false });
  });

  it('sends at most the last 20 turns and only role and content', async () => {
    const fetcher = stubFetch(() => json(200, { reply: 'ok', previews: [], toolCalls: [], model: null, fallback: true }));
    const history: Turn[] = Array.from({ length: 25 }, (_, index) => (index % 2 === 0 ? userTurn(`q${index}`) : assistantTurn(reply({ reply: `a${index}`, previews: [tightening] }))));
    await postChat(history);
    const sent = (bodyOf(fetcher) as { messages: ChatMessage[] }).messages;
    expect(sent).toHaveLength(20);
    expect(sent[0]).toEqual({ role: 'assistant', content: 'a5' });
    expect(sent.every((turn) => Object.keys(turn).sort().join() === 'content,role')).toBe(true);
  });

  it('turns a JSON error body into an ApiError with the server code and message', async () => {
    stubFetch(() => json(403, { code: 'WRITES_DISABLED', message: 'Writes are off here.', retryable: false }));
    const error = await failure(postChat([{ role: 'user', content: 'hi' }]));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('WRITES_DISABLED');
    expect(error.message).toBe('Writes are off here.');
    expect(error.retryable).toBe(false);
  });

  it('reads a 404 on the chat route as a missing chat, not an expired preview', async () => {
    stubFetch(() => json(404, { message: 'Route POST:/api/chat not found', error: 'Not Found', statusCode: 404 }));
    const error = await failure(postChat([{ role: 'user', content: 'hi' }]));
    expect(error.code).toBe('CHAT_UNAVAILABLE');
    expect(describeChatError(error)).toBe('Chat is not available on this server.');
  });

  it('keeps the status in the code when the error body has none', async () => {
    stubFetch(() => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }));
    const error = await failure(postChat([{ role: 'user', content: 'hi' }]));
    expect(error.code).toBe('HTTP_502');
    expect(error.message).toBe('The server could not complete this request.');
  });

  it('reports CONNECTION_UNCONFIRMED when the network fails', async () => {
    const fetcher = stubNetworkDown();
    const error = await failure(postChat([{ role: 'user', content: 'hi' }]));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('CONNECTION_UNCONFIRMED');
    expect(error.retryable).toBe(true);
    expect(describeChatError(error)).toBe('The server did not answer. Nothing was changed.');
    // A question is not retried behind the user's back.
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('refuses an answer it cannot read rather than showing part of it', async () => {
    stubFetch(() => new Response('not json', { status: 200 }));
    expect((await failure(postChat([{ role: 'user', content: 'hi' }]))).code).toBe('BAD_RESPONSE');
    stubFetch(() => json(200, { reply: 'x', previews: [{ ...tightening, changes: [{ field: 'paused', from: false, to: true }] }], toolCalls: [], model: null, fallback: true }));
    expect((await failure(postChat([{ role: 'user', content: 'hi' }]))).code).toBe('BAD_RESPONSE');
  });

  it('stops the request when the caller aborts', async () => {
    // Like the real fetch: it rejects when the signal aborts, and at once if the signal is already aborted.
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'));
          if (init?.signal?.aborted) abort();
          else init?.signal?.addEventListener('abort', abort);
        }),
    );
    vi.stubGlobal('fetch', fetcher);
    const controller = new AbortController();
    const pending = failure(postChat([{ role: 'user', content: 'hi' }], controller.signal));
    controller.abort();
    expect((await pending).code).toBe('CONNECTION_UNCONFIRMED');
    expect(fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    // A caller that has already given up gets the same answer at once, and its request is cancelled before it starts.
    const early = await failure(postChat([{ role: 'user', content: 'again' }], controller.signal));
    expect(early.code).toBe('CONNECTION_UNCONFIRMED');
    expect(fetcher.mock.calls[1]![1]!.signal!.aborted).toBe(true);
  });
});

describe('parseChatReply', () => {
  it('keeps only the fields the panel shows, and leaves out what the server adds', () => {
    const parsed = parseChatReply({
      reply: 'Done.',
      previews: [
        {
          ...tightening,
          policyVersion: 3,
          overlay: { policyVersion: '3', preset: 'CONSERVATIVE', updatedAtMs: NOW, source: 'chat' },
          changes: tightening.changes.map((change) => ({ ...change, pastBase: false })),
        },
      ],
      toolCalls: [{ name: 'set_risk_appetite', args: { preset: 'CONSERVATIVE' }, ok: true }, { args: {} }, 'junk'],
      model: { name: 'qwen2.5', extra: true },
      fallback: false,
      extra: 'ignored',
    });
    expect(parsed.previews).toEqual([{ ...tightening, policyVersion: '3' }]);
    expect(parsed.toolCalls).toEqual([{ name: 'set_risk_appetite', args: { preset: 'CONSERVATIVE' }, ok: true }]);
    expect(parsed.model).toEqual({ name: 'qwen2.5' });
    expect(parsed).not.toHaveProperty('extra');
  });

  it('counts only an explicit true as ok, a fallback or a failure', () => {
    const parsed = parseChatReply({ reply: 'x', toolCalls: [{ name: 'get_market', ok: 'yes' }], fallback: 'yes', model: 'qwen2.5', reason: ' offline ' });
    expect(parsed.toolCalls).toEqual([{ name: 'get_market', args: undefined, ok: false }]);
    expect(parsed.fallback).toBe(false);
    expect(parsed.model).toBeNull();
    expect(parsed.reason).toBe('offline');
  });

  it('accepts a reply with no previews or tool calls, and rejects one that is not an object', () => {
    expect(parseChatReply({ reply: 'hi' })).toEqual({ reply: 'hi', previews: [], toolCalls: [], model: null, fallback: false });
    for (const bad of [null, 'text', 42, ['reply'], { reply: 'x', previews: 'none' }]) {
      expect(() => parseChatReply(bad)).toThrowError(ApiError);
    }
  });

  it('rejects a preview that is missing something it is shown by', () => {
    const broken = [
      { ...tightening, id: '' },
      { ...tightening, appliesNow: 'true' },
      { ...tightening, expiresAtMs: Number.NaN },
      { ...tightening, policyVersion: null },
      { ...tightening, changes: 'none' },
      { ...tightening, changes: [{ field: 'paused', from: false, to: true, direction: 'SIDEWAYS' }] },
    ];
    for (const preview of broken) expect(() => parseChatReply({ reply: 'x', previews: [preview] })).toThrowError(ApiError);
  });
});

describe('confirmAction', () => {
  it('posts an empty JSON object to the preview and returns the overlay', async () => {
    const overlay = { policyVersion: '1', preset: null, tradeSizeQuoteRaw: '10000000', updatedAtMs: NOW, source: 'chat' };
    const fetcher = stubFetch(() => json(200, { overlay }));
    const result = await confirmAction('act-1');
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe('/api/live/actions/act-1/confirm');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init?.body).toBe('{}');
    expect(result).toEqual({ overlay });
  });

  it('encodes the id so it cannot change the route', async () => {
    const fetcher = stubFetch(() => json(200, { overlay: null }));
    await confirmAction('a/b?c');
    expect(fetcher.mock.calls[0]![0]).toBe('/api/live/actions/a%2Fb%3Fc/confirm');
  });

  it('carries the code of each refusal', async () => {
    stubFetch(() => json(409, { code: 'POLICY_VERSION_CHANGED', message: 'Policy version changed.', retryable: false }));
    const stale = await failure(confirmAction('act-1'));
    expect(stale.code).toBe('POLICY_VERSION_CHANGED');
    expect(describeChatError(stale, { change: true })).toBe('The policy changed after this preview. Ask again.');

    stubFetch(() => json(409, { code: 'NEEDS_OWNER_SIGNATURE', message: 'Looser.', retryable: false }));
    expect((await failure(confirmAction('act-2'))).code).toBe('NEEDS_OWNER_SIGNATURE');

    stubFetch(() => json(403, { code: 'WRITES_DISABLED', message: 'Off.', retryable: false }));
    expect((await failure(confirmAction('act-1'))).code).toBe('WRITES_DISABLED');
  });

  it('reads a 404 as an expired preview, and keeps the server code it came with', async () => {
    stubFetch(() => json(404, { code: 'PREVIEW_NOT_FOUND', message: 'Unknown or expired preview: ask again.', retryable: false }));
    const error = await failure(confirmAction('act-9'));
    expect(error.code).toBe('PREVIEW_NOT_FOUND');
    expect(describeChatError(error, { change: true })).toBe('That preview expired. Ask again.');
    // Whatever code a server picks, the status alone says the preview is gone.
    stubFetch(() => json(404, { code: 'SOMETHING_ELSE', message: 'Gone.', retryable: false }));
    const other = await failure(confirmAction('act-9'));
    expect(other.code).toBe('SOMETHING_ELSE');
    expect(describeChatError(other, { change: true })).toBe('That preview expired. Ask again.');
    stubFetch(() => json(404, { error: 'Not Found' }));
    expect(describeChatError(await failure(confirmAction('act-9')), { change: true })).toBe('That preview expired. Ask again.');
  });

  it('shows the server message for the refusals that say nothing was changed', async () => {
    stubFetch(() => json(503, { code: 'OVERLAY_WRITE_FAILED', message: 'The overlay could not be written; nothing was changed.', retryable: false }));
    const error = await failure(confirmAction('act-1'));
    expect(error.code).toBe('OVERLAY_WRITE_FAILED');
    expect(describeChatError(error, { change: true })).toBe('The overlay could not be written; nothing was changed.');
  });

  it('reports CONNECTION_UNCONFIRMED when the network fails, and sends the confirmation once', async () => {
    const fetcher = stubNetworkDown();
    const error = await failure(confirmAction('act-1'));
    expect(error.code).toBe('CONNECTION_UNCONFIRMED');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('counts a 2xx answer as success even when its body is empty', async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    await expect(confirmAction('act-1')).resolves.toEqual({ overlay: null });
  });
});

describe('clearOverlay', () => {
  it('sends a DELETE with no body and no content type', async () => {
    const fetcher = stubFetch(() => json(200, { overlay: null }));
    await clearOverlay();
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe('/api/live/overlay');
    expect(init?.method).toBe('DELETE');
    expect(init?.body).toBeUndefined();
    expect(init?.headers).toBeUndefined();
  });

  it('succeeds on an empty 204 and fails with the server code otherwise', async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    await expect(clearOverlay()).resolves.toBeUndefined();
    stubFetch(() => json(403, { code: 'WRITES_DISABLED', message: 'Off.', retryable: false }));
    expect((await failure(clearOverlay())).code).toBe('WRITES_DISABLED');
  });

  it('reports CONNECTION_UNCONFIRMED when the network fails', async () => {
    stubNetworkDown();
    expect((await failure(clearOverlay())).code).toBe('CONNECTION_UNCONFIRMED');
  });

  it('reads a 404 as a server without this route, not as an expired preview', async () => {
    stubFetch(() => json(404, { message: 'Route DELETE:/api/live/overlay not found', error: 'Not Found', statusCode: 404 }));
    const error = await failure(clearOverlay());
    expect(error.code).toBe('CLEAR_UNAVAILABLE');
    expect(describeChatError(error, { change: true })).toBe('Clearing restrictions is not available on this server.');
  });
});

describe('request time limits', () => {
  it('gives a chat answer 60 s and a confirm or a clear 12 s', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
      ),
    );
    const track = (promise: Promise<unknown>) => {
      const outcome: { settled: boolean; error: unknown } = { settled: false, error: undefined };
      promise
        .catch((error: unknown) => {
          outcome.error = error;
        })
        .finally(() => {
          outcome.settled = true;
        });
      return outcome;
    };
    const flush = async () => {
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    };
    const chat = track(postChat([{ role: 'user', content: 'hi' }]));
    const confirm = track(confirmAction('act-1'));
    const clear = track(clearOverlay());

    await vi.advanceTimersByTimeAsync(11_999);
    await flush();
    expect([chat.settled, confirm.settled, clear.settled]).toEqual([false, false, false]);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect([chat.settled, confirm.settled, clear.settled]).toEqual([false, true, true]);
    expect(confirm.error).toMatchObject({ code: 'CONNECTION_UNCONFIRMED' });
    expect(clear.error).toMatchObject({ code: 'CONNECTION_UNCONFIRMED' });

    await vi.advanceTimersByTimeAsync(47_999);
    await flush();
    expect(chat.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(chat.settled).toBe(true);
    expect(chat.error).toMatchObject({ code: 'CONNECTION_UNCONFIRMED' });
  });
});

describe('the conversation helpers', () => {
  it('builds an assistant turn with its model line and no preview confirmed', () => {
    const turn = assistantTurn(reply({ previews: [tightening], model: null, fallback: true, reason: 'timeout' }));
    expect(turn.modelLine).toBe('fallback: model offline (timeout)');
    expect(turn.states).toEqual({});
    expect(previewState(turn, 'act-1')).toEqual({ status: 'idle' });
    expect(previewState(turn, 'constructor')).toEqual({ status: 'idle' });
  });

  it('sets the state of one preview and leaves every other turn as it was', () => {
    const first = assistantTurn(reply({ previews: [tightening] }));
    const second = assistantTurn(reply({ previews: [loosening] }));
    const user = userTurn('hello');
    const turns: Turn[] = [user, first, second];
    const next = withPreviewState(turns, 'act-1', { status: 'applied' });
    expect(next[0]).toBe(user);
    expect(next[2]).toBe(second);
    expect(previewState(next[1] as typeof first, 'act-1')).toEqual({ status: 'applied' });
    // The conversation it was given is not changed.
    expect(previewState(first, 'act-1')).toEqual({ status: 'idle' });
    expect(withPreviewState(turns, 'no-such-preview', { status: 'applied' }).map((turn, index) => turn === turns[index])).toEqual([true, true, true]);
  });

  it('reports applied only after the confirm request has succeeded', async () => {
    const states: PreviewState[] = [];
    let settle: (value: unknown) => void = () => {};
    const confirm = vi.fn(() => new Promise<unknown>((resolve) => (settle = resolve)));
    const done = confirmPreview('act-1', (state) => states.push(state), confirm);
    await Promise.resolve();
    expect(confirm).toHaveBeenCalledWith('act-1');
    expect(states).toEqual([{ status: 'confirming' }]);
    settle({ overlay: null });
    await done;
    expect(states).toEqual([{ status: 'confirming' }, { status: 'applied' }]);
  });

  it('never reports applied when the confirm request fails', async () => {
    const states: PreviewState[] = [];
    await confirmPreview('act-1', (state) => states.push(state), async () => {
      throw new ApiError('POLICY_VERSION_CHANGED', 'raw');
    });
    expect(states).toEqual([{ status: 'confirming' }, { status: 'failed', message: 'The policy changed after this preview. Ask again.' }]);

    const lost: PreviewState[] = [];
    await confirmPreview('act-1', (state) => lost.push(state), async () => {
      throw new ApiError('CONNECTION_UNCONFIRMED', 'raw', true);
    });
    expect(lost.map((state) => state.status)).toEqual(['confirming', 'failed']);
    expect(lost[1]!.message).toContain('not confirmed whether the change was applied');
  });
});

describe('ChatPanel', () => {
  it('on a sample page disables the chips and Send, says why, and sends nothing', () => {
    const fetcher = stubFetch(() => json(200, {}));
    const html = render(React.createElement(ChatPanel, { sample: true, nowMs: NOW }));
    expect(html).toMatch(/<h2[^>]*>Chat with the agent<\/h2>/);
    expect(html).toContain('Chat needs the live server');
    expect(html).toContain('This page is showing sample data.');
    const send = html.match(/<button\b[^>]*>Send<\/button>/);
    expect(send?.[0]).toContain('disabled=""');
    for (const chip of QUICK_CHIPS) {
      const button = html.match(new RegExp(`<button\\b[^>]*>${escapeRegExp(esc(chip))}</button>`));
      expect(button, chip).not.toBeNull();
      expect(button![0], chip).toContain('disabled=""');
    }
    expect(html).toMatch(/<textarea\b[^>]*disabled=""/);
    expect(html).not.toContain('Clear my restrictions');
    expect(html).not.toContain('Thinking');
    expectPlainWords(html);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('shows the reason it was given, and stays off', () => {
    const html = render(React.createElement(ChatPanel, { sample: false, disabledReason: 'The agent is offline.', nowMs: NOW }));
    expect(html).toContain('The agent is offline.');
    expect(html).not.toContain('Chat needs the live server');
    expect(html.match(/<button\b[^>]*>Send<\/button>/)?.[0]).toContain('disabled=""');
  });

  it('when on, offers the six chips, a labelled message box and a way to clear restrictions', () => {
    const html = render(React.createElement(ChatPanel, { sample: false, disabledReason: null, nowMs: NOW }));
    expect(html).not.toContain('Chat needs the live server');
    expect(html.match(/<button\b[^>]*>Send<\/button>/)?.[0]).not.toContain('disabled');
    for (const chip of QUICK_CHIPS) {
      const button = html.match(new RegExp(`<button\\b[^>]*>${escapeRegExp(esc(chip))}</button>`));
      expect(button, chip).not.toBeNull();
      expect(button![0], chip).not.toContain('disabled');
    }
    expect(html).toContain('role="log"');
    expect(html).toContain('aria-live="polite"');
    const labelled = html.match(/<label\b[^>]*for="([^"]+)"[^>]*>Message to the agent<\/label>/);
    expect(labelled).not.toBeNull();
    expect(html).toMatch(new RegExp(`<textarea\\b[^>]*id="${escapeRegExp(labelled![1]!)}"`));
    expect(html).toContain('Enter sends. Shift+Enter adds a line.');
    // The route refuses a message over 2000 characters, so the box stops there.
    expect(html).toMatch(/<textarea\b[^>]*maxLength="2000"/);
    expect(html).toContain('Ask what the agent holds');
    expect(html).toContain('Clear my restrictions');
    expectPlainWords(html);
  });
});

describe('ChatTurns', () => {
  const turns: Turn[] = [
    userTurn("What's my position?"),
    assistantTurn(
      reply({
        previews: [tightening],
        toolCalls: [
          { name: 'get_position', args: {}, ok: true },
          { name: 'set_risk_appetite', args: { preset: 'CONSERVATIVE' }, ok: false },
        ],
      }),
    ),
  ];
  const show = (list: readonly Turn[]) => render(React.createElement(ChatTurns, { turns: list, nowMs: NOW, onConfirm: () => {} }));

  it('names each speaker in text, shows tool calls with a mark, the model line and the preview', () => {
    const html = show(turns);
    expect(html).toContain('gt-msg--user');
    expect(html).toContain('gt-msg--assistant');
    expect(html).toContain('>You<');
    expect(html).toContain('>Agent<');
    expect(html).toContain(esc("What's my position?"));
    expect(html).toContain('You hold 313.72 WHSK and 50.00 USDT.');
    expect(html).toContain('get_position ✓');
    expect(html).toContain('set_risk_appetite ✗');
    expect(html).toContain('model: qwen2.5');
    expect(html).toMatch(/<button\b[^>]*>Confirm<\/button>/);
    expectPlainWords(html);
  });

  it('shows a preview as applied once its state says so, with no button left', () => {
    const html = show(withPreviewState(turns, 'act-1', { status: 'applied' }));
    expect(html).toContain('Applied. The agent picks up the stricter limits on its next check.');
    expect(html).not.toContain('<button');
    const before = show(turns);
    expect(before).not.toContain('Applied.');
  });

  it('shows the fallback line and a plain note for an answer with no text', () => {
    const html = show([assistantTurn(reply({ reply: 'Answered by the parser.', model: null, fallback: true, reason: 'the model timed out' })), assistantTurn(reply({ reply: '' }))]);
    expect(html).toContain('fallback: model offline (the model timed out)');
    expect(html).toContain('The agent sent no text.');
  });

  it('keeps line breaks and escapes what a user or a model typed', () => {
    const html = show([userTurn('<b>bold</b> & "quoted"')]);
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt; &amp; &quot;quoted&quot;');
    expect(html).not.toContain('<b>');
  });
});

describe('ActionPreview', () => {
  it('for a change that applies now shows the summary, a from and to table, both directions as text and Confirm', () => {
    const html = previewHtml(tightening);
    expect(html).toContain(tightening.summary);
    expect(html).toContain('Trade size');
    expect(html).toContain('25.00 USDT');
    expect(html).toContain('10.00 USDT');
    expect(html).toContain('Minimum net edge');
    expect(html).toContain('10 bps');
    expect(html).toContain('50 bps');
    expect(html).toContain('15 min');
    expect(html.match(/TIGHTER/g)).toHaveLength(3);
    expect(html).toContain('gt-chip--good');
    expect(html).toMatch(/<button\b[^>]*>Confirm<\/button>/);
    expect(html).not.toMatch(/<button\b[^>]*disabled/);
    expect(html).toContain('Policy v1 · expires in 4:12');
    expect(html).not.toContain(esc("Needs the owner's signature"));
    expectPlainWords(html);
  });

  it('labels the columns as column headers', () => {
    const html = previewHtml(tightening);
    for (const heading of ['Field', 'From', 'To', 'Direction']) expect(html).toMatch(new RegExp(`<th scope="col">${heading}</th>`));
  });

  it('for a change that needs the owner shows who must sign and offers no button', () => {
    const html = previewHtml(loosening);
    expect(html).toContain(esc("Needs the owner's signature: this loosens a limit, so it cannot apply from here."));
    expect(html).toContain('LOOSER');
    expect(html).toContain('gt-chip--warn');
    expect(html).toContain('50.00 USDT');
    expect(html).toContain('The Trade size 50.00 USDT is past the base of 25.00 USDT.');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('Confirm');
    expectPlainWords(html);
  });

  it('shows Confirming… on a disabled button while the request is out', () => {
    const html = previewHtml(tightening, 'confirming');
    expect(html).toMatch(/<button\b[^>]*disabled=""[^>]*>Confirming…<\/button>/);
    expect(html).not.toMatch(/>Confirm</);
    expect(html).not.toContain('Applied.');
  });

  it('says applied only for the applied status, and then offers no button', () => {
    const applied = previewHtml(tightening, 'applied');
    expect(applied).toContain('Applied. The agent picks up the stricter limits on its next check.');
    expect(applied).not.toContain('<button');
    expect(applied).not.toContain('expires in');
    for (const status of ['idle', 'confirming', 'failed'] as const) expect(previewHtml(tightening, status, 'x')).not.toContain('Applied.');
  });

  it('shows the failure message and lets the owner try again', () => {
    const html = previewHtml(tightening, 'failed', 'Changes are switched off on this deployment.');
    expect(html).toContain('Changes are switched off on this deployment.');
    expect(html).toContain('gt-preview-status--failed');
    expect(html).toMatch(/<button\b[^>]*>Confirm<\/button>/);
    expect(html).not.toContain('Applied.');
    // A failure with no message still does not read as success.
    expect(previewHtml(tightening, 'failed')).toContain('The change was not confirmed.');
  });

  it('offers no Confirm once the deadline has passed, whatever the status', () => {
    for (const status of ['idle', 'failed'] as const) {
      const html = previewHtml(tightening, status, 'x', NOW + 252_000);
      expect(html).not.toContain('<button');
      expect(html).not.toContain('Confirm');
      expect(html).toContain('expired');
      expect(html).toContain('Ask again for a fresh preview.');
    }
    expect(previewHtml(tightening, 'idle', undefined, NOW + 251_999)).toMatch(/<button\b[^>]*>Confirm<\/button>/);
  });

  it('offers no Confirm when its deadline is unreadable', () => {
    const html = previewHtml({ ...tightening, expiresAtMs: Number.NaN });
    expect(html).not.toContain('<button');
    expect(html).toContain('expired');
  });

  it('says so when no limit would change, and names an unknown limit by its key', () => {
    expect(previewHtml({ ...tightening, changes: [] })).toContain('No limit would change.');
    const html = previewHtml({ ...tightening, changes: [{ field: 'mystery', from: 1, to: 2, direction: 'TIGHTER' }] });
    expect(html).toContain('mystery');
  });
});

describe('against the real chat routes', () => {
  // The client talks to the real route handlers in-process: the same strict body check, status codes and error
  // bodies the browser gets, without a socket. No model is configured, so the server's keyword fallback answers.
  const state = sampleState as unknown as LiveState;
  const clockMs = state.updatedAtMs + 3000;
  const open: FastifyInstance[] = [];

  afterEach(async () => {
    await Promise.all(open.splice(0).map((app) => app.close()));
  });

  async function serve(allowWrites: boolean) {
    const written: Overlay[] = [];
    const envelope: LiveEnvelope = {
      dataMode: 'MAINNET_READONLY',
      chainId: 177,
      buildSha: 'test',
      account: null,
      sessionId: null,
      policyVersion: state.limits?.policyVersion ?? null,
      observedAt: new Date(state.updatedAtMs).toISOString(),
      blockNumber: null,
      blockHash: null,
      source: 'synthetic',
      quality: 'fresh',
      data: state,
    };
    const source: LiveSource = {
      current: async () => envelope,
      decisions: async (limit) => state.recentDecisions.slice(0, limit),
      evidenceText: async () => null,
      overlay: async () => written.at(-1) ?? null,
      writeOverlay: async (next) => {
        written.push(structuredClone(next));
      },
    };
    const app = Fastify({ logger: false });
    open.push(app);
    await registerChatRoutes(app, { source, model: null, allowWrites, now: () => clockMs });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const response = await app.inject({
        method: init?.method as 'POST' | 'DELETE',
        url,
        headers: init?.headers as Record<string, string> | undefined,
        payload: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(response.body, { status: response.statusCode, headers: { 'content-type': String(response.headers['content-type'] ?? 'application/json') } });
    });
    return { written };
  }

  const confirmStates = async (id: string) => {
    const states: PreviewState[] = [];
    await confirmPreview(id, (next) => states.push(next));
    return states;
  };

  it('answers every quick prompt in a shape the panel can read', async () => {
    await serve(true);
    for (const chip of QUICK_CHIPS) {
      const result = await postChat([{ role: 'user', content: chip }]);
      expect(result.reply.trim(), chip).not.toBe('');
      expect(result.fallback, chip).toBe(true);
      expect(modelLine(result), chip).toMatch(/^fallback: model offline \(.+\)$/);
    }
  });

  it('turns "Conservative" into a preview the panel shows, confirms once, and applies only after the server accepts', async () => {
    const { written } = await serve(true);
    const result = await postChat([{ role: 'user', content: 'Conservative' }]);
    expect(result.previews).toHaveLength(1);
    const preview = result.previews[0]!;
    expect(preview).toMatchObject({ tool: 'set_risk_appetite', appliesNow: true, needsOwnerSignature: false, policyVersion: '1' });
    expect(preview.changes.map((change) => change.field)).toEqual(['tradeSizeQuoteRaw', 'minNetEdgeBps', 'cooldownSec', 'inventoryCapRaw', 'stopLossBps']);

    const html = previewHtml(preview, 'idle', undefined, clockMs);
    expect(html).toMatch(/<button\b[^>]*>Confirm<\/button>/);
    expect(html).toContain('Policy v1 · expires in 5:00');
    for (const shown of ['TIGHTER', '25.00 USDT', '10.00 USDT', '500 WHSK', '15 min', '1.00%']) expect(html).toContain(shown);
    expectPlainWords(html);

    expect(written).toHaveLength(0);
    expect(await confirmStates(preview.id)).toEqual([{ status: 'confirming' }, { status: 'applied' }]);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ policyVersion: '1', preset: 'CONSERVATIVE', tradeSizeQuoteRaw: '10000000', source: 'chat' });

    // The server has used the preview up, and says it is gone.
    expect(await confirmStates(preview.id)).toEqual([{ status: 'confirming' }, { status: 'failed', message: 'That preview expired. Ask again.' }]);
    expect(written).toHaveLength(1);
  });

  it('prepares one preview for each part of "Smaller and less often"', async () => {
    await serve(true);
    const result = await postChat([{ role: 'user', content: 'Smaller and less often' }]);
    expect(result.previews.map((preview) => preview.tool)).toEqual(['set_position_size', 'set_trade_frequency']);
    expect(result.previews.every((preview) => preview.appliesNow)).toBe(true);
    const html = render(React.createElement(ChatTurns, { turns: [assistantTurn(result)], nowMs: clockMs, onConfirm: () => {} }));
    expect(html.match(/>Confirm<\/button>/g)).toHaveLength(2);
  });

  it('shows a looser change as needing the owner, with the server notes, and the server refuses to confirm it', async () => {
    const { written } = await serve(true);
    const result = await postChat([{ role: 'user', content: 'size 50' }]);
    const preview = result.previews[0]!;
    expect(preview).toMatchObject({ appliesNow: false, needsOwnerSignature: true });
    expect(preview.changes).toEqual([{ field: 'tradeSizeQuoteRaw', from: '25000000', to: '50000000', direction: 'LOOSER' }]);
    expect(preview.notes?.length).toBeGreaterThan(0);
    const html = previewHtml(preview, 'idle', undefined, clockMs);
    expect(html).toContain(esc("Needs the owner's signature"));
    expect(html).toContain('LOOSER');
    expect(html).toContain(esc(preview.notes![0]!));
    expect(html).not.toContain('<button');
    expect((await confirmStates(preview.id))[1]).toEqual({ status: 'failed', message: "This change loosens a limit, so it needs the owner's wallet signature." });
    expect(written).toHaveLength(0);
  });

  it('refuses another asset in words, with a failed tool call and nothing to confirm', async () => {
    await serve(true);
    const result = await postChat([{ role: 'user', content: 'Trade BTC' }]);
    expect(result.previews).toEqual([]);
    expect(result.toolCalls).toEqual([expect.objectContaining({ name: 'set_target_assets', ok: false })]);
    expect(result.reply).toContain('WHSK/USDT');
    const html = render(React.createElement(ChatTurns, { turns: [assistantTurn(result)], nowMs: clockMs, onConfirm: () => {} }));
    expect(html).toContain('set_target_assets ✗');
    expect(html).not.toContain('<button');
  });

  it('answers a position question from the tools, and sends a history its strict body check accepts', async () => {
    await serve(true);
    const turns: Turn[] = [];
    for (let index = 0; index < 14; index += 1) {
      turns.push(userTurn(`question ${index}`));
      // One empty reply (only a preview) and one over-long reply: either would fail the whole request if sent as they are.
      turns.push(assistantTurn(reply({ reply: index === 10 ? '' : index === 6 ? 'x'.repeat(4000) : `answer ${index}`, previews: index === 10 ? [tightening] : [] })));
    }
    turns.push(userTurn('What is my position?'));
    const result = await postChat(turns);
    expect(result.toolCalls).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'get_position', ok: true })]));
    expect(result.reply).toContain('USDT');
  });

  it('says changes are switched off on a read-only server, and writes nothing', async () => {
    const { written } = await serve(false);
    // Asking still works; only applying and clearing are refused.
    const result = await postChat([{ role: 'user', content: 'Conservative' }]);
    expect((await confirmStates(result.previews[0]!.id))[1]).toEqual({ status: 'failed', message: 'Changes are switched off on this deployment.' });
    expect((await failure(clearOverlay())).code).toBe('WRITES_DISABLED');
    expect(written).toHaveLength(0);
  });

  it('clears the overlay with a DELETE the server accepts, back to no limits of its own', async () => {
    const { written } = await serve(true);
    await expect(clearOverlay()).resolves.toBeUndefined();
    expect(written).toHaveLength(1);
    expect(Object.keys(written[0]!).sort()).toEqual(['policyVersion', 'preset', 'source', 'updatedAtMs']);
    expect(written[0]).toMatchObject({ policyVersion: '1', preset: null });
  });
});
