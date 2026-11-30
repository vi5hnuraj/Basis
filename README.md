# BASIS

An AI agent that trades the price gap between **HashKey Exchange** and **HSKSwap**, inside limits that
a smart contract enforces, not a prompt.

HSK Chain Horizon Hackathon (Seoul) · Track 1: AI Agent Trading · HSK Chain (chain ID 177)

> **Status: work in progress.** The on-chain limits layer and a simulation sandbox work today. The
> decision logic (exchange price feed, gap strategy, independent risk check, evidence chain) exists as
> tested libraries; the live agent that signs and sends trades is not built yet. The
> [status table](#status) says exactly what exists. BASIS has not traded real funds yet.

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

The Guard contract and the simulation sandbox come from [HSK Pilot](https://github.com/peterpeter228/hsk-pilot) (MIT); the exchange feed, gap strategy, independent risk check and evidence chain are ours.

Licences and notices are in [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Layout

| Path | Contents |
|---|---|
| `contracts/` | Guard contract, tests, fork test, ABI |
| `packages/` | `shared` (types, typed intent, policy grammar), `strategy` (edge model, gap candidate), `risk` (independent check), `exchange` (HashKey feed), `evidence` (hash chain), `chain` (preflight, pool and quote helpers) |
| `apps/` | `server` (API), `web` (UI), `worker` (simulation, accounting, stop-keeper) |
| `docs/` | [user manual](docs/USER_MANUAL.md) and design specifications ([index](docs/README.md)) |
| `config/`, `schemas/` | chain registry, typed-intent field order, JSON schemas |

## Limits

- The Guard contract is **not audited**. Do not put in funds you cannot lose.
- It only trades the WHSK/USDT pool (fee 3000) on HSKSwap.
- The Guard cannot verify prices itself. Trust sits with the two signing keys.

## Licence

MIT. See [LICENSE](LICENSE).
