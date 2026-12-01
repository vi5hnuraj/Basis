import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';

/**
 * Starts the two BASIS processes:
 *
 *   node --import tsx apps/agent/src/launch.ts <config.json>
 *
 * The risk process first, then, once its /health answers, the strategy process: two children on the same Node binary
 * with `--import tsx`, their output prefixed [risk] / [strategy]. SIGINT and SIGTERM are passed on, and the launcher
 * exits when either child exits (after asking the other to stop). It reads the config only for the risk URL and the
 * timeouts: keys are loaded by the children, never here.
 */

const USAGE = 'usage: node --import tsx apps/agent/src/launch.ts <config.json>';
const HEALTH_WAIT_MS = 120_000;
const RISK_STOP_GRACE_MS = 10_000;

type Name = 'risk' | 'strategy';
const here = dirname(fileURLToPath(import.meta.url));
const say = (line: string) => process.stdout.write(`[launch] ${line}\n`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function prefixLines(from: Readable | null, prefix: string, to: Writable): void {
  if (from === null) return;
  createInterface({ input: from, crlfDelay: Infinity }).on('line', (line) => to.write(`${prefix} ${line}\n`));
}

function startChild(name: Name, script: string, configPath: string): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', resolve(here, script), configPath], {
    cwd: process.cwd(),
    env: process.env,
    // An IPC channel so a stop request can reach the strategy gracefully on Windows, where signals cannot.
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  prefixLines(child.stdout, `[${name}]`, process.stdout);
  prefixLines(child.stderr, `[${name}]`, process.stderr);
  return child;
}

const alive = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;

async function healthy(url: string, child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(child)) return false;
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1_000) });
      if (res.ok && ((await res.json()) as { ok?: unknown }).ok === true) return true;
    } catch {
      // Not listening yet.
    }
    await sleep(500);
  }
  return false;
}

function main(): Promise<number> {
  const arg = process.argv[2];
  if (arg === undefined || arg === '--help' || arg === '-h') {
    console.log(USAGE);
    return Promise.resolve(arg === undefined ? 2 : 0);
  }
  const configPath = resolve(arg);
  // A bad config fails here, before either child starts.
  const cfg = loadConfig(configPath, process.env);
  const riskUrl = cfg.risk.url.replace(/\/+$/, '');
  const strategyGraceMs = cfg.tx.timeoutMs + 45_000;

  return new Promise<number>((done) => {
    const children = new Map<Name, ChildProcess>();
    let stopping = false;
    let first: { name: Name; code: number } | null = null;

    const finishIfIdle = () => {
      if ([...children.values()].every((c) => !alive(c))) done(first?.code ?? 0);
    };

    /** POSIX: one SIGTERM (the children shut down gracefully on it). Windows: an IPC request, then a hard stop. */
    const askToStop = (name: Name, child: ChildProcess) => {
      if (!alive(child)) return;
      if (process.platform === 'win32') {
        if (child.connected) child.send('shutdown', () => undefined);
        setTimeout(() => alive(child) && child.kill(), name === 'risk' ? RISK_STOP_GRACE_MS : strategyGraceMs).unref();
      } else {
        child.kill('SIGTERM');
      }
    };

    const stopAll = (why: string) => {
      if (stopping) return;
      stopping = true;
      say(`stopping (${why})`);
      for (const [name, child] of children) askToStop(name, child);
      // Last resort: the strategy may be waiting for its final anchor to be mined.
      setTimeout(() => {
        for (const child of children.values()) if (alive(child)) child.kill('SIGKILL');
      }, strategyGraceMs + 5_000).unref();
    };

    const watch = (name: Name, child: ChildProcess) => {
      child.on('error', (e) => {
        say(`${name} could not start: ${e.message}`);
        first ??= { name, code: 1 };
        stopAll(`${name} could not start`);
        finishIfIdle();
      });
      child.on('exit', (code, signal) => {
        say(`${name} exited (${code !== null ? `code ${code}` : `signal ${signal}`})`);
        // The first child to go sets the exit code; a signal is a clean stop only when we asked for it.
        first ??= { name, code: code ?? (stopping ? 0 : 1) };
        stopAll(`${name} exited`);
        finishIfIdle();
      });
    };

    process.on('SIGINT', () => stopAll('SIGINT'));
    process.on('SIGTERM', () => stopAll('SIGTERM'));

    const risk = startChild('risk', 'risk-main.ts', configPath);
    children.set('risk', risk);
    watch('risk', risk);
    say(`risk process started (pid ${risk.pid ?? '?'}); waiting for ${riskUrl}/health`);

    void healthy(riskUrl, risk, HEALTH_WAIT_MS).then((ok) => {
      if (stopping) return;
      if (!ok) {
        say('the risk service did not become healthy');
        first ??= { name: 'risk', code: 1 };
        stopAll('risk service not healthy');
        finishIfIdle();
        return;
      }
      const strategy = startChild('strategy', 'strategy-main.ts', configPath);
      children.set('strategy', strategy);
      watch('strategy', strategy);
      say(`strategy process started (pid ${strategy.pid ?? '?'})`);
    });
  });
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`[launch] ${e instanceof Error ? e.message.split('\n')[0] : String(e)}\n`);
    process.exit(1);
  },
);
