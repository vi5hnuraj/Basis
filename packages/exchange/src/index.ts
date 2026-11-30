import { parseUnitsStrict } from '../../shared/src/index.js';

/**
 * HashKey Global spot order-book client (public market data, no API key).
 *
 * HSK has no perpetual market on any HashKey venue, so there is no mark or index price: the reference
 * price is the spot best bid/ask. Prices are exact 18-decimal integers (USDT per HSK) so the strategy
 * can do all edge maths in bigint, like the rest of this codebase.
 *
 * Facts this module is written against (checked 2026-11-30):
 *  - GET /quote/v1/ticker/bookTicker?symbol=HSKUSDT returns an ARRAY: [{s,b,bq,a,aq,t}].
 *  - The symbol must be upper case. Unknown or lower-case symbols answer HTTP 200 with price 0.
 *  - `t` is the time of the last book change, not server time: a quiet book has an old `t`.
 *  - The book is thin (about $18k a day) and the spread is often 50 bps or more.
 *  - HTTP 429 means slow down and 418 means the IP was auto-blocked: callers must back off, never retry hot.
 */
export const HASHKEY_GLOBAL_ORIGIN = 'https://api-glb.hashkey.com';

const MAX_RESPONSE_CHARS = 65_536;
const DEFAULT_TIMEOUT_MS = 3_000;
const WAD = 10n ** 18n;

export interface BookTicker {
  symbol: string;
  /** Best bid, USDT per HSK, 18-decimal fixed point. */
  bidWad: bigint;
  /** Best ask, USDT per HSK, 18-decimal fixed point. */
  askWad: bigint;
  /** Quantities exactly as served (HSK units). */
  bidQty: string;
  askQty: string;
  /** `t` from the endpoint: when the book last changed. NOT a freshness proof. */
  bookChangedAtMs: number;
}

export interface ExchangeQuote extends BookTicker {
  venue: 'HASHKEY_GLOBAL';
  /** Local clock when the response had been read and parsed. Use this for freshness. */
  fetchedAtMs: number;
  roundTripMs: number;
  /** The exact URL requested, kept for the evidence record. */
  source: string;
  /** The parsed response body, kept for the evidence record. */
  raw: unknown;
}

const priceWad = (value: unknown): bigint => {
  if (typeof value !== 'string') throw Error('EXCHANGE_FIELD_INVALID');
  try {
    return BigInt(parseUnitsStrict(value, 18));
  } catch {
    throw Error('EXCHANGE_FIELD_INVALID');
  }
};

const quantity = (value: unknown): string => {
  if (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value) || /^0+(\.0+)?$/.test(value)) {
    throw Error('EXCHANGE_FIELD_INVALID');
  }
  return value;
};

/** Validates a bookTicker response body. Throws a typed `EXCHANGE_*` error on anything unexpected. */
export function parseBookTicker(body: unknown, symbol = 'HSKUSDT'): BookTicker {
  if (!Array.isArray(body) || body.length === 0 || body.some((r) => !r || typeof r !== 'object')) {
    throw Error('EXCHANGE_BAD_PAYLOAD');
  }
  const row = (body as Record<string, unknown>[]).find((r) => r.s === symbol);
  if (!row) throw Error('EXCHANGE_SYMBOL_MISMATCH');

  const bidWad = priceWad(row.b);
  const askWad = priceWad(row.a);
  if (bidWad <= 0n || askWad <= 0n) throw Error('EXCHANGE_PRICE_NONPOSITIVE');
  if (bidWad >= askWad) throw Error('EXCHANGE_BOOK_CROSSED');

  const bidQty = quantity(row.bq);
  const askQty = quantity(row.aq);
  const t = row.t;
  if (typeof t !== 'number' || !Number.isSafeInteger(t) || t <= 0) throw Error('EXCHANGE_TIMESTAMP_INVALID');

  return { symbol, bidWad, askWad, bidQty, askQty, bookChangedAtMs: t };
}

/** Mid price (floor), 18-decimal fixed point. */
export const midWad = (q: Pick<BookTicker, 'bidWad' | 'askWad'>): bigint => (q.bidWad + q.askWad) / 2n;

/** Spread as whole basis points of the mid (floor). */
export function spreadBps(q: Pick<BookTicker, 'bidWad' | 'askWad'>): bigint {
  const mid = midWad(q);
  return mid === 0n ? 0n : ((q.askWad - q.bidWad) * 10_000n) / mid;
}

export interface FetchBookTickerOptions {
  /** Upper-case symbol such as HSKUSDT. */
  symbol?: string;
  baseUrl?: string;
  /** Origins a request may go to. Defaults to HashKey Global only. */
  allowedOrigins?: string[];
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

export async function fetchBookTicker(options: FetchBookTickerOptions = {}): Promise<ExchangeQuote> {
  const symbol = options.symbol ?? 'HSKUSDT';
  if (!/^[A-Z0-9]{3,20}$/.test(symbol)) throw Error('EXCHANGE_SYMBOL_INVALID');

  let origin: string;
  try {
    origin = new URL(options.baseUrl ?? HASHKEY_GLOBAL_ORIGIN).origin;
  } catch {
    throw Error('EXCHANGE_ORIGIN_NOT_ALLOWED');
  }
  if (!(options.allowedOrigins ?? [HASHKEY_GLOBAL_ORIGIN]).includes(origin)) throw Error('EXCHANGE_ORIGIN_NOT_ALLOWED');

  const url = `${origin}/quote/v1/ticker/bookTicker?symbol=${symbol}`;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Error('EXCHANGE_TIMEOUT'));
    }, timeoutMs);
  });

  const startedAt = now();
  const work = (async (): Promise<unknown> => {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) throw Error(`EXCHANGE_HTTP_${res.status}`);
    const text = await res.text();
    if (text.length > MAX_RESPONSE_CHARS) throw Error('EXCHANGE_RESPONSE_TOO_LARGE');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw Error('EXCHANGE_BAD_PAYLOAD');
    }
  })();
  work.catch(() => {}); // the timeout may already have won; do not leave an unhandled rejection behind

  let raw: unknown;
  try {
    raw = await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }

  const parsed = parseBookTicker(raw, symbol);
  const fetchedAtMs = now();
  return { ...parsed, venue: 'HASHKEY_GLOBAL', fetchedAtMs, roundTripMs: fetchedAtMs - startedAt, source: url, raw };
}

/** Wad price as a human string, for logs only (never used in maths). */
export const formatWad = (value: bigint, digits = 6): string => {
  const whole = value / WAD;
  const frac = (value % WAD).toString().padStart(18, '0').slice(0, digits);
  return `${whole}.${frac}`;
};
