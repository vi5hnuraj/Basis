# BASIS — Teammate Guide

Welcome. This file is the whole project in one place: what we built, why, how the pieces fit
together, what works today, and how to run it in five minutes. Read it top to bottom once
and you will know as much as the person who wrote the code.

Last updated: 30 Nov 2026 · Target: **HSK Chain Horizon Hackathon · Seoul, Track 1 (AI Agent Trading)**

---

## 1. What BASIS Is & Why We Built It (Plain English)

There are two places to buy HSK on HashKey's chain:

1. **HashKey Exchange** — the centralised exchange. It has one price for HSK.
2. **HSKSwap V3** — the on-chain DEX. The `WHSK/USDT` pool also has one price.

These two prices should be the same. They are not, all the time. When the pool drifts below
the exchange price, you can buy HSK from the pool and it is worth more than you paid. That gap
is called the **basis**. Normally it is a few basis points and not worth touching — the pool
charges a 0.30% fee, the exchange charges ~0.10%, gas costs something, and the price moves while
you trade. Our job is to trade **only** when the gap is bigger than all of those costs added up.

**That is the whole product.** A bot that measures a real price difference on a real chain, and
trades only when the difference pays for itself.

### Who earns what

| Party | How they earn |
|---|---|
| **Depositors** (users) | Deposit USDT into `BasisVault`, receive shares. The vault's value grows as the strategy earns. |
| **Protocol / manager** | **20% performance fee** on new profits above the previous high-water mark, plus a **0.5% exit fee** when a depositor withdraws. |
| **The agent** | Never holds user funds. It can only trade inside the policy the owner signed. |
| **Nobody** | When there is no real edge, the agent does nothing. It prints `SKIP` with the exact reason. |

The 20% performance fee only applies to profit **above the highest value the vault has ever
reached**. If the vault drops from 100 to 90 and climbs back to 100, the manager earns nothing —
that climb was just repairing a loss. The rule exists so a depositor is never charged twice for
the same profit.

### Why this beats a normal trading bot

A normal bot says "trust me". BASIS makes three things impossible to fake:

- **It cannot lose more than the policy allows.** Size, daily loss, drawdown, cooldown, and expiry
  are enforced by Solidity, not by the bot's good manners.
- **It must commit before it trades.** Every trade is preceded by a `swear()` transaction with the
  predicted direction, the predicted edge in bps, the fair price, and the pool price at that moment.
  The prediction is stored on-chain **before** the swap exists. Afterwards the contract grades it.
  A bot cannot claim a win it did not predict.
- **The stop does not need the bot.** If the pool crashes past the stop distance, **anyone** can call
  `emergencyExit()` and the contract sells the inventory itself. The bot can be offline, buggy,
  or lying — the stop still happens.

### The deadline

**HSK Chain Horizon Hackathon · Seoul — Track 1 (AI Agent Trading)**
Submission closes **3 December 2026, 13:00 KST = 09:30 IST**. First prize 3,000 USDT.

---

## 2. How We Started & Built It, Step by Step

We started from the ways an on-chain trading agent fails, not from a blank page, and wrote every
contract around those failures.

**Step 1 — Defined the failure modes.** Three of them shaped the design: a session with no hard
limits, a trade record that can be rewritten after the fact, and a stop that only works while the
bot is online. Each one becomes a contract feature in §3.

**Step 2 — Verified the chain, not the README.** Everything below was checked live against
HSK Chain mainnet, not copied from a doc:

| Thing | Value | How we checked |
|---|---|---|
| Chain | **177**, RPC `https://mainnet.hsk.xyz` | `eth_chainId` |
| HSKSwap router | `0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3` | `router.factory()` matches the factory below |
| HSKSwap factory | `0x972cA9D1662F5e029cD18327D29026532E84c742` | `factory.getPool(WHSK, USDT, fee)` |
| WHSK/USDT pool | `0x4ff515761864e7838b0adb8b5b2b8b7a068905dc` | read `slot0()` on chain |
| Fee tier | **3000** (0.30%) | pools at 100/500/2500/10000 returned address(0) |
| Live price | ≈ **0.07966 USDT** per WHSK | `sqrtPriceX96` → human price |
| WHSK | `0xB210D2120d57b758EE163cFfb43e73728c471Cf1` (18 dec) | `decimals()` |
| USDT | `0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029` (6 dec) | `decimals()` |

