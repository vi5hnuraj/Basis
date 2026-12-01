/* BASIS — local simulation of the exchange-vs-pool basis.
   No network calls: both prices are modelled here so the demo always runs.
   In the deployed agent these two numbers come from HashKey Exchange's mark
   price and HSKSwap pool reserves. */

const $ = (id) => document.getElementById(id);
const CAPITAL = 20;           // session notional in USDT
const TICK_MS = 800;
const MAX_ROWS = 40;

/* Three HSKSwap pools verified on chain 177 (factory.getPool + slot0):
   WHSK/USDT 0x4ff5…05dc, WETH/USDT 0xb92b…4c16, WBTC/USDT 0xd9ea…449a.
   The demo models both prices locally; the agent reads the same pools live. */
const PAIRS = {
  'WHSK/USDT': { base: 'WHSK', anchor: 0.07966, feeBps: 30, vol: 0.0060, last: null },
  'WETH/USDT': { base: 'WETH', anchor: 1654.46, feeBps: 30, vol: 0.0040, last: null },
  'WBTC/USDT': { base: 'WBTC', anchor: 60466.65, feeBps: 30, vol: 0.0050, last: null }
};

const S = {
  pair: 'WHSK/USDT',
  exchange: 0.07990,
  pool: 0.07920,
  costs: 0,             // cumulative cost paid, USDT (fees + gas + slippage)
  poolFeeBps: 30,
  exFeeBps: 10,
  gasUsdc: 0.0025,
  policy: { minEdgeBps: 10, maxTradeUsdc: 2, drawdownStopPct: 5, dailyLossPct: 2 },
  intervalSec: 3,
  running: true,
  halted: false,
  sizeBps: 10000, // what the agent is allowed to risk after throttling
  riskFactor: 1, // appetite: low 0.5, medium 1, high 1.5
  hits: 0,
  misses: 0,
  pnl: 0,
  peak: 0,
  fills: 0,
  reverts: 0,
  skips: 0,
  pos: null,
  receipts: [],
  receiptHead: '0x0000000000000000',
  log: [],
  history: [],
  lastAttempt: 0,
  lastSkipLog: 0,
  startedAt: Date.now()
};

/* ---------- market model ---------- */

function stepMarket() {
  const p = PAIRS[S.pair];
  // Exchange: mean-reverting random walk around this pair's anchor.
  const pull = (p.anchor - S.exchange) * 0.04;
  S.exchange = S.exchange + pull + S.exchange * (Math.random() - 0.5) * p.vol;

  // Pool: drifts on its own inventory, anchored weakly to the exchange.
  S.pool += (S.exchange - S.pool) * 0.004 + (p.anchor - S.pool) * 0.003;
  S.pool = S.pool * (1 + (Math.random() - 0.5) * p.vol * 0.83);
}

function effectiveSize() {
  return Math.max(0.05, (S.policy.maxTradeUsdc * S.sizeBps * S.riskFactor) / 10000);
}

/** A miss halves the size budget; a hit earns a quarter back. */
function grade(predicted, realised) {
  const missed = realised + 10 < predicted;
  if (missed) {
    S.misses++;
    S.sizeBps = Math.max(1000, Math.floor(S.sizeBps / 2));
  } else {
    S.hits++;
    S.sizeBps = Math.min(10000, Math.floor((S.sizeBps * 5) / 4));
  }
  return missed;
}

function metrics() {
  const gapBps = ((S.exchange - S.pool) / S.pool) * 10000;
  const size = effectiveSize();
  const gasBps = (S.gasUsdc / Math.max(size, 0.01)) * 10000;
  const gross = Math.abs(gapBps);
  const expectedSlip = 6;
  const estCostBps = S.poolFeeBps + S.exFeeBps + gasBps + expectedSlip;
  // Route: pool cheap -> buy on pool, sell on exchange; otherwise the reverse.
  const route = gapBps > 0 ? 'Pool → Exchange' : 'Exchange → Pool';
  return { gapBps, size, gasBps, gross, estCostBps, route };
}

/* ---------- decision + execution ---------- */

