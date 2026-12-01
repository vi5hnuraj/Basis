import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress, type Address } from 'viem';
import { makePublicClient, makeWalletClient } from '../../../packages/chain/src/client.js';
import { pinBlock, readGuardAt } from '../../../packages/chain/src/guard.js';
import { EvidenceLog } from '../../../packages/evidence/src/log.js';
import { ExchangeFeed } from '../../../packages/exchange/src/feed.js';
import type { LiveDecision, LiveState } from '../../../packages/shared/src/live.js';
import { parseOverlay } from '../../../packages/shared/src/overlay.js';
import { loadConfig, strategyPolicyHash, type AgentConfig } from './config.js';
import { assertSignerMatches, loadAccount } from './keys.js';
import { buildLiveState } from './live-state.js';
import { modelReview } from './model-step.js';
import { Relayer, errorCode, errorDetail, jsonData, tailWithHashes, type Persist } from './relayer.js';
import { livePaths, readJson, strategyPersistSchema, writeJsonAtomic, type StrategyPersist } from './state.js';
import { anchorNow, countRecords, initialPersist, latestAnchor, strategyTick, type SignRequest, type SignResponse, type TickDeps } from './strategy-loop.js';

/**
 * The strategy process.
 *
 *   node --import tsx apps/agent/src/strategy-main.ts <config.json>
 *
 * Loads the strategy key (and the relayer key in LIVE, optionally in PAPER_ONCHAIN for anchor commits), checks them
 * against the guard in on-chain modes, waits for the risk service, settles any transaction a previous run left
 * pending, records START, and ticks every loop.intervalMs (a setTimeout chain: ticks never overlap). SIGINT, SIGTERM
 * or a 'shutdown' message from the launcher: SHUTDOWN, a final anchor when possible, close the log.
 * Keys are never printed; log lines carry decisions, codes and addresses only.
 */

const USAGE = 'usage: node --import tsx apps/agent/src/strategy-main.ts <config.json>';
const RISK_WAIT_MS = 120_000;
const SIGN_TIMEOUT_MS = 20_000;
const HEALTH_TIMEOUT_MS = 2_000;
const MAX_RESPONSE_CHARS = 256 * 1024;

