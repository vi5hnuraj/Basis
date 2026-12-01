# BASIS

An AI agent that trades the price gap between **HashKey Exchange** and **HSKSwap**, inside limits that
a smart contract enforces, not a prompt.

HSK Chain Horizon Hackathon (Seoul) · Track 1: AI Agent Trading · HSK Chain (chain ID 177)

> **Status: work in progress.** The on-chain limits layer and a simulation sandbox work today. The
> decision logic (exchange price feed, gap strategy, independent risk check, evidence chain) exists as
> tested libraries; the live agent that signs and sends trades is not built yet. The
> [status table](#status) says exactly what exists. BASIS has not traded real funds yet.

> **Two parts.** The sections down to [Licence](#licence) cover the Guard contract, the TypeScript packages
> and the sandbox. [BasisSession, BasisVault, agent and demo site](#basissession-basisvault-agent-and-demo-site)
> covers the contracts, agent and demo site from the team repository's original main, kept as they were.

## The idea

HSK trades in two places that HashKey itself runs: the order book of HashKey Exchange and the
WHSK/USDT pool on HSKSwap. Their prices drift apart because each has its own liquidity, and the pool
only moves when someone swaps against it. BASIS watches both and trades only when the gap is bigger
than what trading it costs: the pool fee, price impact and gas.

Three rules shape the design:

1. **The contract holds the limits.** Trade size, session and daily budgets, trade frequency and an
   exit-only mode are enforced on-chain by the Guard contract. The agent holds no key that can widen them.
2. **Two keys sign every trade.** A strategy key proposes a trade and a separate risk key re-derives
   the edge from fresh prices before signing. The signed trade carries a minimum output, so a trade
   that would not earn its edge reverts instead of filling.
3. **Every decision leaves a record.** The inputs behind each decision are hashed into the signed
   trade, so the edge can be recomputed afterwards.

HSK has no perpetual market on any HashKey venue (checked 30 Nov 2026), so there is no "mark price".
The reference is the exchange's spot bid/ask for `HSKUSDT`, taken on the executable side: a BUY on the
pool is compared with the exchange **bid**, a SELL with the exchange **ask**.

## Status

| Part | State | Where |
|---|---|---|
| On-chain limits (Guard contract, 25 Foundry tests) | Works | `contracts/` |
| Simulation sandbox (UI and API, synthetic prices) | Works | `apps/`, [user manual](docs/USER_MANUAL.md) |
| HashKey Global bid/ask feed | Built and tested; checked against the live API | `packages/exchange/` |
| Gap strategy (net edge after fee, impact, gas) | Built and tested as a library; not yet driving trades | `packages/strategy/` |
| Independent risk check and profit floor | Built and tested as a library; not yet driving a signer | `packages/risk/` |
| Evidence hash chain and recompute tool | Built and tested | `packages/evidence/`, `scripts/verify-evidence.ts` |
| Market recorder (exchange and pool data for backtests) | Works | `scripts/record-market.ts` |
| Deploy and session scripts | Rehearsed on a local fork; not run on mainnet | `contracts/script/`, [runbook](docs/DEPLOY_RUNBOOK.md) |
| Live executor on HSK Chain (177) | Planned | |
| BASIS Guard deployment on mainnet | Not done | |

## Run the sandbox

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start          # http://localhost:3100  (use localhost, not 127.0.0.1)
```

The sandbox is a simulation: prices are fixed at 1 WHSK = 1 USDT and there is no wallet or chain
access. See the [user manual](docs/USER_MANUAL.md) for a walkthrough, troubleshooting (including
Windows notes) and the API.

```sh
pnpm test           # vitest
pnpm typecheck
```

Contract tests need Foundry; see the last section of the user manual.

## Credits

The Guard contract, simulation sandbox, exchange feed, gap strategy, independent risk check and evidence chain are this team's own work.

Dependency licences are inventoried in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); the project is MIT ([LICENSE](LICENSE)).

## Layout

| Path | Contents |
|---|---|
| `contracts/` | Guard contract, tests, fork test, ABI; `BasisSession` and `BasisVault` with their tests, deploy script and `deploy-mainnet.sh` |
| `agent/` | the quoting agent (`agent.mjs`) |
| `index.html`, `app.js`, `styles.css` | the static demo site (no build step); the sandbox UI's entry is `apps/web/index.html` |
| `packages/` | `shared` (types, typed intent, policy grammar), `strategy` (edge model, gap candidate), `risk` (independent check), `exchange` (HashKey feed), `evidence` (hash chain), `chain` (preflight, pool and quote helpers) |
| `apps/` | `server` (API), `web` (UI), `worker` (simulation, accounting, stop-keeper) |
| `docs/` | [user manual](docs/USER_MANUAL.md) and design specifications ([index](docs/README.md)) |
| `config/`, `schemas/` | chain registry, verified mainnet addresses (`addresses.json`), typed-intent field order, JSON schemas |
| `TEAMMATE_GUIDE.md` | the team's operator guide |

## Limits

- The Guard contract is **not audited**. Do not put in funds you cannot lose.
- It only trades the WHSK/USDT pool (fee 3000) on HSKSwap.
- The Guard cannot verify prices itself. Trust sits with the two signing keys.

## Licence

MIT. See [LICENSE](LICENSE).

# BasisSession, BasisVault, agent and demo site

This part comes from the team repository's original main and is kept as it was: the `BasisSession` and
`BasisVault` contracts with their tests and deploy script, the agent in `agent/`, and the demo site
(`index.html`, `app.js`, `styles.css`). Its README follows unchanged apart from its title.

`contracts/` is one Foundry project for both parts. Its `foundry.toml` also points at OpenZeppelin in
`node_modules` for the Guard, so run `pnpm install` at the repository root before `forge build` or
`forge test`; `forge test` then runs both contract suites. The Guard deploys with
`script/DeployGuard.s.sol`, so `script/Deploy.s.sol` and `deploy-mainnet.sh` below are this part's own.
An AI agent that trades the price gap between **HashKey Exchange** and **HSKSwap**, and refuses any fill that would not be profitable.

Track 1 — AI Agent Trading · HSK Chain Horizon Hackathon, Seoul · HSK mainnet (chain ID 177).

---

## Live mainnet facts (verified, not assumed)

| Thing | Value | How it was checked |
|---|---|---|
| Chain | 177 | `eth_chainId` → `0xb1` |
| HSKSwap SwapRouter02 | `0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3` | `router.factory()` returns the factory below, `router.WETH9()` returns WHSK |
| HSKSwap V3 factory | `0x972cA9D1662F5e029cD18327D29026532E84c742` | `getPool(WHSK, USDT, 3000)` |
| WHSK/USDT pool | `0x4ff515761864e7838b0adb8b5b2b8b7a068905dc` | live `liquidity()` = 1.47e18, `token0` = WHSK, fee 3000 |
| Pool price at check | ≈ **0.07966** USDT per WHSK | `slot0.sqrtPriceX96` |
| USDT / WHSK | `0xf1b50ed6…f9029` / `0xB210D212…71Cf1` | `decimals()` = 6 / 18, `symbol()` = WHSK |

Full list and verification notes: `config/addresses.json`. No pool exists at 100, 500, 2500 or 10000 — **3000 is the only WHSK/USDT fee tier**.

## The trade

HSK trades in two places its own operator runs: the exchange order book and the WHSK/USDT pool on HSKSwap. Their prices diverge. BASIS reads both, subtracts the pool fee, the exchange fee, gas and a slippage buffer, and only trades when what is left is positive.

```
exchange mark 0.0800   pool 0.0792   gap +101 bps
                                     cost  −70 bps
                                     net   +31 bps  → buy on the pool
```

If the gap does not cover the cost, nothing is sent. If the pool moves while the swap is in flight, the contract reverts instead of filling at a loss.

## Repo layout

```
basis/
├── index.html · styles.css · app.js     the demo site (no build step)
├── contracts/                           Foundry project, solc 0.8.30
│   ├── src/BasisSession.sol             bounded session + profit floor
│   ├── src/BasisVault.sol               depositor vault, fees, epochs
│   ├── test/BasisSession.t.sol          10 tests
│   ├── test/BasisVault.t.sol            14 tests
│   ├── test/Mocks.sol                   ERC20 + constant-product router mocks
│   └── script/Deploy.s.sol              environment-driven deploy
└── agent/
    ├── agent.mjs                        price → edge → execute or decline
    └── package.json                     viem only
```

## Who pays, who earns

| Party | Puts in | Gets |
|---|---|---|
| Depositor | USDT | the basis minus 20% of profit on new high-water marks, minus 0.5% on exit |
| Protocol | the agent, the contracts, the risk | 20% performance fee + 0.5% withdrawal fee |
| The agent | decisions | nothing directly; it can only trade inside the policy |

`BasisVault`: shares start at 1 USDT, NAV is
operator-reported but bounded to `maxUpdateDeltaBps` per report and rate limited;
withdrawals are queued per epoch; if reported assets fall short of what is owed,
a shortfall index haircuts every claim pro rata instead of letting the first
claimant drain the pool. Shares are deliberately non-transferable, because NAV
is not trustless.

## Run the site

```bash
cd basis
python3 -m http.server 4188 --bind 127.0.0.1
# open http://127.0.0.1:4188/
```

The site runs the same decision logic in the browser with a locally modelled price feed — it is labelled as simulated, because it is. Nothing on the page touches the chain.

## Run the agent

```bash
cd basis/agent
npm install

node agent.mjs --sim 10        # local simulation, no keys
node agent.mjs --live          # real chain check, sends only with a key
```

Every decision is appended to `decisions.jsonl`:

```json
{"at":"…","fair":0.08001,"pool":0.07922,"gapBps":99,"costBps":70,
 "netBps":29,"direction":"BUY","action":"WOULD_TRADE",
 "minOutRaw":"25060356347140684456"}
```

In `--live` mode the agent verifies it is on chain 177, reads the pool reserves through `getReserves()`, and — with `PRIVATE_KEY` and `SESSION_ADDRESS` set — calls `execute()`. Without a key it prints `WOULD_TRADE` and stops. See `agent/.env.example`.

## Contracts

```bash
cd basis/contracts
forge test          # 10 passing
forge build
```

Both contracts are covered by `forge test` (24 tests):

```
BasisSession  10 passed   edge gate, size, cooldown, staleness, drawdown, roles
BasisVault    14 passed   shares, perf fee, NAV bounds, epochs, haircut, exit fee
```

### A stop nobody has to trust

`emergencyExit()` is permissionless. It reads the pool's own price (`slot0` → `poolPrice()`); if the pool
has fallen `stopBps` under the last fair price, the contract sells the entire risk inventory through the
same profit-floor path and halts the session. The agent's liveness or honesty is not part of the guarantee.

### Chained receipts

`receiptHead` and `receipt[noteId]` form a hash chain over settled predictions
(`keccak(previousHead, noteId, realisedBps, missed, timestamp)`). Change one outcome and every later hash
stops matching.

### Position lifecycle

The agent is not fire-and-forget. It holds one position at a time and closes it on the first of:

| Exit | Rule |
|---|---|
| converged | the basis returns inside `EXIT_BAND_BPS` (default 8) |
| stop | the pool moves `STOP_BPS` (default 120) against the entry |
| timeout | the position is older than `MAX_HOLD_SEC` (default 900) |

In live mode the exit is a real SELL with its own sworn note and profit floor, not a bookkeeping entry.
Only the pool-cheap side is traded: selling into a rich pool would need HSK inventory on the exchange,
which this session does not hold, and the agent says so instead of pretending.

### Sworn predictions and self-throttling

Before every swap the agent calls `swear(direction, predictedBps, fairPrice, observedAt, ttl)`.
The claim is stored by id and hashed, so it cannot be rewritten after the pool moves.
`execute(noteId, …)` refuses an unknown, expired, already-settled or mismatched note, then
grades the fill:

- realised edge ≥ predicted − 10 bps → **hit**, size budget grows by a quarter (capped at 100%)
- realised edge below that → **miss**, size budget is halved (floored at 10% of the policy cap)

The budget scales `maxTradeQuoteRaw`, so a demonstrated bad forecast directly shrinks what the
agent can risk next. The site shows the budget and the sworn accuracy next to the log.

`BasisSession` enforces, on-chain and per trade:

| Limit | Field | Effect |
|---|---|---|
| Trade size | `maxTradeQuoteRaw` | notional cap in quote units, both directions |
| Minimum edge | `minEdgeBps` | guaranteed output must beat fair value by this much |
| Drawdown | `maxDrawdownBps` | equity below `start × (1 − bps)` halts the session |
| Daily loss | `dailyLossLimitBps` | locks trading for the UTC day; `pokeDayLock()` persists the stop |
| Cadence | `cooldownSec` | no two fills inside the cooldown |
| Oracle sanity | `fairMaxAgeSec`, `maxFairDeviationBps` | stale or jumping reference prices are refused |
| Expiry | `validUntil` | the session dies on its own |
| Basis band | `maxBasisBps` | a fair price this far from the pool is treated as a bad feed, not an opportunity |

The profit floor is `minOutRaw`, checked twice: the router reverts if the pool cannot deliver it, and the contract independently requires that output to beat fair value by `minEdgeBps`. A losing fill cannot settle — it can only fail.

`checkDrawdown(fairPrice)` is a separate persistent action so a halt survives even when the trade that revealed it reverts.

### Deploy

```bash
cd basis/contracts
export PRIVATE_KEY=…            # owner/deployer, never committed
export QUOTE_TOKEN=0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029   # USDT
export RISK_TOKEN=0xB210D2120d57b758EE163cFfb43e73728c471Cf1    # WHSK
export SWAP_ROUTER=…           # HSKSwap router
export AGENT_ADDRESS=…         # the agent wallet
export MAX_TRADE_QUOTE=2000000 # 2 USDT
export MIN_EDGE_BPS=100
forge script script/Deploy.s.sol --rpc-url https://mainnet.hsk.xyz --broadcast
```

Then deposit quote liquidity into the session, call `startSession()`, and run the agent.

To take deposits as well, deploy `BasisVault(USDT, owner, operator, feeRecipient)`,
point it at the session with `setRoles(owner, operator, feeRecipient, session)`,
`allocate()` working capital, and report the deployed capital with `reportNav()`
(within `maxUpdateDeltaBps`, once per `minUpdateInterval`). Depositors enter with
`deposit(assets)` and leave either instantly while idle cash covers it
(`withdraw`) or through a queued epoch (`requestWithdrawal` → `settleEpoch` →
`claim`).

## Status — what is real and what is not

Real and verified here: contract logic and 10 unit tests, agent decision loop, mainnet connectivity (chain 177), the site.

Not done yet: no deployment to HSK mainnet, no funded session, no live exchange price endpoint wired. The HSKSwap router and `WHSK/USDT` pool addresses are verified and stored in `config/addresses.json`. Those are configuration, not code — the agent reads both from environment variables. The site's prices are simulated.

## Why BASIS is original

The market is the idea: HashKey operates both the exchange book and the DEX pool that price the
same asset, so their divergence is a product rather than an inefficiency. Three parts only work
together:

- **A session contract that cannot be argued with.** Size, minimum edge, basis band, cooldown,
  daily loss, drawdown and expiry live in Solidity. The agent holds no key that can widen them.
- **Prediction before execution.** `swear()` stores direction, expected edge, fair price and pool
  price on-chain *before* the swap exists. `execute()` refuses an unknown, stale or mismatched note
  and grades the fill, so a bad forecast shrinks the next size budget instead of being retold.
- **Vault accounting that survives losses.** Shares, epoch withdrawals, a 20% fee only above the
  high-water mark, and a shortfall index that haircuts every claim pro rata rather than letting the
  first claimant drain the pool.

The contracts are written for HSK Chain Mainnet (chain ID 177) and the `WHSK/USDT` pool they target is
verified live on that chain, but the contracts are **not deployed yet**. The dashboard's prices are
simulated and labelled as such; nothing on the page touches the chain.