function attempt(now) {
  if (S.pos) return; // one position at a time
  const m = metrics();
  const required = S.policy.minEdgeBps + m.estCostBps;

  // Nothing to do: gap does not cover the user's minimum plus expected costs.
  if (m.gross < required) {
    if (m.gross > 25 && now - S.lastSkipLog > 7000) {
      S.lastSkipLog = now;
      logRow(now, m, 0, 0, 'SKIPPED', m.gross - m.estCostBps);
      setDecision('skipped', 'Watching — gap does not clear the limit',
        `Gap of ${m.gross.toFixed(0)} bps is below the ${required.toFixed(0)} bps this session needs ` +
        `(your ${S.policy.minEdgeBps} bps minimum plus ${m.estCostBps.toFixed(0)} bps of expected cost). No transaction was sent.`);
    }
    return;
  }

  // Cooldown between attempts.
  if (now - S.lastAttempt < S.intervalSec * 1000) return;
  S.lastAttempt = now;

  // Contract side: the profit floor uses realised slippage, not the estimate.
  // Centred on the estimate, so the forecast is calibrated rather than biased.
  const realisedSlip = Math.max(0, 6 + (Math.random() - 0.5) * 30);
  const actualCostBps = S.poolFeeBps + S.exFeeBps + m.gasBps + realisedSlip;
  const netBps = m.gross - actualCostBps;

  if (netBps <= 0) {
    S.reverts++;
    const predicted = Math.round(m.gross - m.estCostBps);
    const realised = Math.round(netBps);
    const missed = grade(predicted, realised);
    logRow(now, m, actualCostBps, netBps, 'REVERTED', netBps, predicted, realised);
    setDecision('reverted', 'Trade reverted on the profit floor',
      `Gap was ${m.gross.toFixed(0)} bps, but realised cost came in at ${actualCostBps.toFixed(0)} bps. ` +
      `amountOutMin was set from expected cost, so the swap reverted instead of filling at a loss. Nothing was spent except gas.` +
      (missed ? ` The sworn ${predicted} bps was missed, so the size budget fell to ${(S.sizeBps / 100).toFixed(0)}%.` : ''));
    return;
  }

  S.fills++;
  const profit = (m.size * netBps) / 10000;
  S.pnl += profit;
  S.costs += (m.size * actualCostBps) / 10000;
  if (S.pnl > S.peak) S.peak = S.pnl;
  const predicted = Math.round(m.gross - m.estCostBps);
  const realised = Math.round(netBps);
  const missed = grade(predicted, realised);
  logRow(now, m, actualCostBps, netBps, 'FILLED', netBps, predicted, realised);
  S.pos = { at: now, size: m.size, entryGap: Math.abs(m.gapBps), entryPool: S.pool, predicted, pair: S.pair };
  chainReceipt(S.fills, predicted, false, 'fill');
  setDecision('filled', 'Filled inside the gap',
    `${m.route}: ${m.size.toFixed(2)} USDT at a ${m.gross.toFixed(0)} bps gap, ` +
    `${actualCostBps.toFixed(0)} bps of cost, ${netBps.toFixed(0)} bps net → +${profit.toFixed(4)} USDT after fees. ` +
    (missed
      ? `Swore ${predicted} bps net and delivered ${realised}: size budget halved.`
      : `Swore ${predicted} bps net and delivered ${realised}: prediction held.`));

  const ddPct = ((S.peak - S.pnl) / CAPITAL) * 100;
  if (ddPct >= S.policy.drawdownStopPct) {
    S.halted = true;
    S.running = false;
    setReply(`<span class="warn">Drawdown limit hit.</span> The session stopped itself at ${ddPct.toFixed(1)}% of capital. Raise the limit or resume to keep trading.`);
  }
}

function logRow(now, m, costBps, netBps, status, gapUsed, sworn, realised) {
  if (status === 'SKIPPED') S.skips++;
  S.log.unshift({
    t: new Date(now).toISOString(),
    pair: S.pair,
    route: m.route,
    sizeUsdt: m.size,
    gapBps: Number((gapUsed !== undefined ? gapUsed : m.gross).toFixed(1)),
    costBps: Number(costBps.toFixed(1)),
    netBps: Number(netBps.toFixed(1)),
    sworn: sworn === undefined ? null : sworn,
    realised: realised === undefined ? null : realised,
    status
  });
  if (S.log.length > MAX_ROWS) S.log.pop();
  renderLog();
}

