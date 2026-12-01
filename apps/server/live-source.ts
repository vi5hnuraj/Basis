import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http } from 'viem';
import { HSK, readPool } from '../../packages/chain/src/pool.js';
import { fetchBookTicker, spreadBps } from '../../packages/exchange/src/index.js';
import {
  LIVE_EXPLORER,
  liveDataMode,
  type LiveDecision,
  type LiveEdge,
  type LiveEnvelope,
  type LiveExchange,
  type LivePool,
  type LiveSource,
  type LiveState,
  type Overlay,
} from '../../packages/shared/src/live.js';
import { evaluateEdge } from '../../packages/strategy/src/edge.js';
import { takeSample } from '../../scripts/market-sample.js';

/** One observation of both venues, as the observer needs it. Quotes are for a 25 USDT BUY and the WHSK it returns sold back. */
export interface ObserverSample {
  exchange: LiveExchange;
  pool: LivePool;
  gasPriceWei: string;
  /** Pool output of a 25 USDT BUY, WHSK raw. */
  buyOutRaw: string;
  /** Pool output of selling that WHSK straight back, USDT raw. */
  sellBackRaw: string;
}

export interface ObserverDeps {
  sample(): Promise<ObserverSample>;
  /** Minimum time between samples. Default 15 s. */
  intervalMs?: number;
  /** The observer only samples while a request arrived within this window. Default 2 min. */
  activeWindowMs?: number;
}

const DEFAULT_INTERVAL_MS = 15_000;
const DEFAULT_ACTIVE_MS = 120_000;
const OBSERVER_TRADE_RAW = 25_000_000n;
const EDGE_PARAMS = { minNetEdgeBps: 10, safetyBufferBps: 5, maxQuoteSlippageBps: 100 };

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** BASIS_LIVE_DIR or data/live, resolved from the repo root. */
export function defaultLiveDir(env: Record<string, string | undefined> = process.env): string {
  return path.resolve(repoRoot, env.BASIS_LIVE_DIR || 'data/live');
}

/** qty (HSK decimal string) x priceWad -> USDT raw, floor. */
function depthRaw(qty: string, priceWad: bigint): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(qty);
  if (!m) return '0';
  const frac = (m[2] ?? '').slice(0, 18);
  const scaled = BigInt(m[1]! + frac) * 10n ** BigInt(18 - frac.length);
  return ((scaled * priceWad) / 10n ** 30n).toString();
}

