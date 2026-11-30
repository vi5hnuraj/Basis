# Sandbox user manual

How to use the simulation sandbox that ships with this repository.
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
- The repository pins Node 24.22.1 and pnpm 11.25.0. Node 22 works and prints a warning.
- No keys are needed. Without an AI model configured, the AI advisor shows a labelled rule fallback.

## 2. The console at a glance

You land on a **read-only example**: the state chip says `READ-ONLY EXAMPLE`. You can look at
everything, but nothing can be changed and there is no limits editor. Click **Open synthetic sandbox**
to get your own private session (`PRIVATE SANDBOX`) with 20 USDT and 0 WHSK. Sessions live in the
server's memory, expire after one hour, and at most 100 exist at once.

Top to bottom (a phone shows the same order in one column; a wide screen puts the activity feed and
the limits side by side):

| Part | What it shows |
|---|---|
| **Command bar** (stays at the top) | `BASIS sandbox`, the state chip (section 3), `SIMULATION`, `PRIVATE SANDBOX` once you have a session, `Policy vN`, a one-line description of the state, and only the buttons that make sense in that state. |
| **Notice strip** | "Synthetic data. No real funds, wallet or mainnet trades.", then the B0 reminder: the limits bound what the rule may do, but nothing independently checks that a price is fair. |
| **Latest decision** | What the rule did last: `REBALANCE`, `HOLD`, `REJECTED` or `Waiting to start`, one plain sentence, the counts so far, **Inspect decision** (opens the evidence popup) and a **WHAT NEXT** line. Labelled `RULE-BASED · NOT AI`. |
| **Overview tiles** | Portfolio value, realized and unrealized trading P&L, and net after costs. Net reads `Unavailable` ("Cost coverage incomplete") on purpose. Beside them, a bar for your WHSK share: the fill is where you are, the marker is the target, the shaded stripe is the band around it in which the rule does nothing. |
| **Activity & evidence** | Every event, newest first: time (UTC), type, one line, and an **Evidence** button. Filter chips: All, Rebalances, Holds, Rejected. Twelve rows, then **Show more**. **Export session evidence** is in its header. |
| **Trading limits** | The eight active limits and how much of each budget is used. In a session, **Change limits** opens the editor (section 5). |
| **Positions & costs**, **AI advisor** | Collapsed cards: click the title to open one. |
| **Session options** | Collapsed card, shown only in a session that is not closed: **Close & return synthetic balances**, and **Create a fresh sandbox** while the session is live. |
| **Footer** | `BASIS sandbox · Target chain HSK 177 · Simulation only`, **Capabilities & limitations** (a popup on what this build can and cannot do) and the build id. |

## 3. States: what the chip says and what to do

The chip in the command bar says which state the session is in, and the bar's buttons follow from it.
A button that does not apply is **absent**, not greyed out.

| Chip | Meaning | Buttons in the bar | What to do |
|---|---|---|---|
| `READ-ONLY EXAMPLE` | No session. Public example data; nothing can change. | Open synthetic sandbox | Click it. |
| `READY` | Your sandbox exists; the rule has not started. | Start rule simulation, Stop new exposure, Pause session | Check the limits, change them if you like (section 5), then start. |
| `RUNNING` | The server runs the rule every 10 seconds. | Stop new exposure, Pause session | Watch *Latest decision* and the feed. HOLD is normal. |
| `REDUCE ONLY` | New buys are blocked; the rule only sells back the WHSK you hold, then holds. | Pause session | Wait for the exit, or pause. If the rule was never started, **Start rule simulation** is offered too. |
| `PAUSED` | Automated trading has stopped for good. Balances stay as they are. | Create a fresh sandbox | Read and export. Close the session from *Session options* to return the balances, or create a fresh sandbox. |
| `CLOSED` | Over: balances returned, final accounting shown. | Create a fresh sandbox | Export the evidence, or create a fresh sandbox. |

A paused or closed session cannot be restarted. If the connection drops, a red bar says
`Connection interrupted or timed out`; **Start rule simulation** and **Change limits** stay greyed
out until you press **Refresh state**.

## 4. Five-minute walkthrough

1. **Open a sandbox.** Click **Open synthetic sandbox**. The chip turns `READY`.
2. **Start the simulation.** Click **Start rule simulation** in the command bar. One click is enough:
   the server runs a check at once and then one every 10 seconds. There are no per-trade clicks. The
   chip turns `RUNNING` and the Start button disappears.