This mattered: a bot pointed at the wrong pool address looks fine and trades nothing forever.

**Step 3 — Built the dashboard first.** `index.html`, `styles.css`, `app.js` — one page, no
framework, no build step. It simulates the agent honestly (same cost model as the real one),
lets you set policy in a chat box, and shows the evidence JSON for each decision. We built it
first because a judge should be able to understand the product in 20 seconds without reading
Solidity.

**Step 4 — Wrote `BasisSession.sol`.** The guard rail around the agent: sworn predictions,
profit floor, basis band, daily loss lock, drawdown halt, cooldown, size throttle, permissionless
stop, chained receipts.

**Step 5 — Wrote `BasisVault.sol`.** The depositer vault: shares, epochs, high-water-mark
performance fee, exit fee, shortfall index, bounded NAV reporting.

**Step 6 — Wrote the agent.** `agent/agent.mjs` with viem. Reads the real pool price from
`slot0`, gets a fair price, computes the edge after costs, swears, executes, and manages the
position (hold → exit on converged / stop / timeout).

**Step 7 — Tested.** **35 Foundry tests** (21 session + 14 vault, `forge test`) covering the
profit floor, the band guard, the stop, receipts, throttling, drawdown, fees, epochs and the
shortfall index.

**Step 8 — Ran it against mainnet.** `node agent/agent.mjs --live` reads the real pool
(0.07966) and refuses to trade because the real gap (~10 bps) is smaller than the real cost
(~70 bps). That refusal is the product working.

> **Git note:** `basis/` is **not a git repository yet**. There are no commits to trace. The
> first thing to do before submission is `git init` + one clean commit (see §4).

---

## 3. How BASIS Is Built (Component by Component)

Everything below is BASIS's own code. One rule decides where each feature lives: anything that can
be checked mechanically is checked in the contract, and the agent keeps only the decision of *when*
to trade inside limits it cannot change.

### `contracts/src/BasisSession.sol` — the guard rail

| Feature | Function / storage | Why it exists |
|---|---|---|
| Policy the owner signs | `Policy` struct, `setPolicy` | caps change only by the owner, never by the agent |
| Pause / halt / expiry | `setPaused`, `halt`, `validUntil`, `SessionClosed` | the session dies on its own schedule |
| Sworn prediction before the trade | `swear`, `Prediction`, `_checkBand`, `BasisOutOfBand` | a claim cannot be invented after the pool moves |
| Swap with a profit floor | `execute`, `_swap`, `SlippageExceeded` | `minOutRaw` is checked by the router and independently here |
| Grading the prediction | `_settleNote`, `realisedBps`, hit/miss counters | the record, not the agent, decides the next size |
| Size that shrinks on bad calls | `sizeBps`, `effectiveMaxTradeQuoteRaw`, `resetSize` | a bad forecast costs capacity, not just reputation |
| Daily loss lock | `dayStartEquityQuoteRaw`, `pokeDayLock`, `dayLocked`, `_dailyFloor` | a bad day stops itself and stays stopped |
| Drawdown halt | `maxDrawdownBps`, `_drawdownFloor`, `Halted` | measured on equity, not in the agent's log |
| Permissionless stop | `poolPrice`, `emergencyExit`, `StopNotTriggered` | the stop works while the agent is offline |
| Chained receipts | `receiptHead`, `receipt`, `ReceiptChained` | settled history cannot be rewritten |
| Cooldown | `cooldownSec`, `lastTradeAt`, `Cooldown` | one fill at a time, not a loop |

### `contracts/src/BasisVault.sol` — the depositor side

`deposit`, `withdraw`, `requestWithdrawal`, `settleEpoch`, `claim`, `allocate`, `recall`,
`reportNav` (bounded per report and rate limited), `navPerShare`, `assetsForShares`,
`sharesForAssets`, and a shortfall index. Shares start at 1 USDT, the 20% performance fee is charged
only above the high-water mark, exiting costs 0.5%, and a reported loss is shared pro rata instead
of being won by whoever claims first. Shares are deliberately non-transferable because NAV is
operator-reported and bounded — not trustless.

### `agent/agent.mjs` — the decision loop

`readPoolPrice` (real `slot0`), `fairPrice`, the cost model, `applyPolicyText` (plain English),
`appetiteFactor`, the entry gate, and the position lifecycle (`FILL`, `HOLD`, `EXIT`, `SKIP`) with
`EXIT_BAND_BPS` / `STOP_BPS` / `MAX_HOLD_SEC`, plus live `swear` + `execute` and a live SELL on exit.
`applyPolicyText` also answers questions (`"what's my pnl?"`) and switches the target pair
(`"trade WETH"`, `"trade WBTC"`) without touching the guard rails.