/* ---------- positions + receipts ---------- */

const EXIT_BAND_BPS = 8;   // converged: basis back inside this
const STOP_MOVE_BPS = 120; // stop: pool this far under the entry
const MAX_HOLD_MS = 25000; // timeout

/** Sync 64-bit hash, only to make the chaining visible in the browser.
    The contract uses keccak256 with the previous receipt inside the payload. */
function demoHash(str) {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = (1n << 64n) - 1n;
  for (let i = 0; i < str.length; i++) {
    h ^= BigInt(str.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return '0x' + h.toString(16).padStart(16, '0');
}

function chainReceipt(noteId, realisedBps, missed, kind) {
  const prev = S.receiptHead;
  const h = demoHash(prev + ':' + noteId + ':' + realisedBps + ':' + missed + ':' + kind);
  S.receiptHead = h;
  S.receipts.unshift({ noteId, realisedBps, missed, kind, h, prev });
  if (S.receipts.length > 9) S.receipts.pop();
  renderReceipts();
  return h;
}

/** Closes the open position on the first rule that fires. */
function managePosition(now) {
  if (!S.pos) return;
  const gap = ((S.exchange - S.pool) / S.pool) * 10000;
  const movedBps = ((S.pool - S.pos.entryPool) / S.pos.entryPool) * 10000;
  const age = now - S.pos.at;

  let reason = null;
  if (movedBps <= -STOP_MOVE_BPS) reason = 'stop';
  else if (Math.abs(gap) <= EXIT_BAND_BPS) reason = 'converged';
  else if (age > MAX_HOLD_MS) reason = 'timeout';
  if (!reason) return;

  const p = S.pos;
  S.pos = null;
  const costBps = S.poolFeeBps + S.exFeeBps + (S.gasUsdc / Math.max(p.size, 0.01)) * 10000 + 6;
  const realised = Math.round(Math.abs(p.entryGap) - Math.abs(gap) - costBps);
  const profit = (p.size * realised) / 10000;
  S.pnl += profit;
  S.costs += (p.size * costBps) / 10000;
  if (S.pnl > S.peak) S.peak = S.pnl;

  const m = metrics();
  const missed = grade(p.predicted, realised);
  const status = reason === 'stop' ? 'STOPPED' : 'EXITED';
  chainReceipt(S.fills, realised, missed, reason === 'stop' ? 'stop' : 'exit');
  logRow(now, m, costBps, realised, status, Math.abs(gap), p.predicted, realised);

  if (reason === 'stop') {
    S.halted = true;
    S.running = false;
    setDecision('reverted', 'Stopped by a stranger, not by the agent',
      `The pool fell ${Math.abs(movedBps).toFixed(0)} bps under the entry, past the ${STOP_MOVE_BPS} bps stop. ` +
      `The agent was not asked and did not have to be awake: 0x0000…BEEF called emergencyExit(), the contract sold the whole inventory ` +
      `(${realised} bps realised) and halted the session. Receipt chained. Resume, or crash it again, to keep trading.`,
      'permissionless · paid only gas');
  } else {
    setDecision('filled', reason === 'converged' ? 'Closed as the gap converged' : 'Closed on the hold limit',
      `Exit after ${(age / 1000).toFixed(0)}s: the basis moved from ${Math.abs(p.entryGap).toFixed(0)} bps to ` +
      `${Math.abs(gap).toFixed(0)} bps, ${costBps.toFixed(0)} bps of cost, ${realised} bps realised → ` +
      `${profit >= 0 ? '+' : ''}${profit.toFixed(4)} USDT.`,
      'exit sent · receipt chained');
  }
}

/* ---------- rendering ---------- */

const fmtPrice = (v) => v >= 1000 ? v.toFixed(2) : v >= 10 ? v.toFixed(3) : v.toFixed(5);
const signed = (v, d = 0) => {
  const n = Math.abs(v) < 0.5 * Math.pow(10, -d) ? 0 : v;
  return (n > 0 ? '+' : n < 0 ? '' : '') + n.toFixed(d);
};

function renderMarket() {
  const m = metrics();
  const net = m.gross - m.estCostBps;

  $('tkEx').textContent = '$' + fmtPrice(S.exchange);
  $('tkPool').textContent = '$' + fmtPrice(S.pool);
  $('tkGap').textContent = signed(m.gapBps) + ' bps';
  $('tkNet').textContent = signed(net) + ' bps';

  $('qEx').textContent = '$' + fmtPrice(S.exchange);
  $('qPool').textContent = '$' + fmtPrice(S.pool);
  $('qGap').textContent = signed(m.gapBps) + ' bps';
  $('qCost').textContent = m.estCostBps.toFixed(0) + ' bps';
  $('qNet').textContent = signed(net) + ' bps';
  $('qRoute').textContent = m.route;

  const cls = net > 0 ? 'pos' : (net < 0 ? 'neg' : 'neutral');
  $('qNet').className = 'v ' + cls;
  $('tkNet').className = 't-val ' + cls;
  $('qGap').className = 'v ' + (m.gapBps >= 0 ? 'pos' : 'neg');

  // hero card
  const hg = $('heroGap');
  hg.textContent = signed(m.gapBps);
  hg.className = 'big-num ' + (m.gapBps >= 0 ? 'pos' : 'neg');
  $('heroRoute').textContent = m.route + ' · edge after costs ' + signed(net) + ' bps';
  $('heroEx').textContent = '$' + fmtPrice(S.exchange);
  $('heroPool').textContent = '$' + fmtPrice(S.pool);
  $('heroCost').textContent = m.estCostBps.toFixed(0) + ' bps';
  $('heroNet').textContent = signed(net) + ' bps';
  $('heroNet').className = 'v ' + cls;

  const width = Math.min(50, (Math.abs(m.gapBps) / 300) * 50);
  const meter = $('heroMeter');
  meter.style.width = width + '%';
  meter.style.left = m.gapBps >= 0 ? '50%' : (50 - width) + '%';
  meter.style.background = net > 0 ? (m.gapBps >= 0 ? 'var(--good)' : 'var(--accent)') : 'var(--bad)';
}

function setDecision(kind, title, body, meta) {
  $('decMark').className = 'dec-mark ' + kind;
  $('decTitle').textContent = title;
  $('decBody').textContent = body;
  $('decMeta').textContent = meta || (kind === 'filled' ? 'settled · profit floor passed' : kind === 'reverted' ? 'reverted · floor refused the fill' : 'no transaction');
  $('decTime').textContent = new Date().toTimeString().slice(0, 8);
}

function renderReceipts() {
  const head = $('receiptHead');
  if (head) head.textContent = S.receiptHead;
  const list = $('receiptList');
  if (!list) return;
  if (!S.receipts.length) {
    list.innerHTML = '<span class="r-empty">No settled notes yet. Every fill and exit chains a receipt.</span>';
    return;
  }
  list.innerHTML = S.receipts.map((r, i) => `${i ? '<span class="r-arrow">←</span>' : ''}
    <span class="r-chip ${r.kind === 'stop' ? 'stop' : r.missed ? 'miss' : 'hit'}" title="previous ${r.prev}">
      <b>#${r.noteId}</b> ${r.kind === 'stop' ? 'STOP' : r.realisedBps + ' bps'} · ${r.h.slice(0, 10)}
    </span>`).join('');
}

function renderLog() {
  const filter = $('logFilter').value;
  const rows = S.log.filter((r) => filter === 'ALL' || r.status === filter);
  const body = $('logBody');
  if (!rows.length) {
    body.innerHTML = '<tr class="empty"><td colspan="7">No matching decisions yet.</td></tr>';
    return;
  }
  body.innerHTML = rows.map((r) => `
    <tr>
      <td>${r.t.slice(11, 19)}</td>
      <td>${r.route}</td>
      <td>${r.sizeUsdt.toFixed(2)}</td>
      <td class="${r.gapBps >= 0 ? 'pos' : 'neg'}">${signed(r.gapBps)} bps</td>
      <td>${r.sworn === null ? '—' : r.sworn + ' bps'}</td>
      <td class="${r.netBps >= 0 ? 'pos' : 'neg'}">${signed(r.netBps)} bps</td>
      <td><span class="st ${r.status}">${r.status.toLowerCase()}</span></td>
    </tr>`).join('');
}

function renderSession() {
  $('netPnl').textContent = (S.pnl >= 0 ? '' : '-') + Math.abs(S.pnl).toFixed(4);
  const budget = (S.sizeBps / 100).toFixed(0) + '%';
  $('sizeBudget').textContent = budget;
  $('sizeBudget').className = 'v ' + (S.sizeBps < 10000 ? 'neg' : 'pos');
  const graded = S.hits + S.misses;
  $('accuracy').textContent = graded ? Math.round((S.hits / graded) * 100) + '%' : '—';
  $('netPnl').className = 'v ' + (S.pnl > 0 ? 'pos' : S.pnl < 0 ? 'neg' : '');
  $('fillRevert').textContent = `${S.fills} / ${S.reverts}`;

  const badge = $('runBadge');
  const dot = $('statusDot');
  const txt = $('statusText');
  const state = S.halted ? 'halted' : S.running ? 'running' : 'paused';
  badge.textContent = state.toUpperCase();
  dot.className = 'dot ' + (state === 'running' ? '' : state);
  txt.textContent = state;
  $('pauseBtn').textContent = S.running ? 'Pause' : 'Resume';

  // equity curve
  const h = S.history;
  if (h.length > 1) {
    const min = Math.min(...h, 0);
    const max = Math.max(...h, 0);
    const span = Math.max(max - min, 1e-6);
    const pts = h.map((v, i) => {
      const x = (i / (h.length - 1)) * 300;
      const y = 76 - ((v - min) / span) * 68;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    $('eqLine').setAttribute('points', pts);
  }
}

function renderPairLabels() {
  const p = PAIRS[S.pair];
  const put = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  put('tkExLabel', `${p.base}/USDT · HashKey Exchange`);
  put('tkPoolLabel', `${p.base}/USDT · HSKSwap`);
  put('qExLabel', `${p.base}/USDT · Exchange`);
  put('qPoolLabel', `${p.base}/USDT · HSKSwap`);
  put('heroPair', `${p.base}/USDT`);
  put('heroVenueB', `HSKSwap ${p.base}/USDT`);
}

/** Moves the session to another market. Keeps accounting and receipts; only the venue pair changes. */
function setPair(name) {
  const prev = S.pair;
  if (PAIRS[prev]) PAIRS[prev].last = { ex: S.exchange, pool: S.pool };
  S.pair = name;
  const p = PAIRS[name];
  if (p.last) { S.exchange = p.last.ex; S.pool = p.last.pool; }
  else { S.exchange = p.anchor * 1.0009; S.pool = p.anchor * 0.9992; }
  S.poolFeeBps = p.feeBps;
  S.lastAttempt = 0;
  S.lastSkipLog = 0;
  renderPairLabels();
  renderPolicy();
  renderMarket();
  renderSession();
  setDecision('idle', `Target switched to ${name}`,
    `The agent is now pricing ${p.base} on HSKSwap against the HashKey Exchange mark. Same session, same receipts, same limits — only the market changed.`,
    'pair switch · set from chat');
}

function renderPolicy() {
  const pairEl = $('pillPair');
  if (pairEl) pairEl.textContent = S.pair;
  $('pillEdge').textContent = S.policy.minEdgeBps;
  $('pillSize').textContent = S.policy.maxTradeUsdc;
  $('pillDD').textContent = S.policy.drawdownStopPct;
  const budgetEl = $('pillBudget');
  if (budgetEl) budgetEl.textContent = (S.sizeBps / 100).toFixed(0);
  const dayEl = $('pillDay');
  if (dayEl) dayEl.textContent = S.policy.dailyLossPct;
}

function setReply(html) { $('reply').innerHTML = html; }

/* ---------- natural-language chat: questions, pair switches, policy ---------- */

const ASK_PNL = /\b(pnl|p&l|profit|profits|net profit|earnings?|made|earned)\b/;
const ASK_POS = /\b(position|positions|status|holding|holdings|exposure|flat|open)\b/;
const ASK_ACC = /\b(accuracy|sworn|score|hit rate|size budget|size cap|budget)\b/;

const money = (v, d = 4) => (v < 0 ? '-' : v > 0 ? '+' : '') + Math.abs(v).toFixed(d);

/** The whole book, in one structured answer. Read-only: never changes policy. */
function statusReport() {
  const p = PAIRS[S.pair];
  const graded = S.hits + S.misses;
  const gross = S.pnl + S.costs;
  const held = S.pos ? Math.max(0, Math.round((Date.now() - S.pos.at) / 1000)) : 0;
  const position = S.pos
    ? `long ${p.base} · entry gap ${Math.abs(S.pos.entryGap).toFixed(0)} bps · held ${held}s · ${S.pos.size.toFixed(2)} USDT`
    : 'flat · nothing open';
  const last = S.receipts[0];
  return '<span class="rpt">' +
    `<b>${S.pair}</b> · ${S.halted ? 'halted' : S.running ? 'running' : 'paused'}<br>` +
    `Position: ${position}<br>` +
    `Realised PnL: ${money(S.pnl)} USDT net of cost · gross ${money(gross)} · costs ${S.costs.toFixed(4)}<br>` +
    `Fills ${S.fills} · reverts ${S.reverts} · skipped ${S.skips} · sworn accuracy ` +
      `${graded ? Math.round((S.hits / graded) * 100) + '% (' + S.hits + '/' + graded + ')' : '—'}<br>` +
    `Size cap: ${(S.sizeBps / 100).toFixed(0)}% of ${S.policy.maxTradeUsdc} USDT = ${effectiveSize().toFixed(2)} USDT per trade<br>` +
    `Receipt: ${last ? `#${last.noteId} ${last.h}` : 'head ' + S.receiptHead}` +
    '</span>';
}

function applyCommand(raw) {
  const text = raw.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!text) return;

  // 1. Questions about the book come first: they never touch policy.
  if (ASK_PNL.test(text) || ASK_POS.test(text) || ASK_ACC.test(text)) {
    setReply(statusReport());
    renderSession();
    return;
  }

  // 2. "trade WETH", "switch target to WBTC/USDT", "switch back to WHSK"
  const swap = text.match(/\b(?:trade|switch|change|target|go|move|use|set|back)\b[^.!?]{0,32}?\b(whsk|hsk|weth|eth|wbtc|btc)\b/) ||
               text.match(/\b(whsk|weth|wbtc)\s*\/\s*usdt\b/);
  if (swap) {
    const k = swap[1];
    const target = (k === 'whsk' || k === 'hsk') ? 'WHSK/USDT'
      : (k === 'weth' || k === 'eth') ? 'WETH/USDT' : 'WBTC/USDT';
    if (target === S.pair) {
      setReply(`<span class="ok">Already trading ${S.pair}.</span> ` +
        (S.pos ? 'A position is open — ask “what’s my position?” to see it.' : 'Flat, and watching the gap.'));
      return;
    }
    if (S.pos) {
      const held = Math.round((Date.now() - S.pos.at) / 1000);
      setReply(`<span class="warn">Not switching yet.</span> A ${PAIRS[S.pair].base} position is still open ` +
        `(entry ${Math.abs(S.pos.entryGap).toFixed(0)} bps, held ${held}s). The session closes one market before it opens another, ` +
        `so wait for the exit or stop to fire, then say “trade ${PAIRS[target].base}”.`);
      return;
    }
    setPair(target);
    setReply(`<span class="ok">Target switched to ${target}.</span> Ticker, basis monitor and policy chips now price ` +
      `${PAIRS[target].base}. The next decision on this market uses the same limits and the same receipt chain.`);
    return;
  }

  // 3. Policy edits.
  const done = [];
  let handledDrawdown = false;

  const dd = text.match(/(?:drawdown|max(?:imum)? loss|stop (?:at|after)|stop loss)[^\d]{0,18}([\d.]+)\s*%/);
  if (dd) {
    const v = parseFloat(dd[1]);
    if (v > 0 && v <= 100) { S.policy.drawdownStopPct = v; S.halted = false; done.push(`drawdown stop at ${v}% of capital`); handledDrawdown = true; }
  }

  const edge = text.match(/(?:gaps?|edge|spread)[^\d]{0,18}([\d.]+)\s*(?:bps|bp|basis)?/) ||
               text.match(/(?:over|above|min(?:imum)?)[^\d]{0,12}([\d.]+)\s*(?:bps|bp)/);
  if (edge) {
    const v = parseFloat(edge[1]);
    if (v >= 0 && v <= 2000) { S.policy.minEdgeBps = v; done.push(`minimum net edge ${v} bps`); }
  }

  const size = text.match(/(?:max(?:imum)?|up to|size|per trade|trade size)[^\d]{0,18}([\d.]+)\s*(?:usdt|usdc|usd|\$)?/) ||
               text.match(/([\d.]+)\s*(?:usdt|usdc)\s*(?:per trade|max|only)?/);
  if (size) {
    const v = parseFloat(size[1]);
    if (v > 0 && v <= 1000) { S.policy.maxTradeUsdc = v; done.push(`max ${v} USDT per trade`); }
  }

  const cooldown = text.match(/cooldown[^\d]{0,14}(\d+)\s*(?:s|sec|secs|second|seconds)/);
  if (cooldown) {
    S.intervalSec = Math.max(1, Number(cooldown[1]));
    done.push(`cooldown ${S.intervalSec}s`);
  }

  const appetite = text.match(/\brisk\s*(?:appetite\s*)?(?:is\s*)?(low|medium|high)\b/);
  if (appetite) {
    S.riskFactor = appetite[1] === 'low' ? 0.5 : appetite[1] === 'high' ? 1.5 : 1;
    done.push(`risk appetite ${appetite[1]} (×${S.riskFactor})`);
  }

  const pause = /\b(pause|halt|stop trading|hold)\b/.test(text) && !handledDrawdown;
  const resume = /\b(resume|run|start|go|continue)\b/.test(text);

  if (done.length) {
    renderPolicy();
    document.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', 'false'));
    setReply(`<span class="ok">Applied.</span> ${done.join(' · ')}. New limits bind the next decision.`);
  }
  if (pause) {
    S.running = false;
    setReply(`<span class="warn">Paused.</span> The agent stops sending trades. Existing limits are unchanged — say “resume” to continue.`);
  } else if (resume) {
    S.running = true; S.halted = false;
    setReply(`<span class="ok">Running.</span> Watching both venues again at ${S.policy.minEdgeBps} bps minimum net edge.`);
  }
  if (!done.length && !pause && !resume) {
    setReply(`<span class="warn">Not understood.</span> Try “only trade gaps over 40 bps”, “max 1 USDT per trade”, “stop at 3% drawdown”, or “pause”.`);
  }
  renderSession();
}

/* ---------- evidence ---------- */

function downloadEvidence() {
  const payload = {
    project: 'BASIS',
    track: 'HSK Chain Horizon Hackathon — Track 1, AI Agent Trading',
    network: { name: 'HSK Chain mainnet', chainId: 177 },
    notice: 'Prices and fills in this file come from the local simulation in this demo page, not from live exchange data or a deployed contract.',
    session: {
      activePair: S.pair,
      activePrices: { exchange: Number(S.exchange.toFixed(6)), pool: Number(S.pool.toFixed(6)) },
      startedAt: new Date(S.startedAt).toISOString(),
      exportedAt: new Date().toISOString(),
      capitalUsdt: CAPITAL,
      policy: { ...S.policy, attemptIntervalSec: S.intervalSec },
      state: S.halted ? 'halted' : S.running ? 'running' : 'paused'
    },
    accounting: {
      netPnlUsdt: Number(S.pnl.toFixed(6)),
      costsUsdt: Number(S.costs.toFixed(6)),
      grossPnlUsdt: Number((S.pnl + S.costs).toFixed(6)),
      peakPnlUsdt: Number(S.peak.toFixed(6)),
      fills: S.fills,
      reverts: S.reverts,
      skipped: S.skips,
      costModel: { poolFeeBps: S.poolFeeBps, exchangeFeeBps: S.exFeeBps, gasUsdc: S.gasUsdc }
    },
    decisions: S.log,
    receipts: S.receipts,
    receiptHead: S.receiptHead
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `basis-evidence-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

/* ---------- loop ---------- */

function tick() {
  stepMarket();
  managePosition(Date.now());

  if (S.running && !S.halted) attempt(Date.now());

  S.history.push(S.pnl);
  if (S.history.length > 120) S.history.shift();

  renderMarket();
  renderSession();
}

function initVaultCalc() {
  const amount = $('vAmount');
  const apr = $('vApr');
  if (!amount || !apr) return;
  const money = (v) => v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  const run = () => {
    const a = Number(amount.value);
    const rate = Number(apr.value) / 100;
    const gross = a * rate;
    const fee = gross * 0.2;
    const net = gross - fee;
    $('vAmountOut').textContent = money(a) + ' USDT';
    $('vAprOut').textContent = Number(apr.value) + '%';
    $('vGross').textContent = money(gross) + ' USDT';
    $('vFee').textContent = money(fee) + ' USDT';
    $('vNet').textContent = money(net) + ' USDT';
    $('vNetPct').textContent = ((net / a) * 100).toFixed(1) + '% net';
  };
  amount.addEventListener('input', run);
  apr.addEventListener('input', run);
  run();
}

function init() {
  initVaultCalc();
  renderPolicy();
  renderMarket();
  renderSession();
  setDecision('idle', 'Waiting for a gap',
    'The agent is watching both venues. Nothing fires until the gap covers the cost of trading it, plus the minimum you set.');
  setInterval(tick, TICK_MS);

  $('pauseBtn').addEventListener('click', () => {
    S.running = !S.running;
    if (S.running) S.halted = false;
    renderSession();
    setReply(S.running
      ? '<span class="ok">Running.</span> Watching both venues again.'
      : '<span class="warn">Paused.</span> No trades will be sent until you resume.');
  });

  const crash = () => {
    if (!S.pos) {
      // No position open: open one first, so the stop has something to protect.
      const m = metrics();
      const predicted = Math.max(30, Math.round(m.gross - m.estCostBps));
      S.pos = { at: Date.now(), size: m.size, entryGap: Math.max(Math.abs(m.gapBps), predicted), entryPool: S.pool, predicted, pair: S.pair };
      S.fills++;
      S.costs += (m.size * m.estCostBps) / 10000;
      logRow(Date.now(), m, m.estCostBps, predicted, 'FILLED', m.gross, predicted, predicted);
      chainReceipt(S.fills, predicted, false, 'fill');
    }
    S.pool = S.pool * 0.975; // 250 bps crash
    S.halted = false;
    S.running = true;
    setDecision('skipped', 'Pool crashed 250 bps — the stop is now anyone’s to pull',
      'On mainnet, emergencyExit() is permissionless: any address can call it once the pool is past the stop distance. ' +
      'Watch the log for who closes this position, and the receipt it chains.',
      'no agent involvement required');
  };
  ['crashBtn', 'crashBtn2'].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener('click', crash);
  });

  document.querySelectorAll('[data-ask]').forEach((b) => {
    b.addEventListener('click', () => {
      const q = b.dataset.ask;
      const input = $('commandInput');
      if (input) input.value = q;
      applyCommand(q);
    });
  });

  renderPairLabels();

  $('evidenceBtn').addEventListener('click', downloadEvidence);
  $('evidenceBtn2').addEventListener('click', downloadEvidence);
  $('logFilter').addEventListener('change', renderLog);

  $('commandForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('commandInput');
    applyCommand(input.value);
    input.value = '';
  });

  document.querySelectorAll('.chip[data-preset]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const preset = chip.dataset.preset;
      if (preset === 'conservative') { S.policy.minEdgeBps = 100; S.policy.maxTradeUsdc = 1; S.policy.drawdownStopPct = 3; }
      if (preset === 'balanced') { S.policy.minEdgeBps = 40; S.policy.maxTradeUsdc = 2; S.policy.drawdownStopPct = 5; }
      if (preset === 'aggressive') { S.policy.minEdgeBps = 10; S.policy.maxTradeUsdc = 5; S.policy.drawdownStopPct = 12; }
      S.halted = false;
      S.sizeBps = 10000;
      document.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', 'false'));
      chip.setAttribute('aria-pressed', 'true');
      renderPolicy();
      renderSession();
      setReply(`<span class="ok">Preset applied.</span> Minimum net edge ${S.policy.minEdgeBps} bps, max ${S.policy.maxTradeUsdc} USDT per trade, drawdown stop ${S.policy.drawdownStopPct}%.`);
    });
  });
}

init();