3. **Watch what happens.** With the default limits you will see:

   | Time after start | What the server does | Holdings (USDT / WHSK) | Why |
   |---|---|---|---|
   | 0 s | buys 2 USDT of WHSK | 18 / 2 (10%) | WHSK is far below the 30% target; 2 USDT is the single-buy limit |
   | ~60–70 s | buys 2 USDT | 16 / 4 (20%) | the 60 s cooldown has passed (the checks in between are HOLD) |
   | ~120–140 s | buys 1 USDT | 15 / 5 (25%) | only 1 USDT is left of the 5 USDT daily budget |
   | afterwards | HOLD every 10 s | unchanged | daily budget used up: "no legal candidate" |

   HOLD is a normal result, not an error: no trade is sent when no legal trade exists.
   **Consecutive HOLDs with the same reason are merged** into one feed row, labelled `HOLD ×N` (for
   example `HOLD ×5` between two buys) with the time span it covers. Any other event ends the run, so
   the next HOLD starts a new row. A run of one stays a plain `HOLD` row. **Evidence** on a merged row
   opens its newest event; the export still holds every event.
4. **Read the screen.** Click **Evidence** on a feed row, or **Inspect decision**, to open the
   *Decision evidence* popup: reason, time, source, `Transaction hash: None · no broadcast`, the raw
   JSON and **Download this event**. Escape or **Close** closes it.
5. **Change a rule** (section 5). Changes are always previewed first.
6. **Ask the AI advisor** (open the *AI advisor* card, then **Ask AI for a decision**). It is advisory
   only: it can pick HOLD or REBALANCE and shrink the size, never change limits, assets or prices. With
   no model key you get a `Rule fallback` badge with the reason `MODEL_NOT_CONFIGURED`, which is normal.
7. **Stop things.**
   - **Stop new exposure** sets `REDUCE ONLY`: buys are blocked, and on the next check the engine sells
     the WHSK back into USDT (at most 10 WHSK per trade, 10 s apart), then holds.
   - **Pause session** ends automated trading for good (`PAUSED`).
   - **Close & return synthetic balances** (open *Session options* first; your browser asks you to
     confirm) ends the session (`CLOSED`) and shows the final accounting.
   - **Create a fresh sandbox** starts a new session. It is in *Session options* while the session is
     live and in the command bar once it is paused or closed. The old session can no longer be reached
     from the page; the server drops it after an hour.
8. **Keep a record.** **Export session evidence** (header of *Activity & evidence*) saves the session as
   `basis-<sessionId>-SIMULATION.json`, a JSON envelope with an RFC 8785 canonical SHA-256 hash. It works
   in every state, including `CLOSED`. The hash is an integrity check: it shows the file was not edited,
   not that the contents are true.

## 5. Change the limits, step by step

Only your own sandbox has an editor; the read-only example does not. A change is never applied
directly: you preview it, read the versioned difference, then confirm.

1. **Open the editor.** In *Trading limits* click **Change limits**. It is greyed out while the red
   connection bar is showing (press **Refresh state** first).
2. **Start from what is live.** The editor opens in **Guided controls** with four boxes already filled
   with the limits in force right now: *WHSK target (%)*, *Single buy (USDT)*, *Cooldown (seconds)*
   and *Slippage (%)*. For a new sandbox that is 30, 2, 60 and 0.3. They are your current limits, not
   suggestions.
3. **Change what you want.** A changed box says "Changed from …"; an invalid one says why. **Preview
   policy changes** stays greyed out until at least one box differs from the live value and every box
   is valid: target 0 to 100% and slippage 0 to 5%, each with at most two decimals; buy amount a plain
   decimal with at most six places; cooldown a whole number of seconds, at most 86,400. Only the boxes
   you changed are sent: changing the target alone sends just `target 20%`.
4. **Or type commands.** **Text commands** swaps the boxes for one text box (*Explicit policy
   commands*). Type clauses separated by `;`, in English or 中文, for example
   `buy limit 1.5 USDT; cooldown 120 seconds`. Preview stays greyed out while the box is empty. The
   text stays in the box after the review popup closes, so you can correct it and preview again.

   | Clause | Example | Limit |
   |---|---|---|
   | target weight | `target 20%` | |
   | slippage | `slippage 0.3%` | at most 5% |
   | single buy | `buy limit 1.5 USDT` | |
   | cooldown | `cooldown 120 seconds` | at most 86,400 s |
   | no new buys | `stop new risk` | |

   A phrase the parser does not recognise cancels the **whole** draft ("needs clarification"), by
   design. Requests that mention other assets (BTC, ETH), USD, "profit", "all in" or calldata are
   refused.