### `app.js` / `index.html` / `styles.css` — the dashboard

`applyCommand` (chat parser: size, edge, drawdown, daily loss, cooldown, risk appetite,
pause/resume, PnL / position / accuracy questions, target pair), `tick` (simulated agent with the
same cost model), `managePosition`, `chainReceipt`, `renderLog`, `initVaultCalc`, the guarantees
strip and the evidence JSON.

**`agent/agent.mjs`**
`readPoolPrice` (real `slot0`), `fairPrice`, cost model, `applyPolicyText` (plain English),
`appetiteFactor` (risk appetite), `decide` (entry gate), position lifecycle (`FILL`, `HOLD`,
`EXIT`, `SKIP`) with `EXIT_BAND_BPS` / `STOP_BPS` / `MAX_HOLD_SEC`, live `swear` + `execute` +
live SELL on exit.

**`app.js` / `index.html` / `styles.css`**
`applyCommand` (chat policy parser: size, edge, drawdown, daily loss, cooldown, risk appetite,
pause/resume), `tick` (simulated agent with the same cost model), `renderLog`, `initVaultCalc`
(deposit → net return after 20% fee and 0.5% exit fee), the guarantees strip, evidence JSON.

---

## 4. Current Project Architecture & Status

```
basis/
├── index.html                 # dashboard: hero, agent log, policy chat, evidence, vault calc
├── styles.css                 # all styling (dark, no framework)
├── app.js                     # simulated agent + NL policy parser + vault calculator
├── README.md                  # design + deploy notes
├── TEAMMATE_GUIDE.md          # this file
├── config/
│   └── addresses.json         # verified chain 177 addresses + how each was verified
├── contracts/
│   ├── foundry.toml           # solc 0.8.30, cancun, no external libs
│   ├── deploy-mainnet.sh      # copy-paste mainnet deploy (loads agent/.env)
│   ├── src/
│   │   ├── BasisSession.sol   # agent guard rails, sworn notes, stop, receipts
│   │   └── BasisVault.sol     # depositer vault, fees, epochs, shortfall
│   ├── test/
│   │   ├── BasisSession.t.sol # 21 tests
│   │   ├── BasisVault.t.sol   # 14 tests
│   │   └── Mocks.sol          # ERC20 + V3 pool/factory/router mocks
│   └── script/
│       └── Deploy.s.sol       # deploys session (+vault when DEPLOY_VAULT=1) and opens policy
└── agent/
    ├── agent.mjs              # viem agent: sim + live, NL policy, position lifecycle
    ├── package.json           # viem only
    └── .env.example           # every variable the agent reads
```

### 100% working and tested today

| Thing | Evidence |
|---|---|
| Contracts compile | `forge build` → *Compiler run successful* |
| Contracts behave | `forge test` → **35 passed, 0 failed** (21 + 14) |
| Real pool read on mainnet | agent prints `pool: 0.07966` from `slot0` |
| Agent refuses bad trades | live run: gap ~10.7 bps, cost 70 bps → `SKIP` with the reason |
| Full position cycle | sim: `FILL → HOLD → EXIT (converged)` |
| NL policy in the agent | `POLICY_TEXT="gaps over 40 bps, max 1.5 USDT, stop 90 bps"` applied |
| Dashboard | runs on `127.0.0.1:4188`, policy chat, log table, vault calculator |
| Stop visible end-to-end | `Simulate a pool crash` → `STOPPED` row in <1 s, session halts, receipt chained |
| Receipt chain visible | receipt-head panel + one chip per settlement, each hashing the previous |

### Pending before submission

| # | Item | Blocked on | Notes |
|---|---|---|---|
| 1 | **Mainnet deployment** of `BasisSession` + `BasisVault` | a funded wallet (§5) | `deploy-mainnet.sh` is ready |
| 2 | **Funded session** with USDT | same | one `cast send` after deploy |
| 3 | **Live fair price** from HashKey Exchange | public mark-price endpoint | until then the fair side is simulated around the real pool; the agent says so |
| 4 | **Git push** | us | `basis/` is not a repo yet |
| 5 | **Demo video** | us | script: dashboard → live run → stop test → deploy tx |
| 6 | ~~Dashboard does not show receipt hashes~~ **done** | — | the demo now chains a demo hash per settlement (`receiptHead` panel), and `Simulate a pool crash` shows the permissionless stop live |