/** Observer built on the recorder's sampling function; read-only public data and eth_call. */
export function defaultObserver(): ObserverDeps {
  const client = createPublicClient({ transport: http(HSK.rpcPrimary, { timeout: 10_000, retryCount: 1 }) });
  return {
    async sample() {
      const s = await takeSample({ exchange: () => fetchBookTicker(), chain: client, sizesUsdt: [25n] });
      if ('error' in s.exchange) throw Error(`EXCHANGE_UNAVAILABLE: ${s.exchange.error}`);
      if ('error' in s.chain) throw Error(`CHAIN_UNAVAILABLE: ${s.chain.error}`);
      const ex = s.exchange;
      const bidWad = BigInt(ex.bidWad);
      const askWad = BigInt(ex.askWad);
      const quote = s.chain.quotes[0];
      if (!quote) throw Error('CHAIN_UNAVAILABLE: no quote');
      const blockNumber = BigInt(s.chain.block);
      const [block, poolState] = await Promise.all([client.getBlock({ blockNumber }), readPool(client, blockNumber)]);
      return {
        exchange: {
          venue: 'HASHKEY_GLOBAL',
          symbol: 'HSKUSDT',
          bidWad: ex.bidWad,
          askWad: ex.askWad,
          bidQty: ex.bidQty,
          askQty: ex.askQty,
          bidDepthQuoteRaw: depthRaw(ex.bidQty, bidWad),
          askDepthQuoteRaw: depthRaw(ex.askQty, askWad),
          spreadBps: Number(spreadBps({ bidWad, askWad })),
          bookChangedAtMs: ex.bookChangedAtMs,
          fetchedAtMs: ex.fetchedAtMs,
        },
        pool: {
          address: HSK.pool,
          fee: HSK.poolFee,
          priceWad: s.chain.poolPriceWad,
          sqrtPriceX96: poolState.sqrtPriceX96.toString(),
          tick: s.chain.tick,
          liquidity: s.chain.liquidity,
          blockNumber: s.chain.block,
          blockHash: block.hash,
          blockTimestamp: Number(block.timestamp),
        },
        gasPriceWei: s.chain.gasPriceWei,
        buyOutRaw: quote.buyOutWhsk,
        sellBackRaw: quote.sellBackUsdtRaw,
      };
    },
  };
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

function offlineAgent(lastError: string | null): LiveState['agent'] {
  return {
    state: 'OFFLINE',
    heartbeatAtMs: 0,
    loopIntervalMs: 0,
    startedAtMs: 0,
    lastError,
    strategySigner: null,
    riskSigner: null,
    relayer: null,
    riskService: 'UNKNOWN',
    keys: 'NONE',
  };
}

function emptyState(mode: LiveState['mode'], updatedAtMs: number, lastError: string | null): LiveState {
  return {
    schema: 'basis-live-state/1',
    mode,
    chainId: 177,
    explorer: LIVE_EXPLORER,
    guard: null,
    anchor: null,
    pool: HSK.pool,
    agent: offlineAgent(lastError),
    market: { exchange: null, pool: null, gap: null, gasPriceWei: null },
    edges: [],
    lastDecision: null,
    recentDecisions: [],
    position: null,
    limits: null,
    overlay: null,
    evidence: { records: 0, head: `0x${'0'.repeat(64)}`, lastAnchor: null },
    counters: { ticks: 0, holds: 0, trades: 0, refusals: 0, reverts: 0, anchors: 0 },
    updatedAtMs,
  };
}

function observedEdges(s: ObserverSample): LiveEdge[] {
  const bidWad = BigInt(s.exchange.bidWad);
  const askWad = BigInt(s.exchange.askWad);
  const gasPriceWei = BigInt(s.gasPriceWei);
  const buyOut = BigInt(s.buyOutRaw);
  const sellBack = BigInt(s.sellBackRaw);
  const threshold = EDGE_PARAMS.minNetEdgeBps + EDGE_PARAMS.safetyBufferBps;
  try {
    const legs = [
      { direction: 'BUY' as const, amountInRaw: OBSERVER_TRADE_RAW, poolOutRaw: buyOut },
      { direction: 'SELL' as const, amountInRaw: buyOut, poolOutRaw: sellBack },
    ];
    return legs.map((leg) => {
      const r = evaluateEdge({ ...leg, exchange: { bidWad, askWad }, gasPriceWei, params: EDGE_PARAMS });
      return {
        direction: r.direction,
        amountInRaw: r.amountInRaw.toString(),
        poolOutRaw: r.poolOutRaw.toString(),
        impliedOutRaw: r.impliedOutRaw.toString(),
        grossBps: Number(r.grossBps),
        gasBps: Number(r.gasBps),
        netBps: Number(r.netBps),
        thresholdBps: threshold,
        action: r.action,
        reason: r.reason,
      };
    });
  } catch {
    return [];
  }
}

function observedState(s: ObserverSample, updatedAtMs: number): LiveState {
  const pool = BigInt(s.pool.priceWad);
  const bid = BigInt(s.exchange.bidWad);
  const ask = BigInt(s.exchange.askWad);
  const state = emptyState('READ_ONLY', updatedAtMs, null);
  state.market = {
    exchange: s.exchange,
    pool: s.pool,
    gap: pool > 0n ? { buyVsBidBps: Number(((bid - pool) * 10_000n) / pool), sellVsAskBps: Number(((pool - ask) * 10_000n) / ask) } : null,
    gasPriceWei: s.gasPriceWei,
  };
  state.edges = observedEdges(s);
  return state;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown) => typeof v === 'string';

/** Checks the nested shapes the routes and the console rely on, so a plausible but broken file counts as malformed. */
function isLiveState(v: unknown): v is LiveState {
  if (!isObj(v)) return false;
  const { agent, market, evidence, counters } = v;
  if (v.schema !== 'basis-live-state/1' || !str(v.mode) || !num(v.updatedAtMs)) return false;
  if (!isObj(agent) || !str(agent.state) || !num(agent.loopIntervalMs) || !num(agent.heartbeatAtMs)) return false;
  if (!isObj(market) || !(market.exchange === null || isObj(market.exchange)) || !(market.pool === null || isObj(market.pool))) return false;
  if (!(market.gap === null || isObj(market.gap))) return false;
  if (!isObj(evidence) || !num(evidence.records) || !str(evidence.head)) return false;
  if (!isObj(counters) || !['ticks', 'holds', 'trades', 'refusals', 'reverts', 'anchors'].every((k) => num(counters[k]))) return false;
  if (!Array.isArray(v.edges) || !Array.isArray(v.recentDecisions)) return false;
  return v.recentDecisions.every((d) => isObj(d) && num(d.seq) && num(d.atMs) && str(d.kind));
}

/** Temp file in the same directory, then rename: a reader never sees half a file. */
async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, text, 'utf8');
  await rename(tmp, file);
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