5. **Preview.** Click **Preview policy changes**. Nothing changes yet: the server only prepares a
   draft, and the review popup opens with *Policy v1 → v2* and a table of Limit, Current, Proposed and
   Effect. Limits that are not listed stay as they are.
6. **Confirm or discard.** **Tick the acknowledgement box** (you choose B0 bounded execution for this
   synthetic session; it is not a wallet authorisation), then click **Confirm synthetic policy**. It
   stays greyed out until the box is ticked. **Discard draft · keep current policy** throws the draft
   away. If you only close the popup, the draft is kept and **Review saved draft** in the editor opens
   it again.
7. **After confirming.** The bar shows `Policy v2`, the limits card shows the new values, and the
   editor closes and starts again from them. The new version applies from the next check and voids
   older instructions. The feed records a `POLICY CONFIRMED` row marked simulation only, not a chain
   confirmation.

## 6. Default limits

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

The console changes four of these (target share, single buy, cooldown, slippage) and, in text mode,
`stop new risk`. The band, budgets, inventory cap, minimum trade size and quote age stay as they are.

## 7. What actually happens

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

## 8. Real and synthetic

- **Real**: the rule and limit logic, policy versioning, the evidence trail, and the Guard contract
  source (`contracts/`).
- **Synthetic**: prices, balances and fills. `Net after costs: Unavailable` is intentional: gas and
  model costs do not exist in the sandbox, and the app refuses to show 0 for costs it cannot measure.
- Results here are not a statement about real-market performance.

## 9. Words on screen

| Term | Meaning |
|---|---|
| `SIMULATION` | Every number is synthetic. No wallet, no signing, no chain. |
| `RULE-BASED · NOT AI` | The decision comes from fixed rules. The AI advisor is separate and only advises. |
| B0 · bounded execution | Limits what the agent may do. It does not prove a fair price or a profit. |
| B1 · BLOCKED | The price-checked mode. Disabled: when it was checked, the on-chain HSK price feed was stale and no usable TWAP existed. |
| Policy vN | Version of the limits. Every confirmed change adds one and voids older instructions. |
| Allocation / target / band | Share of value held in WHSK; the share to aim for; how far it may drift before a trade. |
| `REDUCE ONLY` | Sells allowed, buys blocked. Recorded before any exit is attempted. Shown as `REDUCE_ONLY` in the API and in evidence files. |
| `HOLD ×N` | N consecutive HOLD results with the same reason, shown as one feed row. |
| Cost basis | Average USDT paid per WHSK held (weighted average). |

## 10. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Buttons answer 403 / nothing changes | You opened `127.0.0.1`. Use `http://localhost:3100`, or set `APP_BASE_URL`. |
| "Build the web app before opening the demo" | Run `pnpm build` first. |
| Port 3100 is busy | Set the `PORT` environment variable (PowerShell: `$env:PORT=3101; pnpm start`; bash: `PORT=3101 pnpm start`). The allowed origin follows the port. |
| No **Start rule simulation** button | It appears only while the session is `READY` (or `REDUCE ONLY` and not yet started). A running, paused or closed session has none, and a paused or closed one cannot be restarted. |
| **Change limits** or **Start rule simulation** is greyed out | The red connection bar is showing. Press **Refresh state**. |
| **Preview policy changes** is greyed out | No box differs from the live limits, a box is invalid (it says why), or the text box is empty. |
| Confirm is greyed out | Tick the acknowledgement box in the review dialog. |
| Where is **Close & return synthetic balances**? | In *Session options* (collapsed): click its title. It is not shown once the session is closed. |
| My session is gone | The session token lives only in the open page, and the state lives in server memory. Reloading the page returns you to the read-only example; restarting the server or waiting an hour clears the session. Export the evidence first. |
| `'test' is not a Forge command` | A different `forge` CLI is first on your PATH. Use Foundry's own binary. |

## 11. For developers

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
pnpm test                  # vitest; the PostgreSQL suites are skipped without HSK_TEST_DATABASE_URL
pnpm typecheck
```

Contract tests need Foundry (25 tests). From `contracts/`, with Foundry's own `forge`:

```sh
forge test --remappings "@openzeppelin/contracts/=<repo>/node_modules/@openzeppelin/contracts/"
```