const say = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
const warn = (line: string) => process.stderr.write(`${new Date().toISOString()} ${line}\n`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const describe = (e: unknown) => {
  const detail = errorDetail(e);
  return detail === null ? errorCode(e) : `${errorCode(e)}: ${detail}`;
};

async function fetchText(url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; text: string }> {
  const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (text.length > MAX_RESPONSE_CHARS) throw Error('RISK_RESPONSE_TOO_LARGE');
  return { status: res.status, text };
}

/** The risk service over HTTP (127.0.0.1 only, enforced by the config). Its answers are checked field by field by the tick. */
function riskClient(url: string): TickDeps['risk'] {
  const base = url.replace(/\/+$/, '');
  return {
    async sign(r: SignRequest): Promise<SignResponse> {
      const { status, text } = await fetchText(`${base}/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(r) }, SIGN_TIMEOUT_MS);
      try {
        // A refusal can come with a 4xx status; the body is what counts, and the tick validates its shape.
        return JSON.parse(text) as SignResponse;
      } catch {
        throw Error(`RISK_HTTP_${status}`);
      }
    },
    async health() {
      try {
        const { status, text } = await fetchText(`${base}/health`, { method: 'GET' }, HEALTH_TIMEOUT_MS);
        if (status !== 200) return { ok: false, riskSigner: null };
        const b = JSON.parse(text) as Record<string, unknown>;
        const signer = typeof b.riskSigner === 'string' && isAddress(b.riskSigner, { strict: false }) ? getAddress(b.riskSigner) : null;
        return { ok: b.ok === true && signer !== null, riskSigner: signer };
      } catch {
        return { ok: false, riskSigner: null };
      }
    },
  };
}

async function waitForRisk(risk: TickDeps['risk'], url: string): Promise<Address> {
  const deadline = Date.now() + RISK_WAIT_MS;
  let told = false;
  for (;;) {
    const h = await risk.health();
    if (h.ok && h.riskSigner !== null) return h.riskSigner;
    if (Date.now() > deadline) throw Error(`RISK_SERVICE_UNAVAILABLE: no healthy answer from ${url}/health`);
    if (!told) say(`waiting for the risk service at ${url}`);
    told = true;
    await sleep(1_000);
  }
}

function tickLine(n: number, r: { decision: LiveDecision | null; state: LiveState }): string {
  const d = r.decision;
  const what = d
    ? `${d.kind} ${d.reason}${d.direction ? ` ${d.direction} ${d.amountInRaw ?? ''}` : ''}${d.netBps !== undefined ? ` net=${d.netBps}bps` : ''}${d.txHash ? ` tx=${d.txHash}` : ''}`
    : '-';
  const err = r.state.agent.lastError ? ` error=${r.state.agent.lastError}` : '';
  return `tick ${n} ${r.state.mode} ${r.state.agent.state} ${what} records=${r.state.evidence.records}${err}`;
}

/** The last published state with the agent marked OFFLINE and the log as it was closed. */
function closingState(cfg: AgentConfig, last: LiveState | null, log: EvidenceLog, cur: StrategyPersist, signers: { strategy: Address; risk: Address | null; relayer: Address | null }): LiveState {
  return buildLiveState({
    cfg,
    nowMs: Date.now(),
    startedAtMs: cur.startedAtMs,
    agent: {
      state: 'OFFLINE',
      lastError: last?.agent.lastError ?? null,
      strategySigner: signers.strategy,
      riskSigner: signers.risk,
      relayer: signers.relayer,
      riskService: last?.agent.riskService ?? 'UNKNOWN',
      keys: cfg.keys.strategy.kind === 'ephemeral' ? 'EPHEMERAL' : 'CONFIGURED',
    },
    market: last?.market ?? { exchange: null, pool: null, gap: null, gasPriceWei: null },
    edges: last?.edges ?? [],
    position: last?.position ?? null,
    limits: last?.limits ?? null,
    overlay: last?.overlay ?? null,
    log: { records: log.records, head: log.head, tail: tailWithHashes(log, 200) },
    lastAnchor: cur.lastAnchor,
    counters: cur.counters,
  });
}

async function main(): Promise<void> {
  const arg = process.argv[2];
  if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    return;
  }
  const cfg = loadConfig(arg ?? null, process.env);
  const paths = livePaths(cfg.dataDir);
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const keyOpts = { repoRoot, env: process.env };
  const primary = makePublicClient(cfg.rpc.primary);
  const secondary = makePublicClient(cfg.rpc.secondary);

  // The config already refuses ephemeral keys outside PAPER_VIRTUAL; loadAccount has no mode, so check what it returned.
  const configured = (role: string, origin: string) => {
    if (cfg.mode !== 'PAPER_VIRTUAL' && origin === 'ephemeral') throw Error(`KEY_EPHEMERAL_NOT_ALLOWED: the ${role} key must be configured in ${cfg.mode}`);
  };
  const loadedStrategy = await loadAccount('strategy', cfg.keys.strategy, keyOpts);
  configured('strategy', loadedStrategy.origin);
  const strategy = loadedStrategy.account;
  let guardRiskSigner: Address | null = null;
  if (cfg.mode !== 'PAPER_VIRTUAL') {
    if (cfg.guard === null) throw Error('CONFIG_INVALID: guard is required outside PAPER_VIRTUAL');
    const g = await readGuardAt(primary, cfg.guard, await pinBlock(primary, BigInt(cfg.loop.blockLag)));
    assertSignerMatches('strategy', strategy.address, g.policy.strategySigner);
    guardRiskSigner = g.policy.riskSigner;
  }

  // LIVE sends every trade through the relayer. PAPER_ONCHAIN uses one only to commit anchors, and runs without it.
  // PAPER_ONCHAIN with anchor null records paper anchors and needs no relayer.
  const loadRelayer = async () => {
    const r = await loadAccount('relayer', cfg.keys.relayer, keyOpts);
    configured('relayer', r.origin);
    return r.account;
  };
  let relayerAccount = null;
  if (cfg.mode === 'LIVE') {
    relayerAccount = await loadRelayer();
  } else if (cfg.mode === 'PAPER_ONCHAIN' && cfg.anchor !== null) {
    try {
      relayerAccount = await loadRelayer();
    } catch (e) {
      warn(`relayer key not loaded (${describe(e)}): anchors will be recorded as paper`);
    }
  }

  const risk = riskClient(cfg.risk.url);
  const riskSigner = await waitForRisk(risk, cfg.risk.url);
  // The config's duplicate-key check compares paths; a link to the same keystore passes it, so compare the addresses.
  if (riskSigner.toLowerCase() === strategy.address.toLowerCase()) throw Error('RISK_SIGNER_IS_STRATEGY: the strategy and risk keys must be different keys');
  if (cfg.mode !== 'PAPER_VIRTUAL') assertSignerMatches('risk', riskSigner, guardRiskSigner!);

  const log = await EvidenceLog.open(paths.evidence);
  try {
    const loaded = await readJson(paths.agent, strategyPersistSchema);
    if (loaded !== null && loaded.mode !== cfg.mode) {
      throw Error(`AGENT_STATE_MODE_MISMATCH: ${paths.agent} belongs to a ${loaded.mode} run; use another dataDir`);
    }
    let current: StrategyPersist = { ...(loaded ?? initialPersist(cfg, Date.now())), startedAtMs: Date.now() };
    await writeJsonAtomic(paths.agent, current);
    const persist: Persist = {
      get: () => current,
      save: async (p) => {
        await writeJsonAtomic(paths.agent, p);
        current = p;
      },
    };

    const relayer =
      relayerAccount === null
        ? null
        : new Relayer({ cfg, wallet: makeWalletClient(relayerAccount, cfg.rpc.primary), clients: [primary, secondary], persist, log });

    const before = log.records;
    // With the KILL file present nothing is sent, not even a rebroadcast; the first tick after it goes settles it.
    if (relayer !== null && !existsSync(paths.kill)) await relayer.reconcile();
    await log.appendEvent({
      atMs: Date.now(),
      chainId: cfg.chainId,
      kind: 'START',
      block: null,
      data: jsonData({
        reason: 'START',
        mode: cfg.mode,
        guard: cfg.guard,
        anchor: cfg.anchor,
        strategySigner: strategy.address,
        riskSigner,
        relayer: relayer?.address ?? null,
        strategyPolicyHash: strategyPolicyHash(cfg),
        keys: cfg.keys.strategy.kind === 'ephemeral' ? 'EPHEMERAL' : 'CONFIGURED',
        intervalMs: cfg.loop.intervalMs,
      }),
    });
    /** agent.json with lastAnchor and recordsSinceAnchor brought up to the log, and the records since `mark` counted. */
    const withRecordsSince = (mark: number): StrategyPersist => {
      const cur = persist.get();
      const lastAnchor = latestAnchor(log, cur.lastAnchor);
      return {
        ...cur,
        lastAnchor,
        recordsSinceAnchor: log.records - (lastAnchor ? lastAnchor.seq + 1 : 0),
        counters: countRecords(cur.counters, tailWithHashes(log, log.records - mark)),
      };
    };
    await persist.save(withRecordsSince(before));
    say(`started ${cfg.mode}: strategy ${strategy.address}, risk ${riskSigner}, relayer ${relayer?.address ?? 'none'}, data ${cfg.dataDir}`);

    const feed = new ExchangeFeed({ symbol: cfg.feed.symbol, maxBookAgeMs: cfg.feed.maxBookAgeMs, timeoutMs: cfg.feed.timeoutMs });
    const deps: TickDeps = {
      cfg,
      strategy,
      primary,
      feed,
      log,
      persist,
      risk,
      relayer,
      files: {
        killed: async () => existsSync(paths.kill),
        demoRequested: async () => existsSync(paths.demo),
        consumeDemo: async () => {
          await unlink(paths.demo).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== 'ENOENT') throw e;
          });
        },
        readOverlay: async () => {
          const raw = await readJson<unknown>(paths.overlay);
          return raw === null ? null : parseOverlay(raw);
        },
      },
      model: cfg.model.enabled ? (i) => modelReview(i, { endpoint: cfg.model.endpoint, model: cfg.model.model, timeoutMs: cfg.model.timeoutMs }) : null,
      nowMs: Date.now,
      writeState: (s) => writeJsonAtomic(paths.state, s),
    };

    let stopping = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running: Promise<void> | null = null;
    let lastState: LiveState | null = null;
    let n = 0;

    const tickOnce = async () => {
      const started = Date.now();
      n += 1;
      try {
        const r = await strategyTick(deps);
        lastState = r.state;
        say(tickLine(n, r));
      } catch (e) {
        // strategyTick never throws; this is a last line of defence, not a path.
        warn(`tick ${n} failed: ${describe(e)}`);
      }
      if (!stopping) timer = setTimeout(schedule, Math.max(250, cfg.loop.intervalMs - (Date.now() - started)));
    };
    const schedule = () => {
      running = tickOnce();
    };

    let shuttingDown: Promise<void> | null = null;
    const shutdown = (why: string) => {
      // Idempotent: a terminal Ctrl+C and the launcher's forwarded signal both arrive.
      shuttingDown ??= (async () => {
        say(`shutting down (${why})`);
        stopping = true;
        if (timer !== null) clearTimeout(timer);
        const hard = setTimeout(() => {
          warn('shutdown did not finish in time; exiting');
          process.exit(1);
        }, cfg.tx.timeoutMs + 30_000);
        hard.unref();
        await running?.catch(() => undefined);
        const mark = log.records;
        try {
          await log.appendEvent({ atMs: Date.now(), chainId: cfg.chainId, kind: 'SHUTDOWN', block: null, data: { reason: why } });
          const r = await anchorNow({ cfg, log, relayer, nowMs: Date.now(), reason: 'SHUTDOWN' });
          say(`final anchor: ${r}`);
        } catch (e) {
          warn(`shutdown records: ${describe(e)}`);
        }
        try {
          await persist.save(withRecordsSince(mark));
          await writeJsonAtomic(paths.state, closingState(cfg, lastState, log, persist.get(), { strategy: strategy.address, risk: riskSigner, relayer: relayer?.address ?? null }));
        } catch (e) {
          warn(`shutdown state: ${describe(e)}`);
        }
        await log.close();
        process.exit(0);
      })();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    // The launcher asks over IPC (Windows has no signal it can deliver gracefully) and is the supervisor.
    process.on('message', (m: unknown) => {
      if (m === 'shutdown') shutdown('LAUNCHER');
    });
    if (process.connected) process.on('disconnect', () => shutdown('LAUNCHER_GONE'));

    schedule();
  } catch (e) {
    await log.close();
    throw e;
  }
}

main().catch((e: unknown) => {
  warn(`strategy process failed to start: ${describe(e)}`);
  process.exit(1);
});
