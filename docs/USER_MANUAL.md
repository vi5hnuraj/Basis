# Sandbox user manual

How to use the simulation sandbox that ships with this repository (inherited from an earlier prototype, MIT).
Everything in it is **synthetic**: prices are fixed at 1 WHSK = 1 USDT, and there is no wallet, no
signing and no blockchain call. It shows how limits, decisions and evidence work before any real
money is involved.

> Scope: this describes the sandbox UI as it is today. The exchange-vs-pool gap logic that BASIS
> adds is not part of this UI yet.

## 1. Open it

```sh
pnpm install --frozen-lockfile   # once
pnpm build
pnpm start                       # serves http://localhost:3100
```

- Open **http://localhost:3100**. Use `localhost`, not `127.0.0.1`: the server checks the `Origin`
  header on every action that changes something and answers 403 to any other address. To use another
  address or port, set `APP_BASE_URL` (and `PORT`) before `pnpm start`.
- Windows: if `pnpm install` stops at the Foundry postinstall (`'TARGET_TOOL' is not recognized`),
  add `--ignore-scripts`. Those scripts only download contract-test binaries; the app does not need them.
- Upstream pins Node 24.22.1 and pnpm 11.25.0. Node 22 works and prints a warning.
- No keys are needed. Without an AI model configured, the AI panel shows a labelled rule fallback.

## 2. The first screen

You land on a **read-only example** (`Judge view · read only`). You can look but not change anything.
Click **Open synthetic sandbox** to get your own private session (badge `PRIVATE SANDBOX`) with
20 USDT and 0 WHSK. Sessions live in the server's memory, expire after one hour, and at most 100
exist at once.

## 3. Five-minute walkthrough

1. **Start the simulation.** Scroll to *Session controls* and click **Start rule simulation**. One
   click is enough: the server then runs a check every 10 seconds. There are no per-trade clicks.
2. **Watch what happens.** With the default limits you will see:

   | Time after start | What the server does | Holdings (USDT / WHSK) | Why |
   |---|---|---|---|
   | 0 s | buys 2 USDT of WHSK | 18 / 2 (10%) | WHSK is far below the 30% target; 2 USDT is the single-buy limit |
   | ~60–70 s | buys 2 USDT | 16 / 4 (20%) | the 60 s cooldown has passed (the checks in between are HOLD) |
   | ~120–140 s | buys 1 USDT | 15 / 5 (25%) | only 1 USDT is left of the 5 USDT daily budget |
   | afterwards | HOLD every 10 s | unchanged | daily budget used up: "no legal candidate" |

   HOLD is a normal result, not an error: no trade is sent when no legal trade exists.
3. **Read the screen.** Panels, top to bottom:
   - *Session overview*: portfolio value, P&L, and a bar of your WHSK allocation against the target.
   - *AI decision engine* and *Latest decision*: what the engine would do now, and why.
   - *Trading limits*: the active limits and how much of each budget is used.
   - *Activity & evidence*: every event, filterable (All / HOLD / Rebalances / Rejected). Click
     **Evidence** on a row to open a *Decision evidence* popup: reason, time, source,
     `Transaction hash: None · no broadcast`, and the raw JSON.
   - *Positions & costs*: balances, cost basis, P&L before costs.
4. **Change a rule** in *Set the boundaries* (changes are always previewed first):
   - **Guided controls**: four boxes (WHSK target %, single buy USDT, cooldown seconds, slippage %).
     They are **pre-filled with a suggested change** (20 / 1 / 300 / 0.3), *not* with your current
     limits. Your current limits are in *Trading limits*. Edit the numbers or keep them.
   - **Text commands**: type clauses separated by `;`, in English or 中文, for example
     `buy limit 1.5 USDT; cooldown 120 seconds`.

     | Clause | Example | Limit |
     |---|---|---|
     | target weight | `target 20%` | |
     | slippage | `slippage 0.3%` | at most 5% |
     | single buy | `buy limit 1.5 USDT` | |
     | cooldown | `cooldown 120 seconds` | at most 86,400 s |
     | no new buys | `stop new risk` | |

     A phrase the parser does not recognise cancels the **whole** draft, by design. Requests that
     mention other assets (BTC, ETH), USD, "profit", "all in" or calldata are refused.
   - Click **Preview policy changes**. Read the table (current → proposed, policy v1 → v2), **tick the
     acknowledgement box**, then click **Confirm synthetic policy**. The Confirm button stays greyed
     out until the box is ticked. The new version applies from the next check and voids older
     instructions. The feed records `policy confirmed — simulation only, not chain confirmation`.
5. **Ask the AI** (*AI decision engine → Ask AI for a decision*). It is advisory only: it can pick HOLD
   or REBALANCE and shrink the size, never change limits, assets or prices. With no model key you get
   `Rule fallback · MODEL_NOT_CONFIGURED`, which is normal.
6. **Stop things.**
   - **Stop new exposure** sets `REDUCE_ONLY`: buys are blocked, and on the next check the engine sells
     the WHSK back into USDT (at most 10 WHSK per trade, 10 s apart), then holds.
   - **Close & return synthetic balances** ends the session (`CLOSED`) and shows the final accounting.
   - **Pause session** (top right) also ends it. A paused or closed session cannot be restarted; use
     **Create a fresh sandbox**.