type FileRead = { kind: 'ok'; state: LiveState } | { kind: 'missing' } | { kind: 'malformed' };

export function createLiveSource(opts: { dir: string; observer?: ObserverDeps | null; now?: () => number }): LiveSource & { close(): void } {
  const now = opts.now ?? Date.now;
  const observer = opts.observer ?? null;
  const intervalMs = observer?.intervalMs ?? DEFAULT_INTERVAL_MS;
  const activeMs = observer?.activeWindowMs ?? DEFAULT_ACTIVE_MS;
  const stateFile = path.join(opts.dir, 'state.json');

  let lastRequestAt = -Infinity;
  let latest: { sample: ObserverSample; atMs: number } | null = null;
  let lastSampleError: string | null = null;
  let lastSampleStartedAt = -Infinity;
  let inFlight: Promise<void> | null = null;
  let agentFresh = false;
  let timer: NodeJS.Timeout | null = null;

  const readState = async (): Promise<FileRead> => {
    let text: string | null;
    try {
      text = await readText(stateFile);
    } catch {
      return { kind: 'malformed' };
    }
    if (text === null) return { kind: 'missing' };
    try {
      const parsed: unknown = JSON.parse(text);
      return isLiveState(parsed) ? { kind: 'ok', state: parsed } : { kind: 'malformed' };
    } catch {
      return { kind: 'malformed' };
    }
  };

  // A timestamp more than 5 s in the future is not trusted as fresh.
  const isFresh = (s: LiveState) => {
    const age = now() - s.updatedAtMs;
    return age >= -5_000 && age <= Math.max(3 * s.agent.loopIntervalMs, 30_000);
  };

  const sampleNow = (): Promise<void> => {
    if (!observer) return Promise.resolve();
    if (inFlight) return inFlight;
    lastSampleStartedAt = now();
    inFlight = observer
      .sample()
      .then((sample) => {
        latest = { sample, atMs: now() };
        lastSampleError = null;
      })
      .catch((e: unknown) => {
        lastSampleError = reason(e);
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  const wanted = () => observer !== null && !agentFresh && now() - lastRequestAt <= activeMs;

  if (observer) {
    timer = setInterval(() => {
      if (wanted() && now() - lastSampleStartedAt >= intervalMs) void sampleNow();
    }, Math.max(1, Math.min(intervalMs, 1000)));
    timer.unref();
  }

  const envelope = (state: LiveState, quality: LiveEnvelope['quality'], observedAtMs: number, source: LiveEnvelope['source']): LiveEnvelope => ({
    dataMode: liveDataMode(state.mode),
    chainId: 177,
    // The shared envelope types buildSha as string; null is what the contract asks for when unknown.
    buildSha: (process.env.BUILD_SHA ?? null) as unknown as string,
    account: state.guard,
    sessionId: null,
    policyVersion: state.limits?.policyVersion ?? null,
    observedAt: new Date(observedAtMs).toISOString(),
    blockNumber: state.market.pool?.blockNumber ?? null,
    blockHash: state.market.pool?.blockHash ?? null,
    source,
    quality,
    data: state,
  });

  return {
    async current() {
      const file = await readState();
      // Stamped after the read, in the same synchronous step as agentFresh, so the timer never sees a request with an outdated agentFresh.
      lastRequestAt = now();
      if (file.kind === 'ok') {
        const fresh = isFresh(file.state);
        agentFresh = fresh;
        if (fresh) return envelope(file.state, 'fresh', file.state.updatedAtMs, 'rpc');
        if (!observer) {
          // The agent is not running as far as we can tell; never let its last word say RUNNING.
          const ageS = Math.round((now() - file.state.updatedAtMs) / 1000);
          const dead: LiveState = { ...file.state, agent: { ...file.state.agent, state: 'OFFLINE', lastError: `STATE_STALE: last update ${ageS} s ago` } };
          return envelope(dead, 'stale', file.state.updatedAtMs, 'rpc');
        }
      } else {
        agentFresh = false;
      }
      const fileError = file.kind === 'malformed' ? 'STATE_FILE_MALFORMED' : null;

      if (!observer) return envelope(emptyState('READ_ONLY', now(), fileError), 'unavailable', now(), 'rpc');

      if (!latest) await sampleNow();
      else if (now() - lastSampleStartedAt >= intervalMs) void sampleNow();
      if (!latest) {
        const err = fileError ?? lastSampleError ?? 'OBSERVER_NO_SAMPLE';
        return envelope(emptyState('READ_ONLY', now(), err), 'unavailable', now(), 'quote');
      }
      const age = now() - latest.atMs;
      const state = observedState(latest.sample, latest.atMs);
      state.agent.lastError = fileError ?? lastSampleError;
      return envelope(state, age <= 3 * intervalMs ? 'fresh' : 'stale', latest.atMs, 'quote');
    },

    async decisions(limit: number): Promise<LiveDecision[]> {
      const file = await readState();
      return file.kind === 'ok' ? file.state.recentDecisions.slice(0, limit) : [];
    },

    evidenceText: () => readText(path.join(opts.dir, 'evidence.jsonl')).catch(() => null),

    async overlay(): Promise<Overlay | null> {
      // Missing is null; anything unreadable must surface, or a caller would overwrite the file and lift the agent's hold.
      let text: string | null;
      try {
        text = await readText(path.join(opts.dir, 'overlay.json'));
      } catch (e) {
        throw Error(`OVERLAY_INVALID: unreadable (${(e as NodeJS.ErrnoException).code ?? 'io error'})`);
      }
      if (text === null) return null;
      let v: unknown;
      try {
        v = JSON.parse(text);
      } catch {
        throw Error('OVERLAY_INVALID: not valid JSON');
      }
      if (!v || typeof v !== 'object' || Array.isArray(v) || typeof (v as Overlay).policyVersion !== 'string' || typeof (v as Overlay).updatedAtMs !== 'number') {
        throw Error('OVERLAY_INVALID: wrong shape');
      }
      return v as Overlay;
    },

    async writeOverlay(next: Overlay): Promise<void> {
      await writeAtomic(path.join(opts.dir, 'overlay.json'), `${JSON.stringify(next, null, 2)}\n`);
    },

    close() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
