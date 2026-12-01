import { access, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePublicClient } from '../../../packages/chain/src/client.js';
import { pinBlock, readGuardAt } from '../../../packages/chain/src/guard.js';
import { EvidenceLog } from '../../../packages/evidence/src/log.js';
import { ExchangeFeed } from '../../../packages/exchange/src/feed.js';
import { parseOverlay } from '../../../packages/shared/src/overlay.js';
import { loadConfig } from './config.js';
import {
  KEEPER_INTERVAL_MS,
  KeeperTickError,
  keeperStateFrom,
  keeperTick,
  readRiskFile,
  updateRiskFile,
  updateRiskPersist,
  type KeeperDeps,
  type KeeperState,
} from './keeper.js';
import { assertSignerMatches, loadAccount } from './keys.js';
import { buildRiskApp, type RiskDeps } from './risk-service.js';
import { livePaths, readJson, strategyPersistSchema } from './state.js';

/**
 * The risk process:
 *
 *   node --import tsx apps/agent/src/risk-main.ts [config.json]
 *
 * Loads the risk key, checks it is the guard's risk signer (on-chain modes), reads on rpc.secondary and broadcasts to
 * both RPCs, signs re-derived intents on 127.0.0.1:<risk.port>, and runs the reduce-only keeper every 15 s. One log
 * line per request; no key is ever logged and intents appear only by digest.
 */
const USAGE = 'usage: node --import tsx apps/agent/src/risk-main.ts [config.json]';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SHUTDOWN_GRACE_MS = 5_000;

const log = (line: string) => console.log(`${new Date().toISOString()} risk ${line}`);
const firstLine = (err: unknown) => ((err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '').slice(0, 300);
const exists = (path: string) => access(path).then(
  () => true,
  () => false,
);
// Request fields reach the log only in their expected shape, so a request cannot write its own log lines.
const shown = (v: unknown, re: RegExp) => (typeof v === 'string' && re.test(v) ? v : '?');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());