7. **Keep a record.** **Download evidence JSON** (bottom of the page) saves the session as a JSON envelope
   with an RFC 8785 canonical SHA-256 hash. The hash is an integrity check: it shows the file was not
   edited, not that the contents are true.

## 4. Default limits

| Setting | Default |
|---|---|
| Starting balance | 20 USDT, 0 WHSK |
| Target WHSK share / band | 30% / ±5% |
| Single buy | 2 USDT |
| Session buy budget (gross) | 10 USDT; selling does not restore it |
| Daily buy budget (UTC day) | 5 USDT |
| WHSK inventory cap | 100 WHSK |
| Minimum interval between trades | 60 s (exits: 10 s) |
| Minimum trade size | 0.1 USDT |
| Slippage / quote age | 0.3% / 30 s |

## 5. What actually happens

Every 10 seconds, on the **server** (not in your browser), one check runs:

1. **Measure**: USDT and WHSK balances, WHSK valued at the fixed 1:1 price, allocation = WHSK ÷ total.
2. **Compare** with the target band. Inside the band means HOLD.
3. **Size** a trade when outside the band: the smallest of the amount needed to reach the target, the
   single-buy limit, the remaining session and daily budgets, your balance and the inventory room.
   Inside the cooldown, or below the minimum size, there is no trade.
4. **Re-check**: a second pass confirms the policy version, snapshot and quote are unchanged and the cost
   is within its cap. The result is either a simulated fill (balances, cost basis and budgets update)
   or `REJECTED` with a reason.
5. **Record**: every outcome becomes an event with its inputs. Nothing is signed or broadcast.

In the on-chain version of this design, step 4 is different: two separate keys (strategy and risk)
sign the same trade intent, and the Guard contract enforces the limits, nonce and expiry before it
swaps on HSKSwap with a minimum output. The sandbox runs the same decision rules without that layer.

## 6. Real and synthetic

- **Real**: the rule and limit logic, policy versioning, the evidence trail, and the Guard contract
  source (`contracts/`).
- **Synthetic**: prices, balances and fills. `Net after costs: Unavailable` is intentional: gas and
  model costs do not exist in the sandbox, and the app refuses to show 0 for costs it cannot measure.
- Results here are not a statement about real-market performance.

## 7. Words on screen

| Term | Meaning |
|---|---|
| B0 · bounded execution | Limits what the agent may do. It does not prove a fair price or a profit. |
| B1 · BLOCKED | The price-checked mode. Disabled upstream: when it was checked, the on-chain HSK price feed was stale and no usable TWAP existed. |
| Policy vN | Version of the limits. Every confirmed change adds one and voids older instructions. |
| Allocation / target / band | Share of value held in WHSK; the share to aim for; how far it may drift before a trade. |
| REDUCE_ONLY | Sells allowed, buys blocked. Recorded before any exit is attempted. |
| Cost basis | Average USDT paid per WHSK held (weighted average). |

## 8. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Buttons answer 403 / nothing changes | You opened `127.0.0.1`. Use `http://localhost:3100`, or set `APP_BASE_URL`. |
| "Build the web app before opening the demo" | Run `pnpm build` first. |
| Port 3100 is busy | Set the `PORT` environment variable (PowerShell: `$env:PORT=3101; pnpm start`; bash: `PORT=3101 pnpm start`). The allowed origin follows the port. |
| Confirm is greyed out | Tick the acknowledgement box in the review dialog. |
| Session vanished | State is in memory: restarting the server or waiting an hour clears it. |
| `'test' is not a Forge command` | A different `forge` CLI is first on your PATH. Use Foundry's own binary. |

## 9. For developers

```sh
curl http://localhost:3100/api/health
curl http://localhost:3100/api/demo/decision
```

Sandbox API (all under `/api`): `POST /simulations` creates a session and returns `{id, token}`. Calls
that change state need an `Origin` header equal to the app origin, and session calls need
`Authorization: Bearer <token>`.

| Route | Purpose |
|---|---|
| `GET /simulations/:id` | current state, events and evidence |
| `POST /simulations/:id/control` | `{"action": "RUN" \| "TICK" \| "PAUSE" \| "REDUCE_ONLY" \| "WITHDRAW"}` |
| `POST /simulations/:id/proposals` | `{"message", "expectedVersion"}` returns a policy draft |
| `POST /simulations/:id/proposals/:proposalId/confirm` | `{"expectedVersion"}` applies the draft |
| `POST /simulations/:id/decision` | advisory AI or rule decision |
| `GET /simulations/:id/evidence` | sealed evidence JSON |

Optional model settings (server environment only): `S2A_BASE_URL`, `S2A_API_KEY`, `HSK_AI_MODEL`,
`HSK_AI_TIMEOUT_MS`.

Tests:

```sh
pnpm test                  # vitest: 108 passed, 19 skipped (PostgreSQL suites need HSK_TEST_DATABASE_URL)
pnpm typecheck
```

Contract tests need Foundry (25 tests). From `contracts/`, with Foundry's own `forge`:

```sh
forge test --remappings "@openzeppelin/contracts/=<repo>/node_modules/@openzeppelin/contracts/"
```
