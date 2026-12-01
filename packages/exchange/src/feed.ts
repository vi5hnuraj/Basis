import { parseUnitsStrict } from '../../shared/src/index.js';
import { fetchBookTicker, type ExchangeQuote } from './index.js';

/**
 * The wrapper the live agent polls instead of calling fetchBookTicker directly. It adds three things the
 * bare client does not have: a deterministic back-off (HashKey answers 429 to slow down and 418 once the IP
 * is blocked), a judgement of the book's age from the exchange's own `bookChangedAtMs`, and the previous
 * good sample, so the strategy can ask whether a gap persisted.
 */
export interface FeedConfig {
  symbol?: string;
  baseUrl?: string;
  allowedOrigins?: string[];
  timeoutMs?: number;
  maxBookAgeMs: number;
  /** Default 5_000. */
  backoffBaseMs?: number;
  /** Default 300_000. */
  backoffMaxMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface FeedSample extends ExchangeQuote {
  /** Top-of-book bid value, USDT raw (6 decimals), floor. */
  bidDepthQuoteRaw: bigint;
  /** Top-of-book ask value, USDT raw (6 decimals), floor. */
  askDepthQuoteRaw: bigint;
  /** fetchedAtMs - bookChangedAtMs: how long the book has been unchanged. */
  bookAgeMs: number;
}

export type FeedRefusal =
  | 'EXCHANGE_BACKING_OFF'
  | 'EXCHANGE_RATE_LIMITED'
  | 'EXCHANGE_BLOCKED'
  | 'EXCHANGE_ERROR'
  | 'EXCHANGE_BOOK_STALE'
  | 'EXCHANGE_BOOK_FUTURE'
  | 'EXCHANGE_BOOK_BACKWARDS';

export type FeedResult =
  | { ok: true; sample: FeedSample; previous: FeedSample | null }
  | { ok: false; reason: FeedRefusal; detail: string; retryAtMs: number | null };

const DEFAULT_BACKOFF_BASE_MS = 5_000;
const DEFAULT_BACKOFF_MAX_MS = 300_000;
/** A book change stamped later than our own fetch time by more than this is a clock or data fault. */
const FUTURE_TOLERANCE_MS = 2_000;
/** Plain errors (timeout, network, bad payload) tolerate two in a row before the feed backs off. */
const ERROR_BACKOFF_FROM = 3;

/** qty (HSK decimal string, as served) x priceWad (USDT per HSK, 18 decimals) -> USDT raw (6 decimals), floor. */
export function depthQuoteRaw(qty: string, priceWad: bigint): bigint {
  const qtyWad = BigInt(parseUnitsStrict(qty, 18));
  return (qtyWad * priceWad) / 10n ** 30n;
}

export class ExchangeFeed {
  private readonly cfg: FeedConfig;
  private readonly now: () => number;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private consecutiveFailures = 0;
  private backoffUntilMs = 0;
  private lastSample: FeedSample | null = null;

  constructor(cfg: FeedConfig) {
    this.cfg = cfg;
    this.now = cfg.now ?? Date.now;
    this.baseMs = cfg.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.maxMs = cfg.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  }

  get failures(): number {
    return this.consecutiveFailures;
  }

  get last(): FeedSample | null {
    return this.lastSample;
  }

  /** baseMs * 2^(failures - 1), capped. No jitter: the schedule is the same on every run. */
  private delayFor(failures: number): number {
    const exp = Math.min(Math.max(failures - 1, 0), 30);
    return Math.min(this.baseMs * 2 ** exp, this.maxMs);
  }

  private startBackoff(delayMs: number): number {
    this.backoffUntilMs = this.now() + delayMs;
    return this.backoffUntilMs;
  }

  async next(): Promise<FeedResult> {
    const before = this.now();
    if (before < this.backoffUntilMs) {
      return { ok: false, reason: 'EXCHANGE_BACKING_OFF', detail: 'inside back-off window', retryAtMs: this.backoffUntilMs };
    }

    let quote: ExchangeQuote;
    try {
      quote = await fetchBookTicker({
        symbol: this.cfg.symbol,
        baseUrl: this.cfg.baseUrl,
        allowedOrigins: this.cfg.allowedOrigins,
        timeoutMs: this.cfg.timeoutMs,
        fetch: this.cfg.fetch,
        now: this.now,
      });
    } catch (e) {
      const code = e instanceof Error && e.message ? e.message : 'EXCHANGE_ERROR';
      this.consecutiveFailures += 1;
      if (code === 'EXCHANGE_HTTP_429') {
        const retryAtMs = this.startBackoff(this.delayFor(this.consecutiveFailures));
        return { ok: false, reason: 'EXCHANGE_RATE_LIMITED', detail: code, retryAtMs };
      }
      if (code === 'EXCHANGE_HTTP_418') {
        const retryAtMs = this.startBackoff(this.maxMs);
        return { ok: false, reason: 'EXCHANGE_BLOCKED', detail: code, retryAtMs };
      }
      const retryAtMs =
        this.consecutiveFailures >= ERROR_BACKOFF_FROM ? this.startBackoff(this.delayFor(this.consecutiveFailures)) : null;
      return { ok: false, reason: 'EXCHANGE_ERROR', detail: code, retryAtMs };
    }

    // The exchange answered with a valid book: the link works, so the failure streak ends here even if the
    // book itself turns out to be unusable below.
    this.consecutiveFailures = 0;
    this.backoffUntilMs = 0;

    const bookAgeMs = quote.fetchedAtMs - quote.bookChangedAtMs;
    if (quote.bookChangedAtMs > quote.fetchedAtMs + FUTURE_TOLERANCE_MS) {
      return { ok: false, reason: 'EXCHANGE_BOOK_FUTURE', detail: `book stamped ${-bookAgeMs} ms ahead of the local clock`, retryAtMs: null };
    }
    if (this.lastSample && quote.bookChangedAtMs < this.lastSample.bookChangedAtMs) {
      return {
        ok: false,
        reason: 'EXCHANGE_BOOK_BACKWARDS',
        detail: `book change time went back ${this.lastSample.bookChangedAtMs - quote.bookChangedAtMs} ms`,
        retryAtMs: null,
      };
    }
    if (bookAgeMs > this.cfg.maxBookAgeMs) {
      return { ok: false, reason: 'EXCHANGE_BOOK_STALE', detail: `book unchanged for ${bookAgeMs} ms (max ${this.cfg.maxBookAgeMs})`, retryAtMs: null };
    }

    const sample: FeedSample = {
      ...quote,
      bidDepthQuoteRaw: depthQuoteRaw(quote.bidQty, quote.bidWad),
      askDepthQuoteRaw: depthQuoteRaw(quote.askQty, quote.askWad),
      bookAgeMs,
    };
    const previous = this.lastSample;
    this.lastSample = sample;
    return { ok: true, sample, previous };
  }
}