async function main(): Promise<void> {
  const arg = process.argv[2];
  if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    return;
  }
  const cfg = loadConfig(arg ?? null, process.env);
  const { account, origin } = await loadAccount('risk', cfg.keys.risk, { repoRoot: REPO_ROOT, env: process.env });
  // loadAccount does not know the mode; the config already refuses this, and a signer that guards real funds is checked twice.
  if (cfg.mode !== 'PAPER_VIRTUAL' && origin === 'ephemeral') {
    throw Error(`KEY_EPHEMERAL_NOT_ALLOWED: the risk key is ephemeral, which only PAPER_VIRTUAL allows (mode ${cfg.mode}); configure a keystore or envFile key`);
  }
  const client = makePublicClient(cfg.rpc.secondary);
  const broadcast = [makePublicClient(cfg.rpc.primary), client];
  if (cfg.mode !== 'PAPER_VIRTUAL') {
    if (cfg.guard === null) throw Error('GUARD_ADDRESS_MISSING');
    const g = await readGuardAt(client, cfg.guard, await pinBlock(client, BigInt(cfg.loop.blockLag)));
    assertSignerMatches('risk', account.address, g.policy.riskSigner);
  }

  const paths = livePaths(cfg.dataDir);
  // Creates risk.json when missing; a corrupt one stops the start (state is never silently reset).
  const persisted = await updateRiskFile(paths.risk, (f) => f);
  const journal = await EvidenceLog.open(paths.riskJournal);
  await journal.appendEvent({
    atMs: Date.now(),
    chainId: cfg.chainId,
    kind: 'START',
    block: null,
    data: { role: 'risk', mode: cfg.mode, riskSigner: account.address, keys: origin === 'ephemeral' ? 'EPHEMERAL' : 'CONFIGURED', guard: cfg.guard, port: cfg.risk.port },
  });

  // overlay.json, read-only: a file that does not parse throws (the signer then refuses GAP and DEMO; the keeper uses the base).
  const readOverlay = async () => {
    const raw = await readJson<unknown>(paths.overlay);
    return raw === null ? null : parseOverlay(raw);
  };
  const deps: RiskDeps = {
    cfg,
    account,
    client,
    feed: new ExchangeFeed({ symbol: cfg.feed.symbol, maxBookAgeMs: cfg.feed.maxBookAgeMs, timeoutMs: cfg.feed.timeoutMs }),
    readVirtual: async () => (await readJson(paths.agent, strategyPersistSchema))?.virtual ?? null,
    files: { killed: () => exists(paths.kill), demoAuthorized: () => exists(paths.demo), readOverlay },
    demo: {
      fileMtimeMs: async () => (await stat(paths.demo).catch(() => null))?.mtimeMs ?? null,
      lastSignedMtimeMs: async () => (await readRiskFile(paths.risk))?.extra.demoSignedMtimeMs ?? null,
      markSigned: async (mtimeMs) => {
        await updateRiskFile(paths.risk, (f) => ({ ...f, extra: { ...f.extra, demoSignedMtimeMs: mtimeMs } }));
      },
    },
    nowMs: Date.now,
    journal,
  };
  const app = buildRiskApp(deps, {
    onSign: async ({ request, response, intentDigest, ms }) => {
      const r = (typeof request === 'object' && request !== null ? request : {}) as Record<string, unknown>;
      const what = `${shown(r.kind, /^(GAP|EXIT|DEMO|PROBE)$/)} ${shown(r.direction, /^(BUY|SELL)$/)} ${shown(r.amountInRaw, /^\d{1,78}$/)}`;
      log(
        response.ok
          ? `sign ${what}: SIGNED intent ${intentDigest} nonce ${response.intent.intentNonce} (${ms} ms)`
          : `sign ${what}: REFUSED ${response.reason} (${ms} ms)`,
      );
      await updateRiskPersist(paths.risk, (p) =>
        response.ok ? { ...p, signed: p.signed + 1, lastSignedIntentNonce: response.intent.intentNonce } : { ...p, refused: p.refused + 1 },
      );
    },
  });
  // Requests answered before /sign runs (bad JSON, wrong content type, too large, foreign Host, unknown route) get a
  // line here; /sign answers are logged by onSign, and /health is polled and stays quiet.
  app.addHook('onResponse', async (req, reply) => {
    if (reply.statusCode !== 200) log(`${shown(req.method, /^[A-Z]{3,7}$/)} ${shown(req.url, /^\/[\w/-]{0,40}$/)}: HTTP ${reply.statusCode}`);
  });
  await app.listen({ host: '127.0.0.1', port: cfg.risk.port });
  log(`${cfg.mode}: signer ${account.address} (${origin} key) on 127.0.0.1:${cfg.risk.port}, reads ${new URL(cfg.rpc.secondary).host}`);

  // The keeper: a setTimeout chain, so two passes never overlap.
  const keeperDeps: KeeperDeps = {
    cfg,
    account,
    client,
    broadcast,
    files: { killed: () => exists(paths.kill), readOverlay },
    nowMs: Date.now,
    journal,
  };
  let keeper: KeeperState = keeperStateFrom(persisted);
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  const runKeeper = async () => {
    const before = keeper;
    try {
      keeper = await keeperTick(keeperDeps, keeper);
    } catch (err) {
      // The state the tick reached (a broadcast transaction stays pending in it) is kept either way.
      if (err instanceof KeeperTickError) keeper = err.state;
      log(`keeper: ${firstLine(err)}`);
    }
    if (keeper.pending?.txHash !== before.pending?.txHash) log(`keeper: pending reduce-only ${keeper.pending?.txHash ?? 'settled'}`);
    else if (keeper.reduceOnlySentAtMs !== before.reduceOnlySentAtMs && keeper.reduceOnlySentAtMs !== null) log('keeper: reduce-only recorded (paper)');
  };
  const loop = () => {
    inFlight = runKeeper().finally(() => {
      inFlight = null;
      if (!stopping) timer = setTimeout(loop, KEEPER_INTERVAL_MS);
    });
  };
  loop();

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal}: closing`);
    if (timer !== null) clearTimeout(timer);
    // A pass may be waiting for its transaction; that transaction is already in risk.json, so a short wait is enough.
    if (inFlight !== null) await Promise.race([inFlight, sleep(SHUTDOWN_GRACE_MS)]);
    await app.close().catch(() => undefined);
    await journal.appendEvent({ atMs: Date.now(), chainId: cfg.chainId, kind: 'SHUTDOWN', block: null, data: { role: 'risk', signal } }).catch(() => undefined);
    await journal.close().catch(() => undefined);
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`risk: ${firstLine(err)}`);
  process.exit(1);
});
