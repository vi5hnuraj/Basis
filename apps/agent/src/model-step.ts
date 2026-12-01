/**
 * The bounded AI step. The rules produce a candidate; the model may confirm it, shrink it or skip it. It can never
 * create a trade or enlarge one: the caller multiplies the size by `sizeFractionBps / 10000` (at most 1) and nothing
 * else. Anything the model returns that is not exactly the expected shape is UNAVAILABLE, and the caller then falls
 * back to the rules alone. The model sees market numbers only: no keys, no addresses.
 */
export type ModelReasonCode = 'EDGE_CLEAR' | 'EDGE_MARGINAL' | 'BOOK_THIN' | 'SPREAD_WIDE' | 'PRICE_MOVING' | 'INVENTORY_HIGH' | 'DATA_DOUBT';

export interface ModelReviewInput {
  direction: 'BUY' | 'SELL';
  amountInRaw: string;
  netBps: number;
  thresholdBps: number;
  grossBps: number;
  gasBps: number;
  exchange: { bidWad: string; askWad: string; spreadBps: number; bookAgeMs: number; bidDepthQuoteRaw: string; askDepthQuoteRaw: string };
  poolPriceWad: string;
  recent: { holds: number; trades: number; lastTradeAtSec: number | null };
  position: { riskRaw: string; pnlBps: number };
}

export type ModelReview =
  | { action: 'CONFIRM' | 'SHRINK' | 'SKIP'; sizeFractionBps: number; reasonCode: ModelReasonCode; reasonSummary: string; model: string; latencyMs: number }
  | { action: 'UNAVAILABLE'; reason: string; model: string; latencyMs: number };

const REASON_CODES: readonly ModelReasonCode[] = ['EDGE_CLEAR', 'EDGE_MARGINAL', 'BOOK_THIN', 'SPREAD_WIDE', 'PRICE_MOVING', 'INVENTORY_HIGH', 'DATA_DOUBT'];
const KEYS = ['action', 'sizeFractionBps', 'reasonCode', 'reasonSummary'];
const MAX_SUMMARY = 200;

const SYSTEM_PROMPT = [
  'You review one trade candidate that fixed rules already produced. You cannot create or enlarge a trade.',
  'Your only choices:',
  '- CONFIRM: sizeFractionBps must be 10000.',
  '- SHRINK: trade a smaller part; sizeFractionBps is an integer from 1 to 9999.',
  '- SKIP: do not trade; sizeFractionBps must be 0.',
  `reasonCode must be one of: ${REASON_CODES.join(', ')}.`,
  'Amounts are raw integers as strings; prices are 18-decimal integers as strings; bps are basis points.',
  'Reply with one JSON object and nothing else, with exactly these keys:',
  `{"action":"CONFIRM"|"SHRINK"|"SKIP","sizeFractionBps":<integer>,"reasonCode":"<code>","reasonSummary":"<at most ${MAX_SUMMARY} characters>"}`,
].join('\n');

interface ParsedReview { action: 'CONFIRM' | 'SHRINK' | 'SKIP'; sizeFractionBps: number; reasonCode: ModelReasonCode; reasonSummary: string }

function parseReview(text: string): ParsedReview {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw Error('MODEL_OUTPUT_NOT_JSON');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error('MODEL_OUTPUT_SHAPE');
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== KEYS.length || keys.some((k) => !KEYS.includes(k))) throw Error('MODEL_OUTPUT_KEYS');
  const { action, sizeFractionBps, reasonCode, reasonSummary } = o;
  if (action !== 'CONFIRM' && action !== 'SHRINK' && action !== 'SKIP') throw Error('MODEL_OUTPUT_ACTION');
  if (typeof sizeFractionBps !== 'number' || !Number.isInteger(sizeFractionBps)) throw Error('MODEL_OUTPUT_FRACTION');
  const ok = action === 'CONFIRM' ? sizeFractionBps === 10_000 : action === 'SKIP' ? sizeFractionBps === 0 : sizeFractionBps >= 1 && sizeFractionBps <= 9_999;
  if (!ok) throw Error('MODEL_OUTPUT_FRACTION');
  if (typeof reasonCode !== 'string' || !REASON_CODES.includes(reasonCode as ModelReasonCode)) throw Error('MODEL_OUTPUT_REASON_CODE');
  if (typeof reasonSummary !== 'string' || reasonSummary.length > MAX_SUMMARY) throw Error('MODEL_OUTPUT_SUMMARY');
  return { action, sizeFractionBps, reasonCode: reasonCode as ModelReasonCode, reasonSummary };
}

/** CONFIRM => 10000, SHRINK => 1..9999, SKIP => 0; reasonSummary <= 200 chars; any violation, timeout or transport error => UNAVAILABLE. */
export async function modelReview(
  input: ModelReviewInput,
  opts: { endpoint: string; model: string; timeoutMs: number; fetch?: typeof fetch },
): Promise<ModelReview> {
  const started = Date.now();
  const unavailable = (reason: string): ModelReview => ({ action: 'UNAVAILABLE', reason, model: opts.model, latencyMs: Date.now() - started });
  const doFetch = opts.fetch ?? fetch;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Error('MODEL_TIMEOUT'));
      }, opts.timeoutMs);
    });
    const call = (async () => {
      const res = await doFetch(opts.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: opts.model,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: JSON.stringify(input) },
          ],
          stream: false,
          response_format: { type: 'json_object' },
          // top level for the OpenAI-compatible route, `options` for Ollama's native field
          temperature: 0,
          options: { temperature: 0 },
        }),
      });
      if (!res.ok) throw Error(`MODEL_HTTP_${res.status}`);
      const body = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
      const content = body?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw Error('MODEL_OUTPUT_MISSING');
      return parseReview(content);
    })();
    call.catch(() => undefined); // a late failure after the timeout must not become an unhandled rejection
    const r = await Promise.race([call, timeout]);
    return { ...r, model: opts.model, latencyMs: Date.now() - started };
  } catch (e) {
    const msg = e instanceof Error && /^MODEL_[A-Z0-9_]+$/.test(e.message) ? e.message : 'MODEL_TRANSPORT_ERROR';
    return unavailable(msg);
  } finally {
    clearTimeout(timer);
  }
}