---

## 5. How to Run & Test Everything in 5 Minutes

You need: **Foundry** (`forge`, `cast`) and **Node 20+**. Nothing else. No API keys.

```bash
cd basis
```

### a) Contracts — build and test (≈15 s)

```bash
cd contracts
forge build          # expect: Compiler run successful
forge test           # expect: 21 passed … and … 14 passed, 0 failed
cd ..
```

To see the guard rails being tested by name:

```bash
cd contracts && forge test -vv --match-test "Stop|Receipt|Band|ProfitFloor" ; cd ..
```

### b) Dashboard (≈5 s)

```bash
cd basis
python3 -m http.server 4188
# open http://127.0.0.1:4188/
```

Things to try in the policy chat:

- `only trade gaps over 60 bps` → the agent starts skipping smaller gaps
- `risk appetite low` → size halves
- `cooldown 5 seconds` → fewer trades
- `pause` / `resume`

Then press **Simulate a pool crash →** (next to Pause, or “Try it” under the stop guarantee).
Within a second the log shows a `STOPPED` row, the session halts, and the receipt head advances —
that is the permissionless stop the contract has in `emergencyExit()`.

### c) Agent — simulation (no chain, no key)

```bash
cd agent
npm install                 # once: installs viem
INTERVAL_MS=300 node agent.mjs --sim 20
```

You will see `SKIP` most of the time, then a `FILL`, some `HOLD`s, and an `EXIT`. That is the
whole strategy, including the part where it mostly does nothing.

### d) Agent — live, read-only (reads real mainnet, signs nothing)

```bash
cd agent
SESSION_ADDRESS=0x0000000000000000000000000000000000000001 \
PRIVATE_KEY= \
INTERVAL_MS=500 node agent.mjs --live --sim 5
```

It prints the **real** pool price (`0.07966…`) and the real cost (`~70 bps`). With no
`PRIVATE_KEY` it never sends a transaction. `SESSION_ADDRESS` only needs to be non-empty for
this read-only mode; when a real session is deployed, put the real address here.

### e) Plain-English policy on the real agent

```bash
cd agent
POLICY_TEXT="only trade gaps over 40 bps, max 1.5 USDT per trade, stop 90 bps" \
RISK_APPETITE=low INTERVAL_MS=300 node agent.mjs --sim 5
```

Expect the banner to confirm each clause it understood. Anything it does not understand is
ignored rather than guessed at.

### f) Deploy to mainnet (only when you have a funded key)

```bash
cd agent && cp .env.example .env      # then edit .env:
#   PRIVATE_KEY=0x...        (never commit this file)
#   AGENT_ADDRESS=0x...      (the agent's own wallet)
#   USDT / WHSK / SWAP_ROUTER / V3_FACTORY are already correct in .env.example

cd ../contracts
./deploy-mainnet.sh                   # deploys session (+vault), opens the policy
```

The script ends by printing the exact `cast send` command that funds the session with USDT.
After that, set `SESSION_ADDRESS` in `agent/.env` and run `node agent/agent.mjs --live`.

### Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `SESSION_ADDRESS is required in live mode` | live mode needs the address even read-only | pass a dummy/real address |
| Everything is `SKIP` | that is correct when the gap is under cost | lower `MIN_EDGE_BPS` only if you accept worse trades |
| `BasisOutOfBand` | fair price is >20% from the pool | your price feed is wrong, not the trade |
| `StopNotTriggered` on `emergencyExit` | pool has not fallen past `stopBps` | expected |
| RPC 403 | HSK RPC rejects some user agents | viem sets a UA; use a normal client |

---

## One-paragraph summary you can say out loud

> BASIS trades the price gap between HashKey Exchange and the HSKSwap `WHSK/USDT` pool on HSK
> Chain, and only when the gap is larger than the fees, gas and slippage it costs to capture.
> Before every trade the agent commits its prediction on-chain; after every trade the contract
> grades it, and the record is hash-chained so it cannot be edited. If the pool crashes, anyone
> can pull the stop — the agent does not have to be alive for the loss to be capped. Depositors
> put USDT in a vault that charges 20% of new profits above its high-water mark and 0.5% on exit.
